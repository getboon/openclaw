// Telegram plugin module implements admitTelegramTextFragment: deciding
// whether an inbound text message joins (or starts) a buffered text-fragment
// entry. Split out of bot-handlers.runtime.media-text-buffers.ts (which owns
// the buffer's flush/drop lifecycle) purely to stay under the max-lines cap;
// it depends on that module's dropTextFragmentEntry/queueTextFragmentFlush/
// scheduleTextFragmentFlush and has no other callers.
import type { Message } from "grammy/types";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { danger } from "openclaw/plugin-sdk/runtime-env";
import type { RuntimeEnv } from "openclaw/plugin-sdk/runtime-env";
import type { createTelegramDispatchPolicy } from "./bot-handlers.runtime.dispatch-policy.js";
import type { createTelegramMediaTextBuffers } from "./bot-handlers.runtime.media-text-buffers.js";
import type { TextFragmentEntry } from "./bot-handlers.runtime.types.js";
import type { TelegramContext } from "./bot/types.js";
import type { TelegramDeferredAdmissionCallback } from "./deferred-admission.js";
import type { TelegramMessageDispatchReplayClaim } from "./message-dispatch-dedupe.js";
import {
  buildTelegramPeerBotAdmissionKey,
  type createTelegramPeerBotAdmissionCoordinator,
} from "./peer-bot-admission.js";
import { shouldSuppressTelegramPeerBotTurn } from "./peer-bot-loop.js";
import {
  resolveTelegramStandardFragmentFrame,
  TELEGRAM_STANDARD_FRAGMENT_MAX_PARTS,
  TELEGRAM_STANDARD_FRAGMENT_MAX_WIRE_CHARS,
} from "./standard-text.js";

