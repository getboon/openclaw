// Telegram plugin module implements the per-turn reply dispatch run for
// dispatchTelegramMessage: first-turn/typing bookkeeping, the peer-bot queued
// turn wrapper, wiring into runChannelInboundEvent /
// dispatchReplyWithBufferedBlockDispatcher, the `deliver` callback that
// routes each block/tool/final payload to the right lane or standalone send,
// and the turn's cleanup (draft-lane stream settle, collapse summary).
// Pulled out of dispatchTelegramMessage's single try/catch/finally verbatim;
// reads/writes the shared per-turn state object like every other dispatch
// concern.
import { logTypingFailure } from "openclaw/plugin-sdk/channel-feedback";
import { runChannelInboundEvent } from "openclaw/plugin-sdk/channel-inbound";
import {
  createChannelMessageReplyPipeline,
  type ChannelProgressDraftLine,
} from "openclaw/plugin-sdk/channel-outbound";
import type {
  OpenClawConfig,
  ReplyToMode,
  TelegramAccountConfig,
} from "openclaw/plugin-sdk/config-contracts";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import {
  isReplyPayloadNonTerminalToolErrorWarning,
  resolveSendableOutboundReplyParts,
  type ReplyPayload,
} from "openclaw/plugin-sdk/reply-payload";
import type { BlockReplyContext } from "openclaw/plugin-sdk/reply-runtime";
import { danger, logVerbose, type RuntimeEnv } from "openclaw/plugin-sdk/runtime-env";
import type { TelegramBotDeps } from "./bot-deps.js";
import type { TelegramMessageContext } from "./bot-message-context.js";
import type { TelegramSplitLaneSegmentsResult } from "./bot-message-dispatch.draft-lanes.js";
import { deduplicateBlockSentMedia } from "./bot-message-dispatch.media-dedup.js";
import {
  hasExecApprovalPayload,
  resolvePayloadTelegramInlineButtons,
} from "./bot-message-dispatch.reply-payload-prep.js";
import { processTelegramReplySegments } from "./bot-message-dispatch.reply-segment-processor.js";
import { createTelegramReplyStreamOptions } from "./bot-message-dispatch.reply-stream-options.js";
import type {
  TelegramDispatchTurnState,
  TelegramQueuedAnswerBlockRotation,
} from "./bot-message-dispatch.turn-state.js";
import type {
  FreshTelegramSessionEntryLoader,
  TelegramReasoningStepState,
} from "./bot-message-dispatch.types.js";
import type { TelegramInlineButtons } from "./button-types.js";
import {
  buildTelegramErrorScopeKey,
  isSilentErrorPolicy,
  resolveTelegramErrorPolicy,
  shouldSuppressTelegramError,
} from "./error-policy.js";
import { shouldSuppressLocalTelegramExecApprovalPrompt } from "./exec-approvals.js";
import type { DraftLaneState, LaneDeliveryResult, LaneName } from "./lane-delivery.js";
import type { TelegramPeerBotTurn } from "./peer-bot-turn.js";
import { runWithTelegramPeerBotTurn } from "./peer-bot-turn.js";

const TELEGRAM_MAX_CONSECUTIVE_TYPING_FAILURES = 5;

