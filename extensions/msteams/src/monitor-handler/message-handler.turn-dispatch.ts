// Msteams plugin module implements turn dispatch behavior.
import {
  buildChannelInboundEventContext,
  hasFinalInboundReplyDispatch,
  resolveInboundReplyDispatchCounts,
  type BuildChannelInboundEventContextParams,
} from "openclaw/plugin-sdk/channel-inbound";
import { bindIngressLifecycleToReplyOptions } from "openclaw/plugin-sdk/channel-outbound";
import type { createChannelHistoryWindow, HistoryEntry } from "openclaw/plugin-sdk/reply-history";
import type { OpenClawConfig, MSTeamsReplyStyle, RuntimeEnv } from "../../runtime-api.js";
import type { MSTeamsAccessTokenProvider, buildMSTeamsMediaPayload } from "../attachments.js";
import type { StoredConversationReference } from "../conversation-store.js";
import { formatUnknownError } from "../errors.js";
import type { extractMSTeamsQuoteInfo } from "../inbound.js";
import type { MSTeamsMonitorLogger } from "../monitor-types.js";
import type { MSTeamsIngressLifecycle } from "../msteams-ingress.js";
import { createMSTeamsReplyDispatcher } from "../reply-dispatcher.js";
import { getMSTeamsRuntime } from "../runtime.js";
import type { MSTeamsTurnContext } from "../sdk-types.js";
import type { MSTeamsApp } from "../sdk.js";
import { recordMSTeamsSentMessage } from "../sent-message-cache.js";

type MSTeamsQuoteInfo = ReturnType<typeof extractMSTeamsQuoteInfo>;
type MSTeamsInboundHistory =
  | ReturnType<ReturnType<typeof createChannelHistoryWindow>["buildInboundHistory"]>
  | undefined;

/**
 * Build the channel inbound event context, create the reply dispatcher,
 * resolve the sender-timezone override, and dispatch the turn through
 * `core.channel.inbound.run`, including the failure fallback reply.
 */
