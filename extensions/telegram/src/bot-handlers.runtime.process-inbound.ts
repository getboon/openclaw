// Telegram plugin module implements processInboundMessage: the entry point
// that every authorized inbound Telegram message (fresh, peer-bot, channel
// post) funnels through to join a buffered text-fragment/media-group entry or
// enqueue into the inbound debouncer. Kept as one module because the text
// fragment, media group, and debounce admission branches share the same
// per-message abort-control and peer-bot-admission bookkeeping above them.
import type { Bot } from "grammy";
import type { Message } from "grammy/types";
import { isAbortRequestText } from "openclaw/plugin-sdk/command-primitives-runtime";
import type {
  DmPolicy,
  OpenClawConfig,
  TelegramGroupConfig,
  TelegramTopicConfig,
} from "openclaw/plugin-sdk/config-contracts";
import type { KeyedAsyncQueue } from "openclaw/plugin-sdk/keyed-async-queue";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import type { RuntimeEnv } from "openclaw/plugin-sdk/runtime-env";
import type { TelegramMediaRuntimeOptions } from "./accounts.js";
import { withTelegramApiErrorLogging } from "./api-logging.js";
import type { NormalizedAllowFrom } from "./bot-access.js";
import {
  buildTelegramInboundDebounceConversationKey,
  buildTelegramInboundDebounceKey,
} from "./bot-handlers.debounce-key.js";
import {
  isDurablyRetryableInboundMediaError,
  isMediaSizeLimitError,
  TelegramBotApiFileTooLargeError,
} from "./bot-handlers.media.js";
import type { createTelegramDispatchPolicy } from "./bot-handlers.runtime.dispatch-policy.js";
import type { createTelegramInboundDebouncer } from "./bot-handlers.runtime.inbound-debouncer.js";
import type { createTelegramMediaTextBuffers } from "./bot-handlers.runtime.media-text-buffers.js";
import type { createTelegramSessionAdmission } from "./bot-handlers.runtime.session-admission.js";
import type { createTelegramTextFragmentAdmission } from "./bot-handlers.runtime.text-fragment-admission.js";
import type {
  BufferedMediaGroupEntry,
  TelegramDebounceEntry,
  TextFragmentEntry,
} from "./bot-handlers.runtime.types.js";
import type { TelegramAmbientTranscriptWatermark } from "./bot-message-context.types.js";
import {
  isTelegramSpooledReplayUpdate,
  recordTelegramMessageProcessingResult,
  type TelegramSpooledReplayDeferredParticipant,
} from "./bot-processing-outcome.js";
import { resolveMedia } from "./bot/delivery.resolve-media.js";
import { getTelegramTextParts } from "./bot/helpers.js";
import type { TelegramContext } from "./bot/types.js";
import type { TelegramDeferredAdmissionCallback } from "./deferred-admission.js";
import { resolveTelegramCommandIngressAuthorization } from "./ingress.js";
import type { TelegramMessageDispatchReplayClaim } from "./message-dispatch-dedupe.js";
import type { createTelegramPeerBotAdmissionCoordinator } from "./peer-bot-admission.js";
import { shouldSuppressTelegramPeerBotTurn } from "./peer-bot-loop.js";
import { resolveTelegramStandardFragmentFrame } from "./standard-text.js";
import type { TelegramThreadSpec } from "./thread-spec.js";

