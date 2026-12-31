// Telegram plugin module implements the `replyOptions` bag passed into
// dispatchReplyWithBufferedBlockDispatcher: typing/abort/turn-adoption wiring,
// peer-bot queued-delivery transforms, and the streaming callbacks
// (onPartialReply/onReasoningStream/onToolStart/...) that feed partial
// provider output into the draft lanes and progress window. Pulled out of
// dispatchTelegramMessage's runDispatch() verbatim; reads/writes the shared
// per-turn state object like every other dispatch concern.
import {
  buildChannelProgressDraftLine,
  buildChannelProgressDraftLineForEntry,
  isChannelProgressDraftWorkToolName,
  type ChannelProgressDraftLine,
} from "openclaw/plugin-sdk/channel-outbound";
import type { ReplyToMode, TelegramAccountConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  isFastModeAutoProgressPayload,
  type ReplyPayload,
} from "openclaw/plugin-sdk/reply-payload";
import type { BlockReplyContext } from "openclaw/plugin-sdk/reply-runtime";
import type { TelegramBotDeps } from "./bot-deps.js";
import type { TelegramMessageContext } from "./bot-message-context.js";
import type { TelegramDispatchTurnState } from "./bot-message-dispatch.turn-state.js";
import type { TelegramReasoningStepState } from "./bot-message-dispatch.types.js";
import type { DraftLaneState } from "./lane-delivery.js";
import type { TelegramPeerBotTurn } from "./peer-bot-turn.js";
import { runWithTelegramPeerBotTurn } from "./peer-bot-turn.js";

type BufferedDispatchParams = Parameters<
  TelegramBotDeps["dispatchReplyWithBufferedBlockDispatcher"]
>[0];
type ReplyOptions = NonNullable<BufferedDispatchParams["replyOptions"]>;

