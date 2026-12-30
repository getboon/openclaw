// Telegram plugin module implements the ephemeral progress-window and
// collapse-summary tracking for dispatchTelegramMessage ("progress" stream
// mode): tool/reasoning/commentary activity tallying, the progress draft
// compositor that renders them into the answer lane, and the final collapse
// of that window into a one-line activity bar once the turn's real answer is
// delivered. Reads/writes the shared per-turn state object; also installs its
// suppressProgressDraftState/resetProgressDraftState onto state so the
// draft-lanes and answer-block-queue groups (constructed earlier, since this
// group depends on them) can reach them without a static circular import.
import {
  createChannelProgressDraftCompositor,
  type ChannelProgressDraftLine,
} from "openclaw/plugin-sdk/channel-outbound";
import type { TelegramAccountConfig } from "openclaw/plugin-sdk/config-contracts";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import type { ReplyPayload } from "openclaw/plugin-sdk/reply-payload";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import {
  buildTelegramThinkingProgressLine,
  formatTelegramProgressLine,
} from "./bot-message-dispatch.progress-text.js";
import type { TelegramDispatchTurnState } from "./bot-message-dispatch.turn-state.js";
import type { TelegramDraftPreview } from "./draft-stream.js";
import type { DraftLaneState, LaneDeliveryResult } from "./lane-delivery.js";
import { renderTelegramProgressDraftPreview } from "./progress-draft-preview.js";
import {
  createTelegramProgressSummaryTracker,
  formatTelegramProgressSummaryLine,
} from "./progress-summary.js";