export function createTelegramInboundMessageProcessor(deps: {
  cfg: OpenClawConfig;
  accountId: string;
  runtime: RuntimeEnv;
  logger: { warn: (obj: unknown, msg: string) => void };
  bot: Bot;
  mediaMaxBytes: number;
  mediaRuntimeWithAbort: TelegramMediaRuntimeOptions & { abortSignal?: AbortSignal };
  peerBotAdmission: ReturnType<typeof createTelegramPeerBotAdmissionCoordinator>;
  mediaGroupBuffer: Map<string, BufferedMediaGroupEntry>;
  mediaGroupProcessingQueue: KeyedAsyncQueue;
  mediaGroupTimeoutMs: number;
  textFragmentBuffer: Map<string, TextFragmentEntry>;
  buildTextFragmentBufferKey: ReturnType<
    typeof createTelegramDispatchPolicy
  >["buildTextFragmentBufferKey"];
  listFramedTextFragmentEntries: ReturnType<
    typeof createTelegramDispatchPolicy
  >["listFramedTextFragmentEntries"];
  queueBufferedProcessing: ReturnType<
    typeof createTelegramDispatchPolicy
  >["queueBufferedProcessing"];
  mergeDispatchDedupeKeys: ReturnType<
    typeof createTelegramDispatchPolicy
  >["mergeDispatchDedupeKeys"];
  releaseDispatchDedupeKeys: ReturnType<
    typeof createTelegramDispatchPolicy
  >["releaseDispatchDedupeKeys"];
  promptContextBoundaryOptions: ReturnType<
    typeof createTelegramDispatchPolicy
  >["promptContextBoundaryOptions"];
  latestPromptContextMinTimestampMs: ReturnType<
    typeof createTelegramDispatchPolicy
  >["latestPromptContextMinTimestampMs"];
  latestPromptContextAmbientWatermark: ReturnType<
    typeof createTelegramDispatchPolicy
  >["latestPromptContextAmbientWatermark"];
  createSpooledReplayParticipantForBufferedWork: ReturnType<
    typeof createTelegramDispatchPolicy
  >["createSpooledReplayParticipantForBufferedWork"];
  resolveTelegramDebounceLane: ReturnType<
    typeof createTelegramDispatchPolicy
  >["resolveTelegramDebounceLane"];
  resolveTelegramDebounceEntryMs: ReturnType<
    typeof createTelegramDispatchPolicy
  >["resolveTelegramDebounceEntryMs"];
  shouldDebounceTelegramEntry: ReturnType<
    typeof createTelegramDispatchPolicy
  >["shouldDebounceTelegramEntry"];
  resolveMediaDownloadMentionAdmission: ReturnType<
    typeof createTelegramSessionAdmission
  >["resolveMediaDownloadMentionAdmission"];
  processMediaGroup: ReturnType<typeof createTelegramMediaTextBuffers>["processMediaGroup"];
  detachMediaGroupEntry: ReturnType<typeof createTelegramMediaTextBuffers>["detachMediaGroupEntry"];
  dropMediaGroupEntry: ReturnType<typeof createTelegramMediaTextBuffers>["dropMediaGroupEntry"];
  dropTextFragmentEntry: ReturnType<typeof createTelegramMediaTextBuffers>["dropTextFragmentEntry"];
  admitTelegramTextFragment: ReturnType<
    typeof createTelegramTextFragmentAdmission
  >["admitTelegramTextFragment"];
  inboundDebouncer: ReturnType<typeof createTelegramInboundDebouncer>["inboundDebouncer"];
}) {
  const {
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
  } = deps;

  const processInboundMessage = async (params: {
    ctx: TelegramContext;
    msg: Message;
    chatId: number;
    isGroup: boolean;
    isForum: boolean;
    resolvedThreadId?: number;
    dmThreadId?: number;
    dmPolicy: DmPolicy;
    storeAllowFrom: string[];
    senderId: string;
    effectiveGroupAllow: NormalizedAllowFrom;
    effectiveDmAllow: NormalizedAllowFrom;
    groupConfig?: TelegramGroupConfig;
    topicConfig?: TelegramTopicConfig;
    sendOversizeWarning: boolean;
    oversizeLogMessage: string;
    afterAdmissionShouldDrop?: TelegramDeferredAdmissionCallback;
    onAdmissionCallbackChanged?: (callback: TelegramDeferredAdmissionCallback) => void;
    peerBotAdmissionKey?: string;
    mentionAdmissionAccepted?: boolean;
    promptContextMinTimestampMs?: number;
    promptContextAmbientWatermark?: TelegramAmbientTranscriptWatermark;
    dispatchDedupeKeys: TelegramMessageDispatchReplayClaim[];
    spooledReplayParticipant?: TelegramSpooledReplayDeferredParticipant;
  }) => {
    const {
      ctx,
      msg,
      chatId,
      isGroup,
      isForum,
      resolvedThreadId,
      dmThreadId,
      dmPolicy,
      storeAllowFrom,
      senderId,
      effectiveGroupAllow,
      effectiveDmAllow,
      groupConfig,
      topicConfig,
      sendOversizeWarning,
      oversizeLogMessage,
      afterAdmissionShouldDrop,
      onAdmissionCallbackChanged,
      peerBotAdmissionKey,
      mentionAdmissionAccepted,
      promptContextMinTimestampMs,
      promptContextAmbientWatermark,
      dispatchDedupeKeys,
      spooledReplayParticipant,
    } = params;
    let effectiveAfterAdmissionShouldDrop = afterAdmissionShouldDrop;

    const messageText = getTelegramTextParts(msg).text;
    const botUsername = ctx.me?.username;
    const isAbortControlMessage = isAbortRequestText(messageText, { botUsername });
    let abortControlAuthorized: Promise<boolean> | undefined;
    const isAuthorizedAbortControlMessage = () => {
      if (!isAbortControlMessage || !senderId) {
        return Promise.resolve(false);
      }
      abortControlAuthorized ??= resolveTelegramCommandIngressAuthorization({
        accountId,
        cfg,
        dmPolicy,
        isGroup,
        chatId,
        resolvedThreadId,
        senderId,
        effectiveDmAllow,
        effectiveGroupAllow,
        ownerAccess: { ownerList: [], senderIsOwner: false },
        eventKind: "message",
        allowTextCommands: true,
        hasControlCommand: true,
        modeWhenAccessGroupsOff: "allow",
        includeDmAllowForGroupCommands: false,
      }).then((gate) => gate.authorized);
      return abortControlAuthorized;
    };

    // Text fragment handling - Telegram splits long pastes into multiple inbound messages (~4096 chars).
    // We buffer “near-limit” messages and append immediately-following parts.
    const text = typeof msg.text === "string" ? msg.text : undefined;
    const isPeerBotMessage = msg.from?.is_bot === true && msg.sender_chat == null;
    const isCommandLike = (text ?? "").trim().startsWith("/");
    const nowMs = Date.now();
    const senderIdValue = msg.from?.id != null ? String(msg.from.id) : "unknown";
    // Use resolvedThreadId for forum groups, dmThreadId for DM topics.
    const threadId = resolvedThreadId ?? dmThreadId;
    const standardFragmentForKey =
      text && isPeerBotMessage ? resolveTelegramStandardFragmentFrame(text) : undefined;
    const key = buildTextFragmentBufferKey({
      chatId,
      threadId,
      senderId: senderIdValue,
      frameBatchId: standardFragmentForKey?.batchId,
    });
    if (text) {
      const admission = await admitTelegramTextFragment({
        ctx,
        msg,
        chatId,
        senderId,
        key,
        threadId,
        text,
        isPeerBotMessage,
        isCommandLike,
        isAbortControlMessage,
        nowMs,
        peerBotAdmissionKey,
        afterAdmissionShouldDrop: effectiveAfterAdmissionShouldDrop,
        onAdmissionCallbackChanged,
        promptContextMinTimestampMs,
        promptContextAmbientWatermark,
        dispatchDedupeKeys,
      });
      if (admission.outcome === "handled") {
        return;
      }
      effectiveAfterAdmissionShouldDrop = admission.afterAdmissionShouldDrop;
    }
    const authorizedAbortControl =
      text && isAbortControlMessage ? await isAuthorizedAbortControlMessage() : false;
    if (authorizedAbortControl && peerBotAdmissionKey) {
      // Stop cancels both buffered and already-flushing peer work before loop
      // protection can suppress the visible control turn.
      await peerBotAdmission.cancel(peerBotAdmissionKey);
    }
    if (text && authorizedAbortControl) {
      const baseKey = buildTextFragmentBufferKey({
        chatId,
        threadId,
        senderId: senderIdValue,
      });
      const bufferedTextEntry = textFragmentBuffer.get(baseKey);
      const bufferedEntries = [
        ...(bufferedTextEntry ? [bufferedTextEntry] : []),
        ...listFramedTextFragmentEntries(baseKey),
      ];
      for (const entry of bufferedEntries) {
        await dropTextFragmentEntry(entry);
      }
    }
    if (
      authorizedAbortControl &&
      peerBotAdmissionKey &&
      shouldSuppressTelegramPeerBotTurn({ ctx, cfg, accountId })
    ) {
      releaseDispatchDedupeKeys(dispatchDedupeKeys);
      return;
    }

    // Media group handling - buffer multi-image messages
    const mediaGroupId = msg.media_group_id;
    if (mediaGroupId) {
      const mediaThreadId = resolvedThreadId ?? dmThreadId;
      const mediaGroupKey = `media:${chatId}:${mediaThreadId ?? "main"}:${mediaGroupId}`;
      const mediaGroupEntry = mediaGroupBuffer.get(mediaGroupKey);
      if (mediaGroupEntry) {
        const continuationReplayParticipant = createSpooledReplayParticipantForBufferedWork(
          `media-group:${mediaGroupKey}:${msg.message_id}`,
        );
        if (continuationReplayParticipant) {
          mediaGroupEntry.spooledReplayParticipants.push(continuationReplayParticipant);
        }
        clearTimeout(mediaGroupEntry.timer);
        mediaGroupEntry.messages.push({ msg, ctx });
        if (effectiveAfterAdmissionShouldDrop) {
          mediaGroupEntry.afterAdmissionCallbacks.push({
            messageId: msg.message_id,
            callback: effectiveAfterAdmissionShouldDrop,
          });
        }
        mediaGroupEntry.promptContextMinTimestampMs = latestPromptContextMinTimestampMs(
          mediaGroupEntry.promptContextMinTimestampMs,
          promptContextMinTimestampMs,
        );
        mediaGroupEntry.promptContextAmbientWatermark = latestPromptContextAmbientWatermark(
          mediaGroupEntry.promptContextAmbientWatermark,
          promptContextAmbientWatermark,
        );
        mediaGroupEntry.dispatchDedupeKeys = mergeDispatchDedupeKeys(
          mediaGroupEntry.dispatchDedupeKeys,
          dispatchDedupeKeys,
        );
        mediaGroupEntry.timer = setTimeout(() => {
          detachMediaGroupEntry(mediaGroupKey, mediaGroupEntry);
          void queueBufferedProcessing(mediaGroupProcessingQueue, mediaGroupKey, async () => {
            await processMediaGroup(mediaGroupEntry);
          });
        }, mediaGroupTimeoutMs);
      } else {
        const initialReplayParticipant = createSpooledReplayParticipantForBufferedWork(
          `media-group:${mediaGroupKey}:${msg.message_id}`,
        );
        const entry: BufferedMediaGroupEntry = {
          messages: [{ msg, ctx }],
          afterAdmissionCallbacks: effectiveAfterAdmissionShouldDrop
            ? [{ messageId: msg.message_id, callback: effectiveAfterAdmissionShouldDrop }]
            : [],
          storeAllowFrom,
          isGroup,
          isForum,
          resolvedThreadId,
          dmThreadId,
          senderId,
          effectiveGroupAllow,
          effectiveDmAllow,
          groupConfig,
          topicConfig,
          dispatchDedupeKeys,
          spooledReplayParticipants: initialReplayParticipant ? [initialReplayParticipant] : [],
          ...promptContextBoundaryOptions(
            promptContextMinTimestampMs,
            promptContextAmbientWatermark,
          ),
          timer: setTimeout(() => {
            detachMediaGroupEntry(mediaGroupKey, entry);
            void queueBufferedProcessing(mediaGroupProcessingQueue, mediaGroupKey, async () => {
              await processMediaGroup(entry);
            });
          }, mediaGroupTimeoutMs),
        };
        mediaGroupBuffer.set(mediaGroupKey, entry);
        if (peerBotAdmissionKey) {
          entry.cancelPeerBotAdmission = peerBotAdmission.registerCancellation(
            peerBotAdmissionKey,
            async () => {
              entry.peerBotAdmissionCanceled = true;
              if (mediaGroupBuffer.get(mediaGroupKey) === entry) {
                await dropMediaGroupEntry(mediaGroupKey, entry);
                return;
              }
              await Promise.all(
                entry.afterAdmissionCallbacks.map(({ callback }) => callback(false, false)),
              );
            },
          );
        }
      }
      return;
    }

    if (
      mentionAdmissionAccepted !== true &&
      (await resolveMediaDownloadMentionAdmission({
        ctx,
        msg,
        chatId,
        isGroup,
        isForum,
        resolvedThreadId,
        dmThreadId,
        senderId,
        effectiveGroupAllow,
        effectiveDmAllow,
        groupConfig,
        topicConfig,
      })) === "skipped"
    ) {
      await effectiveAfterAdmissionShouldDrop?.(false);
      releaseDispatchDedupeKeys(dispatchDedupeKeys);
      return;
    }

    let media: Awaited<ReturnType<typeof resolveMedia>>;
    try {
      media = await resolveMedia({
        ctx,
        maxBytes: mediaMaxBytes,
        ...mediaRuntimeWithAbort,
      });
      if (mediaRuntimeWithAbort.abortSignal?.aborted) {
        const abortError =
          mediaRuntimeWithAbort.abortSignal.reason ??
          new Error("telegram media hydration owner aborted");
        recordTelegramMessageProcessingResult({ kind: "failed-retryable", error: abortError });
        if (!isTelegramSpooledReplayUpdate(ctx.update)) {
          await effectiveAfterAdmissionShouldDrop?.(false);
        }
        releaseDispatchDedupeKeys(dispatchDedupeKeys, abortError);
        return;
      }
    } catch (mediaErr) {
      if (isMediaSizeLimitError(mediaErr)) {
        if (effectiveAfterAdmissionShouldDrop) {
          await effectiveAfterAdmissionShouldDrop(false);
        } else if (sendOversizeWarning) {
          const limitMb =
            mediaErr instanceof TelegramBotApiFileTooLargeError
              ? Math.min(mediaErr.limitMb, Math.round(mediaMaxBytes / (1024 * 1024)))
              : Math.round(mediaMaxBytes / (1024 * 1024));
          await withTelegramApiErrorLogging({
            operation: "sendMessage",
            runtime,
            fn: () =>
              bot.api.sendMessage(chatId, `⚠️ File too large. Maximum size is ${limitMb}MB.`, {
                reply_parameters: {
                  message_id: msg.message_id,
                  allow_sending_without_reply: true,
                },
              }),
          }).catch(() => {});
        }
        logger.warn({ chatId, error: String(mediaErr) }, oversizeLogMessage);
        releaseDispatchDedupeKeys(dispatchDedupeKeys);
        return;
      }
      logger.warn({ chatId, error: String(mediaErr) }, "media fetch failed");
      const retryable = isDurablyRetryableInboundMediaError(mediaErr);
      if (retryable) {
        recordTelegramMessageProcessingResult({ kind: "failed-retryable", error: mediaErr });
      }
      if (!(retryable && isTelegramSpooledReplayUpdate(ctx.update))) {
        if (effectiveAfterAdmissionShouldDrop) {
          await effectiveAfterAdmissionShouldDrop(false);
        } else {
          await withTelegramApiErrorLogging({
            operation: "sendMessage",
            runtime,
            fn: () =>
              bot.api.sendMessage(chatId, "⚠️ Failed to download media. Please try again.", {
                reply_parameters: {
                  message_id: msg.message_id,
                  allow_sending_without_reply: true,
                },
              }),
          }).catch(() => {});
        }
      }
      releaseDispatchDedupeKeys(dispatchDedupeKeys, retryable ? mediaErr : undefined);
      return;
    }

    // Skip sticker-only messages where the sticker was skipped (animated/video)
    // These have no media and no text content to process.
    const hasText = Boolean(getTelegramTextParts(msg).text.trim());
    if (msg.sticker && !media && !hasText) {
      logVerbose("telegram: skipping sticker-only message (unsupported sticker type)");
      await effectiveAfterAdmissionShouldDrop?.(false);
      releaseDispatchDedupeKeys(dispatchDedupeKeys);
      return;
    }

    const allMedia = media
      ? [
          {
            kind: media.kind,
            path: media.path,
            contentType: media.contentType,
            stickerMetadata: media.stickerMetadata,
          },
        ]
      : [];
    const inboundThreadSpec: TelegramThreadSpec = isGroup
      ? resolvedThreadId === undefined
        ? { scope: "none" }
        : { id: resolvedThreadId, scope: "forum" }
      : dmThreadId === undefined
        ? { scope: "dm" }
        : { id: dmThreadId, scope: "dm" };
    const conversationKey = buildTelegramInboundDebounceConversationKey({
      chatId,
      threadSpec: inboundThreadSpec,
    });
    const debounceLane = resolveTelegramDebounceLane(msg);
    const debounceKey = senderId
      ? buildTelegramInboundDebounceKey({
          accountId,
          conversationKey,
          senderId,
          debounceLane,
        })
      : null;
    if (senderId && (await isAuthorizedAbortControlMessage())) {
      for (const lane of ["default", "forward"] as const) {
        inboundDebouncer.cancelKey(
          buildTelegramInboundDebounceKey({
            accountId,
            conversationKey,
            senderId,
            debounceLane: lane,
          }),
        );
      }
    }
    const debounceEntry: TelegramDebounceEntry = {
      ctx,
      msg,
      allMedia,
      storeAllowFrom,
      receivedAtMs: Date.now(),
      debounceKey: isAbortControlMessage ? null : debounceKey,
      debounceLane,
      botUsername,
      afterAdmissionShouldDrop: effectiveAfterAdmissionShouldDrop,
      threadId: resolvedThreadId ?? dmThreadId,
      ...promptContextBoundaryOptions(promptContextMinTimestampMs, promptContextAmbientWatermark),
      dispatchDedupeKeys,
      ...(spooledReplayParticipant ? { spooledReplayParticipant } : {}),
    };
    if (
      debounceEntry.debounceKey &&
      resolveTelegramDebounceEntryMs(debounceEntry) > 0 &&
      shouldDebounceTelegramEntry(debounceEntry)
    ) {
      debounceEntry.spooledReplayParticipant ??= createSpooledReplayParticipantForBufferedWork(
        `inbound-debounce:${debounceEntry.debounceKey}`,
      );
    }
    await inboundDebouncer.enqueue(debounceEntry);
  };

  return { processInboundMessage };
}

export type TelegramInboundMessageProcessor = ReturnType<
  typeof createTelegramInboundMessageProcessor
>;
