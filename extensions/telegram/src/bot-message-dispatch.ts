// Telegram plugin module implements bot message dispatch behavior.
import { logAckFailure, removeAckReactionAfterReply } from "openclaw/plugin-sdk/channel-feedback";
import {
  createOutboundPayloadPlan,
  projectOutboundPayloadPlanForDelivery,
  resolveChannelStreamingBlockEnabled,
  resolveChannelStreamingPreviewToolProgress,
} from "openclaw/plugin-sdk/channel-outbound";
import { createSubsystemLogger, logVerbose } from "openclaw/plugin-sdk/runtime-env";
import { createTelegramAnswerBlockQueue } from "./bot-message-dispatch.answer-block-queue.js";
import { createTelegramDeliverySenders } from "./bot-message-dispatch.delivery-senders.js";
import { createTelegramDraftLaneManager } from "./bot-message-dispatch.draft-lanes.js";
import {
  createTelegramFinalAnswerDelivery,
  createTelegramProgressTracking,
} from "./bot-message-dispatch.progress-tracking.js";
import { createTelegramReplyDispatcher } from "./bot-message-dispatch.reply-dispatcher.js";
import {
  cacheTelegramStickerDescription,
  resolvePayloadTelegramInlineButtons,
} from "./bot-message-dispatch.reply-payload-prep.js";
import {
  resolveAgentScopedOutboundMediaAccess,
  resolveChunkMode,
  resolveMarkdownTableMode,
} from "./bot-message-dispatch.runtime.js";
import {
  createFreshTelegramSessionEntryLoader,
  resolveTelegramReasoningLevel,
} from "./bot-message-dispatch.session-transcript.js";
import {
  resolveDispatchTelegramContext,
  scheduleTelegramDmTopicAutoRename,
} from "./bot-message-dispatch.topic-recovery.js";
import { createTelegramTurnLifecycle } from "./bot-message-dispatch.turn-lifecycle.js";
import { createTelegramDispatchTurnState } from "./bot-message-dispatch.turn-state.js";
import type {
  DispatchTelegramMessageParams,
  TelegramDispatchResult,
} from "./bot-message-dispatch.types.js";
import { deliverReplies } from "./bot/delivery.js";
import { getTelegramTextParts, resolveTelegramReplyId } from "./bot/helpers.js";
import {
  addTelegramNativeQuoteCandidate,
  buildTelegramNativeQuoteCandidate,
  type TelegramNativeQuoteCandidateByMessageId,
} from "./bot/native-quote.js";
import { resolveTelegramDraftStreamingChunking } from "./draft-chunking.js";
import type { TelegramDraftPreview } from "./draft-stream.js";
import { renderTelegramHtmlText } from "./format.js";
import { TELEGRAM_TEXT_CHUNK_LIMIT } from "./outbound-adapter.js";
import { TELEGRAM_RICH_TEXT_LIMIT, buildTelegramRichMarkdown } from "./rich-message.js";
import { resetTelegramReplyFenceForTests } from "./telegram-reply-fence.js";

export { resetTelegramReplyFenceForTests };

const EMPTY_RESPONSE_FALLBACK = "No response generated. Please try again.";
const silentReplyDispatchLogger = createSubsystemLogger("telegram/silent-reply-dispatch");

/** Minimum chars before sending first streaming message (improves push notification UX) */
const DRAFT_MIN_INITIAL_CHARS = 30;

