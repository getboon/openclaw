// Msteams plugin module implements inbound graph context behavior.
import {
  filterSupplementalContextItems,
  resolveChannelContextVisibilityMode,
} from "openclaw/plugin-sdk/context-visibility-runtime";
import { formatUnknownError } from "../errors.js";
import {
  fetchChatMessageText,
  fetchThreadReplies,
  formatThreadContext,
  type GraphThreadMessage,
} from "../graph-thread.js";
import type { extractMSTeamsQuoteInfo } from "../inbound.js";
import type { MSTeamsMessageHandlerDeps } from "../monitor-handler.types.js";
import type { MSTeamsMonitorLogger } from "../monitor-types.js";
import { resolveMSTeamsAllowlistMatch } from "../policy.js";
import { createMSTeamsInboundDeadline, withMSTeamsRequestDeadline } from "../request-timeout.js";
import type { getMSTeamsRuntime } from "../runtime.js";
import type { MSTeamsTurnContext } from "../sdk-types.js";
import {
  fetchParentMessageCached,
  formatParentContextEvent,
  markParentContextInjected,
  shouldInjectParentContext,
  summarizeParentMessage,
} from "../thread-parent-context.js";
import type { resolveMSTeamsSenderAccess } from "./access.js";

type MSTeamsQuoteInfo = ReturnType<typeof extractMSTeamsQuoteInfo>;
type MSTeamsSenderAccessResolution = Awaited<ReturnType<typeof resolveMSTeamsSenderAccess>>;

/**
 * Fetches thread parent/reply context via Graph for a channel thread reply,
 * injecting the compact parent-context system event on first hydration and
 * returning the formatted `[Thread history]` block plus the quote-sender
 * identity resolved from the thread parent message.
 */
export async function resolveMSTeamsThreadHistoryContext(params: {
  activity: MSTeamsTurnContext["activity"];
  threadId: string | undefined;
  isChannel: boolean;
  teamId: string | undefined;
  conversationId: string;
  tokenProvider: MSTeamsMessageHandlerDeps["tokenProvider"];
  resolveTeamAadGroupId: () => Promise<string | undefined>;
  contextVisibilityMode: ReturnType<typeof resolveChannelContextVisibilityMode>;
  groupPolicy: string;
  effectiveGroupAllowFrom: MSTeamsSenderAccessResolution["senderAccess"]["effectiveGroupAllowFrom"];
  allowNameMatching: boolean;
  sessionKey: string;
  quoteInfo: MSTeamsQuoteInfo;
  core: ReturnType<typeof getMSTeamsRuntime>;
  log: MSTeamsMonitorLogger;
}): Promise<{
  threadContext?: string;
  quoteSenderId?: string;
  quoteSenderName?: string;
}> {
  const {
    activity,
    threadId,
    isChannel,
    teamId,
    conversationId,
    tokenProvider,
    resolveTeamAadGroupId,
    contextVisibilityMode,
    groupPolicy,
    effectiveGroupAllowFrom,
    allowNameMatching,
    sessionKey,
    quoteInfo,
    core,
    log,
  } = params;
  let threadContext: string | undefined;
  let quoteSenderId: string | undefined;
  let quoteSenderName: string | undefined;
  // `threadId !== activity.id` excludes a top-level post: when the current
  // message IS the thread root (no actual parent), there is nothing to
  // hydrate.
  if (threadId && threadId !== activity.id && isChannel && teamId) {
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
      const formatted = formatThreadContext(threadMessages, activity.id);
      if (formatted) {
        threadContext = formatted;
      }
    } catch (err) {
      log.debug?.("failed to fetch thread history", { error: formatUnknownError(err) });
      // Graceful degradation: thread history is an optional enhancement.
    }
  }
  return {
    threadContext,
    quoteSenderId,
    quoteSenderName: quoteSenderName ?? quoteInfo?.sender,
  };
}

/**
 * The inbound blockquote only carries a Teams-truncated `preview` snippet.
 * Replace it with the complete quoted message via the app-only Graph
 * chatMessage endpoint — restricted to 1:1 DMs because the fetched body
 * would otherwise bypass the supplemental-quote visibility allowlist in a
 * group chat or channel.
 */
export async function resolveMSTeamsInboundQuoteBody(params: {
  isDirectMessage: boolean;
  quoteInfo: MSTeamsQuoteInfo;
  graphConversationId: string;
  tokenProvider: MSTeamsMessageHandlerDeps["tokenProvider"];
  log: MSTeamsMonitorLogger;
}): Promise<string | undefined> {
  const { isDirectMessage, quoteInfo, graphConversationId, tokenProvider, log } = params;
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
