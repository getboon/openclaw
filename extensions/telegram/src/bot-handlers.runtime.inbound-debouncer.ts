// Telegram plugin module implements the inbound text debouncer: coalescing
// rapid-fire plain-text messages (and, on the forward lane, forwarded bursts)
// into one combined processMessageWithReplyChain dispatch. Kept as its own
// module because createInboundDebouncer's flush/error/cancel callbacks are one
// cohesive state machine around a single generic debouncer instance.
import type { Bot } from "grammy";
import { createInboundDebouncer } from "openclaw/plugin-sdk/channel-inbound-debounce";
import { danger, logVerbose } from "openclaw/plugin-sdk/runtime-env";
import type { RuntimeEnv } from "openclaw/plugin-sdk/runtime-env";
import type { createTelegramDispatchPolicy } from "./bot-handlers.runtime.dispatch-policy.js";
import type { createTelegramReplyChainPipeline } from "./bot-handlers.runtime.reply-chain.js";
import type { TelegramDebounceEntry } from "./bot-handlers.runtime.types.js";
import {
  buildSyntheticContext,
  buildSyntheticTextMessage,
  formatTelegramAmbientTranscriptBody,
} from "./bot-handlers.synthetic-message.js";
import type { TelegramSpooledReplayDeferredParticipant } from "./bot-processing-outcome.js";
import { getTelegramTextParts } from "./bot/helpers.js";
import { combineTelegramDeferredAdmissionCallbacks } from "./deferred-admission.js";
import type { TelegramDeferredAdmissionCallback } from "./deferred-admission.js";