export async function dispatchMSTeamsTurn(params: {
  cfg: OpenClawConfig;
  runtime: RuntimeEnv;
  appId: string;
  app: MSTeamsApp;
  tokenProvider: MSTeamsAccessTokenProvider;
  textLimit: number;
  log: MSTeamsMonitorLogger;
  logVerboseMessage: (message: string) => void;
  context: MSTeamsTurnContext;
  activity: MSTeamsTurnContext["activity"];
  isChannel: boolean;
  isDirectMessage: boolean;
  isRoomish: boolean;
  activityTeamAadGroupId?: string;
  resolveTeamAadGroupId: () => Promise<string | undefined>;
  channelIngress: BuildChannelInboundEventContextParams["channelIngress"];
  contextVisibilityMode: BuildChannelInboundEventContextParams["contextVisibility"];
  quoteInfo: MSTeamsQuoteInfo;
  quoteBody?: string;
  quoteSenderAllowed: boolean;
  preview: string;
  timestamp?: Date;
  teamsFrom: string;
  teamsTo: string;
  senderId: string;
  senderName: string;
  conversationId: string;
  envelopeFrom: string;
  teamId?: string;
  conversationType: string;
  route: { agentId: string; accountId?: string; sessionKey: string };
  combinedBody: string;
  bodyForAgent: string;
  inboundHistory: MSTeamsInboundHistory;
  rawBody: string;
  commandBody: string;
  commandAuthorized: boolean;
  mentionEffectiveWasMentioned: boolean;
  mediaPayload: ReturnType<typeof buildMSTeamsMediaPayload>;
  sharePointSiteId?: string;
  conversationRef: StoredConversationReference;
  replyStyle: MSTeamsReplyStyle;
  isRoomishHistoryKey?: string;
  conversationHistories: Map<string, HistoryEntry[]>;
  historyLimit: number;
  turnAdoptionLifecycle?: MSTeamsIngressLifecycle;
}): Promise<void> {
  const {
    cfg,
    runtime,
    appId,
    app,
    tokenProvider,
    textLimit,
    log,
    logVerboseMessage,
    context,
    activity,
    isChannel,
    isDirectMessage,
    isRoomish,
    activityTeamAadGroupId,
    resolveTeamAadGroupId,
    channelIngress,
    contextVisibilityMode,
    quoteInfo,
    quoteBody,
    quoteSenderAllowed,
    preview,
    timestamp,
    teamsFrom,
    teamsTo,
    senderId,
    senderName,
    conversationId,
    envelopeFrom,
    teamId,
    conversationType,
    route,
    combinedBody,
    bodyForAgent,
    inboundHistory,
    rawBody,
    commandBody,
    commandAuthorized,
    mentionEffectiveWasMentioned,
    mediaPayload,
    sharePointSiteId,
    conversationRef,
    replyStyle,
    isRoomishHistoryKey,
    conversationHistories,
    historyLimit,
    turnAdoptionLifecycle,
  } = params;
  const core = getMSTeamsRuntime();

  // For Teams *channel* messages (not group chats / DMs), preserve the
  // `aadGroupId/channelId` pair on NativeChannelId so downstream action
  // handlers can route through `/teams/{aadGroupId}/channels/{channelId}`
  // via Graph API. Graph rejects the Bot Framework team id
  // (`19:...@thread.skype`) there — it needs the AAD group GUID, which
  // `resolveTeamAadGroupId` resolves (and the inbound-media call above may
  // have already cached). A failed resolution degrades to `undefined`
  // rather than leaking the raw, Graph-incompatible team id.
  const resolvedChannelTeamAadGroupId = isChannel
    ? (activityTeamAadGroupId ?? (await resolveTeamAadGroupId().catch(() => undefined)))
    : undefined;
  // No `conversationId` fallback: it can carry a `;messageid=` suffix or
  // otherwise differ from `channelData.channel.id`, so it is not a safe
  // channel-id substitute.
  const nativeChannelId =
    resolvedChannelTeamAadGroupId && activity.channelData?.channel?.id
      ? `${resolvedChannelTeamAadGroupId}/${activity.channelData.channel.id}`
      : undefined;
  const ctxPayload = buildChannelInboundEventContext({
    channelIngress,
    channel: "msteams",
    finalize: core.channel.reply.finalizeInboundContext,
    contextVisibility: contextVisibilityMode,
    supplemental: {
      quote: quoteInfo
        ? {
            id: quoteInfo.id ?? activity.replyToId ?? undefined,
            body: quoteBody,
            sender: quoteInfo.sender,
            senderAllowed: quoteSenderAllowed,
            isQuote: true,
          }
        : undefined,
    },
    messageId: activity.id,
    timestamp: timestamp?.getTime() ?? Date.now(),
    from: teamsFrom,
    sender: {
      id: senderId,
      name: senderName,
    },
    conversation: {
      kind: isDirectMessage ? "direct" : isChannel ? "channel" : "group",
      id: conversationId,
      label: envelopeFrom,
      spaceId: teamId,
      nativeChannelId,
    },
    route: {
      agentId: route.agentId,
      accountId: route.accountId,
      routeSessionKey: route.sessionKey,
    },
    reply: {
      to: teamsTo,
      // `to` is a mutable user-lookup alias; the conversation id is the stable,
      // authoritative route a DM reply must key reply-suppression on.
      originatingTo: isDirectMessage ? `conversation:${conversationId}` : undefined,
      replyToId: quoteInfo?.id ?? activity.replyToId ?? undefined,
      nativeChannelId,
    },
    message: {
      body: combinedBody,
      bodyForAgent,
      inboundHistory,
      rawBody,
      commandBody,
    },
    access: {
      mentions: {
        canDetectMention: !isDirectMessage,
        wasMentioned: isDirectMessage || mentionEffectiveWasMentioned,
      },
      commands: {
        authorized: commandAuthorized,
      },
    },
    extra: {
      GroupSubject: !isDirectMessage ? conversationType : undefined,
      ReplyToIsQuote: quoteInfo ? true : undefined,
      ...mediaPayload,
    },
  });

  logVerboseMessage(`msteams inbound: from=${ctxPayload.From} preview="${preview}"`);

  const { dispatcherOptions, delivery, replyOptions } = createMSTeamsReplyDispatcher({
    cfg,
    agentId: route.agentId,
    sessionKey: route.sessionKey,
    accountId: route.accountId,
    runtime,
    log,
    app,
    appId,
    conversationRef,
    context,
    replyStyle,
    textLimit,
    onSentMessageIds: (ids) => {
      for (const id of ids) {
        recordMSTeamsSentMessage(conversationId, id);
      }
    },
    tokenProvider,
    sharePointSiteId,
  });

  // Use Teams clientInfo timezone if no explicit userTimezone is configured.
  // This ensures the agent knows the sender's timezone for time-aware responses
  // and proactive sends within the same session.
  // SAFETY: entities is a generic Record, so the cast below only narrows the shape;
  // the typeof check actually enforces that a malformed non-string field falls through.
  const activityClientInfo = activity.entities?.find((e) => e.type === "clientInfo") as
    | { timezone?: unknown }
    | undefined;
  const clientInfoTimezone =
    typeof activityClientInfo?.timezone === "string" ? activityClientInfo.timezone : undefined;
  const senderTimezone = clientInfoTimezone || conversationRef.timezone;
  const effectiveCfg =
    senderTimezone && !cfg.agents?.defaults?.userTimezone
      ? {
          ...cfg,
          agents: {
            ...cfg.agents,
            defaults: { ...cfg.agents?.defaults, userTimezone: senderTimezone },
          },
        }
      : cfg;

  log.info("dispatching to agent", { sessionKey: route.sessionKey });
  try {
    const turnResult = await core.channel.inbound.run({
      channel: "msteams",
      accountId: route.accountId,
      raw: context,
      adapter: {
        ingest: () => ({
          id: activity.id ?? `${teamsFrom}:${Date.now()}`,
          timestamp: timestamp?.getTime(),
          rawText: rawBody,
          textForAgent: bodyForAgent,
          textForCommands: commandBody,
          raw: activity,
        }),
        resolveTurn: () => ({
          cfg: effectiveCfg,
          channel: "msteams",
          accountId: route.accountId,
          route: { agentId: route.agentId, sessionKey: route.sessionKey },
          ctxPayload,
          record: {
            onRecordError: (err) => {
              logVerboseMessage(
                `msteams: failed updating session meta: ${formatUnknownError(err)}`,
              );
            },
          },
          history: {
            isGroup: isRoomish,
            historyKey: isRoomishHistoryKey,
            historyMap: conversationHistories,
            limit: historyLimit,
          },
          dispatcherOptions,
          delivery,
          replyOptions: {
            ...replyOptions,
            ...(turnAdoptionLifecycle
              ? bindIngressLifecycleToReplyOptions(turnAdoptionLifecycle)
              : {}),
          },
        }),
      },
    });
    const dispatchResult = turnResult.dispatched ? turnResult.dispatchResult : undefined;
    const queuedFinal = dispatchResult?.queuedFinal ?? false;
    const counts = resolveInboundReplyDispatchCounts(dispatchResult);
    const hasFinalResponse = hasFinalInboundReplyDispatch(dispatchResult);

    log.info("dispatch complete", { queuedFinal, counts });

    if (!hasFinalResponse) {
      return;
    }
    const finalCount = counts.final;
    logVerboseMessage(
      `msteams: delivered ${finalCount} reply${finalCount === 1 ? "" : "ies"} to ${teamsTo}`,
    );
  } catch (err) {
    log.error("dispatch failed", { error: formatUnknownError(err) });
    runtime.error(`msteams dispatch failed: ${formatUnknownError(err)}`);
    try {
      await context.sendActivity("⚠️ Something went wrong. Please try again.");
    } catch {
      // Best effort.
    }
  }
}
