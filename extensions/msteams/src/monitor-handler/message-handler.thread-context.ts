// Msteams plugin module implements thread context behavior.
import { filterSupplementalContextItems } from "openclaw/plugin-sdk/context-visibility-runtime";
import type { resolveChannelContextVisibilityMode } from "openclaw/plugin-sdk/context-visibility-runtime";
import type { MSTeamsAccessTokenProvider } from "../attachments.js";
import { formatUnknownError } from "../errors.js";
import {
  fetchChatMessageText,
  fetchThreadReplies,
  formatThreadContext,
  type GraphThreadMessage,
} from "../graph-thread.js";
import type { extractMSTeamsQuoteInfo } from "../inbound.js";
import type { MSTeamsMonitorLogger } from "../monitor-types.js";
import { resolveMSTeamsAllowlistMatch } from "../policy.js";
import { createMSTeamsInboundDeadline, withMSTeamsRequestDeadline } from "../request-timeout.js";
import { getMSTeamsRuntime } from "../runtime.js";
import {
  fetchParentMessageCached,
  formatParentContextEvent,
  markParentContextInjected,
  shouldInjectParentContext,
  summarizeParentMessage,
} from "../thread-parent-context.js";

type MSTeamsQuoteInfo = ReturnType<typeof extractMSTeamsQuoteInfo>;
type ContextVisibilityMode = ReturnType<typeof resolveChannelContextVisibilityMode>;

export async function resolveMSTeamsThreadContext(params: {
  tokenProvider: MSTeamsAccessTokenProvider;
  resolveTeamAadGroupId: () => Promise<string | undefined>;
  conversationId: string;
  threadId?: string;
  activityId?: string;
  isChannel: boolean;
  teamId?: string;
  groupPolicy?: string;
  effectiveGroupAllowFrom: ReadonlyArray<string | number>;
  allowNameMatching: boolean;
  contextVisibilityMode: ContextVisibilityMode;
  sessionKey: string;
  quoteInfo: MSTeamsQuoteInfo;
  log: MSTeamsMonitorLogger;
}): Promise<{
  threadContext?: string;
  quoteSenderId?: string;
  quoteSenderName?: string;
}> {
  const {
    tokenProvider,
    resolveTeamAadGroupId,
    conversationId,
    threadId,
    activityId,
    isChannel,
    teamId,
    groupPolicy,
    effectiveGroupAllowFrom,
    allowNameMatching,
    contextVisibilityMode,
    sessionKey,
    quoteInfo,
    log,
  } = params;
  const core = getMSTeamsRuntime();

  // Fetch thread history when the message is a reply inside a Teams channel thread.
  // This is a best-effort enhancement; errors are logged and do not block the reply.
  //
  // We also enqueue a compact `Replying to @sender: …` system event when the parent
  // is resolvable. On brand-new thread sessions (see PR #62713), this gives the agent
  // immediate parent context even before the fuller `[Thread history]` block is assembled.
  // Parent fetches are cached (5 min LRU, 100 entries) and per-session deduped so
  // consecutive replies in the same thread do not re-inject identical context.
  let threadContext: string | undefined;
  let quoteSenderId: string | undefined;
  let quoteSenderName: string | undefined;
  // `threadId !== activity.id` excludes a top-level post: when the current
  // message IS the thread root (no actual parent), there is nothing to
  // hydrate.
  if (threadId && threadId !== activityId && isChannel && teamId) {
    try {
      const graphToken = await tokenProvider.getAccessToken("https://graph.microsoft.com");
      const groupId = await resolveTeamAadGroupId();
      if (!groupId) {
        throw new Error("team AAD group id unresolved; refusing to use raw team id for Graph");
      }
      const threadFetchDeadline = createMSTeamsInboundDeadline();
      // Use allSettled so a failure in one fetch does not discard the other.
      // For example, reply-fetch 403 should not throw away a successful parent fetch.
      const [parentResult, repliesResult] = await Promise.allSettled([
        fetchParentMessageCached(
          graphToken,
          groupId,
          conversationId,
          threadId,
          undefined,
          threadFetchDeadline,
        ),
        fetchThreadReplies(graphToken, groupId, conversationId, threadId, 50, threadFetchDeadline),
      ]);
      const parentMsg = parentResult.status === "fulfilled" ? parentResult.value : undefined;
      const replies = repliesResult.status === "fulfilled" ? repliesResult.value : [];
      if (parentResult.status === "rejected") {
        log.debug?.("failed to fetch parent message", {
          error: formatUnknownError(parentResult.reason),
        });
      }
      if (repliesResult.status === "rejected") {
        log.debug?.("failed to fetch thread replies", {
          error: formatUnknownError(repliesResult.reason),
        });
      }
      const isThreadSenderAllowed = (msg: GraphThreadMessage) =>
        groupPolicy === "allowlist"
          ? resolveMSTeamsAllowlistMatch({
              allowFrom: effectiveGroupAllowFrom,
              senderId: msg.from?.user?.id ?? "",
              senderName: msg.from?.user?.displayName,
              allowNameMatching,
            }).allowed
          : true;
      const parentSummary = summarizeParentMessage(parentMsg);
      const visibleParentMessages = parentMsg
        ? filterSupplementalContextItems({
            items: [parentMsg],
            mode: contextVisibilityMode,
            kind: "thread",
            isSenderAllowed: isThreadSenderAllowed,
          }).items
        : [];
      if (
        parentSummary &&
        visibleParentMessages.length > 0 &&
        shouldInjectParentContext(sessionKey, threadId)
      ) {
        core.system.enqueueSystemEvent(formatParentContextEvent(parentSummary), {
          sessionKey,
          contextKey: `msteams:thread-parent:${conversationId}:${threadId}`,
        });
        markParentContextInjected(sessionKey, threadId);
      }
      const allMessages = parentMsg ? [parentMsg, ...replies] : replies;
      quoteSenderId = parentMsg?.from?.user?.id ?? parentMsg?.from?.application?.id ?? undefined;
      quoteSenderName =
        parentMsg?.from?.user?.displayName ??
        parentMsg?.from?.application?.displayName ??
        quoteInfo?.sender;
      const { items: threadMessages } = filterSupplementalContextItems({
        items: allMessages,
        mode: contextVisibilityMode,
        kind: "thread",
        isSenderAllowed: isThreadSenderAllowed,
      });
      const formatted = formatThreadContext(threadMessages, activityId);
      if (formatted) {
        threadContext = formatted;
      }
    } catch (err) {
      log.debug?.("failed to fetch thread history", { error: formatUnknownError(err) });
      // Graceful degradation: thread history is an optional enhancement.
    }
  }
  quoteSenderName ??= quoteInfo?.sender;

  return { threadContext, quoteSenderId, quoteSenderName };
}

