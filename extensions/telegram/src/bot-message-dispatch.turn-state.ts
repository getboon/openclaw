import type { ReplyPayload } from "openclaw/plugin-sdk/reply-payload";
import type { CurrentTurnTranscriptFinal } from "./bot-message-dispatch.session-transcript.js";
// Telegram plugin module implements the shared mutable per-turn state for
// dispatchTelegramMessage. The dispatcher body is split across several
// sibling factory files (draft-lanes, answer-block-queue, delivery-senders,
// progress-tracking, reply-dispatcher, ...); all of them read and write this
// single object instead of closing over private `let` bindings, so state
// mutated by one concern (e.g. a progress-tracking callback finalizing the
// answer lane) is visible to every other concern in the same turn.
import type { TelegramInlineButtons } from "./button-types.js";

export type TelegramQueuedAnswerBlockRotation = {
  assistantMessageIndex?: number;
  text?: string;
  shouldRotateBeforeDelivery: boolean;
};

export type TelegramDispatchTurnState = {
  // Reply fence / turn adoption (bot-message-dispatch.turn-lifecycle.ts)
  activeReplyFenceKey: string;
  replyFenceGeneration: number | undefined;
  replyAbortControllerQueued: boolean;
  // Draft lane bookkeeping (bot-message-dispatch.draft-lanes.ts)
  lastAnswerPartialText: string;
  activeAnswerDraftIsToolProgressOnly: boolean;
  splitReasoningOnNextStream: boolean;
  draftLaneEventQueue: Promise<void>;
  // Answer-block rotation queue (bot-message-dispatch.answer-block-queue.ts)
  activeAnswerBlockAssistantMessageIndex: number | undefined;
  lastAnswerBlockPayload: ReplyPayload | undefined;
  lastAnswerBlockText: string | undefined;
  lastAnswerBlockButtons: TelegramInlineButtons | undefined;
  queuedAnswerBlockRotations: TelegramQueuedAnswerBlockRotation[];
  queuedAnswerBlockAssistantMessageIndex: number | undefined;
  pendingAnswerBlockAssistantMessageIndex: number | undefined;
  rotateAnswerLaneWhenQueuedBlocksSettle: boolean;
  // Delivery (bot-message-dispatch.delivery-senders.ts)
  materializeAnswerLaneBeforeRotation: (() => Promise<boolean>) | undefined;
  // Progress-tracking owns this; draft-lanes calls it from updateDraftFromPartial,
  // which is invoked before progress-tracking is constructed, so the real
  // implementation is assigned onto this field once progress-tracking exists.
  suppressProgressDraftState: () => void;
  resetProgressDraftState: () => void;
  transcriptMirrorSequence: number;
  currentTurnTranscriptFinal: CurrentTurnTranscriptFinal | undefined;
  terminalReplyVisible: boolean;
  peerImplicitReplyAvailable: boolean;
  // Progress/reasoning tracking (bot-message-dispatch.progress-tracking.ts)
  progressDraftEverRendered: boolean;
  progressSummaryDelivered: boolean;
  finalAnswerDeliveryStarted: boolean;
  finalAnswerDelivered: boolean;
  verboseProgressActive: () => boolean;
  // Main turn orchestration (bot-message-dispatch.ts, reply-dispatcher.ts)
  queuedFinal: boolean;
  sawProgressFinal: boolean;
  skippedDuplicateAnswerBlockDraftDelivery: boolean;
  suppressSilentReplyFallback: boolean;
  hadErrorReplyFailureOrSkip: boolean;
  isFirstTurnInSession: boolean;
  dispatchError: unknown;
};

export const createTelegramDispatchTurnState = (initial: {
  activeReplyFenceKey: string;
}): TelegramDispatchTurnState => ({
  activeReplyFenceKey: initial.activeReplyFenceKey,
  replyFenceGeneration: undefined,
  replyAbortControllerQueued: false,
  lastAnswerPartialText: "",
  activeAnswerDraftIsToolProgressOnly: false,
  splitReasoningOnNextStream: false,
  draftLaneEventQueue: Promise.resolve(),
  activeAnswerBlockAssistantMessageIndex: undefined,
  lastAnswerBlockPayload: undefined,
  lastAnswerBlockText: undefined,
  lastAnswerBlockButtons: undefined,
  queuedAnswerBlockRotations: [],
  queuedAnswerBlockAssistantMessageIndex: undefined,
  pendingAnswerBlockAssistantMessageIndex: undefined,
  rotateAnswerLaneWhenQueuedBlocksSettle: false,
  materializeAnswerLaneBeforeRotation: undefined,
  suppressProgressDraftState: () => {},
  resetProgressDraftState: () => {},
  transcriptMirrorSequence: 0,
  currentTurnTranscriptFinal: undefined,
  terminalReplyVisible: false,
  peerImplicitReplyAvailable: true,
  progressDraftEverRendered: false,
  progressSummaryDelivered: false,
  finalAnswerDeliveryStarted: false,
  finalAnswerDelivered: false,
  verboseProgressActive: () => false,
  queuedFinal: false,
  sawProgressFinal: false,
  skippedDuplicateAnswerBlockDraftDelivery: false,
  suppressSilentReplyFallback: false,
  hadErrorReplyFailureOrSkip: false,
  isFirstTurnInSession: false,
  dispatchError: undefined,
});
