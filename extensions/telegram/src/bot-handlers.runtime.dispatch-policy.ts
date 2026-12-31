// Telegram plugin module implements message-dispatch dedupe, spooled-replay
// settlement, debounce-timing policy, and text-fragment buffer keying. Grouped
// together because they are the shared low-level primitives that every
// buffered/debounced inbound path (media groups, text fragments, the inbound
// debouncer, processInboundMessage) composes on top of.
import type { Message } from "grammy/types";
import { shouldDebounceTextInbound } from "openclaw/plugin-sdk/channel-inbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { KeyedAsyncQueue } from "openclaw/plugin-sdk/keyed-async-queue";
import { redactSensitiveText } from "openclaw/plugin-sdk/logging-core";
import { danger, logVerbose } from "openclaw/plugin-sdk/runtime-env";
import type { RuntimeEnv } from "openclaw/plugin-sdk/runtime-env";
import type {
  TelegramDebounceEntry,
  TelegramDebounceLane,
  TextFragmentEntry,
} from "./bot-handlers.runtime.types.js";
import type {
  TelegramAmbientTranscriptWatermark,
  TelegramMessageContextOptions,
} from "./bot-message-context.types.js";
import {
  createTelegramSpooledReplayDeferredParticipant,
  type TelegramMessageProcessingResult,
  type TelegramSpooledReplayDeferredParticipant,
  type TelegramSpooledReplaySettlementHold,
} from "./bot-processing-outcome.js";
import { getTelegramTextParts } from "./bot/helpers.js";
import type { TelegramDeferredAdmissionCallback } from "./deferred-admission.js";
import { settleTelegramDeferredAdmissionCallbacks } from "./deferred-admission.js";
import {
  claimTelegramMessageDispatchReplay,
  commitTelegramMessageDispatchReplay,
  createTelegramMessageDispatchReplayGuard,
  releaseTelegramMessageDispatchReplay,
  type TelegramMessageDispatchReplayClaim,
} from "./message-dispatch-dedupe.js";

// Strip control characters so an error message cannot forge or corrupt log lines.
function sanitizeForLog(value: string): string {
  return value.replace(/\p{Cc}+/gu, " ").trim();
}

