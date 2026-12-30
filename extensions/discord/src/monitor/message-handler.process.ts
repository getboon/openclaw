// Discord plugin module implements message handler.process behavior.
import { resolveAgentConfig, resolveHumanDelayConfig } from "openclaw/plugin-sdk/agent-runtime";
import {
  dispatchChannelInboundTurn,
  hasFinalInboundReplyDispatch,
  readAgentRunTerminalOutcome,
} from "openclaw/plugin-sdk/channel-inbound";
import {
  bindIngressLifecycleToReplyOptions,
  resolveChannelMessageSourceReplyDeliveryMode,
} from "openclaw/plugin-sdk/channel-outbound";
import { resolveAgentScopedOutboundMediaAccess } from "openclaw/plugin-sdk/media-runtime";
import {
  isReplyPayloadNonTerminalToolErrorWarning,
  resolveSendableOutboundReplyParts,
} from "openclaw/plugin-sdk/reply-payload";
import type { ReplyPayload } from "openclaw/plugin-sdk/reply-runtime";
import { logVerbose, shouldLogVerbose, sleepWithAbort } from "openclaw/plugin-sdk/runtime-env";
import { buildDiscordMessageProcessContext } from "./message-handler.context.js";
import type { DiscordMessagePreflightContext } from "./message-handler.preflight.js";
import type { DiscordMessageProcessObserver } from "./message-handler.process-delivery.js";
import { createDiscordMessagePayloadDeliveryRuntime } from "./message-handler.process-delivery.js";
import { createDiscordMessageProgressRuntime } from "./message-handler.process-progress.js";
import { createDiscordMessageReactionRuntime } from "./message-handler.process-reactions.js";
import {
  createDiscordBeforePayloadDelivery,
  createDiscordMessageReplyRuntime,
} from "./message-handler.process-reply-runtime.js";
import { createDiscordMessageActiveThreadRoute } from "./message-handler.process-thread-route.js";
import { completeDiscordSessionConflict } from "./message-handler.retry.js";
import { resolveDiscordWebhookId } from "./sender-identity.js";

function isProcessAborted(abortSignal?: AbortSignal): boolean {
  return Boolean(abortSignal?.aborted);
}

function isFallbackOnlyToolWarningFinal(payload: ReplyPayload): boolean {
  if (payload.isError !== true || !isReplyPayloadNonTerminalToolErrorWarning(payload)) {
    return false;
  }
  return !resolveSendableOutboundReplyParts(payload).hasMedia;
}

export { formatDiscordReplySkip } from "./reply-delivery.js";

export async function processDiscordMessage(
  ctx: DiscordMessagePreflightContext,
  observer?: DiscordMessageProcessObserver,
) {
  await processDiscordMessageInner(ctx, observer);
}