export async function resolveMSTeamsFullQuoteBody(params: {
  isDirectMessage: boolean;
  quoteInfo: MSTeamsQuoteInfo;
  tokenProvider: MSTeamsAccessTokenProvider;
  graphConversationId: string;
  log: MSTeamsMonitorLogger;
}): Promise<string | undefined> {
  const { isDirectMessage, quoteInfo, tokenProvider, graphConversationId, log } = params;
  // The inbound blockquote only carries a Teams-truncated `preview` snippet. Replace
  // it with the complete quoted message via the app-only Graph chatMessage endpoint —
  // restricted to 1:1 DMs because the fetched body would otherwise bypass the
  // supplemental-quote visibility allowlist in a group chat or channel.
  let quoteBody = quoteInfo?.body;
  if (isDirectMessage && quoteInfo?.id) {
    try {
      // Start the deadline before the token wait, not after — a stalled token
      // acquisition must count against the same budget as the Graph fetch it
      // gates, or the 10s cap never actually bounds total preprocessing time.
      const quoteDeadline = createMSTeamsInboundDeadline();
      const graphToken = await withMSTeamsRequestDeadline({
        deadline: quoteDeadline,
        label: "MS Teams inbound quote token",
        work: () => tokenProvider.getAccessToken("https://graph.microsoft.com"),
      });
      const fullText = await fetchChatMessageText(
        graphToken,
        graphConversationId,
        quoteInfo.id,
        quoteDeadline,
      );
      if (fullText) {
        quoteBody = fullText;
      }
    } catch (err) {
      log.debug?.("failed to fetch full quote text via Graph", {
        error: formatUnknownError(err),
      });
      // Graceful degradation: the truncated preview is still a usable quote body.
    }
  }
  return quoteBody;
}