export function createTelegramTextFragmentAdmission(deps: {
  textFragmentBuffer: Map<string, TextFragmentEntry>;
  accountId: string;
  cfg: OpenClawConfig;
  runtime: RuntimeEnv;
  peerBotAdmission: ReturnType<typeof createTelegramPeerBotAdmissionCoordinator>;
  createSpooledReplayParticipantForBufferedWork: ReturnType<
    typeof createTelegramDispatchPolicy
  >["createSpooledReplayParticipantForBufferedWork"];
  latestPromptContextMinTimestampMs: ReturnType<
    typeof createTelegramDispatchPolicy
  >["latestPromptContextMinTimestampMs"];
  latestPromptContextAmbientWatermark: ReturnType<
    typeof createTelegramDispatchPolicy
  >["latestPromptContextAmbientWatermark"];
  mergeDispatchDedupeKeys: ReturnType<
    typeof createTelegramDispatchPolicy
  >["mergeDispatchDedupeKeys"];
  releaseDispatchDedupeKeys: ReturnType<
    typeof createTelegramDispatchPolicy
  >["releaseDispatchDedupeKeys"];
  promptContextBoundaryOptions: ReturnType<
    typeof createTelegramDispatchPolicy
  >["promptContextBoundaryOptions"];
  dropTextFragmentEntry: ReturnType<typeof createTelegramMediaTextBuffers>["dropTextFragmentEntry"];
  queueTextFragmentFlush: ReturnType<
    typeof createTelegramMediaTextBuffers
  >["queueTextFragmentFlush"];
  scheduleTextFragmentFlush: ReturnType<
    typeof createTelegramMediaTextBuffers
  >["scheduleTextFragmentFlush"];
  TELEGRAM_TEXT_FRAGMENT_START_THRESHOLD_CHARS: number;
  TELEGRAM_TEXT_FRAGMENT_MAX_GAP_MS: number;
  TELEGRAM_PEER_BOT_TEXT_FRAGMENT_MAX_GAP_MS: number;
  TELEGRAM_TEXT_FRAGMENT_MAX_ID_GAP: number;
  TELEGRAM_TEXT_FRAGMENT_MAX_PARTS: number;
  TELEGRAM_TEXT_FRAGMENT_MAX_TOTAL_CHARS: number;
}) {
  const {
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
  } = deps;

  // Telegram splits long pastes into multiple inbound messages (~4096 chars).
  // Buffers "near-limit" messages and appends immediately-following parts so
  // the agent sees one combined turn instead of fragments.
  const admitTelegramTextFragment = async (params: {
    ctx: TelegramContext;
    msg: Message;
    chatId: number;
    senderId: string;
    key: string;
    threadId?: number;
    text: string;
    isPeerBotMessage: boolean;
    isCommandLike: boolean;
    isAbortControlMessage: boolean;
    nowMs: number;
    peerBotAdmissionKey?: string;
    afterAdmissionShouldDrop?: TelegramDeferredAdmissionCallback;
    onAdmissionCallbackChanged?: (callback: TelegramDeferredAdmissionCallback) => void;
    promptContextMinTimestampMs?: number;
    promptContextAmbientWatermark?: Parameters<typeof promptContextBoundaryOptions>[1];
    dispatchDedupeKeys: TelegramMessageDispatchReplayClaim[];
  }): Promise<
    | { outcome: "handled" }
    | { outcome: "continue"; afterAdmissionShouldDrop?: TelegramDeferredAdmissionCallback }
  > => {
    const {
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
      promptContextMinTimestampMs,
      promptContextAmbientWatermark,
      dispatchDedupeKeys,
    } = params;
    let effectiveAfterAdmissionShouldDrop = params.afterAdmissionShouldDrop;
    const onAdmissionCallbackChanged = params.onAdmissionCallbackChanged;

    if (!text || isCommandLike || isAbortControlMessage) {
      return { outcome: "continue", afterAdmissionShouldDrop: effectiveAfterAdmissionShouldDrop };
    }

    const standardFragment = isPeerBotMessage
      ? resolveTelegramStandardFragmentFrame(text)
      : undefined;
    const standardFragmentKind = standardFragment?.kind;
    const existing = textFragmentBuffer.get(key);
    if (existing) {
      const last = existing.messages.at(-1);
      const lastMsgId = last?.msg.message_id;
      const lastReceivedAtMs = last?.receivedAtMs ?? nowMs;
      const idGap = typeof lastMsgId === "number" ? msg.message_id - lastMsgId : Infinity;
      const timeGapMs = nowMs - lastReceivedAtMs;
      const isMarkedPeerBotContinuation =
        standardFragmentKind === "continuation" || standardFragmentKind === "end";
      const matchesFramedBatch =
        existing.frameBatchId !== undefined &&
        isMarkedPeerBotContinuation &&
        standardFragment?.batchId === existing.frameBatchId;
      // Framed peer batches accept only continuation/end frames across group IDs;
      // unframed pastes retain adjacency so separate turns cannot collapse.
      const preservesFragmentOrder =
        standardFragmentKind !== "start" &&
        idGap > 0 &&
        (matchesFramedBatch ||
          (!isPeerBotMessage &&
            standardFragment === undefined &&
            existing.frameBatchId === undefined &&
            idGap <= TELEGRAM_TEXT_FRAGMENT_MAX_ID_GAP));
      const canAppend = preservesFragmentOrder && timeGapMs >= 0 && timeGapMs <= existing.maxGapMs;

      if (canAppend) {
        const currentTotalChars = existing.messages.reduce(
          (sum, m) => sum + (m.msg.text?.length ?? 0),
          0,
        );
        const nextTotalChars = currentTotalChars + text.length;
        const maxParts =
          existing.frameBatchId !== undefined
            ? TELEGRAM_STANDARD_FRAGMENT_MAX_PARTS
            : TELEGRAM_TEXT_FRAGMENT_MAX_PARTS;
        const maxTotalChars =
          existing.frameBatchId !== undefined
            ? TELEGRAM_STANDARD_FRAGMENT_MAX_WIRE_CHARS
            : TELEGRAM_TEXT_FRAGMENT_MAX_TOTAL_CHARS;
        const withinBatchLimits =
          existing.messages.length + 1 <= maxParts && nextTotalChars <= maxTotalChars;
        if (withinBatchLimits) {
          const continuationReplayParticipant = createSpooledReplayParticipantForBufferedWork(
            `text-fragment:${key}:${msg.message_id}`,
          );
          if (continuationReplayParticipant) {
            existing.spooledReplayParticipants.push(continuationReplayParticipant);
          }
          existing.messages.push({ msg, ctx, receivedAtMs: nowMs });
          if (effectiveAfterAdmissionShouldDrop) {
            existing.afterAdmissionCallbacks.push({
              messageId: msg.message_id,
              callback: effectiveAfterAdmissionShouldDrop,
            });
          }
          existing.promptContextMinTimestampMs = latestPromptContextMinTimestampMs(
            existing.promptContextMinTimestampMs,
            promptContextMinTimestampMs,
          );
          existing.promptContextAmbientWatermark = latestPromptContextAmbientWatermark(
            existing.promptContextAmbientWatermark,
            promptContextAmbientWatermark,
          );
          existing.dispatchDedupeKeys = mergeDispatchDedupeKeys(
            existing.dispatchDedupeKeys,
            dispatchDedupeKeys,
          );
          if (standardFragmentKind === "end") {
            clearTimeout(existing.timer);
            textFragmentBuffer.delete(key);
            // A later batch can complete before an earlier admission owner.
            // Flush off-lane so Telegram's sequentializer can receive that owner.
            void queueTextFragmentFlush(existing);
          } else {
            scheduleTextFragmentFlush(existing);
          }
          return { outcome: "handled" };
        }
        if (existing.frameBatchId !== undefined && matchesFramedBatch) {
          // A framed overflow is one invalid transport batch. Drop it whole so
          // no prefix or tail can become an independent agent turn.
          await dropTextFragmentEntry(existing);
          await effectiveAfterAdmissionShouldDrop?.(false, false);
          releaseDispatchDedupeKeys(dispatchDedupeKeys);
          runtime.error?.(
            danger(
              `telegram framed text batch exceeded ${maxParts} parts or ${maxTotalChars} characters`,
            ),
          );
          return { outcome: "handled" };
        }
      }

      // An incomplete framed transport batch is not an agent turn. A new
      // start or ordinary message abandons it rather than exposing a prefix.
      if (existing.frameBatchId !== undefined) {
        await dropTextFragmentEntry(existing);
      } else {
        clearTimeout(existing.timer);
        textFragmentBuffer.delete(key);
        await queueTextFragmentFlush(existing);
      }
      if (isPeerBotMessage) {
        const priorAdmission = effectiveAfterAdmissionShouldDrop;
        const replacementAdmission = peerBotAdmission.reserve(
          buildTelegramPeerBotAdmissionKey({
            accountId,
            chatId,
            threadId,
            senderId,
            receiverId: ctx.me?.id,
          }),
          async (admitted, cacheMessage = true) => {
            if (admitted && shouldSuppressTelegramPeerBotTurn({ ctx, cfg, accountId })) {
              await priorAdmission?.(false, false);
              return true;
            }
            return (await priorAdmission?.(admitted, cacheMessage)) ?? false;
          },
        );
        effectiveAfterAdmissionShouldDrop = replacementAdmission;
        onAdmissionCallbackChanged?.(replacementAdmission);
      }
    }

    if (standardFragment && standardFragment.kind !== "start") {
      // Continuations are valid only while their exact batch owns this key.
      // Orphans must never surface hidden transport framing to the agent.
      await effectiveAfterAdmissionShouldDrop?.(false, false);
      releaseDispatchDedupeKeys(dispatchDedupeKeys);
      return { outcome: "handled" };
    }

    const shouldStart =
      !isCommandLike &&
      !isAbortControlMessage &&
      text.length >= TELEGRAM_TEXT_FRAGMENT_START_THRESHOLD_CHARS;
    if (shouldStart) {
      const initialReplayParticipant = createSpooledReplayParticipantForBufferedWork(
        `text-fragment:${key}:${msg.message_id}`,
      );
      const entry: TextFragmentEntry = {
        key,
        ...(threadId !== undefined ? { threadId } : {}),
        messages: [{ msg, ctx, receivedAtMs: nowMs }],
        afterAdmissionCallbacks: effectiveAfterAdmissionShouldDrop
          ? [{ messageId: msg.message_id, callback: effectiveAfterAdmissionShouldDrop }]
          : [],
        dispatchDedupeKeys,
        spooledReplayParticipants: initialReplayParticipant ? [initialReplayParticipant] : [],
        ...promptContextBoundaryOptions(promptContextMinTimestampMs, promptContextAmbientWatermark),
        ...(standardFragment?.kind === "start" ? { frameBatchId: standardFragment.batchId } : {}),
        maxGapMs:
          standardFragmentKind === "start"
            ? TELEGRAM_PEER_BOT_TEXT_FRAGMENT_MAX_GAP_MS
            : TELEGRAM_TEXT_FRAGMENT_MAX_GAP_MS,
        timer: setTimeout(() => {}, TELEGRAM_TEXT_FRAGMENT_MAX_GAP_MS),
      };
      textFragmentBuffer.set(key, entry);
      if (peerBotAdmissionKey) {
        entry.cancelPeerBotAdmission = peerBotAdmission.registerCancellation(
          peerBotAdmissionKey,
          async () => {
            entry.peerBotAdmissionCanceled = true;
            if (textFragmentBuffer.get(entry.key) === entry) {
              await dropTextFragmentEntry(entry);
              return;
            }
            await Promise.all(
              entry.afterAdmissionCallbacks.map(({ callback }) => callback(false, false)),
            );
          },
        );
      }
      scheduleTextFragmentFlush(entry);
      return { outcome: "handled" };
    }

    return { outcome: "continue", afterAdmissionShouldDrop: effectiveAfterAdmissionShouldDrop };
  };

  return { admitTelegramTextFragment };
}

export type TelegramTextFragmentAdmission = ReturnType<typeof createTelegramTextFragmentAdmission>;
