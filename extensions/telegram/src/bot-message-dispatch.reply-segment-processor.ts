// Telegram plugin module implements the per-payload segment delivery loop
// used by the reply-dispatcher's `deliver` callback: routes each
// answer/reasoning lane segment of one block/tool/final payload to the right
// draft lane, the progress window, or a standalone send. Pulled out of
// dispatchTelegramMessage's deliver() verbatim; reads/writes the shared
// per-turn state object like every other dispatch concern.
import {
  isFastModeAutoProgressPayload,
  resolveSendableOutboundReplyParts,
  type ReplyPayload,
} from "openclaw/plugin-sdk/reply-payload";
import type { TelegramSplitLaneSegment } from "./bot-message-dispatch.draft-lanes.js";
import { hasExecApprovalPayload } from "./bot-message-dispatch.reply-payload-prep.js";
import type {
  TelegramDispatchTurnState,
  TelegramQueuedAnswerBlockRotation,
} from "./bot-message-dispatch.turn-state.js";
import type { TelegramReasoningStepState } from "./bot-message-dispatch.types.js";
import type { TelegramInlineButtons } from "./button-types.js";
import type { DraftLaneState, LaneDeliveryResult } from "./lane-delivery.js";

type DeliverInfo = { kind: "block" | "final" | "tool"; assistantMessageIndex?: number };

