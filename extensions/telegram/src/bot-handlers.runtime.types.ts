// Telegram plugin module implements shared types for the registerTelegramHandlers
// closure split: the buffered-entry, debounce, and authorization-context shapes
// are produced in one sibling module and consumed across several others, so they
// live here to avoid duplicated/diverging declarations.
import type { Message } from "grammy/types";
import type {
  DmPolicy,
  TelegramGroupConfig,
  TelegramTopicConfig,
} from "openclaw/plugin-sdk/config-contracts";
import type { NormalizedAllowFrom } from "./bot-access.js";
import type { TelegramMediaRef } from "./bot-message-context.js";
import type { TelegramAmbientTranscriptWatermark } from "./bot-message-context.types.js";
import type { TelegramSpooledReplayDeferredParticipant } from "./bot-processing-outcome.js";
import type { MediaGroupEntry, TelegramUpdateKeyContext } from "./bot-updates.js";
import type { resolveTelegramGroupAllowFromContext } from "./bot/helpers.js";
import type { TelegramContext } from "./bot/types.js";
import type { TelegramDeferredAdmissionCallback } from "./deferred-admission.js";
import type { TelegramMessageDispatchReplayClaim } from "./message-dispatch-dedupe.js";

export type BufferedMediaGroupEntry = MediaGroupEntry & {
  afterAdmissionCallbacks: Array<{
    messageId: number;
    callback: TelegramDeferredAdmissionCallback;
  }>;
  storeAllowFrom: string[];
  isGroup: boolean;
  isForum: boolean;
  resolvedThreadId?: number;
  dmThreadId?: number;
  senderId: string;
  effectiveGroupAllow: NormalizedAllowFrom;
  effectiveDmAllow: NormalizedAllowFrom;
  groupConfig?: TelegramGroupConfig;
  topicConfig?: TelegramTopicConfig;
  dispatchDedupeKeys: TelegramMessageDispatchReplayClaim[];
  spooledReplayParticipants: TelegramSpooledReplayDeferredParticipant[];
  cancelPeerBotAdmission?: () => void;
  peerBotAdmissionCanceled?: boolean;
  peerBotCancellationCleanupComplete?: boolean;
};

export type PromptContextMessageSelection = ReadonlyMap<string, "include" | "exclude">;

export type TextFragmentEntry = {
  key: string;
  threadId?: number;
  messages: Array<{ msg: Message; ctx: TelegramContext; receivedAtMs: number }>;
  afterAdmissionCallbacks: Array<{
    messageId: number;
    callback: TelegramDeferredAdmissionCallback;
  }>;
  promptContextMinTimestampMs?: number;
  promptContextAmbientWatermark?: TelegramAmbientTranscriptWatermark;
  dispatchDedupeKeys: TelegramMessageDispatchReplayClaim[];
  spooledReplayParticipants: TelegramSpooledReplayDeferredParticipant[];
  frameBatchId?: string;
  maxGapMs: number;
  timer: ReturnType<typeof setTimeout>;
  cancelPeerBotAdmission?: () => void;
  peerBotAdmissionCanceled?: boolean;
  peerBotCancellationCleanupComplete?: boolean;
};

export type TelegramDebounceLane = "default" | "forward";

export type TelegramDebounceEntry = {
  afterAdmissionShouldDrop?: TelegramDeferredAdmissionCallback;
  ctx: TelegramContext;
  msg: Message;
  allMedia: TelegramMediaRef[];
  storeAllowFrom: string[];
  receivedAtMs: number;
  debounceKey: string | null;
  debounceLane: TelegramDebounceLane;
  botUsername?: string;
  threadId?: number;
  promptContextMinTimestampMs?: number;
  promptContextAmbientWatermark?: TelegramAmbientTranscriptWatermark;
  dispatchDedupeKeys: TelegramMessageDispatchReplayClaim[];
  spooledReplayParticipant?: TelegramSpooledReplayDeferredParticipant;
};

export type TelegramMentionAdmission = "accepted" | "deferred" | "skipped";

export type TelegramGroupAllowContext = Awaited<
  ReturnType<typeof resolveTelegramGroupAllowFromContext>
>;
export type TelegramEventAuthorizationMode = "reaction" | "callback-scope" | "callback-allowlist";
export type TelegramEventAuthorizationContext = TelegramGroupAllowContext & { dmPolicy: DmPolicy };

export type TelegramInboundGate =
  | { allowed: false }
  | {
      allowed: true;
      context: TelegramEventAuthorizationContext;
      effectiveDmAllow: NormalizedAllowFrom;
    };

export type InboundTelegramEvent = {
  ctxForDedupe: TelegramUpdateKeyContext;
  ctx: TelegramContext;
  msg: Message;
  chatId: number;
  isGroup: boolean;
  isForum: boolean;
  messageThreadId?: number;
  senderId: string;
  senderUsername: string;
  requireConfiguredGroup: boolean;
  sendOversizeWarning: boolean;
  oversizeLogMessage: string;
  errorMessage: string;
};

// Callback-query handling retries a bounded set of permanent-looking Telegram
// API edit failures by surfacing them through the generic bot.on("callback_query")
// try/catch instead of threading an extra return-code through every call site.
export class TelegramRetryableCallbackError extends Error {
  public override readonly cause: unknown;

  constructor(cause: unknown) {
    super(String(cause));
    this.cause = cause;
    this.name = "TelegramRetryableCallbackError";
  }
}
