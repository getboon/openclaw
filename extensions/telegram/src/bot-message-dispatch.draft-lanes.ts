// Telegram plugin module implements the streaming draft-lane machinery for
// dispatchTelegramMessage: lane creation, lane reset/rotation around message
// boundaries, and splitting a provider's answer/reasoning partial update into
// the per-lane segments the draft streams consume. Every function here reads
// and writes the shared per-turn state object so lane bookkeeping stays
// consistent with the progress-tracking and delivery-sender concerns that
// also observe lane state.
import type { Bot } from "grammy";
import type { TelegramAccountConfig } from "openclaw/plugin-sdk/config-contracts";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import type { TelegramBotDeps } from "./bot-deps.js";
import type { TelegramMessageContext } from "./bot-message-context.js";
import {
  resolveDraftPartialText,
  type DraftPartialTextUpdate,
} from "./bot-message-dispatch.reply-payload-prep.js";
import type { TelegramDispatchTurnState } from "./bot-message-dispatch.turn-state.js";
import type { TelegramReasoningLevel } from "./bot-message-dispatch.types.js";
import type { TelegramDraftPreview } from "./draft-stream.js";
import { createTelegramDraftStream } from "./draft-stream.js";
import type { DraftLaneState, LaneName } from "./lane-delivery.js";
import {
  createTelegramReasoningStepState,
  splitTelegramReasoningText,
} from "./reasoning-lane-coordinator.js";

export type TelegramSplitLaneSegment = { lane: LaneName; update: DraftPartialTextUpdate };
export type TelegramSplitLaneSegmentsResult = {
  segments: TelegramSplitLaneSegment[];
  suppressedReasoningOnly: boolean;
};

