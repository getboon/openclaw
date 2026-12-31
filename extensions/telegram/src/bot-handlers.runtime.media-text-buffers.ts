// Telegram plugin module implements the media-group and text-fragment buffer
// lifecycle: flushing a completed buffered entry into processMessageWithReplyChain,
// and the cancel/drop paths that settle dedupe + spooled-replay state when a
// buffered entry never completes. Grouped together because both buffer kinds
// share the exact same settle/cleanup shape, only differing in how they
// combine their buffered messages into one synthetic dispatch.
import type { Bot } from "grammy";
import type { KeyedAsyncQueue } from "openclaw/plugin-sdk/keyed-async-queue";
import { danger, warn } from "openclaw/plugin-sdk/runtime-env";
import type { RuntimeEnv } from "openclaw/plugin-sdk/runtime-env";
import type { TelegramMediaRuntimeOptions } from "./accounts.js";
import { withTelegramApiErrorLogging } from "./api-logging.js";
import { isRecoverableMediaGroupError } from "./bot-handlers.media.js";
import type { createTelegramDispatchPolicy } from "./bot-handlers.runtime.dispatch-policy.js";
import type { createTelegramReplyChainPipeline } from "./bot-handlers.runtime.reply-chain.js";
import type { createTelegramSessionAdmission } from "./bot-handlers.runtime.session-admission.js";
import type { BufferedMediaGroupEntry, TextFragmentEntry } from "./bot-handlers.runtime.types.js";
import {
  buildSyntheticContext,
  buildSyntheticTextMessage,
  formatTelegramAmbientTranscriptBody,
} from "./bot-handlers.synthetic-message.js";
import type { TelegramMediaRef } from "./bot-message-context.js";
import { resolveMedia } from "./bot/delivery.resolve-media.js";
import { combineTelegramDeferredAdmissionCallbacks } from "./deferred-admission.js";
import { stripTelegramStandardFragmentMarker } from "./standard-text.js";