export function createTelegramProgressTracking(
  state: TelegramDispatchTurnState,
  deps: {
    answerLane: DraftLaneState;
    telegramCfg: TelegramAccountConfig;
    streamMode: "off" | "partial" | "block" | "progress";
    progressSeed: string;
    streamReasoningInProgressDraft: boolean;
    renderStreamText: (text: string) => TelegramDraftPreview;
    resetAnswerToolProgressDraft: () => void;
    resetDraftLaneState: (lane: DraftLaneState) => void;
    rotateAnswerLaneAfterToolProgress: () => Promise<boolean>;
    prepareAnswerLaneForToolProgress: () => Promise<void>;
    sendPayload: (
      payload: ReplyPayload,
      options?: { durable?: boolean; silent?: boolean; mirrorTranscript?: boolean },
    ) => Promise<boolean>;
    applyTextToPayload: (payload: ReplyPayload, text: string) => ReplyPayload;
  },
) {
  const {
    answerLane,
    telegramCfg,
    streamMode,
    progressSeed,
    streamReasoningInProgressDraft,
    renderStreamText,
    resetAnswerToolProgressDraft,
    resetDraftLaneState,
    rotateAnswerLaneAfterToolProgress,
    prepareAnswerLaneForToolProgress,
    sendPayload,
    applyTextToPayload,
  } = deps;

  // Turn-activity tally for the post-turn collapse summary (Discord parity).
  // Counters feed a one-line digest posted when the progress window collapses.
  const progressSummaryStartedAt = Date.now();
  const progressSummary = createTelegramProgressSummaryTracker();
  const progressDraft = createChannelProgressDraftCompositor({
    entry: telegramCfg,
    mode: streamMode,
    active: Boolean(answerLane.stream),
    seed: progressSeed,
    formatLine: formatTelegramProgressLine,
    reasoningGate: streamReasoningInProgressDraft,
    // Distinguish the streamed lanes in the window the way Discord does: 🧠
    // reasoning (italic, default) vs 💬 commentary (plain). Without these the
    // two lanes render identically and are indistinguishable.
    reasoningLinePrefix: "🧠 ",
    commentaryLinePrefix: "💬 ",
    commentaryItalics: false,
    update: async (streamText, options) => {
      state.progressDraftEverRendered = true;
      await prepareAnswerLaneForToolProgress();
      answerLane.lastPartialText = streamText;
      answerLane.hasStreamedMessage = true;
      answerLane.finalized = false;
      answerLane.stream?.updatePreview(
        renderTelegramProgressDraftPreview(
          streamText,
          options?.lines ?? [],
          telegramCfg.richMessages === true,
        ),
      );
      if (options?.flush) {
        await answerLane.stream?.flush();
      }
    },
  });
  const canPushStreamToolProgress = () =>
    Boolean(
      answerLane.stream &&
      !state.verboseProgressActive() &&
      !answerLane.finalized &&
      !state.finalAnswerDeliveryStarted &&
      !state.finalAnswerDelivered,
    );
  const pushStreamToolProgress = async (
    line?: string | ChannelProgressDraftLine,
    options?: { toolName?: string; startImmediately?: boolean },
  ) => {
    if (!canPushStreamToolProgress()) {
      return false;
    }
    return await progressDraft.pushToolProgress(line, options);
  };
  const pushStreamReasoningProgress = async (payload: {
    text?: string;
    isReasoningSnapshot?: boolean;
  }) => {
    // Opens (or keeps open) the current window reasoning burst for the collapse
    // summary whenever window-destined reasoning text arrives — independent of
    // whether this particular push renders, so a short burst between renders is
    // still counted at the summary flush (mirrors Discord's windowReasoningOpen).
    // Gated on the window lane: durable reasoning (/reasoning on) must not feed
    // the bar (Bug 6: the bar counts only what streamed to the window).
    if (streamReasoningInProgressDraft && payload.text) {
      progressSummary.noteReasoningActivity();
    }
    return await progressDraft.pushReasoningProgress(payload.text, {
      snapshot: payload.isReasoningSnapshot === true,
    });
  };
  const pushStreamThinkingTokenProgress = async (progressTokens: number) => {
    const rendered = await pushStreamToolProgress(
      buildTelegramThinkingProgressLine(progressTokens),
      { startImmediately: true },
    );
    if (rendered) {
      progressSummary.noteReasoningActivity();
    }
    return rendered;
  };
  const markProgressFinalStarted = () => {
    state.finalAnswerDeliveryStarted = true;
    progressDraft.markFinalReplyStarted();
  };
  const markProgressFinalDelivered = () => {
    state.finalAnswerDelivered = true;
    state.sawProgressFinal = true;
    progressDraft.markFinalReplyDelivered();
  };
  const resetProgressDraftState = () => {
    progressDraft.reset();
  };
  const suppressProgressDraftState = () => {
    progressDraft.suppress();
  };
  state.resetProgressDraftState = resetProgressDraftState;
  state.suppressProgressDraftState = suppressProgressDraftState;

  // The one-line activity digest for the collapse bar, or undefined when the
  // window never rendered (rv mode delivers everything durably — no bar) or
  // the summary was already emitted this turn.
  const resolveProgressCollapseSummaryLine = (): string | undefined => {
    if (state.progressSummaryDelivered) {
      return undefined;
    }
    state.progressSummaryDelivered = true;
    if (!state.progressDraftEverRendered) {
      return undefined;
    }
    const line = formatTelegramProgressSummaryLine(
      progressSummary.counts(),
      Date.now() - progressSummaryStartedAt,
    );
    return line || undefined;
  };
  // The collapse summary bar is cosmetic and always reaches the user AFTER the
  // real final answer (edited in place, or posted below it). A flood-wait /
  // network throw from its durable send must never fail an otherwise-complete
  // turn. Shared by BOTH bar-post fallbacks (the cleanup path and the
  // finalizeToPreview-miss path) so neither can propagate a cosmetic failure
  // into turn delivery; sendPayload throws durable.error on delivery failure.
  const postCosmeticSummaryBar = async (line: string) => {
    try {
      await sendPayload({ text: line }, { durable: true, mirrorTranscript: false });
    } catch (err) {
      logVerbose(`telegram: collapse summary bar send failed: ${formatErrorMessage(err)}`);
    }
  };
  // Post-turn collapse summary (Discord parity) as a durable standalone
  // message. Used when there is no live window to collapse in place — the
  // final answer posts below so the timeline reads thoughts/tools → summary →
  // answer. Emitted at most once per turn.
  const deliverProgressCollapseSummary = async () => {
    const line = resolveProgressCollapseSummaryLine();
    if (!line) {
      return;
    }
    // Cleanup fallback bar (message_tool_only/codex turns): the once-guard
    // already fired in resolveProgressCollapseSummaryLine, so no retry storm.
    await postCosmeticSummaryBar(line);
  };
  // Apply a pre-resolved bar line to the window: edit the live window message
  // IN PLACE into the bar (no delete — deleting scroll-jumps the client), or
  // post it durably when there is no live window message to edit. NOTHING is
  // deleted. Returns "edited" | "posted". The line is snapshotted by the
  // caller BEFORE the final answer is sent, so the final's own delivery cannot
  // perturb the counts; the EDIT itself runs AFTER the final so shrinking the
  // tall window bubble down to one line happens above the anchored viewport
  // (the final already sits at the bottom) and never drops the final off
  // screen (the edit-shrink anchor loss). updatePreview+flush settles a still-
  // pending tool-progress window (materializing it if nothing sent yet) and
  // edits it in place rather than missing it.
  const applyProgressCollapseSummary = async (line: string): Promise<"edited" | "posted"> => {
    const stream = answerLane.stream;
    const preview = renderStreamText(line);
    const previewText = preview.text.trimEnd();
    if (stream && previewText) {
      stream.updatePreview(preview);
      try {
        await stream.flush();
      } catch (err) {
        logVerbose(`telegram: progress collapse edit failed: ${formatErrorMessage(err)}`);
      }
      if (stream.lastDeliveredText?.() === previewText) {
        return "edited";
      }
    }
    // Could not edit in place (no live window, or a flood-wait/terminal edit):
    // post the bar durably instead. This send is cosmetic and runs after the
    // final answer, so a throw must not fail the turn — the shared guarded
    // helper swallows and logs.
    await postCosmeticSummaryBar(line);
    return "posted";
  };
  // Reset answer-lane bookkeeping after a bar was edited/posted in place,
  // WITHOUT clear() — the window message stays (as the bar) and must not be
  // deleted (no focus-jump). forceNewMessage only rewinds the stream so the
  // next send starts a new message.
  const resetAnswerLaneAfterCollapse = () => {
    if (state.activeAnswerDraftIsToolProgressOnly) {
      resetAnswerToolProgressDraft();
      suppressProgressDraftState();
      state.rotateAnswerLaneWhenQueuedBlocksSettle = false;
    }
    answerLane.stream?.forceNewMessage();
    resetDraftLaneState(answerLane);
  };
  // Tear the window down (delete) — only when there is NO bar to keep it on
  // screen for (error final, or a turn with nothing to summarize). A bar
  // collapse never reaches here, so clear()/delete never runs when a bar
  // exists (the on-off focus-jump).
  const teardownProgressWindow = async () => {
    if (state.activeAnswerDraftIsToolProgressOnly) {
      await rotateAnswerLaneAfterToolProgress();
    } else {
      await answerLane.stream?.clear();
      resetDraftLaneState(answerLane);
    }
  };
  const deliverProgressModeFinalAnswer = async (
    payload: ReplyPayload,
    text: string,
  ): Promise<LaneDeliveryResult> => {
    if (payload.isError === true) {
      // Error finals get no collapse summary (Discord parity); tear down, then
      // deliver the error below.
      state.progressSummaryDelivered = true;
      await teardownProgressWindow();
      const delivered = await sendPayload(applyTextToPayload(payload, text), { durable: true });
      if (!delivered) {
        return { kind: "skipped" };
      }
      answerLane.finalized = true;
      markProgressFinalDelivered();
      return { kind: "sent" };
    }
    // Snapshot the bar line BEFORE the final send so the final's own delivery
    // cannot perturb the counts/timer (and the once-guard fires exactly once).
    const barLine = resolveProgressCollapseSummaryLine();
    // Send the final FIRST so it lands at the bottom of the anchored viewport;
    // THEN collapse the window above it. Editing the tall window down to a
    // one-line bar after the final is delivered keeps the shrink above the
    // anchor, so the final never scrolls off screen (edit-shrink anchor loss).
    const delivered = await sendPayload(applyTextToPayload(payload, text), { durable: true });
    // Collapse AFTER the final either way — don't leave a stale window even
    // when the final skipped/failed. resetAnswerLaneAfterCollapse resets lane
    // state (clearing `finalized`), so mark the final delivered LAST.
    if (barLine) {
      await applyProgressCollapseSummary(barLine);
      resetAnswerLaneAfterCollapse();
    } else {
      // Nothing to summarize (window never rendered / empty counts): tear the
      // stale window down rather than leaving it above the final.
      await teardownProgressWindow();
    }
    if (!delivered) {
      return { kind: "skipped" };
    }
    answerLane.finalized = true;
    markProgressFinalDelivered();
    return { kind: "sent" };
  };

  return {
    progressDraft,
    progressSummary,
    canPushStreamToolProgress,
    pushStreamToolProgress,
    pushStreamReasoningProgress,
    pushStreamThinkingTokenProgress,
    markProgressFinalStarted,
    markProgressFinalDelivered,
    deliverProgressCollapseSummary,
    deliverProgressModeFinalAnswer,
  };
}