export function createTelegramDraftLaneManager(
  state: TelegramDispatchTurnState,
  deps: {
    bot: Bot;
    chatId: TelegramMessageContext["chatId"];
    threadSpec: TelegramMessageContext["threadSpec"];
    telegramCfg: TelegramAccountConfig;
    telegramDeps: TelegramBotDeps;
    streamMode: "off" | "partial" | "block" | "progress";
    canStreamAnswerDraft: boolean;
    canStreamReasoningDraft: boolean;
    draftMaxChars: number;
    draftReplyToMessageId?: number;
    draftMinInitialChars: number;
    renderStreamText: (text: string) => TelegramDraftPreview;
    resolvedReasoningLevel: TelegramReasoningLevel;
    isDispatchSuperseded: () => boolean;
  },
) {
  const {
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
  } = deps;

  const createDraftLane = (laneName: LaneName, enabled: boolean): DraftLaneState => {
    const stream = enabled
      ? (telegramDeps.createTelegramDraftStream ?? createTelegramDraftStream)({
          api: bot.api,
          chatId,
          maxChars: draftMaxChars,
          thread: threadSpec,
          replyToMessageId: draftReplyToMessageId,
          richMessages: telegramCfg.richMessages,
          minInitialChars: draftMinInitialChars,
          renderText: renderStreamText,
          onRetainedPage: (page) => {
            lanes[laneName].retainedPromptContextPages.push({
              messageId: page.messageId,
              text: page.textSnapshot,
            });
          },
          log: logVerbose,
          warn: logVerbose,
        })
      : undefined;
    return {
      stream,
      lastPartialText: "",
      hasStreamedMessage: false,
      finalized: false,
      retainedPromptContextPages: [],
    };
  };
  const lanes: Record<LaneName, DraftLaneState> = {
    answer: createDraftLane("answer", canStreamAnswerDraft),
    reasoning: createDraftLane("reasoning", canStreamReasoningDraft),
  };
  const answerLane = lanes.answer;
  const reasoningLane = lanes.reasoning;
  const durableReasoningPayloadsEnabled =
    resolvedReasoningLevel === "on" || Boolean(reasoningLane.stream);
  const reasoningStepState = createTelegramReasoningStepState();

  const resetAnswerToolProgressDraft = () => {
    state.activeAnswerDraftIsToolProgressOnly = false;
  };
  const rotateAnswerLaneForNewMessage = async () => {
    if (state.materializeAnswerLaneBeforeRotation) {
      await state.materializeAnswerLaneBeforeRotation();
    }
    await rotateLaneForNewMessage(answerLane);
  };
  async function prepareAnswerLaneForToolProgress() {
    if (answerLane.finalized) {
      answerLane.stream?.forceNewMessage();
      resetDraftLaneState(answerLane);
    }
    if (state.activeAnswerDraftIsToolProgressOnly) {
      return;
    }
    // Progress mode keeps ONE stationary window: interim answer text never
    // streams into it (updateDraftFromPartial returns early), so hasStreamedMessage
    // is only ever set by tool progress on this same message — never rotate here.
    // The rotate exists for block/partial, where answer text streams first and a
    // following tool run needs its own message.
    if (streamMode !== "progress" && answerLane.hasStreamedMessage) {
      await rotateAnswerLaneForNewMessage();
    }
    state.activeAnswerDraftIsToolProgressOnly = true;
  }
  const enqueueDraftLaneEvent = (task: () => Promise<void>): Promise<void> => {
    const next = state.draftLaneEventQueue.then(async () => {
      if (isDispatchSuperseded()) {
        return;
      }
      await task();
    });
    state.draftLaneEventQueue = next.catch((err: unknown) => {
      logVerbose(`telegram: draft lane callback failed: ${String(err)}`);
    });
    return state.draftLaneEventQueue;
  };
  const splitTextIntoLaneSegments = (
    update: { text?: string; delta?: string; replace?: true; isReasoningSnapshot?: boolean },
    isReasoning?: boolean,
  ): TelegramSplitLaneSegmentsResult => {
    const split = splitTelegramReasoningText(update.text, isReasoning);
    const splitSegments: Array<{ lane: LaneName; text: string }> = [];
    const useDelta =
      !update.replace && update.isReasoningSnapshot !== true && update.delta !== undefined;
    const segments: TelegramSplitLaneSegment[] = [];
    const suppressReasoning = resolvedReasoningLevel === "off";
    if (split.reasoningText && !suppressReasoning) {
      splitSegments.push({ lane: "reasoning", text: split.reasoningText });
    }
    if (split.answerText) {
      splitSegments.push({ lane: "answer", text: split.answerText });
    }
    for (const segment of splitSegments) {
      const canApplyDelta = useDelta && splitSegments.length === 1;
      segments.push({
        lane: segment.lane,
        update: {
          text: segment.text,
          ...(canApplyDelta ? { delta: update.delta } : {}),
          ...(update.replace ? { replace: true } : {}),
          ...(update.isReasoningSnapshot ? { isReasoningSnapshot: true } : {}),
        },
      });
    }
    return {
      segments,
      suppressedReasoningOnly:
        Boolean(split.reasoningText) && suppressReasoning && !split.answerText,
    };
  };
  function resetDraftLaneState(lane: DraftLaneState) {
    lane.lastPartialText = "";
    if (lane === answerLane) {
      state.lastAnswerPartialText = "";
    }
    lane.hasStreamedMessage = false;
    lane.finalized = false;
    lane.retainedPromptContextPages = [];
    if (lane === answerLane) {
      resetAnswerToolProgressDraft();
      state.pendingAnswerBlockAssistantMessageIndex = undefined;
      state.lastAnswerBlockPayload = undefined;
      state.lastAnswerBlockText = undefined;
      state.lastAnswerBlockButtons = undefined;
    }
  }
  function repositionDraftLaneForNewMessage(lane: DraftLaneState) {
    // Reposition instead of delete-then-repost: the replacement must land
    // before deferred cleanup or Telegram can jump and retain a stale preview.
    lane.stream?.rotateToNewMessageDeferringDelete();
    resetDraftLaneState(lane);
  }
  async function rotateLaneForNewMessage(lane: DraftLaneState) {
    if (!lane.hasStreamedMessage && typeof lane.stream?.messageId() !== "number") {
      resetDraftLaneState(lane);
      return;
    }
    await lane.stream?.stop();
    lane.stream?.forceNewMessage();
    resetDraftLaneState(lane);
  }
  const rotateAnswerLaneAfterToolProgress = async () => {
    if (!state.activeAnswerDraftIsToolProgressOnly) {
      return false;
    }
    repositionDraftLaneForNewMessage(answerLane);
    state.suppressProgressDraftState();
    state.rotateAnswerLaneWhenQueuedBlocksSettle = false;
    return true;
  };
  const rotateAnswerLaneAfterQueuedBlocksSettle = async () => {
    if (
      !state.rotateAnswerLaneWhenQueuedBlocksSettle ||
      state.queuedAnswerBlockRotations.length > 0
    ) {
      return false;
    }
    state.rotateAnswerLaneWhenQueuedBlocksSettle = false;
    if (!answerLane.hasStreamedMessage || state.activeAnswerDraftIsToolProgressOnly) {
      return false;
    }
    await rotateAnswerLaneForNewMessage();
    return true;
  };
  const prepareAnswerLaneForText = async (): Promise<boolean> => {
    // Single stationary window in progress mode: interim answer text never
    // renders into the window (updateDraftFromPartial returns early for the
    // answer lane), so it must NOT rotate/reposition the tool-progress window
    // either. The one window message stays put through every lane handover and
    // is edited into the summary bar at collapse (deliverProgressModeFinalAnswer);
    // rotating here spawned a fresh bubble per interim answer chunk (churn).
    if (streamMode === "progress") {
      return false;
    }
    if (await rotateAnswerLaneAfterToolProgress()) {
      return true;
    }
    if (await rotateAnswerLaneAfterQueuedBlocksSettle()) {
      return true;
    }
    if (!answerLane.finalized) {
      return false;
    }
    answerLane.stream?.forceNewMessage();
    resetDraftLaneState(answerLane);
    state.rotateAnswerLaneWhenQueuedBlocksSettle = false;
    return true;
  };
  const updateDraftFromPartial = (lane: DraftLaneState, update: DraftPartialTextUpdate) => {
    const laneStream = lane.stream;
    if (!laneStream || !update.text) {
      return;
    }
    const previousText = lane === answerLane ? state.lastAnswerPartialText : lane.lastPartialText;
    const nextText = resolveDraftPartialText(previousText, update);
    if (!nextText) {
      return;
    }
    if (lane === answerLane) {
      if (streamMode === "progress") {
        return;
      }
      resetAnswerToolProgressDraft();
      state.suppressProgressDraftState();
    }
    lane.hasStreamedMessage = true;
    lane.finalized = false;
    if (lane === answerLane) {
      state.lastAnswerPartialText = nextText;
    }
    lane.lastPartialText = nextText;
    laneStream.update(nextText);
  };
  const flushDraftLane = async (lane: DraftLaneState) => {
    if (!lane.stream) {
      return;
    }
    await lane.stream.flush();
  };
  const ingestDraftLaneSegments = async (
    update: { text?: string; delta?: string; replace?: true; isReasoningSnapshot?: boolean },
    isReasoning?: boolean,
  ) => {
    const split = splitTextIntoLaneSegments(update, isReasoning);
    for (const segment of split.segments) {
      if (segment.lane === "answer") {
        await prepareAnswerLaneForText();
      }
      if (segment.lane === "reasoning") {
        reasoningStepState.noteReasoningHint();
        reasoningStepState.noteReasoningDelivered();
      }
      updateDraftFromPartial(lanes[segment.lane], segment.update);
    }
  };

  return {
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
    updateDraftFromPartial,
    flushDraftLane,
    ingestDraftLaneSegments,
  };
}