export function createTelegramReplyDispatcher(
  state: TelegramDispatchTurnState,
  deps: {
    cfg: OpenClawConfig;
    route: TelegramMessageContext["route"];
    ctxPayload: TelegramMessageContext["ctxPayload"];
    msg: TelegramMessageContext["msg"];
    chatId: TelegramMessageContext["chatId"];
    threadSpec: TelegramMessageContext["threadSpec"];
    groupConfig: TelegramMessageContext["groupConfig"];
    topicConfig: TelegramMessageContext["topicConfig"];
    skillFilter: TelegramMessageContext["skillFilter"];
    sendTyping: () => Promise<void>;
    statusReactionController: TelegramMessageContext["statusReactionController"];
    isRoomEvent: boolean;
    isDmTopic: boolean;
    dispatchContext: TelegramMessageContext;
    loadFreshSessionEntry: FreshTelegramSessionEntryLoader;
    telegramDeps: TelegramBotDeps;
    telegramCfg: TelegramAccountConfig;
    runtime: RuntimeEnv;
    inboundFromBot: boolean;
    disableBlockStreaming: boolean | undefined;
    streamMode: "off" | "partial" | "block" | "progress";
    streamDeliveryEnabled: boolean;
    streamToolProgressEnabled: boolean;
    streamReasoningInProgressDraft: boolean;
    durableReasoningPayloadsEnabled: boolean;
    effectiveReplyToMode: ReplyToMode;
    isDispatchSuperseded: () => boolean;
    turnAdoptionLifecycle: {
      onAdopted: () => Promise<void>;
      onDeferred: () => void;
      onAbandoned: () => void;
      onSettled: () => void;
    };
    replyAbortSignal: AbortSignal;
    answerLane: DraftLaneState;
    reasoningLane: DraftLaneState;
    splitTextIntoLaneSegments: (
      update: { text?: string; delta?: string; replace?: true; isReasoningSnapshot?: boolean },
      isReasoning?: boolean,
    ) => TelegramSplitLaneSegmentsResult;
    enqueueDraftLaneEvent: (task: () => Promise<void>) => Promise<void>;
    ingestDraftLaneSegments: (
      update: { text?: string; delta?: string; replace?: true; isReasoningSnapshot?: boolean },
      isReasoning?: boolean,
    ) => Promise<void>;
    prepareAnswerLaneForText: () => Promise<boolean>;
    rotateAnswerLaneAfterToolProgress: () => Promise<boolean>;
    rotateLaneForNewMessage: (lane: DraftLaneState) => Promise<void>;
    rotateAnswerLaneForNewMessage: () => Promise<void>;
    repositionDraftLaneForNewMessage: (lane: DraftLaneState) => void;
    prepareAnswerLaneForToolProgress: () => Promise<void>;
    resetAnswerToolProgressDraft: () => void;
    reasoningStepState: TelegramReasoningStepState;
    prepareQueuedAnswerBlock: (
      payload: ReplyPayload,
      blockContext?: BlockReplyContext,
    ) => Promise<void>;
    takeQueuedAnswerBlockRotation: (
      payload: ReplyPayload,
      assistantMessageIndex?: number,
    ) => boolean;
    dropQueuedAnswerBlockRotation: (payload: ReplyPayload, assistantMessageIndex?: number) => void;
    queuedAnswerBlockRotationMatchesDelivery: (
      entry: TelegramQueuedAnswerBlockRotation,
      payload: ReplyPayload,
      assistantMessageIndex?: number,
    ) => boolean;
    sendPayload: (
      payload: ReplyPayload,
      options?: { durable?: boolean; silent?: boolean; mirrorTranscript?: boolean },
    ) => Promise<boolean>;
    applyPeerImplicitReply: (payload: ReplyPayload) => ReplyPayload;
    applyTextToPayload: (payload: ReplyPayload, text: string) => ReplyPayload;
    normalizeDeliveryPayload: (payload: ReplyPayload) => ReplyPayload | undefined;
    deliverLaneText: (params: {
      laneName: LaneName;
      text: string;
      payload: ReplyPayload;
      infoKind: "block" | "final" | "tool";
      buttons?: TelegramInlineButtons;
      finalizePreview?: boolean;
      durable?: boolean;
    }) => Promise<LaneDeliveryResult>;
    emitPreviewFinalizedHook: (result: LaneDeliveryResult) => Promise<void>;
    deliverFinalAnswerText: (
      answerPayload: ReplyPayload,
      text: string,
      buttons?: TelegramInlineButtons,
    ) => Promise<LaneDeliveryResult>;
    flushBufferedFinalAnswer: () => Promise<void>;
    finalizeSkippedDuplicateAnswerBlockDraft: () => Promise<void>;
    deliveryState: { markNonSilentSkip: () => void; markNonSilentFailure: () => void };
    beginDeliveryCorrelation: () => () => void;
    commitPeerImplicitReply: (payload: ReplyPayload) => void;
    markProgressFinalStarted: () => void;
    markProgressFinalDelivered: () => void;
    deliverProgressCollapseSummary: () => Promise<void>;
    canPushStreamToolProgress: () => boolean;
    pushStreamToolProgress: (
      line?: string | ChannelProgressDraftLine,
      options?: { toolName?: string; startImmediately?: boolean },
    ) => Promise<boolean>;
    pushStreamReasoningProgress: (payload: {
      text?: string;
      isReasoningSnapshot?: boolean;
    }) => Promise<boolean>;
    pushStreamThinkingTokenProgress: (progressTokens: number) => Promise<boolean>;
    progressDraft: {
      cancel: () => void;
      commentaryProgressEnabled: boolean;
      pushCommentaryProgress: (text?: string, options?: { itemId?: string }) => Promise<boolean>;
    };
    progressSummary: {
      noteToolCall: () => void;
      closeReasoningBurst: () => void;
      closeCommentaryBurst: () => void;
      noteCommentary: (itemId: string | undefined, text: string | undefined) => void;
    };
  },
) {
  const {
    cfg,
    route,
    ctxPayload,
    msg,
    chatId,
    threadSpec,
    groupConfig,
    topicConfig,
    skillFilter,
    sendTyping,
    statusReactionController,
    isRoomEvent,
    isDmTopic,
    dispatchContext,
    loadFreshSessionEntry,
    telegramDeps,
    telegramCfg,
    runtime,
    inboundFromBot,
    disableBlockStreaming,
    streamMode,
    streamDeliveryEnabled,
    streamToolProgressEnabled,
    streamReasoningInProgressDraft,
    durableReasoningPayloadsEnabled,
    effectiveReplyToMode,
    isDispatchSuperseded,
    turnAdoptionLifecycle,
    replyAbortSignal,
    answerLane,
    reasoningLane,
    splitTextIntoLaneSegments,
    enqueueDraftLaneEvent,
    ingestDraftLaneSegments,
    prepareAnswerLaneForText,
    rotateAnswerLaneAfterToolProgress,
    rotateLaneForNewMessage,
    rotateAnswerLaneForNewMessage,
    repositionDraftLaneForNewMessage,
    prepareAnswerLaneForToolProgress,
    resetAnswerToolProgressDraft,
    reasoningStepState,
    prepareQueuedAnswerBlock,
    takeQueuedAnswerBlockRotation,
    dropQueuedAnswerBlockRotation,
    queuedAnswerBlockRotationMatchesDelivery,
    sendPayload,
    applyPeerImplicitReply,
    applyTextToPayload,
    normalizeDeliveryPayload,
    deliverLaneText,
    emitPreviewFinalizedHook,
    deliverFinalAnswerText,
    flushBufferedFinalAnswer,
    finalizeSkippedDuplicateAnswerBlockDraft,
    deliveryState,
    beginDeliveryCorrelation,
    commitPeerImplicitReply,
    markProgressFinalStarted,
    markProgressFinalDelivered,
    deliverProgressCollapseSummary,
    canPushStreamToolProgress,
    pushStreamToolProgress,
    pushStreamReasoningProgress,
    pushStreamThinkingTokenProgress,
    progressDraft,
    progressSummary,
  } = deps;

  const runTelegramReplyTurn = async (): Promise<void> => {
    if (isDmTopic) {
      try {
        const sessionKeyLocal = ctxPayload.SessionKey;
        if (sessionKeyLocal) {
          const { entry } = loadFreshSessionEntry(route.agentId, sessionKeyLocal);
          state.isFirstTurnInSession = !entry?.systemSent;
        } else {
          logVerbose("auto-topic-label: SessionKey is absent, skipping first-turn detection");
        }
      } catch (err) {
        logVerbose(`auto-topic-label: session store error: ${formatErrorMessage(err)}`);
      }
    }
    loadFreshSessionEntry.clear();

    if (statusReactionController && !isRoomEvent) {
      void statusReactionController.setThinking();
    }

    const { onModelSelected, ...replyPipeline } = (
      telegramDeps.createChannelMessageReplyPipeline ?? createChannelMessageReplyPipeline
    )({
      cfg,
      agentId: route.agentId,
      channel: "telegram",
      accountId: route.accountId,
      typing: {
        start: sendTyping,
        maxConsecutiveFailures: TELEGRAM_MAX_CONSECUTIVE_TYPING_FAILURES,
        onStartError: (err) => {
          logTypingFailure({
            log: logVerbose,
            channel: "telegram",
            target: String(chatId),
            error: err,
          });
        },
      },
    });

    try {
      const canonicalReplyMessageId = Number(ctxPayload.MessageSid);
      const peerBotTurn: TelegramPeerBotTurn | undefined =
        inboundFromBot && msg.from?.id != null
          ? {
              accountId: route.accountId,
              chatAliases: [msg.chat.username]
                .filter((value): value is string => Boolean(value))
                .map((value) => `@${value}`),
              chatId: String(chatId),
              messageId:
                Number.isInteger(canonicalReplyMessageId) && canonicalReplyMessageId > 0
                  ? canonicalReplyMessageId
                  : msg.message_id,
              senderAliases: [msg.from.username]
                .filter((value): value is string => Boolean(value))
                .map((value) => `@${value}`),
              senderId: String(msg.from.id),
              ...(threadSpec.id != null ? { threadId: threadSpec.id } : {}),
            }
          : undefined;
      const transformQueuedPeerBotPayload = (payload: ReplyPayload): ReplyPayload => {
        const addressedPayload = applyPeerImplicitReply(payload);
        return {
          ...addressedPayload,
          channelData: {
            ...addressedPayload.channelData,
            telegram: {
              ...(addressedPayload.channelData?.telegram as Record<string, unknown> | undefined),
              standardMessage: true,
            },
          },
        };
      };
      const runInboundTurn = async () =>
        await runChannelInboundEvent({
          channel: "telegram",
          accountId: route.accountId,
          raw: dispatchContext,
          adapter: {
            ingest: () => ({
              id: ctxPayload.MessageSid ?? `${chatId}:${Date.now()}`,
              timestamp:
                typeof ctxPayload.Timestamp === "number" ? ctxPayload.Timestamp : undefined,
              rawText: ctxPayload.RawBody ?? "",
              textForAgent: ctxPayload.BodyForAgent,
              textForCommands: ctxPayload.CommandBody,
              raw: dispatchContext,
            }),
            resolveTurn: () => ({
              channel: "telegram",
              accountId: route.accountId,
              routeSessionKey: route.sessionKey,
              storePath: dispatchContext.turn.storePath,
              runDispatchLifecycle: {
                turnAdoptionLifecycle,
                // No dispatch skip path exists here (telegram always runs the
                // dispatcher); still signal adoption so fence-abort release
                // and any caller-side onTurnAdopted still settle.
                onDispatchSkipped: async () => await turnAdoptionLifecycle.onAdopted(),
              },
              ctxPayload,
              recordInboundSession: dispatchContext.turn.recordInboundSession,
              record: dispatchContext.turn.record,
              runDispatch: () => {
                const sentBlockMediaUrls = new Set<string>();

                return telegramDeps.dispatchReplyWithBufferedBlockDispatcher({
                  ctx: ctxPayload,
                  cfg,
                  dispatcherOptions: {
                    ...replyPipeline,
                    beforeDeliver: async (payload) => payload,
                    onBeforeDeliverCancelled: (payload, info) => {
                      if (info.kind === "block") {
                        return enqueueDraftLaneEvent(async () => {
                          dropQueuedAnswerBlockRotation(payload, info.assistantMessageIndex);
                        });
                      }
                      return undefined;
                    },
                    deliver: async (payload, info) => {
                      if (isDispatchSuperseded()) {
                        return;
                      }

                      const normalizedPayload = normalizeDeliveryPayload(payload);
                      if (!normalizedPayload) {
                        return;
                      }
                      const deduped =
                        info.kind === "final"
                          ? deduplicateBlockSentMedia(normalizedPayload, sentBlockMediaUrls)
                          : normalizedPayload;
                      if (deduped === undefined) {
                        return;
                      }
                      const effectivePayload = deduped;

                      if (
                        shouldSuppressLocalTelegramExecApprovalPrompt({
                          cfg,
                          accountId: route.accountId,
                          payload: effectivePayload,
                        })
                      ) {
                        state.queuedFinal = true;
                        return;
                      }
                      const telegramButtons = resolvePayloadTelegramInlineButtons(effectivePayload);
                      const lanePayload =
                        info.kind === "block" &&
                        typeof payload.text === "string" &&
                        typeof effectivePayload.text === "string" &&
                        payload.text !== effectivePayload.text &&
                        payload.text.trimEnd() === effectivePayload.text &&
                        !effectivePayload.mediaUrl &&
                        !effectivePayload.mediaUrls?.length
                          ? { ...effectivePayload, text: payload.text }
                          : effectivePayload;
                      const split = splitTextIntoLaneSegments(
                        { text: lanePayload.text },
                        payload.isReasoning,
                      );
                      const segments = split.segments;
                      const reply = resolveSendableOutboundReplyParts(effectivePayload);
                      if (info.kind === "final" && (reply.text.length > 0 || reply.hasMedia)) {
                        markProgressFinalStarted();
                      }
                      if (info.kind === "final") {
                        await enqueueDraftLaneEvent(async () => {});
                      }
                      // Hide handled post-answer probe failures while preserving final warnings.
                      // Agents may intentionally run searches/commands with no result, recover,
                      // and send a final answer; late text-only failures are non-actionable noise.
                      const isToolPayloadAfterFinal =
                        info.kind === "tool" &&
                        (state.finalAnswerDeliveryStarted || state.finalAnswerDelivered);
                      const isNonTerminalWarningAfterDeliveredFinal =
                        isReplyPayloadNonTerminalToolErrorWarning(payload) &&
                        state.finalAnswerDelivered;
                      if (
                        (isToolPayloadAfterFinal || isNonTerminalWarningAfterDeliveredFinal) &&
                        !reply.hasMedia &&
                        !hasExecApprovalPayload(effectivePayload)
                      ) {
                        return;
                      }
                      if (payload.isError === true) {
                        state.hadErrorReplyFailureOrSkip = true;
                      }

                      const blockDelivered = await processTelegramReplySegments(
                        state,
                        {
                          streamMode,
                          answerLane,
                          reasoningStepState,
                          dropQueuedAnswerBlockRotation,
                          queuedAnswerBlockRotationMatchesDelivery,
                          takeQueuedAnswerBlockRotation,
                          rotateAnswerLaneForNewMessage,
                          prepareAnswerLaneForText,
                          prepareAnswerLaneForToolProgress,
                          resetAnswerToolProgressDraft,
                          sendPayload,
                          applyTextToPayload,
                          pushStreamToolProgress,
                          deliverLaneText,
                          emitPreviewFinalizedHook,
                        },
                        {
                          segments,
                          info,
                          effectivePayload,
                          lanePayload,
                          reply,
                          telegramButtons,
                          deliverFinalAnswerText,
                          flushBufferedFinalAnswer,
                        },
                      );
                      const trackBlockMedia = (delivered: boolean) => {
                        if (
                          delivered &&
                          info.kind === "block" &&
                          effectivePayload.mediaUrls?.length
                        ) {
                          for (const url of effectivePayload.mediaUrls) {
                            sentBlockMediaUrls.add(url);
                          }
                        }
                      };

                      if (segments.length > 0) {
                        trackBlockMedia(blockDelivered);
                        return;
                      }
                      if (split.suppressedReasoningOnly) {
                        let delivered = false;
                        if (reply.hasMedia) {
                          if (info.kind === "final") {
                            await rotateAnswerLaneAfterToolProgress();
                            await answerLane.stream?.stop();
                            await reasoningLane.stream?.stop();
                            reasoningStepState.resetForNextStep();
                          }
                          const payloadWithoutSuppressedReasoning =
                            typeof effectivePayload.text === "string"
                              ? { ...effectivePayload, text: "" }
                              : effectivePayload;
                          delivered = await sendPayload(payloadWithoutSuppressedReasoning, {
                            durable: info.kind === "final",
                          });
                        }
                        if (info.kind === "final" && delivered) {
                          markProgressFinalDelivered();
                        }
                        if (info.kind === "final") {
                          await flushBufferedFinalAnswer();
                        }
                        trackBlockMedia(delivered);
                        return;
                      }

                      if (info.kind === "final") {
                        await rotateAnswerLaneAfterToolProgress();
                        await answerLane.stream?.stop();
                        await reasoningLane.stream?.stop();
                        reasoningStepState.resetForNextStep();
                      }
                      const canSendAsIs = reply.hasMedia || reply.text.length > 0;
                      if (!canSendAsIs) {
                        if (info.kind === "final") {
                          await flushBufferedFinalAnswer();
                        }
                        return;
                      }
                      const delivered = await sendPayload(effectivePayload, {
                        durable: info.kind === "final",
                      });
                      if (info.kind === "final" && delivered) {
                        markProgressFinalDelivered();
                      }
                      if (info.kind === "final") {
                        await flushBufferedFinalAnswer();
                      }
                      trackBlockMedia(delivered);
                    },
                    onSkip: (payload, info) => {
                      if (info.kind === "block") {
                        void enqueueDraftLaneEvent(async () => {
                          dropQueuedAnswerBlockRotation(payload, info.assistantMessageIndex);
                        });
                      }
                      if (payload.isError === true) {
                        state.hadErrorReplyFailureOrSkip = true;
                      }
                      if (info.reason !== "silent") {
                        deliveryState.markNonSilentSkip();
                      }
                    },
                    onError: (err, info) => {
                      const errorPolicy = resolveTelegramErrorPolicy({
                        accountConfig: telegramCfg,
                        groupConfig,
                        topicConfig,
                      });
                      if (isSilentErrorPolicy(errorPolicy.policy)) {
                        return;
                      }
                      if (
                        errorPolicy.policy === "once" &&
                        shouldSuppressTelegramError({
                          scopeKey: buildTelegramErrorScopeKey({
                            accountId: route.accountId,
                            chatId,
                            threadSpec,
                          }),
                          cooldownMs: errorPolicy.cooldownMs,
                          errorMessage: String(err),
                        })
                      ) {
                        return;
                      }
                      deliveryState.markNonSilentFailure();
                      runtime.error?.(danger(`telegram ${info.kind} reply failed: ${String(err)}`));
                    },
                  },
                  replyOptions: createTelegramReplyStreamOptions(state, {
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
                  }),
                });
              },
            }),
          },
        });
      const turnResult = peerBotTurn
        ? await runWithTelegramPeerBotTurn(peerBotTurn, runInboundTurn)
        : await runInboundTurn();
      if (!turnResult.dispatched) {
        state.suppressSilentReplyFallback = true;
      } else {
        state.queuedFinal = turnResult.dispatchResult.queuedFinal;
        // Out-of-band finals (message_tool_only) never run the in-band final-delivery
        // path, so record the final from the dispatch counts for the cleanup-time
        // collapse-bar fallback.
        if ((turnResult.dispatchResult.counts?.final ?? 0) > 0) {
          state.sawProgressFinal = true;
        }
        state.suppressSilentReplyFallback =
          turnResult.dispatchResult.sourceReplyDeliveryMode === "message_tool_only";
      }
    } catch (err) {
      state.dispatchError = err;
      runtime.error?.(danger(`telegram dispatch failed: ${String(err)}`));
    } finally {
      progressDraft.cancel();
      await state.draftLaneEventQueue;
      await finalizeSkippedDuplicateAnswerBlockDraft();
      const lanesToCleanup: Array<{ laneName: LaneName; lane: DraftLaneState }> = [
        { laneName: "answer", lane: answerLane },
        { laneName: "reasoning", lane: reasoningLane },
      ];
      for (const { lane } of lanesToCleanup) {
        const stream = lane.stream;
        if (!stream) {
          continue;
        }
        if (isDispatchSuperseded()) {
          await (typeof stream.discard === "function" ? stream.discard() : stream.stop());
          continue;
        }
        if (lane.finalized) {
          await stream.stop();
        } else {
          await stream.clear();
        }
      }
      // Fallback collapse summary (Discord parity): finals that bypass
      // deliverProgressModeFinalAnswer — notably message_tool_only/codex turns
      // whose final is delivered out-of-band — still collapse here. The internal
      // once-guard and progressDraftEverRendered check keep this from
      // double-posting or firing when the window never rendered.
      if (
        streamMode === "progress" &&
        state.sawProgressFinal &&
        !state.dispatchError &&
        !state.hadErrorReplyFailureOrSkip &&
        !isDispatchSuperseded()
      ) {
        await deliverProgressCollapseSummary();
      }
    }
  };

  return { runTelegramReplyTurn };
}