export async function processTelegramReplySegments(
  state: TelegramDispatchTurnState,
  deps: {
    streamMode: "off" | "partial" | "block" | "progress";
    answerLane: DraftLaneState;
    reasoningStepState: TelegramReasoningStepState;
    dropQueuedAnswerBlockRotation: (payload: ReplyPayload, assistantMessageIndex?: number) => void;
    queuedAnswerBlockRotationMatchesDelivery: (
      entry: TelegramQueuedAnswerBlockRotation,
      payload: ReplyPayload,
      assistantMessageIndex?: number,
    ) => boolean;
    takeQueuedAnswerBlockRotation: (
      payload: ReplyPayload,
      assistantMessageIndex?: number,
    ) => boolean;
    rotateLaneForNewMessage: (lane: DraftLaneState) => Promise<void>;
    prepareAnswerLaneForText: () => Promise<boolean>;
    prepareAnswerLaneForToolProgress: () => Promise<void>;
    resetAnswerToolProgressDraft: () => void;
    sendPayload: (
      payload: ReplyPayload,
      options?: { durable?: boolean; silent?: boolean; mirrorTranscript?: boolean },
    ) => Promise<boolean>;
    applyTextToPayload: (payload: ReplyPayload, text: string) => ReplyPayload;
    pushStreamToolProgress: (
      line?: string,
      options?: { toolName?: string; startImmediately?: boolean },
    ) => Promise<boolean>;
    deliverLaneText: (params: {
      laneName: "answer" | "reasoning";
      text: string;
      payload: ReplyPayload;
      infoKind: "block" | "final" | "tool";
      buttons?: TelegramInlineButtons;
    }) => Promise<LaneDeliveryResult>;
    emitPreviewFinalizedHook: (result: LaneDeliveryResult) => Promise<void>;
  },
  args: {
    segments: TelegramSplitLaneSegment[];
    info: DeliverInfo;
    effectivePayload: ReplyPayload;
    lanePayload: ReplyPayload;
    reply: ReturnType<typeof resolveSendableOutboundReplyParts>;
    telegramButtons: TelegramInlineButtons | undefined;
    deliverFinalAnswerText: (
      answerPayload: ReplyPayload,
      text: string,
      buttons?: TelegramInlineButtons,
    ) => Promise<LaneDeliveryResult>;
    flushBufferedFinalAnswer: () => Promise<void>;
  },
): Promise<boolean> {
  const {
    streamMode,
    answerLane,
    reasoningStepState,
    dropQueuedAnswerBlockRotation,
    queuedAnswerBlockRotationMatchesDelivery,
    takeQueuedAnswerBlockRotation,
    rotateLaneForNewMessage,
    prepareAnswerLaneForText,
    prepareAnswerLaneForToolProgress,
    resetAnswerToolProgressDraft,
    sendPayload,
    applyTextToPayload,
    pushStreamToolProgress,
    deliverLaneText,
    emitPreviewFinalizedHook,
  } = deps;
  const {
    segments,
    info,
    effectivePayload,
    lanePayload,
    reply,
    telegramButtons,
    deliverFinalAnswerText,
    flushBufferedFinalAnswer,
  } = args;

  let blockDelivered = false;
  const hasAnswerSegment = segments.some((segment) => segment.lane === "answer");
  if (info.kind === "block" && !hasAnswerSegment) {
    dropQueuedAnswerBlockRotation(effectivePayload, info.assistantMessageIndex);
  }
  for (const segment of segments) {
    if (
      segment.lane === "answer" &&
      info.kind === "final" &&
      reasoningStepState.shouldBufferFinalAnswer()
    ) {
      reasoningStepState.bufferFinalAnswer({
        payload: effectivePayload,
        text: segment.update.text,
        bufferedGeneration: state.replyFenceGeneration,
      });
      continue;
    }
    if (segment.lane === "reasoning") {
      reasoningStepState.noteReasoningHint();
    }
    if (segment.lane === "answer" && info.kind === "tool") {
      if (state.verboseProgressActive()) {
        // Durable lane owns tool payloads: send standalone instead
        // of diverting into the draft, which is discarded at final.
        if (await sendPayload(applyTextToPayload(effectivePayload, segment.update.text))) {
          blockDelivered = true;
        }
        continue;
      }
      const canRepresentAsTransientProgress =
        !reply.hasMedia &&
        telegramButtons === undefined &&
        !hasExecApprovalPayload(effectivePayload);
      const isFastModeProgressPayload = isFastModeAutoProgressPayload(effectivePayload);
      if (streamMode === "progress") {
        if (canRepresentAsTransientProgress && answerLane.stream && !isFastModeProgressPayload) {
          // Progress-mode streams render tool status in the
          // live draft. Do not also emit text-only tool output
          // as answer text, or simple commands duplicate and
          // restart the progress draft.
          continue;
        }
        if (
          (canRepresentAsTransientProgress || isFastModeProgressPayload) &&
          (await pushStreamToolProgress(segment.update.text, { startImmediately: true }))
        ) {
          blockDelivered = true;
          continue;
        }
      }
      await prepareAnswerLaneForToolProgress();
    }

    const ownedByQueuedAnswerBlockRotation = state.queuedAnswerBlockRotations.some((entry) =>
      queuedAnswerBlockRotationMatchesDelivery(entry, lanePayload, info.assistantMessageIndex),
    );

    const skipTextOnlyBlock =
      streamMode === "partial" &&
      info.kind === "block" &&
      segment.lane === "answer" &&
      !reply.hasMedia &&
      !hasExecApprovalPayload(effectivePayload) &&
      telegramButtons === undefined &&
      answerLane.hasStreamedMessage &&
      !state.activeAnswerDraftIsToolProgressOnly &&
      !ownedByQueuedAnswerBlockRotation &&
      segment.update.text.trimEnd() === answerLane.lastPartialText.trimEnd();

    // Progress mode: the window is a pure activity log — interim
    // answer blocks (intermediate assistant messages before the
    // final) never render into it (Discord parity). Buffer the
    // block so it still feeds the final/collapse, and skip the
    // draft stream. Media/approval/button blocks fall through to
    // normal delivery (they are not plain interim prose).
    const suppressProgressAnswerBlock =
      streamMode === "progress" &&
      info.kind === "block" &&
      segment.lane === "answer" &&
      !reply.hasMedia &&
      !hasExecApprovalPayload(effectivePayload) &&
      telegramButtons === undefined;

    if (skipTextOnlyBlock || suppressProgressAnswerBlock) {
      // Keep duplicate blocks available for later rotation/finalization.
      state.skippedDuplicateAnswerBlockDraftDelivery = true;
      state.lastAnswerBlockPayload = effectivePayload;
      state.lastAnswerBlockText = segment.update.text;
      state.lastAnswerBlockButtons = telegramButtons;
      resetAnswerToolProgressDraft();
      state.resetProgressDraftState();
      blockDelivered = true;
      continue;
    }

    if (segment.lane === "answer" && info.kind === "block") {
      const preparedAnswerLane = await prepareAnswerLaneForText();
      const shouldRotateQueuedBlock = takeQueuedAnswerBlockRotation(
        lanePayload,
        info.assistantMessageIndex,
      );
      // Single stationary window in progress mode: plain interim
      // answer blocks are already suppressed above, so only
      // media/approval/button blocks reach here in progress — they
      // still must not rotate the window to a fresh bubble.
      if (streamMode !== "progress" && shouldRotateQueuedBlock && !preparedAnswerLane) {
        await rotateLaneForNewMessage(answerLane);
        state.rotateAnswerLaneWhenQueuedBlocksSettle = false;
      }
      resetAnswerToolProgressDraft();
      state.resetProgressDraftState();
    }
    const result =
      segment.lane === "answer" && info.kind === "final"
        ? await deliverFinalAnswerText(effectivePayload, segment.update.text, telegramButtons)
        : await deliverLaneText({
            laneName: segment.lane,
            text: segment.update.text,
            payload: lanePayload,
            infoKind: info.kind,
            buttons: telegramButtons,
          });
    if (segment.lane === "answer" && result.kind === "preview-finalized") {
      await emitPreviewFinalizedHook(result);
    }
    if (
      segment.lane === "answer" &&
      info.kind === "block" &&
      (result.kind === "preview-updated" ||
        result.kind === "preview-finalized" ||
        result.kind === "preview-retained")
    ) {
      state.lastAnswerBlockPayload = lanePayload;
      state.lastAnswerBlockText = segment.update.text;
      state.lastAnswerBlockButtons = telegramButtons;
    }
    blockDelivered = blockDelivered || result.kind !== "skipped";
    if (segment.lane === "reasoning") {
      if (result.kind !== "skipped") {
        reasoningStepState.noteReasoningDelivered();
        await flushBufferedFinalAnswer();
      }
      continue;
    }
    if (info.kind === "final") {
      reasoningStepState.resetForNextStep();
    }
  }
  return blockDelivered;
}
