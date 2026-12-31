// Telegram plugin module implements bot handlers behavior: wiring the
// registerTelegramHandlers closure's shared state (media runtime options,
// media-group/text-fragment buffers, message cache, dispatch-dedupe guard)
// to the extracted bot-handlers.runtime.*.ts factories in dependency order,
// then registering every bot.on(...) handler through them.
import { resolveInboundDebounceMs } from "openclaw/plugin-sdk/channel-inbound-debounce";
import { KeyedAsyncQueue } from "openclaw/plugin-sdk/keyed-async-queue";
import { danger } from "openclaw/plugin-sdk/runtime-env";
import { resolveTelegramMediaRuntimeOptions } from "./accounts.js";
import {
  registerTelegramMessageReactionHandler,
  registerTelegramGroupMigrationHandler,
} from "./bot-handlers.runtime.auxiliary-handlers.js";
import { registerTelegramCallbackQueryHandler } from "./bot-handlers.runtime.callback-query.js";
import { createTelegramDispatchPolicy } from "./bot-handlers.runtime.dispatch-policy.js";
import { createTelegramEventAuthorization } from "./bot-handlers.runtime.event-auth.js";
import { createTelegramInboundDebouncer } from "./bot-handlers.runtime.inbound-debouncer.js";
import { createTelegramMediaTextBuffers } from "./bot-handlers.runtime.media-text-buffers.js";
import { createTelegramMessageLikeHandlers } from "./bot-handlers.runtime.message-like.js";
import { createTelegramInboundMessageProcessor } from "./bot-handlers.runtime.process-inbound.js";
import { createTelegramReplyChainPipeline } from "./bot-handlers.runtime.reply-chain.js";
import { createTelegramSessionAdmission } from "./bot-handlers.runtime.session-admission.js";
import { createTelegramTextFragmentAdmission } from "./bot-handlers.runtime.text-fragment-admission.js";
import type { BufferedMediaGroupEntry, TextFragmentEntry } from "./bot-handlers.runtime.types.js";
import type { RegisterTelegramHandlerParams } from "./bot-native-commands.js";
import { MEDIA_GROUP_TIMEOUT_MS } from "./bot-updates.js";
import { resolveTelegramMessageCacheScope } from "./message-cache-persistence.js";
import { createTelegramMessageCache } from "./message-cache.js";
import { createTelegramMessageDispatchReplayGuard } from "./message-dispatch-dedupe.js";
import { createTelegramPeerBotAdmissionCoordinator } from "./peer-bot-admission.js";
import { TELEGRAM_STANDARD_FRAGMENT_ADMISSION_FLOOR } from "./standard-text.js";