// Chooses between the progress-mode final-answer path and plain lane delivery,
// and replays a reasoning-buffered final answer once its generation settles.
// Depends on deliverProgressModeFinalAnswer above, so it is built as a
// separate factory constructed after createTelegramProgressTracking rather
// than inlined there.
export function createTelegramFinalAnswerDelivery(
  state: TelegramDispatchTurnState,
  deps: {
    streamMode: "off" | "partial" | "block" | "progress";
    prepareAnswerLaneForText: () => Promise<boolean>;
    rotateAnswerLaneAfterToolProgress: () => Promise<boolean>;
    rotateAnswerLaneAfterQueuedBlocksSettle: () => Promise<boolean>;
    deliverLaneText: (params: {
      laneName: "answer" | "reasoning";
      text: string;
      payload: ReplyPayload;
      infoKind: "block" | "final" | "tool";
      buttons?: import("./button-types.js").TelegramInlineButtons;
    }) => Promise<LaneDeliveryResult>;
    markProgressFinalDelivered: () => void;
    deliverProgressModeFinalAnswer: (
      payload: ReplyPayload,
      text: string,
    ) => Promise<LaneDeliveryResult>;
    resolveTranscriptBackedFinalText: (text: string) => Promise<string>;
    reasoningStepState: import("./bot-message-dispatch.types.js").TelegramReasoningStepState;
    resolvePayloadTelegramInlineButtons: (
      payload: ReplyPayload,
    ) => import("./button-types.js").TelegramInlineButtons | undefined;
  },
) {
  const {
    streamMode,
    prepareAnswerLaneForText,
    rotateAnswerLaneAfterToolProgress,
    rotateAnswerLaneAfterQueuedBlocksSettle,
    deliverLaneText,
    markProgressFinalDelivered,
    deliverProgressModeFinalAnswer,
    resolveTranscriptBackedFinalText,
    reasoningStepState,
    resolvePayloadTelegramInlineButtons,
  } = deps;

  const deliverFinalAnswerText = async (
    answerPayload: ReplyPayload,
    text: string,
    buttons?: import("./button-types.js").TelegramInlineButtons,
  ): Promise<LaneDeliveryResult> => {
    const finalText = await resolveTranscriptBackedFinalText(text);
    const deliverPostFinalFollowUpText = async () => {
      await prepareAnswerLaneForText();
      return deliverLaneText({
        laneName: "answer",
        text: finalText,
        payload: answerPayload,
        infoKind: "final",
        buttons,
      });
    };
    if (state.finalAnswerDelivered) {
      return deliverPostFinalFollowUpText();
    }
    if (streamMode === "progress") {
      return deliverProgressModeFinalAnswer(answerPayload, finalText);
    }
    if (!(await rotateAnswerLaneAfterToolProgress())) {
      await rotateAnswerLaneAfterQueuedBlocksSettle();
    }
    const result = await deliverLaneText({
      laneName: "answer",
      text: finalText,
      payload: answerPayload,
      infoKind: "final",
      buttons,
    });
    if (result.kind !== "skipped") {
      markProgressFinalDelivered();
    }
    return result;
  };

  const flushBufferedFinalAnswer = async () => {
    const buffered = reasoningStepState.takeBufferedFinalAnswer(state.replyFenceGeneration);
    if (!buffered) {
      return;
    }
    const bufferedButtons = resolvePayloadTelegramInlineButtons(buffered.payload);
    await deliverFinalAnswerText(buffered.payload, buffered.text, bufferedButtons);
    reasoningStepState.resetForNextStep();
  };

  return { deliverFinalAnswerText, flushBufferedFinalAnswer };
}