export function createTelegramMediaTextBuffers(deps: {
  mediaMaxBytes: number;
  mediaRuntimeWithAbort: TelegramMediaRuntimeOptions & { abortSignal?: AbortSignal };
  runtime: RuntimeEnv;
  bot: Bot;
  textFragmentProcessingQueue: KeyedAsyncQueue;
  resolveMediaDownloadMentionAdmission: ReturnType<
    typeof createTelegramSessionAdmission
  >["resolveMediaDownloadMentionAdmission"];
  completeCanceledBufferedEntry: ReturnType<
    typeof createTelegramSessionAdmission
  >["completeCanceledBufferedEntry"];
  releasePeerBotAdmissionCancellation: ReturnType<
    typeof createTelegramSessionAdmission
  >["releasePeerBotAdmissionCancellation"];
  releaseDispatchDedupeKeys: ReturnType<
    typeof createTelegramDispatchPolicy
  >["releaseDispatchDedupeKeys"];
  settleSpooledReplayParticipants: ReturnType<
    typeof createTelegramDispatchPolicy
  >["settleSpooledReplayParticipants"];
  settleDeferredAdmissions: ReturnType<
    typeof createTelegramDispatchPolicy
  >["settleDeferredAdmissions"];
  buildFailedProcessingResult: ReturnType<
    typeof createTelegramDispatchPolicy
  >["buildFailedProcessingResult"];
  promptContextBoundaryOptions: ReturnType<
    typeof createTelegramDispatchPolicy
  >["promptContextBoundaryOptions"];
  spooledReplayOptions: ReturnType<typeof createTelegramDispatchPolicy>["spooledReplayOptions"];
  queueBufferedProcessing: ReturnType<
    typeof createTelegramDispatchPolicy
  >["queueBufferedProcessing"];
  processMessageWithReplyChain: ReturnType<
    typeof createTelegramReplyChainPipeline
  >["processMessageWithReplyChain"];
  loadStoreAllowFrom: ReturnType<typeof createTelegramReplyChainPipeline>["loadStoreAllowFrom"];
  recordMessageForReplyChain: ReturnType<
    typeof createTelegramReplyChainPipeline
  >["recordMessageForReplyChain"];
  mediaGroupBuffer: Map<string, BufferedMediaGroupEntry>;
  textFragmentBuffer: Map<string, TextFragmentEntry>;
}) {
  const {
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
  } = deps;

  const processMediaGroup = async (entry: BufferedMediaGroupEntry) => {
    try {
      if (entry.peerBotAdmissionCanceled) {
        completeCanceledBufferedEntry(entry);
        return;
      }
      entry.messages.sort((a, b) => a.msg.message_id - b.msg.message_id);

      const captionMsg = entry.messages.find((m) => m.msg.caption || m.msg.text);
      const primaryEntry = captionMsg ?? entry.messages[0];
      if (!primaryEntry) {
        releaseDispatchDedupeKeys(entry.dispatchDedupeKeys);
        settleSpooledReplayParticipants(entry.spooledReplayParticipants, { kind: "skipped" });
        return;
      }

      const mentionAdmission = await resolveMediaDownloadMentionAdmission({
        ctx: primaryEntry.ctx,
        msg: primaryEntry.msg,
        chatId: primaryEntry.msg.chat.id,
        isGroup: entry.isGroup,
        isForum: entry.isForum,
        resolvedThreadId: entry.resolvedThreadId,
        dmThreadId: entry.dmThreadId,
        senderId: entry.senderId,
        effectiveGroupAllow: entry.effectiveGroupAllow,
        effectiveDmAllow: entry.effectiveDmAllow,
        groupConfig: entry.groupConfig,
        topicConfig: entry.topicConfig,
      });
      if (mentionAdmission === "skipped") {
        await Promise.all(entry.afterAdmissionCallbacks.map(({ callback }) => callback(false)));
        releaseDispatchDedupeKeys(entry.dispatchDedupeKeys);
        settleSpooledReplayParticipants(entry.spooledReplayParticipants, { kind: "skipped" });
        return;
      }

      const admissionOwnerCallback = entry.afterAdmissionCallbacks[0]?.callback;
      const deferredMessageIds = new Set(
        entry.afterAdmissionCallbacks.map(({ messageId }) => messageId),
      );
      const hasAlreadyAdmittedEntry = entry.messages.some(
        ({ msg }) => !deferredMessageIds.has(msg.message_id),
      );
      const combinedAdmission = combineTelegramDeferredAdmissionCallbacks(
        entry.afterAdmissionCallbacks.map(({ callback }) => callback),
        admissionOwnerCallback,
        !hasAlreadyAdmittedEntry,
      );
      let afterAdmissionShouldDrop = combinedAdmission
        ? async (admitted: boolean, cacheMessage?: boolean) => {
            if (entry.peerBotAdmissionCanceled) {
              await combinedAdmission(false, false);
              return true;
            }
            return await combinedAdmission(admitted, cacheMessage);
          }
        : undefined;
      if (
        mentionAdmission === "accepted" &&
        afterAdmissionShouldDrop &&
        (await afterAdmissionShouldDrop(true))
      ) {
        releaseDispatchDedupeKeys(entry.dispatchDedupeKeys);
        settleSpooledReplayParticipants(entry.spooledReplayParticipants, { kind: "skipped" });
        return;
      }
      if (mentionAdmission === "accepted") {
        // Accepted peer albums spend loop budget before any download; deferred
        // mention detection retains the callback until media is available.
        afterAdmissionShouldDrop = undefined;
      }

      const allMedia: TelegramMediaRef[] = [];
      const promptContextMessageSelection = new Map<string, "include" | "exclude">();
      let skippedCount = 0;
      for (const { ctx, msg } of entry.messages) {
        const sourceMessageId = String(msg.message_id);
        let media;
        try {
          media = await resolveMedia({
            ctx,
            maxBytes: mediaMaxBytes,
            ...mediaRuntimeWithAbort,
          });
        } catch (mediaErr) {
          if (!isRecoverableMediaGroupError(mediaErr)) {
            throw mediaErr;
          }
          runtime.log?.(
            warn(`media group: skipping photo that failed to fetch: ${String(mediaErr)}`),
          );
          promptContextMessageSelection.set(sourceMessageId, "exclude");
          skippedCount++;
          continue;
        }
        if (media) {
          allMedia.push({
            kind: media.kind,
            path: media.path,
            contentType: media.contentType,
            stickerMetadata: media.stickerMetadata,
            sourceMessageId,
          });
          promptContextMessageSelection.set(sourceMessageId, "include");
        } else {
          promptContextMessageSelection.set(sourceMessageId, "exclude");
          skippedCount++;
        }
      }

      if (entry.peerBotAdmissionCanceled) {
        completeCanceledBufferedEntry(entry);
        return;
      }

      if (skippedCount > 0 && entry.afterAdmissionCallbacks.length === 0) {
        const total = entry.messages.length;
        const wasOrWere = skippedCount === 1 ? "was" : "were";
        await withTelegramApiErrorLogging({
          operation: "sendMessage",
          runtime,
          fn: () =>
            bot.api.sendMessage(
              primaryEntry.msg.chat.id,
              `⚠️ Received ${allMedia.length} of ${total} images — ${skippedCount} could not be fetched and ${wasOrWere} skipped.`,
              {
                reply_parameters: {
                  message_id: primaryEntry.msg.message_id,
                  allow_sending_without_reply: true,
                },
              },
            ),
        }).catch(() => {});
      }

      const result = await processMessageWithReplyChain({
        ctx: primaryEntry.ctx,
        msg: primaryEntry.msg,
        allMedia,
        promptContextMessageSelection,
        storeAllowFrom: entry.storeAllowFrom,
        options: {
          afterAdmissionShouldDrop,
          ...(entry.resolvedThreadId !== undefined || entry.dmThreadId !== undefined
            ? { promptContextThreadId: entry.resolvedThreadId ?? entry.dmThreadId }
            : {}),
          ...promptContextBoundaryOptions(
            entry.promptContextMinTimestampMs,
            entry.promptContextAmbientWatermark,
          ),
          ...spooledReplayOptions(entry.spooledReplayParticipants),
        },
        dispatchDedupeKeys: entry.dispatchDedupeKeys,
        spooledReplayParticipants: entry.spooledReplayParticipants,
      });
      settleSpooledReplayParticipants(entry.spooledReplayParticipants, result);
    } catch (err) {
      await settleDeferredAdmissions({
        callbacks: entry.afterAdmissionCallbacks.map(({ callback }) => callback),
        admitted: false,
        cacheMessage: false,
        context: "media group",
      });
      releaseDispatchDedupeKeys(entry.dispatchDedupeKeys, err);
      settleSpooledReplayParticipants(
        entry.spooledReplayParticipants,
        buildFailedProcessingResult(err),
      );
      runtime.error?.(danger(`media group handler failed: ${String(err)}`));
    } finally {
      releasePeerBotAdmissionCancellation(entry);
    }
  };

  const detachMediaGroupEntry = (key: string, entry: BufferedMediaGroupEntry) => {
    clearTimeout(entry.timer);
    if (mediaGroupBuffer.get(key) === entry) {
      mediaGroupBuffer.delete(key);
    }
  };

  const dropMediaGroupEntry = async (key: string, entry: BufferedMediaGroupEntry) => {
    detachMediaGroupEntry(key, entry);
    await settleDeferredAdmissions({
      callbacks: entry.afterAdmissionCallbacks.map(({ callback }) => callback),
      admitted: false,
      cacheMessage: false,
      context: "media group cancellation",
    });
    completeCanceledBufferedEntry(entry);
    releasePeerBotAdmissionCancellation(entry);
  };

  const flushTextFragments = async (entry: TextFragmentEntry) => {
    try {
      if (entry.peerBotAdmissionCanceled) {
        completeCanceledBufferedEntry(entry);
        return;
      }
      entry.messages.sort((a, b) => a.msg.message_id - b.msg.message_id);

      const first = entry.messages[0];
      const last = entry.messages.at(-1);
      if (!first || !last) {
        await Promise.all(entry.afterAdmissionCallbacks.map(({ callback }) => callback(false)));
        releaseDispatchDedupeKeys(entry.dispatchDedupeKeys);
        settleSpooledReplayParticipants(entry.spooledReplayParticipants, { kind: "skipped" });
        return;
      }

      const combinedText = entry.messages
        .map((m) => {
          const text = m.msg.text ?? "";
          return stripTelegramStandardFragmentMarker(text);
        })
        .join("");
      if (!combinedText.trim()) {
        await Promise.all(entry.afterAdmissionCallbacks.map(({ callback }) => callback(false)));
        releaseDispatchDedupeKeys(entry.dispatchDedupeKeys);
        settleSpooledReplayParticipants(entry.spooledReplayParticipants, { kind: "skipped" });
        return;
      }

      const syntheticMessage = buildSyntheticTextMessage({
        base: { ...first.msg, message_id: last.msg.message_id },
        text: combinedText,
        date: last.msg.date ?? first.msg.date,
      });

      const storeAllowFrom = await loadStoreAllowFrom(first.msg);
      if (entry.peerBotAdmissionCanceled) {
        completeCanceledBufferedEntry(entry);
        return;
      }
      const baseCtx = first.ctx;

      const syntheticCtx = buildSyntheticContext(baseCtx, syntheticMessage);
      const deferredMessageIds = new Set(
        entry.afterAdmissionCallbacks.map(({ messageId }) => messageId),
      );
      const hasAlreadyAdmittedEntry = entry.messages.some(
        ({ msg }) => !deferredMessageIds.has(msg.message_id),
      );
      const combinedAdmission = combineTelegramDeferredAdmissionCallbacks(
        entry.afterAdmissionCallbacks.map(({ callback }) => callback),
        entry.afterAdmissionCallbacks[0]?.callback,
        !hasAlreadyAdmittedEntry,
      );
      let syntheticMessageRecorded = false;
      const normalizedCombinedAdmission = combinedAdmission
        ? async (admitted: boolean) => {
            if (entry.peerBotAdmissionCanceled) {
              await combinedAdmission(false, false);
              return true;
            }
            const shouldDrop = await combinedAdmission(admitted, false);
            if (!shouldDrop && !syntheticMessageRecorded) {
              await recordMessageForReplyChain(syntheticMessage, entry.threadId);
              syntheticMessageRecorded = true;
            }
            return shouldDrop;
          }
        : undefined;
      const result = await processMessageWithReplyChain({
        ctx: syntheticCtx,
        msg: syntheticMessage,
        allMedia: [],
        storeAllowFrom,
        options: {
          afterAdmissionShouldDrop: normalizedCombinedAdmission,
          messageIdOverride: String(last.msg.message_id),
          ambientTranscriptBody: formatTelegramAmbientTranscriptBody(
            entry.messages.map((message) => message.msg),
          ),
          receivedAtMs: first.receivedAtMs,
          ingressBuffer: "text-fragment",
          ...(entry.threadId !== undefined ? { promptContextThreadId: entry.threadId } : {}),
          ...promptContextBoundaryOptions(
            entry.promptContextMinTimestampMs,
            entry.promptContextAmbientWatermark,
          ),
          ...spooledReplayOptions(entry.spooledReplayParticipants),
        },
        dispatchDedupeKeys: entry.dispatchDedupeKeys,
        spooledReplayParticipants: entry.spooledReplayParticipants,
      });
      settleSpooledReplayParticipants(entry.spooledReplayParticipants, result);
    } catch (err) {
      await settleDeferredAdmissions({
        callbacks: entry.afterAdmissionCallbacks.map(({ callback }) => callback),
        admitted: false,
        cacheMessage: false,
        context: "text fragment",
      });
      releaseDispatchDedupeKeys(entry.dispatchDedupeKeys, err);
      settleSpooledReplayParticipants(
        entry.spooledReplayParticipants,
        buildFailedProcessingResult(err),
      );
      runtime.error?.(danger(`text fragment handler failed: ${String(err)}`));
    } finally {
      releasePeerBotAdmissionCancellation(entry);
    }
  };

  const queueTextFragmentFlush = async (entry: TextFragmentEntry) => {
    await queueBufferedProcessing(textFragmentProcessingQueue, entry.key, async () => {
      await flushTextFragments(entry);
    });
  };

  const dropTextFragmentEntry = async (entry: TextFragmentEntry) => {
    clearTimeout(entry.timer);
    textFragmentBuffer.delete(entry.key);
    await settleDeferredAdmissions({
      callbacks: entry.afterAdmissionCallbacks.map(({ callback }) => callback),
      admitted: false,
      cacheMessage: false,
      context: "text fragment cancellation",
    });
    completeCanceledBufferedEntry(entry);
    releasePeerBotAdmissionCancellation(entry);
  };

  const runTextFragmentFlush = async (entry: TextFragmentEntry) => {
    if (entry.frameBatchId !== undefined) {
      await dropTextFragmentEntry(entry);
      return;
    }
    textFragmentBuffer.delete(entry.key);
    await queueTextFragmentFlush(entry);
  };

  const scheduleTextFragmentFlush = (entry: TextFragmentEntry) => {
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      void runTextFragmentFlush(entry);
    }, entry.maxGapMs);
  };

  return {
    processMediaGroup,
    detachMediaGroupEntry,
    dropMediaGroupEntry,
    flushTextFragments,
    queueTextFragmentFlush,
    dropTextFragmentEntry,
    runTextFragmentFlush,
    scheduleTextFragmentFlush,
  };
}

export type TelegramMediaTextBuffers = ReturnType<typeof createTelegramMediaTextBuffers>;