export const registerTelegramHandlers = ({
  cfg,
  accountId,
  ownerAgentId,
  bot,
  opts,
  telegramTransport,
  runtime,
  mediaMaxBytes,
  telegramCfg,
  allowFrom,
  groupAllowFrom,
  resolveGroupPolicy,
  resolveTelegramGroupConfig,
  shouldSkipUpdate,
  processMessage,
  logger,
  telegramDeps,
  peerBotAdmission = createTelegramPeerBotAdmissionCoordinator(),
  resolveGroupActivation,
  resolveGroupRequireMention,
}: RegisterTelegramHandlerParams) => {
  const mediaRuntimeOptions = resolveTelegramMediaRuntimeOptions({
    cfg,
    accountId,
    token: opts.token,
    transport: telegramTransport,
  });
  const mediaRuntimeWithAbort = {
    ...mediaRuntimeOptions,
    abortSignal: opts.fetchAbortSignal,
  };
  const DEFAULT_TEXT_FRAGMENT_MAX_GAP_MS = 1500;
  const DEFAULT_PEER_BOT_TEXT_FRAGMENT_MAX_GAP_MS = 120_000;
  const TELEGRAM_TEXT_FRAGMENT_START_THRESHOLD_CHARS = TELEGRAM_STANDARD_FRAGMENT_ADMISSION_FLOOR;
  const TELEGRAM_TEXT_FRAGMENT_MAX_GAP_MS =
    typeof opts.testTimings?.textFragmentGapMs === "number" &&
    Number.isFinite(opts.testTimings.textFragmentGapMs)
      ? Math.max(10, Math.floor(opts.testTimings.textFragmentGapMs))
      : DEFAULT_TEXT_FRAGMENT_MAX_GAP_MS;
  const peerBotTextFragmentGapMsForTest =
    opts.testTimings?.peerBotTextFragmentGapMs ?? opts.testTimings?.textFragmentGapMs;
  const TELEGRAM_PEER_BOT_TEXT_FRAGMENT_MAX_GAP_MS =
    typeof peerBotTextFragmentGapMsForTest === "number" &&
    Number.isFinite(peerBotTextFragmentGapMsForTest)
      ? Math.max(10, Math.floor(peerBotTextFragmentGapMsForTest))
      : DEFAULT_PEER_BOT_TEXT_FRAGMENT_MAX_GAP_MS;
  const TELEGRAM_TEXT_FRAGMENT_MAX_ID_GAP = 1;
  const TELEGRAM_TEXT_FRAGMENT_MAX_PARTS = 12;
  const TELEGRAM_TEXT_FRAGMENT_MAX_TOTAL_CHARS = 50_000;
  const mediaGroupTimeoutMs =
    typeof opts.testTimings?.mediaGroupFlushMs === "number" &&
    Number.isFinite(opts.testTimings.mediaGroupFlushMs)
      ? Math.max(10, Math.floor(opts.testTimings.mediaGroupFlushMs))
      : typeof telegramCfg.mediaGroupFlushMs === "number" &&
          Number.isFinite(telegramCfg.mediaGroupFlushMs)
        ? Math.max(10, Math.floor(telegramCfg.mediaGroupFlushMs))
        : MEDIA_GROUP_TIMEOUT_MS;

  const mediaGroupBuffer = new Map<string, BufferedMediaGroupEntry>();
  const mediaGroupProcessingQueue = new KeyedAsyncQueue();
  const messageCache = createTelegramMessageCache({
    scope: resolveTelegramMessageCacheScope(
      telegramDeps.resolveStorePath(cfg.session?.store, { agentId: ownerAgentId }),
    ),
  });
  const messageDispatchReplayGuard = createTelegramMessageDispatchReplayGuard({
    onDiskError: (error) => {
      runtime.error?.(danger(`[telegram] message dispatch dedupe store failed: ${String(error)}`));
    },
  });

  const textFragmentBuffer = new Map<string, TextFragmentEntry>();
  const textFragmentProcessingQueue = new KeyedAsyncQueue();

  const debounceMs = resolveInboundDebounceMs({ cfg, channel: "telegram" });

  const dispatchPolicy = createTelegramDispatchPolicy({
    messageDispatchReplayGuard,
    accountId,
    runtime,
    cfg,
    debounceMs,
    textFragmentBuffer,
  });
  const {
    buildTextFragmentBufferKey,
    listFramedTextFragmentEntries,
    queueBufferedProcessing,
    resolveTelegramDebounceEntryMs,
    shouldDebounceTelegramEntry,
    normalizePromptContextMinTimestampMs,
    promptContextBoundaryOptions,
    latestPromptContextMinTimestampMs,
    latestPromptContextAmbientWatermark,
    mergeDispatchDedupeKeys,
    releaseDispatchDedupeKeys,
    commitDispatchDedupeKeys,
    buildFailedProcessingResult,
    settleSpooledReplayParticipants,
    settleDeferredAdmissions,
    beginSpooledReplaySettlementHolds,
    createSpooledReplayParticipantForBufferedWork,
    spooledReplayOptions,
    claimMessageDispatchDedupe,
    resolveTelegramDebounceLane,
  } = dispatchPolicy;

  const sessionAdmission = createTelegramSessionAdmission({
    telegramDeps,
    accountId,
    resolveTelegramGroupConfig,
    resolveGroupActivation,
    resolveGroupRequireMention,
    logger,
    releaseDispatchDedupeKeys,
    settleSpooledReplayParticipants,
  });
  const {
    resolveTelegramSessionState,
    resolvePromptContextAmbientWatermark,
    resolveMediaDownloadMentionAdmission,
    releasePeerBotAdmissionCancellation,
    completeCanceledBufferedEntry,
  } = sessionAdmission;

  const replyChain = createTelegramReplyChainPipeline({
    cfg,
    accountId,
    telegramCfg,
    allowFrom,
    opts,
    resolveTelegramGroupConfig,
    resolveGroupPolicy,
    logger,
    bot,
    mediaMaxBytes,
    mediaRuntimeWithAbort,
    messageCache,
    telegramDeps,
    processMessage,
    resolveTelegramSessionState,
    commitDispatchDedupeKeys,
    releaseDispatchDedupeKeys,
    buildFailedProcessingResult,
    beginSpooledReplaySettlementHolds,
    settleSpooledReplayParticipants,
  });
  const {
    loadStoreAllowFrom,
    recordMessageForReplyChain,
    processMessageWithReplyChain,
    shouldSkipGroupMessage,
  } = replyChain;

  const mediaTextBuffers = createTelegramMediaTextBuffers({
    mediaMaxBytes,
    mediaRuntimeWithAbort,
    runtime,
    bot,
    textFragmentProcessingQueue,
    resolveMediaDownloadMentionAdmission,
    completeCanceledBufferedEntry,
    releasePeerBotAdmissionCancellation,
    releaseDispatchDedupeKeys,
    settleSpooledReplayParticipants,
    settleDeferredAdmissions,
    buildFailedProcessingResult,
    promptContextBoundaryOptions,
    spooledReplayOptions,
    queueBufferedProcessing,
    processMessageWithReplyChain,
    loadStoreAllowFrom,
    recordMessageForReplyChain,
    mediaGroupBuffer,
    textFragmentBuffer,
  });
  const {
    processMediaGroup,
    detachMediaGroupEntry,
    dropMediaGroupEntry,
    dropTextFragmentEntry,
    queueTextFragmentFlush,
    scheduleTextFragmentFlush,
  } = mediaTextBuffers;

  const { admitTelegramTextFragment } = createTelegramTextFragmentAdmission({
    textFragmentBuffer,
    accountId,
    cfg,
    runtime,
    peerBotAdmission,
    createSpooledReplayParticipantForBufferedWork,
    latestPromptContextMinTimestampMs,
    latestPromptContextAmbientWatermark,
    mergeDispatchDedupeKeys,
    releaseDispatchDedupeKeys,
    promptContextBoundaryOptions,
    dropTextFragmentEntry,
    queueTextFragmentFlush,
    scheduleTextFragmentFlush,
    TELEGRAM_TEXT_FRAGMENT_START_THRESHOLD_CHARS,
    TELEGRAM_TEXT_FRAGMENT_MAX_GAP_MS,
    TELEGRAM_PEER_BOT_TEXT_FRAGMENT_MAX_GAP_MS,
    TELEGRAM_TEXT_FRAGMENT_MAX_ID_GAP,
    TELEGRAM_TEXT_FRAGMENT_MAX_PARTS,
    TELEGRAM_TEXT_FRAGMENT_MAX_TOTAL_CHARS,
  });

  const { inboundDebouncer } = createTelegramInboundDebouncer({
    debounceMs,
    bot,
    runtime,
    resolveTelegramDebounceEntryMs,
    shouldDebounceTelegramEntry,
    settleSpooledReplayParticipants,
    buildFailedProcessingResult,
    mergeDispatchDedupeKeys,
    releaseDispatchDedupeKeys,
    promptContextBoundaryOptions,
    spooledReplayOptions,
    latestPromptContextMinTimestampMs,
    latestPromptContextAmbientWatermark,
    processMessageWithReplyChain,
  });

  const eventAuthorization = createTelegramEventAuthorization({
    bot,
    cfg,
    accountId,
    telegramCfg,
    allowFrom,
    groupAllowFrom,
    telegramDeps,
    resolveTelegramGroupConfig,
    shouldSkipGroupMessage,
    processMessageWithReplyChain,
    buildFailedProcessingResult,
  });
  const {
    getChat,
    isPermanentTelegramCallbackEditError,
    resolvePluginCallbackSubmitText,
    processPluginCallbackSubmitText,
    resolveTelegramEventAuthorizationContext,
    authorizeTelegramEventSender,
    isTelegramModelCallbackAuthorized,
  } = eventAuthorization;

  const { processInboundMessage } = createTelegramInboundMessageProcessor({
    cfg,
    accountId,
    runtime,
    logger,
    bot,
    mediaMaxBytes,
    mediaRuntimeWithAbort,
    peerBotAdmission,
    mediaGroupBuffer,
    mediaGroupProcessingQueue,
    mediaGroupTimeoutMs,
    textFragmentBuffer,
    buildTextFragmentBufferKey,
    listFramedTextFragmentEntries,
    queueBufferedProcessing,
    mergeDispatchDedupeKeys,
    releaseDispatchDedupeKeys,
    promptContextBoundaryOptions,
    latestPromptContextMinTimestampMs,
    latestPromptContextAmbientWatermark,
    createSpooledReplayParticipantForBufferedWork,
    resolveTelegramDebounceLane,
    resolveTelegramDebounceEntryMs,
    shouldDebounceTelegramEntry,
    resolveMediaDownloadMentionAdmission,
    processMediaGroup,
    detachMediaGroupEntry,
    dropMediaGroupEntry,
    dropTextFragmentEntry,
    admitTelegramTextFragment,
    inboundDebouncer,
  });

  registerTelegramMessageReactionHandler(bot, {
    shouldSkipUpdate,
    telegramCfg,
    telegramDeps,
    cfg,
    resolveTelegramEventAuthorizationContext,
    authorizeTelegramEventSender,
    accountId,
    runtime,
  });

  registerTelegramCallbackQueryHandler(bot, {
    shouldSkipUpdate,
    runtime,
    cfg,
    accountId,
    telegramDeps,
    getChat,
    resolveTelegramEventAuthorizationContext,
    authorizeTelegramEventSender,
    isTelegramModelCallbackAuthorized,
    isPermanentTelegramCallbackEditError,
    resolvePluginCallbackSubmitText,
    processPluginCallbackSubmitText,
    resolveTelegramSessionState,
    processMessageWithReplyChain,
  });

  registerTelegramGroupMigrationHandler(bot, {
    shouldSkipUpdate,
    runtime,
    cfg,
    accountId,
    telegramDeps,
  });

  const { registerTelegramMessageHandlers } = createTelegramMessageLikeHandlers({
    cfg,
    accountId,
    allowFrom,
    bot,
    logger,
    runtime,
    shouldSkipUpdate,
    telegramDeps,
    peerBotAdmission,
    mediaGroupBuffer,
    textFragmentBuffer,
    TELEGRAM_TEXT_FRAGMENT_START_THRESHOLD_CHARS,
    getChat,
    resolveTelegramEventAuthorizationContext,
    shouldSkipGroupMessage,
    recordMessageForReplyChain,
    resolveTelegramSessionState,
    resolveMediaDownloadMentionAdmission,
    normalizePromptContextMinTimestampMs,
    promptContextBoundaryOptions,
    claimMessageDispatchDedupe,
    releaseDispatchDedupeKeys,
    buildTextFragmentBufferKey,
    listFramedTextFragmentEntries,
    createSpooledReplayParticipantForBufferedWork,
    settleSpooledReplayParticipants,
    buildFailedProcessingResult,
    dropTextFragmentEntry,
    processInboundMessage,
    resolvePromptContextAmbientWatermark,
  });
  registerTelegramMessageHandlers();
};