export function createTelegramReplyStreamOptions(
  state: TelegramDispatchTurnState,
  deps: {
    skillFilter: TelegramMessageContext["skillFilter"];
    disableBlockStreaming: boolean | undefined;
    replyAbortSignal: AbortSignal;
    turnAdoptionLifecycle: ReplyOptions["turnAdoptionLifecycle"];
    isRoomEvent: boolean;
    beginDeliveryCorrelation: () => () => void;
    peerBotTurn: TelegramPeerBotTurn | undefined;
    transformQueuedPeerBotPayload: (payload: ReplyPayload) => ReplyPayload;
    effectiveReplyToMode: ReplyToMode;
    commitPeerImplicitReply: (payload: ReplyPayload) => void;
    answerLane: DraftLaneState;
    reasoningLane: DraftLaneState;
    enqueueDraftLaneEvent: (task: () => Promise<void>) => Promise<void>;
    ingestDraftLaneSegments: (
      update: { text?: string; delta?: string; replace?: true; isReasoningSnapshot?: boolean },
      isReasoning?: boolean,
    ) => Promise<void>;
    repositionDraftLaneForNewMessage: (lane: DraftLaneState) => void;
    rotateLaneForNewMessage: (lane: DraftLaneState) => Promise<void>;
    prepareQueuedAnswerBlock: (
      payload: ReplyPayload,
      blockContext?: BlockReplyContext,
    ) => Promise<void>;
    pushStreamReasoningProgress: (payload: {
      text?: string;
      isReasoningSnapshot?: boolean;
    }) => Promise<boolean>;
    pushStreamThinkingTokenProgress: (progressTokens: number) => Promise<boolean>;
    reasoningStepState: TelegramReasoningStepState;
    streamReasoningInProgressDraft: boolean;
    streamMode: "off" | "partial" | "block" | "progress";
    streamDeliveryEnabled: boolean;
    streamToolProgressEnabled: boolean;
    durableReasoningPayloadsEnabled: boolean;
    telegramCfg: TelegramAccountConfig;
    statusReactionController: TelegramMessageContext["statusReactionController"];
    canPushStreamToolProgress: () => boolean;
    pushStreamToolProgress: (
      line?: string | ChannelProgressDraftLine,
      options?: { toolName?: string; startImmediately?: boolean },
    ) => Promise<boolean>;
    progressSummary: {
      noteToolCall: () => void;
      closeReasoningBurst: () => void;
      closeCommentaryBurst: () => void;
      noteCommentary: (itemId: string | undefined, text: string | undefined) => void;
    };
    progressDraft: {
      commentaryProgressEnabled: boolean;
      pushCommentaryProgress: (text?: string, options?: { itemId?: string }) => Promise<boolean>;
    };
    sendPayload: (
      payload: ReplyPayload,
      options?: { durable?: boolean; silent?: boolean; mirrorTranscript?: boolean },
    ) => Promise<boolean>;
    onModelSelected: ReplyOptions["onModelSelected"];
  },
): ReplyOptions {
  const {
    skillFilter,
    disableBlockStreaming,
    replyAbortSignal,
    turnAdoptionLifecycle,
    isRoomEvent,
    beginDeliveryCorrelation,
    peerBotTurn,
    transformQueuedPeerBotPayload,
    effectiveReplyToMode,
    commitPeerImplicitReply,
    answerLane,
    reasoningLane,
    enqueueDraftLaneEvent,
    ingestDraftLaneSegments,
    repositionDraftLaneForNewMessage,
    rotateLaneForNewMessage,
    prepareQueuedAnswerBlock,
    pushStreamReasoningProgress,
    pushStreamThinkingTokenProgress,
    reasoningStepState,
    streamReasoningInProgressDraft,
    streamMode,
    streamDeliveryEnabled,
    streamToolProgressEnabled,
    durableReasoningPayloadsEnabled,
    telegramCfg,
    statusReactionController,
    canPushStreamToolProgress,
    pushStreamToolProgress,
    progressSummary,
    progressDraft,
    sendPayload,
    onModelSelected,
  } = deps;

  return {
    skillFilter,
    disableBlockStreaming,
    abortSignal: replyAbortSignal,
    turnAdoptionLifecycle,
    sourceReplyDeliveryMode: isRoomEvent ? "message_tool_only" : undefined,
    queuedDeliveryCorrelations: isRoomEvent ? [{ begin: beginDeliveryCorrelation }] : undefined,
    queuedDeliveryPayloadTransform: peerBotTurn ? transformQueuedPeerBotPayload : undefined,
    queuedDeliveryReplyToMode: peerBotTurn ? effectiveReplyToMode : undefined,
    queuedDeliveryPayloadDidDeliver: peerBotTurn ? commitPeerImplicitReply : undefined,
    queuedExecutionContext: peerBotTurn
      ? (run) => runWithTelegramPeerBotTurn(peerBotTurn, run)
      : undefined,
    suppressTyping: isRoomEvent,
    onPartialReply:
      answerLane.stream || reasoningLane.stream
        ? (payload) =>
            enqueueDraftLaneEvent(async () => {
              await ingestDraftLaneSegments(payload);
            })
        : undefined,
    onBlockReplyQueued: answerLane.stream
      ? (payload, blockContext) =>
          enqueueDraftLaneEvent(async () => {
            await prepareQueuedAnswerBlock(payload, blockContext);
          })
      : undefined,
    onReasoningStream: reasoningLane.stream
      ? (payload) =>
          enqueueDraftLaneEvent(async () => {
            if (state.splitReasoningOnNextStream) {
              repositionDraftLaneForNewMessage(reasoningLane);
              state.splitReasoningOnNextStream = false;
            }
            await ingestDraftLaneSegments(payload, true);
          })
      : streamReasoningInProgressDraft
        ? (payload) =>
            enqueueDraftLaneEvent(async () => {
              await pushStreamReasoningProgress(payload);
            })
        : undefined,
    onReasoningProgress: answerLane.stream
      ? (payload) =>
          enqueueDraftLaneEvent(async () => {
            await pushStreamThinkingTokenProgress(payload.progressTokens);
          })
      : undefined,
    onAssistantMessageStart: answerLane.stream
      ? () =>
          enqueueDraftLaneEvent(async () => {
            reasoningStepState.resetForNextStep();
            state.finalAnswerDelivered = false;
            if (streamMode !== "progress") {
              state.resetProgressDraftState();
            }
            if (answerLane.finalized) {
              await rotateLaneForNewMessage(answerLane);
              state.rotateAnswerLaneWhenQueuedBlocksSettle = false;
            } else if (
              answerLane.hasStreamedMessage &&
              !state.activeAnswerDraftIsToolProgressOnly
            ) {
              state.rotateAnswerLaneWhenQueuedBlocksSettle = true;
            }
          })
      : undefined,
    onReasoningEnd: reasoningLane.stream
      ? () =>
          enqueueDraftLaneEvent(async () => {
            progressSummary.closeReasoningBurst();
            state.splitReasoningOnNextStream = reasoningLane.hasStreamedMessage;
            state.resetProgressDraftState();
          })
      : () => {
          // Window-reasoning turns have no separate reasoning lane;
          // reasoning-end is still a burst boundary for the collapse
          // summary (some models never fire it — the tracker also
          // closes at the next tool call or the summary flush).
          progressSummary.closeReasoningBurst();
        },
    suppressDefaultToolProgressMessages: !streamDeliveryEnabled || Boolean(answerLane.stream),
    forceToolResultProgress: streamMode === "progress" && streamToolProgressEnabled,
    allowProgressCallbacksWhenSourceDeliverySuppressed: !isRoomEvent && Boolean(answerLane.stream),
    onVerboseProgressVisibility: (isActive) => {
      state.verboseProgressActive = isActive;
    },
    commentaryProgressEnabled:
      streamMode === "progress" ? progressDraft.commentaryProgressEnabled : undefined,
    reasoningPayloadsEnabled: durableReasoningPayloadsEnabled,
    onToolStart: async (payload) => {
      const toolName = payload.name?.trim();
      // Only the "start" phase is a boundary (later phases of the same
      // call must not inflate the tally). The tool closes the preceding
      // reasoning AND commentary bursts, counting each per-burst — so a
      // turn's notes sharing the turn-local id "commentary-0" tally as
      // N, not 1 (D3). The tool itself is counted only when it renders
      // to the window: under verbose, tool summaries persist as their
      // own durable messages and must NOT also feed the bar (invariant:
      // persistent message XOR bar count — D2).
      if (payload.phase === "start") {
        // Count a tool only when the WINDOW actually renders it, so the
        // bar's 🛠️ tally matches what streamed. The compositor renders
        // a tool line only for work tools (isChannelProgressDraftWorkToolName
        // rejects message/reply/react/typing/etc.) and only when
        // toolProgress is on; a start-phase message tool (codex/
        // message_tool_only) otherwise inflated the count with no tool
        // line. canPushStreamToolProgress() is false under verbose (the
        // durable lane owns the tool message: persistent XOR window). In
        // every non-counting case the tool start is still a burst
        // boundary, so close reasoning/commentary without counting it.
        const windowRendersTool =
          canPushStreamToolProgress() &&
          streamToolProgressEnabled &&
          isChannelProgressDraftWorkToolName(toolName);
        if (windowRendersTool) {
          progressSummary.noteToolCall();
        } else {
          progressSummary.closeReasoningBurst();
          progressSummary.closeCommentaryBurst();
        }
      }
      const progressPromise = pushStreamToolProgress(
        buildChannelProgressDraftLineForEntry(
          telegramCfg,
          {
            event: "tool",
            itemId: payload.itemId,
            toolCallId: payload.toolCallId,
            name: toolName,
            phase: payload.phase,
            args: payload.args,
          },
          payload.detailMode ? { detailMode: payload.detailMode } : undefined,
        ),
        { toolName, startImmediately: true },
      );
      if (statusReactionController && toolName) {
        await statusReactionController.setTool(toolName);
      }
      await progressPromise;
    },
    onItemEvent: async (payload) => {
      if (payload.kind === "preamble") {
        if (state.verboseProgressActive()) {
          // Durable verbose lane owns commentary; not counted toward
          // the collapse summary — it did not stream to the window.
          return;
        }
        // Window path: the note renders to the progress window, so
        // tally it for the collapse bar (counted per-burst, D3).
        progressSummary.noteCommentary(payload.itemId, payload.progressText);
        await progressDraft.pushCommentaryProgress(payload.progressText, {
          itemId: payload.itemId,
        });
        return;
      }
      await pushStreamToolProgress(
        buildChannelProgressDraftLineForEntry(telegramCfg, {
          event: "item",
          itemId: payload.itemId,
          toolCallId: payload.toolCallId,
          itemKind: payload.kind,
          title: payload.title,
          name: payload.name,
          phase: payload.phase,
          status: payload.status,
          summary: payload.summary,
          progressText: payload.progressText,
          meta: payload.meta,
        }),
      );
    },
    onPlanUpdate: async (payload) => {
      if (payload.phase !== "update") {
        return;
      }
      await pushStreamToolProgress(
        buildChannelProgressDraftLine({
          event: "plan",
          phase: payload.phase,
          title: payload.title,
          explanation: payload.explanation,
          steps: payload.steps,
        }),
      );
    },
    onApprovalEvent: async (payload) => {
      if (payload.phase !== "requested") {
        return;
      }
      await pushStreamToolProgress(
        buildChannelProgressDraftLine({
          event: "approval",
          phase: payload.phase,
          title: payload.title,
          command: payload.command,
          reason: payload.reason,
          message: payload.message,
        }),
      );
    },
    onToolResult: async (payload) => {
      const text = payload.text?.trim();
      if (!text) {
        return;
      }
      const updatedDraft = await pushStreamToolProgress(text, {
        startImmediately: true,
      });
      if (!updatedDraft && isFastModeAutoProgressPayload(payload) && !canPushStreamToolProgress()) {
        await sendPayload(payload);
      }
    },
    onCommandOutput: async (payload) => {
      if (payload.phase !== "end") {
        return;
      }
      await pushStreamToolProgress(
        buildChannelProgressDraftLineForEntry(telegramCfg, {
          event: "command-output",
          itemId: payload.itemId,
          toolCallId: payload.toolCallId,
          phase: payload.phase,
          title: payload.title,
          name: payload.name,
          status: payload.status,
          exitCode: payload.exitCode,
        }),
      );
    },
    onPatchSummary: async (payload) => {
      if (payload.phase !== "end") {
        return;
      }
      await pushStreamToolProgress(
        buildChannelProgressDraftLine({
          event: "patch",
          itemId: payload.itemId,
          toolCallId: payload.toolCallId,
          phase: payload.phase,
          title: payload.title,
          name: payload.name,
          added: payload.added,
          modified: payload.modified,
          deleted: payload.deleted,
          summary: payload.summary,
        }),
      );
    },
    onCompactionStart: statusReactionController
      ? async () => {
          await statusReactionController.setCompacting();
        }
      : undefined,
    onCompactionEnd: statusReactionController
      ? async () => {
          statusReactionController.cancelPending();
          await statusReactionController.setThinking();
        }
      : undefined,
    onModelSelected,
  };
}