export function createTelegramInboundDebouncer(deps: {
  debounceMs: number;
  bot: Bot;
  runtime: RuntimeEnv;
  resolveTelegramDebounceEntryMs: ReturnType<
    typeof createTelegramDispatchPolicy
  >["resolveTelegramDebounceEntryMs"];
  shouldDebounceTelegramEntry: ReturnType<
    typeof createTelegramDispatchPolicy
  >["shouldDebounceTelegramEntry"];
  settleSpooledReplayParticipants: ReturnType<
    typeof createTelegramDispatchPolicy
  >["settleSpooledReplayParticipants"];
  buildFailedProcessingResult: ReturnType<
    typeof createTelegramDispatchPolicy
  >["buildFailedProcessingResult"];
  mergeDispatchDedupeKeys: ReturnType<
    typeof createTelegramDispatchPolicy
  >["mergeDispatchDedupeKeys"];
  releaseDispatchDedupeKeys: ReturnType<
    typeof createTelegramDispatchPolicy
  >["releaseDispatchDedupeKeys"];
  promptContextBoundaryOptions: ReturnType<
    typeof createTelegramDispatchPolicy
  >["promptContextBoundaryOptions"];
  spooledReplayOptions: ReturnType<typeof createTelegramDispatchPolicy>["spooledReplayOptions"];
  latestPromptContextMinTimestampMs: ReturnType<
    typeof createTelegramDispatchPolicy
  >["latestPromptContextMinTimestampMs"];
  latestPromptContextAmbientWatermark: ReturnType<
    typeof createTelegramDispatchPolicy
  >["latestPromptContextAmbientWatermark"];
  processMessageWithReplyChain: ReturnType<
    typeof createTelegramReplyChainPipeline
  >["processMessageWithReplyChain"];
}) {
  const {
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
  } = deps;

  const inboundDebouncer = createInboundDebouncer<TelegramDebounceEntry>({
    debounceMs,
    serializeImmediate: true,
    resolveDebounceMs: resolveTelegramDebounceEntryMs,
    buildKey: (entry) => entry.debounceKey,
    shouldDebounce: shouldDebounceTelegramEntry,
    onFlush: (entries, createFlush) =>
      // No per-entry admission signal is wired here: Telegram's own deferred-
      // admission/spooled-replay settlement (below) already owns adoption
      // semantics, so the generic lifecycle resolves at completion like the
      // pre-contract `await`-to-completion behavior it replaces.
      createFlush({
        dispatch: async () => {
          const spooledReplayParticipants = entries
            .map((entry) => entry.spooledReplayParticipant)
            .filter(
              (participant): participant is TelegramSpooledReplayDeferredParticipant =>
                participant !== undefined,
            );
          const last = entries.at(-1);
          if (!last) {
            return;
          }
          try {
            if (entries.length === 1) {
              const result = await processMessageWithReplyChain({
                ctx: last.ctx,
                msg: last.msg,
                allMedia: last.allMedia,
                storeAllowFrom: last.storeAllowFrom,
                options: {
                  afterAdmissionShouldDrop: last.afterAdmissionShouldDrop,
                  receivedAtMs: last.receivedAtMs,
                  ingressBuffer: "inbound-debounce",
                  ...(last.threadId !== undefined ? { promptContextThreadId: last.threadId } : {}),
                  ...promptContextBoundaryOptions(
                    last.promptContextMinTimestampMs,
                    last.promptContextAmbientWatermark,
                  ),
                  ...spooledReplayOptions(spooledReplayParticipants),
                },
                dispatchDedupeKeys: last.dispatchDedupeKeys,
                spooledReplayParticipants,
              });
              settleSpooledReplayParticipants(spooledReplayParticipants, result);
              return;
            }
            const combinedText = entries
              .map((entry) => getTelegramTextParts(entry.msg).text)
              .filter(Boolean)
              .join("\n");
            const combinedMedia = entries.flatMap((entry) => entry.allMedia);
            if (!combinedText.trim() && combinedMedia.length === 0) {
              await Promise.all(
                entries.flatMap((entry) =>
                  entry.afterAdmissionShouldDrop ? [entry.afterAdmissionShouldDrop(false)] : [],
                ),
              );
              releaseDispatchDedupeKeys(
                mergeDispatchDedupeKeys(...entries.map((entry) => entry.dispatchDedupeKeys)),
              );
              settleSpooledReplayParticipants(spooledReplayParticipants, { kind: "skipped" });
              return;
            }
            const first = entries[0];
            if (!first) {
              return;
            }
            const promptContextMinTimestampMs = latestPromptContextMinTimestampMs(
              ...entries.map((entry) => entry.promptContextMinTimestampMs),
            );
            const promptContextAmbientWatermark = latestPromptContextAmbientWatermark(
              ...entries.map((entry) => entry.promptContextAmbientWatermark),
            );
            const baseCtx = first.ctx;
            const syntheticMessage = buildSyntheticTextMessage({
              base: first.msg,
              text: combinedText,
              date: last.msg.date ?? first.msg.date,
            });
            const messageIdOverride = last.msg.message_id ? String(last.msg.message_id) : undefined;
            const syntheticCtx = buildSyntheticContext(baseCtx, syntheticMessage);
            const deferredAdmissions = entries
              .map((entry) => entry.afterAdmissionShouldDrop)
              .filter(
                (callback): callback is TelegramDeferredAdmissionCallback => callback !== undefined,
              );
            const hasAlreadyAdmittedEntry = entries.some(
              (entry) => entry.afterAdmissionShouldDrop === undefined,
            );
            const result = await processMessageWithReplyChain({
              ctx: syntheticCtx,
              msg: syntheticMessage,
              allMedia: combinedMedia,
              storeAllowFrom: first.storeAllowFrom,
              options: {
                afterAdmissionShouldDrop: combineTelegramDeferredAdmissionCallbacks(
                  deferredAdmissions,
                  deferredAdmissions[0],
                  !hasAlreadyAdmittedEntry,
                ),
                ...(messageIdOverride ? { messageIdOverride } : {}),
                ambientTranscriptBody: formatTelegramAmbientTranscriptBody(
                  entries.map((entry) => entry.msg),
                ),
                receivedAtMs: first.receivedAtMs,
                ingressBuffer: "inbound-debounce",
                ...(first.threadId !== undefined ? { promptContextThreadId: first.threadId } : {}),
                ...promptContextBoundaryOptions(
                  promptContextMinTimestampMs,
                  promptContextAmbientWatermark,
                ),
                ...spooledReplayOptions(spooledReplayParticipants),
              },
              dispatchDedupeKeys: mergeDispatchDedupeKeys(
                ...entries.map((entry) => entry.dispatchDedupeKeys),
              ),
              spooledReplayParticipants,
            });
            settleSpooledReplayParticipants(spooledReplayParticipants, result);
          } catch (err) {
            settleSpooledReplayParticipants(
              spooledReplayParticipants,
              buildFailedProcessingResult(err),
            );
            throw err;
          }
        },
      }),
    onError: (err, items) => {
      const spooledReplayParticipants = items
        .map((item) => item.spooledReplayParticipant)
        .filter(
          (participant): participant is TelegramSpooledReplayDeferredParticipant =>
            participant !== undefined,
        );
      settleSpooledReplayParticipants(spooledReplayParticipants, buildFailedProcessingResult(err));
      runtime.error?.(danger(`telegram debounce flush failed: ${String(err)}`));
      const deferredAdmissions = items
        .map((item) => item.afterAdmissionShouldDrop)
        .filter(
          (callback): callback is (admitted: boolean) => Promise<boolean> => callback !== undefined,
        );
      if (deferredAdmissions.length > 0) {
        void Promise.all(deferredAdmissions.map((callback) => callback(false))).catch(
          (admissionErr: unknown) => {
            runtime.error?.(
              danger(`telegram deferred admission cleanup failed: ${String(admissionErr)}`),
            );
          },
        );
      }
      if (spooledReplayParticipants.length > 0 || deferredAdmissions.length > 0) {
        return;
      }
      const chatId = items[0]?.msg.chat.id;
      if (chatId != null) {
        const threadId = items[0]?.msg.message_thread_id;
        void bot.api
          .sendMessage(
            chatId,
            "Something went wrong while processing your message. Please try again.",
            threadId != null ? { message_thread_id: threadId } : undefined,
          )
          .catch((sendErr: unknown) => {
            logVerbose(`telegram: error fallback send failed: ${String(sendErr)}`);
          });
      }
    },
    onCancel: (items) => {
      releaseDispatchDedupeKeys(
        mergeDispatchDedupeKeys(...items.map((item) => item.dispatchDedupeKeys)),
      );
      settleSpooledReplayParticipants(
        items
          .map((item) => item.spooledReplayParticipant)
          .filter(
            (participant): participant is TelegramSpooledReplayDeferredParticipant =>
              participant !== undefined,
          ),
        { kind: "skipped" },
      );
      const deferredAdmissions = items
        .map((item) => item.afterAdmissionShouldDrop)
        .filter(
          (callback): callback is TelegramDeferredAdmissionCallback => callback !== undefined,
        );
      void Promise.all(deferredAdmissions.map((callback) => callback(false))).catch(
        (admissionErr: unknown) => {
          runtime.error?.(
            danger(`telegram deferred admission cancellation failed: ${String(admissionErr)}`),
          );
        },
      );
    },
  });

  return { inboundDebouncer };
}

export type TelegramInboundDebouncer = ReturnType<typeof createTelegramInboundDebouncer>;