async function processDiscordMessageInner(
  ctx: DiscordMessagePreflightContext,
  observer?: DiscordMessageProcessObserver,
) {
  const dispatchStartedAt = Date.now();
  const {
    cfg,
    accountId,
    message,
    messageChannelId,
    isGuildMessage,
    isDirectMessage,
    isGroupDm,
    messageText,
    threadBindings,
    route,
    abortSignal,
    turnAdoptionLifecycle,
    preparedMedia: mediaList,
  } = ctx;
  if (isProcessAborted(abortSignal)) {
    return;
  }
  const text = messageText;
  if (!text && mediaList.length === 0) {
    logVerbose("discord: drop message " + message.id + " (empty content)");
    return;
  }

  const boundThreadId = ctx.threadBinding?.conversation?.conversationId?.trim();
  if (boundThreadId && typeof threadBindings.touchThread === "function") {
    threadBindings.touchThread({ threadId: boundThreadId });
  }
  const sourceReplyDeliveryMode = resolveChannelMessageSourceReplyDeliveryMode({
    cfg,
    ctx: {
      ChatType: isDirectMessage
        ? "direct"
        : isGroupDm
          ? "group"
          : isGuildMessage
            ? "channel"
            : undefined,
      InboundEventKind: ctx.inboundEventKind,
    },
  });
  const sourceRepliesAreToolOnly = sourceReplyDeliveryMode === "message_tool_only";
  const routedAgentConfig = resolveAgentConfig(cfg, route.agentId);
  const configuredTypingMode = routedAgentConfig?.typingMode ?? cfg.agents?.defaults?.typingMode;
  const configuredTypingInterval = cfg.agents?.defaults?.typingIntervalSeconds;
  const shouldDisableCoreTypingKeepalive =
    sourceRepliesAreToolOnly &&
    configuredTypingMode === undefined &&
    configuredTypingInterval === undefined;
  // Roots alone are not enough: a relative attachment path (e.g. from the
  // message tool) must resolve against the agent workspace before the
  // allowed-directory check runs, or it falls through to the gateway cwd and
  // is rejected even though the workspace is an allowed root.
  const mediaAccess = resolveAgentScopedOutboundMediaAccess({
    cfg,
    agentId: route.agentId,
    sessionKey: route.sessionKey,
    accountId,
  });
  const isRoomEvent = ctx.inboundEventKind === "room_event";
  const reactions = createDiscordMessageReactionRuntime({
    ctx,
    sourceRepliesAreToolOnly,
    isRoomEvent,
  });
  const processContext = await buildDiscordMessageProcessContext({
    ctx,
    text,
    mediaList,
  });
  if (!processContext) {
    return;
  }
  const {
    ctxPayload,
    persistedSessionKey,
    turn,
    replyPlan,
    deliverTarget: initialDeliverTarget,
    replyTarget,
    replyReference: sourceReplyReference,
  } = processContext;
  let deliverTarget = initialDeliverTarget;
  const activeThreadRoute = createDiscordMessageActiveThreadRoute({
    sessionKey: ctxPayload.SessionKey,
    accountId,
    sourceChannelId: messageChannelId,
    sourceMessageId: ctx.canonicalMessageId ?? message.id,
    sourceReplyReference,
    log: logVerbose,
  });
  const replyReference = activeThreadRoute.replyReference;
  observer?.onReplyPlanResolved?.({
    createdThreadId: replyPlan.createdThreadId,
    sessionKey: persistedSessionKey,
  });

  const replyRuntime = createDiscordMessageReplyRuntime({
    ctx,
    processContext: { ...processContext, replyReference },
    sourceRepliesAreToolOnly,
    shouldDisableCoreTypingKeepalive,
    isRoomEvent,
    dispatchStartedAt,
    feedbackRest: reactions.feedbackRest,
    deliveryRest: reactions.deliveryRest,
  });
  const {
    replyPipeline,
    onModelSelected,
    tableMode,
    maxLinesPerMessage,
    chunkMode,
    beginQueuedDeliveryCorrelation,
    endDeliveryCorrelation,
    resolveCurrentTurnTranscriptFinalText,
    deliverChannelId: initialDeliverChannelId,
    draftPreview,
    resolvedBlockStreamingEnabled,
  } = replyRuntime;
  let deliverChannelId = initialDeliverChannelId;
  activeThreadRoute.bindThreadAdoption(async (threadId) => {
    deliverTarget = `channel:${threadId}`;
    deliverChannelId = threadId;
    await draftPreview.retarget(threadId);
  });
  type DispatchResult = Extract<
    Awaited<ReturnType<typeof dispatchChannelInboundTurn>>,
    { dispatched: true }
  >["dispatchResult"];
  let dispatchResult: DispatchResult | null = null;
  let dispatchError = false;
  let dispatchAborted = false;
  const delivery = createDiscordMessagePayloadDeliveryRuntime({
    ctx,
    observer,
    sessionKey: ctxPayload.SessionKey,
    messageSid: ctxPayload.MessageSid,
    mediaAccess,
    isRoomEvent,
    configuredTypingMode,
    isFallbackOnlyToolWarningFinal,
    draftPreview,
    replyReference,
    reactions,
    replyPipeline,
    tableMode,
    maxLinesPerMessage,
    chunkMode,
    resolveCurrentTurnTranscriptFinalText,
    getDeliverTarget: () => deliverTarget,
    getDeliverChannelId: () => deliverChannelId,
    markDispatchErrored: () => {
      dispatchError = true;
    },
  });
  const progress = createDiscordMessageProgressRuntime({
    ctx,
    sessionKey: ctxPayload.SessionKey,
    sourceRepliesAreToolOnly,
    draftPreview,
    reactions,
    onTurnReset: delivery.resetDeliveryState,
  });
  const beforeDiscordPayloadDelivery = createDiscordBeforePayloadDelivery({
    abortSignal,
    getDeliverTarget: () => deliverTarget,
    sessionKey: ctxPayload.SessionKey,
    draftPreview,
    isFallbackOnlyToolWarningFinal,
  });
  try {
    if (isProcessAborted(abortSignal)) {
      dispatchAborted = true;
      return;
    }
    const preparedResult = await dispatchChannelInboundTurn({
      cfg,
      channel: "discord",
      accountId: route.accountId,
      outboundEchoSourceId: resolveDiscordWebhookId(message) ?? undefined,
      route: { agentId: route.agentId, sessionKey: persistedSessionKey },
      ctxPayload,
      afterRecord: reactions.queueInitialAckReactionAfterRecord,
      sessionInitRetry: {
        delaysMs: [250, 1_000, 2_500],
        signal: abortSignal,
        sleep: sleepWithAbort,
      },
      dispatcherOptions: {
        ...replyPipeline,
        humanDelay: resolveHumanDelayConfig(cfg, route.agentId),
        beforeDeliver: beforeDiscordPayloadDelivery,
        onReplyStart: delivery.onReplyStart,
        onFreshSettledDelivery: delivery.deliverPendingToolWarningFinalIfNeeded,
      },
      delivery: {
        deliverWithProviderMessageSending: delivery.deliverDiscordPayload,
        onError: delivery.onDiscordDeliveryError,
      },
      record: turn.record,
      history: isRoomEvent
        ? undefined
        : {
            isGroup: isGuildMessage,
            historyKey: messageChannelId,
            historyMap: ctx.guildHistories,
            limit: ctx.historyLimit,
          },
      replyOptions: {
        ...(turnAdoptionLifecycle ? bindIngressLifecycleToReplyOptions(turnAdoptionLifecycle) : {}),
        abortSignal,
        skillFilter: ctx.channelConfig?.skills,
        sourceReplyDeliveryMode,
        typingKeepalive: shouldDisableCoreTypingKeepalive ? false : undefined,
        // The primary turn already owns one correlation; each queued followup
        // needs a fresh owner so its eventual delivery clears room history.
        queuedDeliveryCorrelations: isRoomEvent
          ? [{ begin: beginQueuedDeliveryCorrelation }]
          : undefined,
        suppressTyping: isRoomEvent ? true : undefined,
        allowProgressCallbacksWhenSourceDeliverySuppressed:
          sourceRepliesAreToolOnly && draftPreview.draftStream && draftPreview.isProgressMode
            ? true
            : undefined,
        disableBlockStreaming: sourceRepliesAreToolOnly
          ? true
          : (draftPreview.disableBlockStreamingForDraft ??
            (typeof resolvedBlockStreamingEnabled === "boolean"
              ? !resolvedBlockStreamingEnabled
              : undefined)),
        onPartialReply:
          draftPreview.draftStream && !draftPreview.isProgressMode
            ? (payload) => draftPreview.updateFromPartial(payload.text)
            : undefined,
        ...progress.replyOptions,
        onModelSelected,
      },
    });
    if (!preparedResult.dispatched) {
      return;
    }
    dispatchResult = preparedResult.dispatchResult;
    if (isProcessAborted(abortSignal)) {
      dispatchAborted = true;
      return;
    }
    if (activeThreadRoute.threadReplyDelivered && !delivery.userFacingFinalDelivered) {
      draftPreview.markFinalReplyStarted();
      if (draftPreview.hasProgressDraftToCollapse) {
        try {
          // The model already replied inside the thread, so a draft that cannot
          // seal leaves the thread with visible output either way.
          await draftPreview.finalizeProgressDraft();
        } catch (error) {
          logVerbose(`discord: failed to finalize adopted thread progress (${String(error)})`);
        }
      }
      delivery.markFinalReplyDelivered();
    }
  } catch (err) {
    if (isProcessAborted(abortSignal)) {
      dispatchAborted = true;
      return;
    }
    dispatchError = true;
    const conflictCompleted = await completeDiscordSessionConflict(
      err,
      (payload, info) =>
        delivery.deliverDiscordPayload(payload, {
          ...info,
          onPlatformSendDispatch: () => Promise.resolve(),
          assertPlatformSendAuthorized: () => undefined,
        }),
      delivery.onDiscordDeliveryError,
    );
    if (conflictCompleted) {
      // The visible terminal notice owns this event, so replay can commit.
      return;
    }
    throw err;
  } finally {
    activeThreadRoute.end();
    endDeliveryCorrelation();
    await draftPreview.cleanup();
    dispatchError ||= readAgentRunTerminalOutcome(dispatchResult) === "failed";
    const finalReceipt = dispatchResult?.settledReceipt?.counts.final;
    const finalDeliveryFailed =
      (finalReceipt?.failedBeforeSend ?? 0) + (finalReceipt?.failedAfterSend ?? 0) > 0;
    await reactions.finish({ dispatchAborted, dispatchError, finalDeliveryFailed });
  }
  if (dispatchAborted) {
    return;
  }

  const finalDispatchResult = dispatchResult;
  if (!finalDispatchResult || !hasFinalInboundReplyDispatch(finalDispatchResult)) {
    return;
  }
  if (shouldLogVerbose()) {
    const finalCount = finalDispatchResult.settledReceipt?.counts.final.delivered ?? 0;
    logVerbose(
      `discord: delivered ${finalCount} reply${finalCount === 1 ? "" : "ies"} to ${replyTarget}`,
    );
  }
}