export function createTelegramDispatchPolicy(deps: {
  messageDispatchReplayGuard: ReturnType<typeof createTelegramMessageDispatchReplayGuard>;
  accountId: string;
  runtime: RuntimeEnv;
  cfg: OpenClawConfig;
  debounceMs: number;
  textFragmentBuffer: Map<string, TextFragmentEntry>;
}) {
  const { messageDispatchReplayGuard, accountId, runtime, cfg, debounceMs, textFragmentBuffer } =
    deps;
  const FORWARD_BURST_DEBOUNCE_MS = 80;

  const buildTextFragmentBufferKey = (params: {
    chatId: number;
    threadId?: number;
    senderId: string;
    frameBatchId?: string;
  }) => {
    const baseKey = `text:${params.chatId}:${params.threadId ?? "main"}:${params.senderId}`;
    return params.frameBatchId ? `${baseKey}:frame:${params.frameBatchId}` : baseKey;
  };

  const listFramedTextFragmentEntries = (baseKey: string) =>
    [...textFragmentBuffer.values()]
      .filter((entry) => entry.key.startsWith(`${baseKey}:frame:`))
      .toSorted(
        (left, right) =>
          (left.messages[0]?.receivedAtMs ?? 0) - (right.messages[0]?.receivedAtMs ?? 0),
      );

  const queueBufferedProcessing = async (
    queue: KeyedAsyncQueue,
    key: string,
    task: () => Promise<void>,
  ) => {
    await queue.enqueue(key, async () => {
      await task().catch(() => undefined);
    });
  };

  const resolveTelegramDebounceEntryMs = (entry: TelegramDebounceEntry): number =>
    entry.debounceLane === "forward" ? FORWARD_BURST_DEBOUNCE_MS : debounceMs;

  const shouldDebounceTelegramEntry = (entry: TelegramDebounceEntry): boolean => {
    const text = getTelegramTextParts(entry.msg).text;
    const hasDebounceableText = shouldDebounceTextInbound({
      text,
      cfg,
      commandOptions: { botUsername: entry.botUsername },
    });
    if (entry.debounceLane === "forward") {
      // Forwarded bursts often split text + media into adjacent updates.
      // Debounce media-only forward entries too so they can coalesce.
      return hasDebounceableText || entry.allMedia.length > 0;
    }
    if (!hasDebounceableText) {
      return false;
    }
    return entry.allMedia.length === 0;
  };

  const normalizePromptContextMinTimestampMs = (timestampMs?: number) =>
    typeof timestampMs === "number" && Number.isFinite(timestampMs) ? timestampMs : undefined;

  const promptContextBoundaryOptions = (
    timestampMs?: number,
    ambientWatermark?: TelegramAmbientTranscriptWatermark,
  ): Pick<
    TelegramMessageContextOptions,
    "promptContextMinTimestampMs" | "promptContextAmbientWatermark"
  > => {
    const promptContextMinTimestampMs = normalizePromptContextMinTimestampMs(timestampMs);
    return {
      ...(promptContextMinTimestampMs === undefined ? {} : { promptContextMinTimestampMs }),
      ...(ambientWatermark === undefined
        ? {}
        : { promptContextAmbientWatermark: ambientWatermark }),
    };
  };

  const latestPromptContextMinTimestampMs = (
    ...timestamps: Array<number | undefined>
  ): number | undefined => {
    let latest: number | undefined;
    for (const timestampMs of timestamps) {
      const normalized = normalizePromptContextMinTimestampMs(timestampMs);
      if (normalized === undefined) {
        continue;
      }
      latest = latest === undefined ? normalized : Math.max(latest, normalized);
    }
    return latest;
  };

  const latestPromptContextAmbientWatermark = (
    ...watermarks: Array<TelegramAmbientTranscriptWatermark | undefined>
  ): TelegramAmbientTranscriptWatermark | undefined => {
    return watermarks.findLast((watermark) => watermark !== undefined);
  };

  const mergeDispatchDedupeKeys = (
    ...groups: Array<readonly TelegramMessageDispatchReplayClaim[] | undefined>
  ) => [...new Set(groups.flatMap((group) => group ?? []))];

  const releaseDispatchDedupeKeys = (
    claims: readonly TelegramMessageDispatchReplayClaim[],
    error?: unknown,
  ) => {
    releaseTelegramMessageDispatchReplay({
      claims,
      error,
    });
  };

  const commitDispatchDedupeKeys = async (
    claims: readonly TelegramMessageDispatchReplayClaim[],
    options: { requirePersistent?: boolean } = {},
  ) => {
    await commitTelegramMessageDispatchReplay({
      guard: messageDispatchReplayGuard,
      claims,
      ...options,
    });
  };

  const buildFailedProcessingResult = (error: unknown): TelegramMessageProcessingResult => ({
    kind: "failed-retryable",
    error,
  });

  const settleSpooledReplayParticipants = (
    participants: readonly TelegramSpooledReplayDeferredParticipant[],
    result: TelegramMessageProcessingResult,
  ) => {
    for (const participant of new Set(participants)) {
      participant.settle(result);
    }
  };

  const settleDeferredAdmissions = async (params: {
    callbacks: TelegramDeferredAdmissionCallback[];
    admitted: boolean;
    cacheMessage: boolean;
    context: string;
  }) => {
    const errors = await settleTelegramDeferredAdmissionCallbacks(params);
    for (const error of errors) {
      runtime.error?.(
        danger(
          `${params.context} admission cleanup failed: ${sanitizeForLog(redactSensitiveText(formatErrorMessage(error)))}`,
        ),
      );
    }
  };

  const beginSpooledReplaySettlementHolds = (
    participants: readonly TelegramSpooledReplayDeferredParticipant[],
  ) => {
    const holds: TelegramSpooledReplaySettlementHold[] = [];
    for (const participant of new Set(participants)) {
      const hold = participant.beginSettlementHold();
      if (!hold) {
        for (const acquired of holds) {
          acquired.release("replay-pending");
        }
        const reason = participant.abortSignal.reason;
        throw reason instanceof Error
          ? reason
          : new Error(
              `telegram spooled replay participant ${participant.key} settled before durable adoption`,
            );
      }
      holds.push(hold);
    }
    return (mode: Parameters<TelegramSpooledReplaySettlementHold["release"]>[0]) => {
      for (const hold of holds) {
        hold.release(mode);
      }
    };
  };

  const createSpooledReplayParticipantForBufferedWork = (
    key: string,
  ): TelegramSpooledReplayDeferredParticipant | undefined =>
    createTelegramSpooledReplayDeferredParticipant(key) ?? undefined;

  const spooledReplayOptions = (
    participants: readonly TelegramSpooledReplayDeferredParticipant[],
  ): Pick<TelegramMessageContextOptions, "spooledReplay"> =>
    participants.length > 0 ? { spooledReplay: true } : {};

  const claimMessageDispatchDedupe = async (
    msg: Message,
    botUserId: number | undefined,
  ): Promise<
    { process: true; keys: TelegramMessageDispatchReplayClaim[] } | { process: false }
  > => {
    if (botUserId == null) {
      return { process: false };
    }
    const claim = await claimTelegramMessageDispatchReplay({
      guard: messageDispatchReplayGuard,
      accountId,
      botUserId,
      msg,
    });
    if (claim.kind !== "claimed") {
      logVerbose(`telegram dispatch dedupe: skipped message ${msg.chat.id}:${msg.message_id}`);
      return { process: false };
    }
    return { process: true, keys: [claim.handle] };
  };

  const resolveTelegramDebounceLane = (msg: Message): TelegramDebounceLane => {
    // SAFETY: grammY's Message type omits forward_* fields; read as optional/unknown below.
    const forwardMeta = msg as {
      forward_origin?: unknown;
      forward_from?: unknown;
      forward_from_chat?: unknown;
      forward_sender_name?: unknown;
      forward_date?: unknown;
    };
    return (forwardMeta.forward_origin ??
      forwardMeta.forward_from ??
      forwardMeta.forward_from_chat ??
      forwardMeta.forward_sender_name ??
      forwardMeta.forward_date)
      ? "forward"
      : "default";
  };

  return {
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
  };
}

export type TelegramDispatchPolicy = ReturnType<typeof createTelegramDispatchPolicy>;
