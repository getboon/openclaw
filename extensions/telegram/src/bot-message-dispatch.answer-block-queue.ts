// Telegram plugin module implements the queued-answer-block rotation
// bookkeeping for dispatchTelegramMessage: interim assistant-message blocks
// queue a provisional "should this rotate the answer lane to a fresh message"
// decision keyed by assistantMessageIndex, which gets revised as later blocks
// queue/settle and is consumed exactly once per delivered block.
import type { ReplyPayload } from "openclaw/plugin-sdk/reply-payload";
import type { BlockReplyContext } from "openclaw/plugin-sdk/reply-runtime";
import type { TelegramSplitLaneSegmentsResult } from "./bot-message-dispatch.draft-lanes.js";
import type {
  TelegramDispatchTurnState,
  TelegramQueuedAnswerBlockRotation,
} from "./bot-message-dispatch.turn-state.js";
import type { DraftLaneState } from "./lane-delivery.js";

export function createTelegramAnswerBlockQueue(
  state: TelegramDispatchTurnState,
  deps: {
    answerLane: DraftLaneState;
    splitTextIntoLaneSegments: (
      update: { text?: string; delta?: string; replace?: true; isReasoningSnapshot?: boolean },
      isReasoning?: boolean,
    ) => TelegramSplitLaneSegmentsResult;
  },
) {
  const { answerLane, splitTextIntoLaneSegments } = deps;

  const recomputeQueuedAnswerBlockRotations = () => {
    let previousAssistantMessageIndex =
      state.activeAnswerBlockAssistantMessageIndex ?? state.pendingAnswerBlockAssistantMessageIndex;
    state.queuedAnswerBlockAssistantMessageIndex = undefined;
    for (const entry of state.queuedAnswerBlockRotations) {
      if (entry.assistantMessageIndex === undefined) {
        continue;
      }
      entry.shouldRotateBeforeDelivery =
        previousAssistantMessageIndex !== undefined &&
        entry.assistantMessageIndex !== previousAssistantMessageIndex;
      previousAssistantMessageIndex = entry.assistantMessageIndex;
      state.queuedAnswerBlockAssistantMessageIndex = entry.assistantMessageIndex;
    }
  };
  const prepareQueuedAnswerBlock = async (
    payload: ReplyPayload,
    blockContext?: BlockReplyContext,
  ) => {
    const hasAnswerText = splitTextIntoLaneSegments(
      { text: payload.text },
      payload.isReasoning,
    ).segments.some((segment) => segment.lane === "answer");
    if (!hasAnswerText) {
      return;
    }
    state.resetProgressDraftState();
    const assistantMessageIndex = blockContext?.assistantMessageIndex;
    if (assistantMessageIndex === undefined) {
      state.queuedAnswerBlockRotations.push({
        text: payload.text,
        shouldRotateBeforeDelivery: false,
      });
      return;
    }
    const previousAssistantMessageIndex =
      state.queuedAnswerBlockAssistantMessageIndex ??
      state.activeAnswerBlockAssistantMessageIndex ??
      state.pendingAnswerBlockAssistantMessageIndex;
    const shouldRotateBeforeDelivery =
      previousAssistantMessageIndex !== undefined &&
      assistantMessageIndex !== previousAssistantMessageIndex;
    state.queuedAnswerBlockRotations.push({
      assistantMessageIndex,
      text: payload.text,
      shouldRotateBeforeDelivery,
    });
    state.queuedAnswerBlockAssistantMessageIndex = assistantMessageIndex;
  };
  const queuedAnswerBlockRotationTextMatchesPayload = (
    entry: TelegramQueuedAnswerBlockRotation,
    payload: ReplyPayload,
  ) => {
    return entry.text !== undefined && payload.text !== undefined && entry.text === payload.text;
  };
  const queuedAnswerBlockRotationMatchesDelivery = (
    entry: TelegramQueuedAnswerBlockRotation,
    payload: ReplyPayload,
    assistantMessageIndex?: number,
  ) => {
    if (assistantMessageIndex !== undefined && entry.assistantMessageIndex !== undefined) {
      return assistantMessageIndex === entry.assistantMessageIndex;
    }
    return queuedAnswerBlockRotationTextMatchesPayload(entry, payload);
  };
  const takeQueuedAnswerBlockRotation = (
    payload: ReplyPayload,
    assistantMessageIndex?: number,
  ): boolean => {
    if (state.queuedAnswerBlockRotations.length === 0) {
      return false;
    }
    const matchIndex = state.queuedAnswerBlockRotations.findIndex((entry) =>
      queuedAnswerBlockRotationMatchesDelivery(entry, payload, assistantMessageIndex),
    );
    const consumeIndex = Math.max(matchIndex, 0);
    const matchedEntries = state.queuedAnswerBlockRotations.splice(0, consumeIndex + 1);
    const matchedEntry = matchedEntries.at(-1);
    const shouldRotateBeforeDelivery = matchedEntry?.shouldRotateBeforeDelivery ?? false;
    if (matchedEntry?.assistantMessageIndex !== undefined) {
      state.activeAnswerBlockAssistantMessageIndex = matchedEntry.assistantMessageIndex;
      state.pendingAnswerBlockAssistantMessageIndex = undefined;
    }
    recomputeQueuedAnswerBlockRotations();
    return shouldRotateBeforeDelivery;
  };
  const dropQueuedAnswerBlockRotation = (payload: ReplyPayload, assistantMessageIndex?: number) => {
    let matchIndex = state.queuedAnswerBlockRotations.findIndex((entry) =>
      queuedAnswerBlockRotationMatchesDelivery(entry, payload, assistantMessageIndex),
    );
    if (matchIndex < 0 && assistantMessageIndex === undefined) {
      matchIndex = state.queuedAnswerBlockRotations.findIndex(
        (entry) => entry.assistantMessageIndex === undefined,
      );
    }
    if (matchIndex >= 0) {
      const matchedEntry = state.queuedAnswerBlockRotations[matchIndex];
      state.queuedAnswerBlockRotations.splice(matchIndex, 1);
      if (
        matchIndex === 0 &&
        matchedEntry?.assistantMessageIndex !== undefined &&
        state.rotateAnswerLaneWhenQueuedBlocksSettle &&
        state.activeAnswerBlockAssistantMessageIndex === undefined &&
        answerLane.hasStreamedMessage
      ) {
        state.pendingAnswerBlockAssistantMessageIndex = matchedEntry.assistantMessageIndex;
      }
      recomputeQueuedAnswerBlockRotations();
    }
  };

  return {
    prepareQueuedAnswerBlock,
    takeQueuedAnswerBlockRotation,
    dropQueuedAnswerBlockRotation,
    queuedAnswerBlockRotationMatchesDelivery,
  };
}