export const dispatchTelegramMessage = async ({
  context,
  bot,
  cfg,
  runtime,
  replyToMode,
  streamMode,
  textLimit,
  telegramCfg,
  telegramDeps: injectedTelegramDeps,
  opts,
  retryDispatchErrors = false,
  suppressFailureFallback = false,
  onTurnAdopted,
  onTurnDeferred,
  onTurnAbandoned,
  turnAbortSignal,
}: DispatchTelegramMessageParams): Promise<TelegramDispatchResult> => {
  const dispatchStartedAt = Date.now();
  const dispatchContext = resolveDispatchTelegramContext({ context });
  const telegramDeps =
    injectedTelegramDeps ?? (await import("./bot-deps.js")).defaultTelegramBotDeps;
  const loadFreshSessionEntry = createFreshTelegramSessionEntryLoader({ cfg, telegramDeps });
  const {
    ctxPayload,
    msg,
    chatId,
    isGroup,
    groupConfig,
    topicConfig,
    threadSpec,
    historyKey,
    route,
    skillFilter,
    sendTyping,
    sendRecordVoice,
    ackReactionPromise,
    reactionApi,
    statusReactionController: rawStatusReactionController,
  } = dispatchContext;
  const isRoomEvent = ctxPayload.InboundEventKind === "room_event";
  const statusReactionController = isRoomEvent ? null : rawStatusReactionController;

  const state = createTelegramDispatchTurnState({ activeReplyFenceKey: "" });
  const {
    removeAckAfterReply,
    finalizeTelegramStatusReaction,
    replyAbortSignal,
    isDispatchSuperseded,
    releaseReplyFence,
    turnAdoptionLifecycle,
    beginReplyFenceForDispatch,
  } = createTelegramTurnLifecycle(state, {
    context,
    ctxPayload,
    msg,
    chatId,
    threadSpec,
    route,
    reactionApi,
    statusReactionController,
    turnAbortSignal,
    onTurnAdopted,
    onTurnDeferred,
    onTurnAbandoned,
  });

  // Block mode sizes preview rotation steps from streaming.preview.chunk (same
  // contract as Discord's block chunker). Other modes keep one growing rich
  // preview. The stream has no min-flush concept, so minChars/breakPreference
  // do not apply here.
  const draftMaxChars =
    streamMode === "block"
      ? Math.min(resolveTelegramDraftStreamingChunking(cfg, route.accountId).maxChars, textLimit)
      : Math.min(
          textLimit,
          telegramCfg.richMessages === true ? TELEGRAM_RICH_TEXT_LIMIT : TELEGRAM_TEXT_CHUNK_LIMIT,
        );
  const tableMode = resolveMarkdownTableMode({
    cfg,
    channel: "telegram",
    accountId: route.accountId,
    supportsBlockTables: telegramCfg.richMessages === true,
  });
  const renderStreamText = (text: string): TelegramDraftPreview =>
    telegramCfg.richMessages === true
      ? {
          text,
          richMessage: buildTelegramRichMarkdown(text, {
            tableMode,
            skipEntityDetection: telegramCfg.linkPreview === false,
          }),
        }
      : {
          text: renderTelegramHtmlText(text, { tableMode }),
          parseMode: "HTML",
        };
  const accountBlockStreamingEnabled =
    resolveChannelStreamingBlockEnabled(telegramCfg) ??
    cfg.agents?.defaults?.blockStreamingDefault === "on";
  const resolvedReasoningLevel = resolveTelegramReasoningLevel({
    cfg,
    sessionKey: ctxPayload.SessionKey,
    agentId: route.agentId,
    loadFreshSessionEntry,
  });
  // Progress mode's ephemeral working-lane window IS the streaming mechanism and
  // is independent of reasoning persistence (Discord keeps its window alive
  // regardless of /reasoning). Only non-progress modes upgrade reasoning-on to
  // block streaming. Forcing block streaming in progress mode killed the whole
  // window (no commentary/tool lanes, no collapse bar) and suppressed all
  // streamed output for message_tool_only providers.
  const forceBlockStreamingForReasoning =
    resolvedReasoningLevel === "on" && streamMode !== "progress";
  const streamReasoningDraft = resolvedReasoningLevel === "stream";
  const streamDeliveryEnabled = !isRoomEvent && streamMode !== "off";
  const rawReplyQuoteText =
    ctxPayload.ReplyToIsQuote && typeof ctxPayload.ReplyToQuoteText === "string"
      ? ctxPayload.ReplyToQuoteText
      : undefined;
  const replyQuoteText = ctxPayload.ReplyToIsQuote
    ? rawReplyQuoteText?.trim()
      ? rawReplyQuoteText
      : ctxPayload.ReplyToBody?.trim() || undefined
    : undefined;
  const replyQuoteMessageId =
    replyQuoteText && !ctxPayload.ReplyToIsExternal
      ? resolveTelegramReplyId(ctxPayload.ReplyToId)
      : undefined;
  const replyQuoteTargetsBotMessage = msg.reply_to_message?.from?.is_bot === true;
  const inboundFromBot = msg.from?.is_bot === true && msg.sender_chat == null;
  // Peer-bot visibility is the intentional exception to Telegram's human-turn
  // reply default: unset targets every peer fragment; explicit "off" still wins.
  const effectiveReplyToMode = inboundFromBot
    ? (opts.replyToMode ?? telegramCfg.replyToMode ?? "all")
    : replyToMode;
  const replyQuoteByMessageId: TelegramNativeQuoteCandidateByMessageId = {};
  if (effectiveReplyToMode !== "off") {
    if (replyQuoteText && replyQuoteMessageId != null) {
      addTelegramNativeQuoteCandidate(replyQuoteByMessageId, replyQuoteMessageId, {
        text: replyQuoteText,
        ...(typeof ctxPayload.ReplyToQuotePosition === "number"
          ? { position: ctxPayload.ReplyToQuotePosition }
          : {}),
        ...(Array.isArray(ctxPayload.ReplyToQuoteEntities)
          ? { entities: ctxPayload.ReplyToQuoteEntities }
          : {}),
      });
    }

    addTelegramNativeQuoteCandidate(
      replyQuoteByMessageId,
      ctxPayload.MessageSid ?? msg.message_id,
      buildTelegramNativeQuoteCandidate(getTelegramTextParts(msg)),
    );

    if (!ctxPayload.ReplyToIsExternal && typeof ctxPayload.ReplyToQuoteSourceText === "string") {
      addTelegramNativeQuoteCandidate(
        replyQuoteByMessageId,
        ctxPayload.ReplyToId,
        buildTelegramNativeQuoteCandidate({
          text: ctxPayload.ReplyToQuoteSourceText,
          entities: Array.isArray(ctxPayload.ReplyToQuoteSourceEntities)
            ? ctxPayload.ReplyToQuoteSourceEntities
            : undefined,
        }),
      );
    }
  }
  const hasTelegramQuoteReply = effectiveReplyToMode !== "off" && replyQuoteText != null;
  const canStreamAnswerDraft =
    streamDeliveryEnabled &&
    !inboundFromBot &&
    !hasTelegramQuoteReply &&
    !accountBlockStreamingEnabled &&
    !forceBlockStreamingForReasoning;
  const streamReasoningInProgressDraft =
    streamReasoningDraft && streamMode === "progress" && canStreamAnswerDraft;
  const canStreamReasoningDraft =
    !isRoomEvent && !inboundFromBot && streamReasoningDraft && !streamReasoningInProgressDraft;
  const draftReplyToMessageId =
    effectiveReplyToMode !== "off" && typeof msg.message_id === "number"
      ? replyQuoteTargetsBotMessage
        ? msg.message_id
        : (replyQuoteMessageId ?? msg.message_id)
      : undefined;
  const draftMinInitialChars = streamMode === "progress" ? 0 : DRAFT_MIN_INITIAL_CHARS;
  const progressSeed = `${route.accountId}:${chatId}:${threadSpec.id ?? ""}`;
  // Roots alone are not enough: a relative attachment path (e.g. from the
  // message tool) must resolve against the agent workspace before the
  // allowed-directory check runs, or it falls through to the gateway cwd and
  // is rejected even though the workspace is an allowed root.
  const mediaAccess = resolveAgentScopedOutboundMediaAccess({
    cfg,
    agentId: route.agentId,
    sessionKey: route.sessionKey,
    accountId: route.accountId,
  });
  const streamToolProgressEnabled = resolveChannelStreamingPreviewToolProgress(telegramCfg);

  const {
    lanes,
    answerLane,
    reasoningLane,
    durableReasoningPayloadsEnabled,
    reasoningStepState,
    resetAnswerToolProgressDraft,
    prepareAnswerLaneForToolProgress,
    enqueueDraftLaneEvent,
    splitTextIntoLaneSegments,
    resetDraftLaneState,
    repositionDraftLaneForNewMessage,
    rotateLaneForNewMessage,
    rotateAnswerLaneForNewMessage,
    rotateAnswerLaneAfterToolProgress,
    rotateAnswerLaneAfterQueuedBlocksSettle,
    prepareAnswerLaneForText,
    flushDraftLane,
    ingestDraftLaneSegments,
  } = createTelegramDraftLaneManager(state, {
    bot,
    chatId,
    threadSpec,
    telegramCfg,
    telegramDeps,
    streamMode,
    canStreamAnswerDraft,
    canStreamReasoningDraft,
    draftMaxChars,
    draftReplyToMessageId,
    draftMinInitialChars,
    renderStreamText,
    resolvedReasoningLevel,
    isDispatchSuperseded,
  });

  const {
    prepareQueuedAnswerBlock,
    takeQueuedAnswerBlockRotation,
    dropQueuedAnswerBlockRotation,
    queuedAnswerBlockRotationMatchesDelivery,
  } = createTelegramAnswerBlockQueue(state, { answerLane, splitTextIntoLaneSegments });

  const resolvedBlockStreamingEnabled = resolveChannelStreamingBlockEnabled(telegramCfg);
  const disableBlockStreaming = inboundFromBot
    ? true
    : !streamDeliveryEnabled
      ? true
      : forceBlockStreamingForReasoning
        ? false
        : typeof resolvedBlockStreamingEnabled === "boolean"
          ? !resolvedBlockStreamingEnabled
          : canStreamAnswerDraft
            ? true
            : undefined;

  const chunkMode = resolveChunkMode(cfg, "telegram", route.accountId);

  // Begins (or resumes the non-interrupting lane for) the reply fence: must
  // run after turn-lifecycle construction (it owns the fence key/lane key)
  // and before any delivery, since sendPayload/isDispatchSuperseded read the
  // generation this sets.
  beginReplyFenceForDispatch();

  const implicitQuoteReplyTargetId =
    !replyQuoteTargetsBotMessage && replyQuoteMessageId != null
      ? String(replyQuoteMessageId)
      : undefined;
  const currentMessageIdForQuoteReply =
    implicitQuoteReplyTargetId && ctxPayload.MessageSid ? ctxPayload.MessageSid : undefined;
  const replyQuotePosition =
    typeof ctxPayload.ReplyToQuotePosition === "number"
      ? ctxPayload.ReplyToQuotePosition
      : undefined;
  const replyQuoteEntities = Array.isArray(ctxPayload.ReplyToQuoteEntities)
    ? ctxPayload.ReplyToQuoteEntities
    : undefined;
  const silentErrorReplies = telegramCfg.silentErrorReplies === true;

  const {
    deliveryState,
    beginDeliveryCorrelation,
    endTelegramInboundEventDeliveryCorrelation,
    deliveryBaseOptions,
    applyPeerImplicitReply,
    commitPeerImplicitReply,
    applyTextToPayload,
    normalizeDeliveryPayload,
    sendPayload,
    emitPreviewFinalizedHook,
    finalizeSkippedDuplicateAnswerBlockDraft,
    deliverLaneText,
    resolveTranscriptBackedFinalText,
  } = createTelegramDeliverySenders(state, {
    cfg,
    route,
    ctxPayload,
    chatId,
    isGroup,
    historyKey,
    threadSpec,
    msg,
    opts,
    runtime,
    bot,
    mediaAccess,
    telegramCfg,
    effectiveReplyToMode,
    textLimit,
    tableMode,
    chunkMode,
    inboundFromBot,
    replyQuoteMessageId,
    replyQuoteText,
    replyQuotePosition,
    replyQuoteEntities,
    replyQuoteByMessageId,
    sendRecordVoice,
    implicitQuoteReplyTargetId,
    currentMessageIdForQuoteReply,
    durableReasoningPayloadsEnabled,
    silentErrorReplies,
    telegramDeps,
    lanes,
    answerLane,
    flushDraftLane,
    isDispatchSuperseded,
    loadFreshSessionEntry,
    dispatchStartedAt,
  });

  const isDmTopic = !isGroup && threadSpec.scope === "dm" && threadSpec.id != null;

  const {
    progressDraft,
    progressSummary,
    canPushStreamToolProgress,
    pushStreamToolProgress,
    pushStreamReasoningProgress,
    pushStreamThinkingTokenProgress,
    markProgressFinalStarted,
    markProgressFinalDelivered,
    deliverProgressCollapseSummary,
    deliverProgressModeFinalAnswer,
  } = createTelegramProgressTracking(state, {
    answerLane,
    telegramCfg,
    streamMode,
    progressSeed,
    streamReasoningInProgressDraft,
    renderStreamText,
    resetAnswerToolProgressDraft,
    resetDraftLaneState,
    rotateAnswerLaneAfterToolProgress,
    prepareAnswerLaneForToolProgress,
    sendPayload,
    applyTextToPayload,
  });

  const { deliverFinalAnswerText, flushBufferedFinalAnswer } = createTelegramFinalAnswerDelivery(
    state,
    {
      streamMode,
      prepareAnswerLaneForText,
      rotateAnswerLaneAfterToolProgress,
      rotateAnswerLaneAfterQueuedBlocksSettle,
      deliverLaneText,
      markProgressFinalDelivered,
      deliverProgressModeFinalAnswer,
      resolveTranscriptBackedFinalText,
      reasoningStepState,
      resolvePayloadTelegramInlineButtons,
    },
  );

  const { runTelegramReplyTurn } = createTelegramReplyDispatcher(state, {
    cfg,
    route,
    ctxPayload,
    msg,
    chatId,
    threadSpec,
    groupConfig,
    topicConfig,
    skillFilter,
    sendTyping,
    statusReactionController,
    isRoomEvent,
    isDmTopic,
    dispatchContext,
    loadFreshSessionEntry,
    telegramDeps,
    telegramCfg,
    runtime,
    inboundFromBot,
    disableBlockStreaming,
    streamMode,
    streamDeliveryEnabled,
    streamToolProgressEnabled,
    streamReasoningInProgressDraft,
    durableReasoningPayloadsEnabled,
    effectiveReplyToMode,
    isDispatchSuperseded,
    turnAdoptionLifecycle,
    replyAbortSignal,
    answerLane,
    reasoningLane,
    splitTextIntoLaneSegments,
    enqueueDraftLaneEvent,
    ingestDraftLaneSegments,
    prepareAnswerLaneForText,
    rotateAnswerLaneAfterToolProgress,
    rotateLaneForNewMessage,
    rotateAnswerLaneForNewMessage,
    repositionDraftLaneForNewMessage,
    prepareAnswerLaneForToolProgress,
    resetAnswerToolProgressDraft,
    reasoningStepState,
    prepareQueuedAnswerBlock,
    takeQueuedAnswerBlockRotation,
    dropQueuedAnswerBlockRotation,
    queuedAnswerBlockRotationMatchesDelivery,
    sendPayload,
    applyPeerImplicitReply,
    applyTextToPayload,
    normalizeDeliveryPayload,
    deliverLaneText,
    emitPreviewFinalizedHook,
    deliverFinalAnswerText,
    flushBufferedFinalAnswer,
    finalizeSkippedDuplicateAnswerBlockDraft,
    deliveryState,
    beginDeliveryCorrelation,
    commitPeerImplicitReply,
    markProgressFinalStarted,
    markProgressFinalDelivered,
    deliverProgressCollapseSummary,
    canPushStreamToolProgress,
    pushStreamToolProgress,
    pushStreamReasoningProgress,
    pushStreamThinkingTokenProgress,
    progressDraft,
    progressSummary,
  });

  const removeAckReactionForTurn = () => {
    removeAckReactionAfterReply({
      removeAfterReply: removeAckAfterReply,
      ackReactionPromise,
      ackReactionValue: ackReactionPromise ? "ack" : null,
      remove: () =>
        (reactionApi?.(chatId, msg.message_id ?? 0, []) ?? Promise.resolve()).then(() => {}),
      onError: (err) => {
        if (!msg.message_id) {
          return;
        }
        logAckFailure({
          log: logVerbose,
          channel: "telegram",
          target: `${chatId}/${msg.message_id}`,
          error: err,
        });
      },
    });
  };

  let dispatchWasSuperseded: boolean;
  try {
    await cacheTelegramStickerDescription({ cfg, agentId: route.agentId, ctxPayload });
    await runTelegramReplyTurn();
  } finally {
    dispatchWasSuperseded = isDispatchSuperseded();
    releaseReplyFence();
    endTelegramInboundEventDeliveryCorrelation();
  }
  if (dispatchWasSuperseded) {
    if (statusReactionController) {
      void finalizeTelegramStatusReaction({ outcome: "done", hasFinalResponse: true }).catch(
        (err: unknown) => {
          logVerbose(`telegram: status reaction finalize failed: ${String(err)}`);
        },
      );
    } else {
      removeAckReactionForTurn();
    }
    return { kind: "completed" };
  }
  let sentFallback = false;
  const deliverySummary = deliveryState.snapshot();
  const shouldSendFailureFallback =
    !isRoomEvent &&
    !suppressFailureFallback &&
    (state.dispatchError
      ? !state.terminalReplyVisible
      : !deliverySummary.delivered &&
        (deliverySummary.skippedNonSilent > 0 || deliverySummary.failedNonSilent > 0));
  if (shouldSendFailureFallback) {
    const fallbackText = state.dispatchError
      ? "Something went wrong while processing your request. Please try again."
      : EMPTY_RESPONSE_FALLBACK;
    const fallbackPayload = applyPeerImplicitReply({ text: fallbackText });
    const result = await (telegramDeps.deliverReplies ?? deliverReplies)({
      replies: [fallbackPayload],
      ...deliveryBaseOptions,
      silent:
        silentErrorReplies && (state.dispatchError != null || state.hadErrorReplyFailureOrSkip),
      mediaLoader: telegramDeps.loadWebMedia,
    });
    if (result.delivered) {
      commitPeerImplicitReply(fallbackPayload);
    }
    sentFallback = result.delivered;
  }

  if (
    !sentFallback &&
    !state.dispatchError &&
    !deliverySummary.delivered &&
    !state.suppressSilentReplyFallback &&
    !state.queuedFinal &&
    isGroup
  ) {
    const policySessionKey =
      ctxPayload.CommandSource === "native"
        ? (ctxPayload.CommandTargetSessionKey ?? ctxPayload.SessionKey)
        : ctxPayload.SessionKey;
    const silentReplyFallback = projectOutboundPayloadPlanForDelivery(
      createOutboundPayloadPlan([{ text: "NO_REPLY" }], {
        cfg,
        sessionKey: policySessionKey,
        surface: "telegram",
      }),
    );
    if (silentReplyFallback.length > 0) {
      const result = await (telegramDeps.deliverReplies ?? deliverReplies)({
        replies: silentReplyFallback,
        ...deliveryBaseOptions,
        silent: false,
        mediaLoader: telegramDeps.loadWebMedia,
      });
      sentFallback = result.delivered;
    }
    silentReplyDispatchLogger.debug("telegram turn ended without visible final response", {
      hasSessionKey: Boolean(policySessionKey),
      hasChatId: chatId != null,
      queuedFinal: state.queuedFinal,
      sentFallback,
    });
  }

  const hasFinalResponse =
    state.finalAnswerDelivered ||
    sentFallback ||
    state.suppressSilentReplyFallback ||
    state.queuedFinal;
  const hasVisibleResponse =
    deliverySummary.delivered ||
    sentFallback ||
    state.suppressSilentReplyFallback ||
    state.queuedFinal;
  const deliveryFailureWithoutFinalResponse =
    !state.finalAnswerDelivered &&
    (deliverySummary.skippedNonSilent > 0 || deliverySummary.failedNonSilent > 0);
  const retryableDispatchFailure =
    state.dispatchError ??
    (deliveryFailureWithoutFinalResponse
      ? new Error(
          `Telegram reply delivery failed without a final response (failed=${deliverySummary.failedNonSilent}, skipped=${deliverySummary.skippedNonSilent})`,
        )
      : null);

  if (statusReactionController && !hasVisibleResponse) {
    void finalizeTelegramStatusReaction({ outcome: "error", hasFinalResponse: false }).catch(
      (err: unknown) => {
        logVerbose(`telegram: status reaction error finalize failed: ${String(err)}`);
      },
    );
  }

  const shouldReturnRetryableDispatchFailure =
    retryDispatchErrors &&
    ((state.dispatchError != null && !hasFinalResponse) ||
      (state.dispatchError == null && deliveryFailureWithoutFinalResponse && !hasVisibleResponse));

  if (retryableDispatchFailure && shouldReturnRetryableDispatchFailure) {
    return { kind: "failed-retryable", error: retryableDispatchFailure };
  }

  if (!hasVisibleResponse) {
    return { kind: "completed" };
  }

  // Fire-and-forget: auto-rename DM topic on first message.
  if (isDmTopic && state.isFirstTurnInSession) {
    scheduleTelegramDmTopicAutoRename({
      cfg,
      bot,
      route,
      chatId,
      threadSpec,
      ctxPayload,
      isGroup,
      groupConfig,
      telegramCfg,
    });
  }

  if (statusReactionController) {
    const statusReactionOutcome =
      !state.finalAnswerDelivered && (state.dispatchError != null || sentFallback)
        ? "error"
        : "done";
    void finalizeTelegramStatusReaction({
      outcome: statusReactionOutcome,
      hasFinalResponse: true,
    }).catch((err: unknown) => {
      logVerbose(`telegram: status reaction finalize failed: ${String(err)}`);
    });
  } else {
    removeAckReactionForTurn();
  }
  return { kind: "completed" };
};
