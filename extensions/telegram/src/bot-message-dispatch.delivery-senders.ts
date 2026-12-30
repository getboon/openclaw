// Telegram plugin module implements the outbound send funnel for
// dispatchTelegramMessage: quote/peer-implicit-reply targeting, durable vs.
// streaming delivery, prompt-context recording, and the answer-lane
// materialize-before-rotation path that finalizes a still-open draft before a
// later block/final takes the lane over. Every function here reads and
// writes the shared per-turn state object.
import type { Bot } from "grammy";
import type { Message } from "grammy/types";
import {
  createOutboundPayloadPlan,
  createPreviewMessageReceipt,
  deriveDurableFinalDeliveryRequirements,
  projectOutboundPayloadPlanForDelivery,
  resolveTranscriptBackedChannelFinalText,
} from "openclaw/plugin-sdk/channel-outbound";
import type {
  OpenClawConfig,
  ReplyToMode,
  TelegramAccountConfig,
} from "openclaw/plugin-sdk/config-contracts";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { resolveMarkdownTableMode } from "openclaw/plugin-sdk/markdown-table-runtime";
import { resolveAgentScopedOutboundMediaAccess } from "openclaw/plugin-sdk/media-runtime";
import { resolveChunkMode } from "openclaw/plugin-sdk/reply-dispatch-runtime";
import type { ReplyPayload } from "openclaw/plugin-sdk/reply-payload";
import { isSingleUseReplyToMode } from "openclaw/plugin-sdk/reply-reference";
import { logVerbose, type RuntimeEnv } from "openclaw/plugin-sdk/runtime-env";
import { readLatestAssistantTextByIdentity } from "openclaw/plugin-sdk/session-transcript-runtime";
import { stripInlineDirectiveTagsForDelivery } from "openclaw/plugin-sdk/text-chunking";
import type { TelegramBotDeps } from "./bot-deps.js";
import type { TelegramMessageContext } from "./bot-message-context.js";
import {
  mirrorTelegramAssistantReplyToTranscript,
  type CurrentTurnTranscriptFinal,
  type TelegramTranscriptMirrorPayload,
} from "./bot-message-dispatch.session-transcript.js";
import type { TelegramDispatchTurnState } from "./bot-message-dispatch.turn-state.js";
import type { FreshTelegramSessionEntryLoader } from "./bot-message-dispatch.types.js";
import { deliverReplies, emitTelegramMessageSentHooks } from "./bot/delivery.js";
import type { TelegramNativeQuoteCandidateByMessageId } from "./bot/native-quote.js";
import type { TelegramInlineButtons } from "./button-types.js";
import { isTelegramDeliveryErrorVisible } from "./delivery-error.js";
import { telegramInboundEventDelivery } from "./inbound-event-delivery.js";
import {
  createLaneDeliveryStateTracker,
  createLaneTextDeliverer,
  type DraftLaneState,
  type LaneDeliveryResult,
  type LaneName,
} from "./lane-delivery.js";
import {
  recordOutboundMessageForPromptContext,
  withTelegramPromptContextTimestampMs,
} from "./outbound-message-context.js";
import { createTelegramPromptContextProjectionSequence } from "./prompt-context-projection.js";
import { editMessageTelegram } from "./send.js";

export function createTelegramDeliverySenders(
  state: TelegramDispatchTurnState,
  deps: {
    cfg: OpenClawConfig;
    route: TelegramMessageContext["route"];
    ctxPayload: TelegramMessageContext["ctxPayload"];
    chatId: TelegramMessageContext["chatId"];
    isGroup: boolean;
    historyKey: TelegramMessageContext["historyKey"];
    threadSpec: TelegramMessageContext["threadSpec"];
    msg: TelegramMessageContext["msg"];
    opts: { token: string; mediaMaxMb?: number };
    runtime: RuntimeEnv;
    bot: Bot;
    mediaAccess: ReturnType<typeof resolveAgentScopedOutboundMediaAccess>;
    telegramCfg: TelegramAccountConfig;
    effectiveReplyToMode: ReplyToMode;
    textLimit: number;
    tableMode: ReturnType<typeof resolveMarkdownTableMode>;
    chunkMode: ReturnType<typeof resolveChunkMode>;
    inboundFromBot: boolean;
    replyQuoteMessageId?: number;
    replyQuoteText?: string;
    replyQuotePosition?: number;
    replyQuoteEntities?: Message["entities"];
    replyQuoteByMessageId: TelegramNativeQuoteCandidateByMessageId;
    sendRecordVoice: () => Promise<void>;
    implicitQuoteReplyTargetId: string | undefined;
    currentMessageIdForQuoteReply: string | undefined;
    durableReasoningPayloadsEnabled: boolean;
    silentErrorReplies: boolean;
    telegramDeps: TelegramBotDeps;
    lanes: Record<LaneName, DraftLaneState>;
    answerLane: DraftLaneState;
    flushDraftLane: (lane: DraftLaneState) => Promise<void>;
    isDispatchSuperseded: () => boolean;
    loadFreshSessionEntry: FreshTelegramSessionEntryLoader;
    dispatchStartedAt: number;
  },
) {
  const {
    cfg,
    route,
    ctxPayload,
    chatId,
    isGroup,
    historyKey,
    threadSpec,
    msg,
    opts,
    runtime,
    bot,
    mediaAccess,
    telegramCfg,
    effectiveReplyToMode,
    textLimit,
    tableMode,
    chunkMode,
    inboundFromBot,
    replyQuoteMessageId,
    replyQuoteText,
    replyQuotePosition,
    replyQuoteEntities,
    replyQuoteByMessageId,
    sendRecordVoice,
    implicitQuoteReplyTargetId,
    currentMessageIdForQuoteReply,
    durableReasoningPayloadsEnabled,
    silentErrorReplies,
    telegramDeps,
    lanes,
    answerLane,
    flushDraftLane,
    isDispatchSuperseded,
    loadFreshSessionEntry,
    dispatchStartedAt,
  } = deps;

  const deliveryState = createLaneDeliveryStateTracker();
  const beginDeliveryCorrelation = () =>
    telegramInboundEventDelivery.begin(
      ctxPayload.SessionKey,
      {
        outboundTo: historyKey || String(chatId),
        outboundAccountId: route.accountId,
        markInboundEventDelivered: () => {
          deliveryState.markDelivered();
        },
      },
      { inboundEventKind: ctxPayload.InboundEventKind },
    );
  const endTelegramInboundEventDeliveryCorrelation = beginDeliveryCorrelation();
  const sessionKey = ctxPayload.SessionKey;
  const transcriptMirrorTurnId = `${chatId}:${ctxPayload.MessageSid ?? msg.message_id ?? dispatchStartedAt}`;
  const resolveCurrentTurnTranscriptFinal = async (): Promise<
    CurrentTurnTranscriptFinal | undefined
  > => {
    if (!sessionKey) {
      return undefined;
    }
    if (state.currentTurnTranscriptFinal) {
      return state.currentTurnTranscriptFinal;
    }
    try {
      const { entry: sessionEntry, storePath } = loadFreshSessionEntry(route.agentId, sessionKey);
      if (!sessionEntry?.sessionId) {
        return undefined;
      }
      const latest = await readLatestAssistantTextByIdentity({
        agentId: route.agentId,
        sessionId: sessionEntry.sessionId,
        sessionKey,
        storePath,
      });
      if (!latest?.timestamp || latest.timestamp < dispatchStartedAt) {
        return undefined;
      }
      state.currentTurnTranscriptFinal = {
        text: latest.text,
        timestamp: latest.timestamp,
      };
      return state.currentTurnTranscriptFinal;
    } catch (err) {
      logVerbose(`telegram transcript final candidate lookup failed: ${formatErrorMessage(err)}`);
      return undefined;
    }
  };
  const resolveCurrentTurnTranscriptFinalText = async (): Promise<string | undefined> =>
    (await resolveCurrentTurnTranscriptFinal())?.text;
  const normalizePromptContextTimestampText = (text: string): string =>
    stripInlineDirectiveTagsForDelivery(text).text.trim();
  const resolvePromptContextTimestampMs = async (text: string): Promise<number | undefined> => {
    const final = await resolveCurrentTurnTranscriptFinal();
    if (
      !final ||
      normalizePromptContextTimestampText(final.text) !== normalizePromptContextTimestampText(text)
    ) {
      return undefined;
    }
    return final.timestamp;
  };
  const deliveryBaseOptions = {
    chatId: String(chatId),
    accountId: route.accountId,
    sessionKeyForInternalHooks: ctxPayload.SessionKey,
    mirrorIsGroup: isGroup,
    mirrorGroupId: isGroup ? String(chatId) : undefined,
    token: opts.token,
    runtime,
    bot,
    mediaAccess,
    mediaMaxBytes:
      (opts.mediaMaxMb ?? telegramCfg.mediaMaxMb ?? cfg.agents?.defaults?.mediaMaxMb ?? 100) *
      1024 *
      1024,
    replyToMode: effectiveReplyToMode,
    textLimit,
    thread: threadSpec,
    tableMode,
    chunkMode,
    richMessages: telegramCfg.richMessages,
    // Peer bots only observe standard Bot API messages, not rich draft updates.
    standardMessages: inboundFromBot,
    linkPreview: telegramCfg.linkPreview,
    replyQuoteMessageId,
    replyQuoteText,
    replyQuotePosition,
    replyQuoteEntities,
    replyQuoteByMessageId,
    transcriptMirror: sessionKey
      ? async (payload: TelegramTranscriptMirrorPayload) => {
          const idempotencyKey = `telegram-final:${sessionKey}:${transcriptMirrorTurnId}:${state.transcriptMirrorSequence++}`;
          await mirrorTelegramAssistantReplyToTranscript({
            cfg,
            idempotencyKey,
            loadFreshSessionEntry,
            route,
            sessionKey,
            payload,
          });
        }
      : undefined,
  };

  const applyPeerImplicitReply = (payload: ReplyPayload): ReplyPayload => {
    if (
      !inboundFromBot ||
      effectiveReplyToMode === "off" ||
      !ctxPayload.MessageSid ||
      payload.replyToId != null ||
      (isSingleUseReplyToMode(effectiveReplyToMode) && !state.peerImplicitReplyAvailable)
    ) {
      return payload;
    }
    return { ...payload, replyToId: ctxPayload.MessageSid, replyToIdSource: "implicit" };
  };
  const commitPeerImplicitReply = (payload: ReplyPayload) => {
    if (payload.replyToIdSource === "implicit" && isSingleUseReplyToMode(effectiveReplyToMode)) {
      state.peerImplicitReplyAvailable = false;
    }
  };

  const applyTextToPayload = (payload: ReplyPayload, text: string): ReplyPayload => {
    if (payload.text === text) {
      return payload;
    }
    return { ...payload, text };
  };
  const applyQuoteReplyTarget = (payload: ReplyPayload): ReplyPayload => {
    if (
      !implicitQuoteReplyTargetId ||
      !currentMessageIdForQuoteReply ||
      payload.replyToId !== currentMessageIdForQuoteReply ||
      payload.replyToTag ||
      payload.replyToCurrent
    ) {
      return payload;
    }
    return { ...payload, replyToId: implicitQuoteReplyTargetId };
  };
  const normalizeDeliveryPayload = (payload: ReplyPayload): ReplyPayload | undefined => {
    const keepReasoningLane = payload.isReasoning === true && durableReasoningPayloadsEnabled;
    const payloadForPlan = keepReasoningLane ? { ...payload } : payload;
    if (keepReasoningLane) {
      delete payloadForPlan.isReasoning;
    }
    const normalized = projectOutboundPayloadPlanForDelivery(
      createOutboundPayloadPlan([payloadForPlan], {
        cfg,
        sessionKey: ctxPayload.SessionKey,
        surface: "telegram",
      }),
    )[0];
    return normalized;
  };
  const usesNativeTelegramQuote = (payload: ReplyPayload): boolean => {
    if (replyQuoteText != null) {
      return true;
    }
    return payload.replyToId != null && replyQuoteByMessageId[payload.replyToId] != null;
  };
  const sendPayload = async (
    payload: ReplyPayload,
    options?: { durable?: boolean; silent?: boolean; mirrorTranscript?: boolean },
  ) => {
    if (isDispatchSuperseded()) {
      return false;
    }
    const deliverablePayload = applyQuoteReplyTarget(payload);
    const addressedPayload = applyPeerImplicitReply(deliverablePayload);
    const transportPayload = inboundFromBot
      ? {
          ...addressedPayload,
          channelData: {
            ...addressedPayload.channelData,
            telegram: {
              // SAFETY: channelData.telegram is a plugin-defined free-form bag at this boundary.
              ...(addressedPayload.channelData?.telegram as Record<string, unknown> | undefined),
              standardMessage: true,
            },
          },
        }
      : addressedPayload;
    const promptContextTimestampMs =
      options?.durable && deliverablePayload.text
        ? await resolvePromptContextTimestampMs(deliverablePayload.text)
        : undefined;
    const effectivePayload = withTelegramPromptContextTimestampMs(
      transportPayload,
      promptContextTimestampMs,
    );
    const silent = options?.silent ?? (silentErrorReplies && payload.isError === true);
    const durableDelivery = telegramDeps.deliverInboundReplyWithMessageSendContext;
    if (options?.durable && durableDelivery) {
      const durable = await durableDelivery({
        cfg,
        channel: "telegram",
        to: String(chatId),
        accountId: route.accountId,
        agentId: route.agentId,
        ctxPayload,
        payload: effectivePayload,
        info: { kind: "final" },
        replyToMode: effectiveReplyToMode,
        threadId: threadSpec.id,
        formatting: {
          textLimit,
          tableMode,
          chunkMode,
        },
        silent,
        requiredCapabilities: deriveDurableFinalDeliveryRequirements({
          payload: effectivePayload,
          replyToId: effectivePayload.replyToId,
          threadId: threadSpec.id,
          silent,
          payloadTransport: true,
          extraCapabilities: {
            nativeQuote: usesNativeTelegramQuote(effectivePayload),
          },
        }),
      });
      if (durable.status === "failed") {
        if (durable.sentBeforeError) {
          commitPeerImplicitReply(transportPayload);
          deliveryState.markDelivered();
          state.terminalReplyVisible = true;
        }
        throw durable.error;
      }
      if (durable.status === "handled_visible") {
        commitPeerImplicitReply(transportPayload);
        deliveryState.markDelivered();
        state.terminalReplyVisible = true;
        return true;
      }
      if (durable.status === "handled_no_send") {
        return false;
      }
    }
    let result: Awaited<ReturnType<typeof deliverReplies>>;
    try {
      result = await (telegramDeps.deliverReplies ?? deliverReplies)({
        ...deliveryBaseOptions,
        // The collapse bar is a cosmetic activity digest, not an assistant
        // message: pass mirrorTranscript:false so it never enters the session
        // transcript (the model must not read it back as its own prior turn).
        // Discord parity: its summary bar (reply-delivery.ts deliverDiscordReply)
        // has no transcript-mirror seam either. Real finals keep the default.
        transcriptMirror:
          options?.durable && options?.mirrorTranscript !== false
            ? deliveryBaseOptions.transcriptMirror
            : undefined,
        replies: [effectivePayload],
        onVoiceRecording: sendRecordVoice,
        silent,
        mediaLoader: telegramDeps.loadWebMedia,
      });
    } catch (error) {
      if (isTelegramDeliveryErrorVisible(error)) {
        commitPeerImplicitReply(transportPayload);
        deliveryState.markDelivered();
        if (options?.durable) {
          state.terminalReplyVisible = true;
        }
      }
      throw error;
    }
    if (result.delivered) {
      commitPeerImplicitReply(transportPayload);
      deliveryState.markDelivered();
      if (options?.durable) {
        state.terminalReplyVisible = true;
      }
    }
    return result.delivered;
  };
  // The deliverer records prompt context itself via createPromptContextSequence
  // for results it produced; this hook only emits sent-hooks and mirrors the
  // transcript, so callers that hand-build a preview-finalized result (bypassing
  // the deliverer) must record prompt context explicitly before calling this.
  const emitPreviewFinalizedHook = async (result: LaneDeliveryResult) => {
    if (isDispatchSuperseded() || result.kind !== "preview-finalized") {
      return;
    }
    (telegramDeps.emitTelegramMessageSentHooks ?? emitTelegramMessageSentHooks)({
      sessionKeyForInternalHooks: deliveryBaseOptions.sessionKeyForInternalHooks,
      chatId: deliveryBaseOptions.chatId,
      accountId: deliveryBaseOptions.accountId,
      content: result.delivery.content,
      success: true,
      messageId: result.delivery.messageId,
      isGroup: deliveryBaseOptions.mirrorIsGroup,
      groupId: deliveryBaseOptions.mirrorGroupId,
    });
    if (deliveryBaseOptions.transcriptMirror && result.delivery.content) {
      void deliveryBaseOptions
        .transcriptMirror({ text: result.delivery.content })
        .catch((err: unknown) => {
          logVerbose(
            `telegram preview-finalized transcriptMirror failed: ${formatErrorMessage(err)}`,
          );
        });
    }
  };
  const createPromptContextSequence = () =>
    createTelegramPromptContextProjectionSequence({
      record: async (record) =>
        await (
          telegramDeps.recordOutboundMessageForPromptContext ??
          recordOutboundMessageForPromptContext
        )({
          cfg,
          account: { accountId: route.accountId },
          chatId: deliveryBaseOptions.chatId,
          message: { message_id: record.messageId },
          messageId: record.messageId,
          ...(record.text !== undefined ? { text: record.text } : {}),
          ...(record.projection !== undefined
            ? { promptContextProjection: record.projection }
            : {}),
          ...(threadSpec.id !== undefined ? { messageThreadId: threadSpec.id } : {}),
        }),
    });
  const recordFinalizedPreviewPromptContext = async (content: string, messageId: number) => {
    const sequence = createPromptContextSequence();
    await sequence.accept({ messageId, text: content });
    await sequence.finish();
  };
  const finalizeSkippedDuplicateAnswerBlockDraft = async () => {
    if (
      !state.skippedDuplicateAnswerBlockDraftDelivery ||
      state.queuedFinal ||
      state.dispatchError ||
      isDispatchSuperseded() ||
      answerLane.finalized
    ) {
      return;
    }
    const stream = answerLane.stream;
    const content = answerLane.lastPartialText;
    if (!stream || !content) {
      return;
    }
    await stream.stop();
    const messageId = stream.messageId();
    if (typeof messageId !== "number") {
      if (stream.sendMayHaveLanded?.()) {
        answerLane.finalized = true;
        deliveryState.markDelivered();
      }
      return;
    }
    answerLane.finalized = true;
    deliveryState.markDelivered();
    await recordFinalizedPreviewPromptContext(content, messageId);
    await emitPreviewFinalizedHook({
      kind: "preview-finalized",
      delivery: {
        content,
        messageId,
        buttonsAttached: false,
        receipt: createPreviewMessageReceipt({ id: messageId }),
      },
    });
  };
  const deliverLaneText = createLaneTextDeliverer({
    lanes,
    applyTextToPayload,
    sendPayload,
    flushDraftLane,
    stopDraftLane: async (lane) => {
      await lane.stream?.stop();
    },
    clearDraftLane: async (lane) => {
      await lane.stream?.clear();
    },
    editStreamMessage: async ({ messageId, text, buttons }) => {
      if (isDispatchSuperseded()) {
        return;
      }
      await (telegramDeps.editMessageTelegram ?? editMessageTelegram)(chatId, messageId, text, {
        api: bot.api,
        cfg,
        accountId: route.accountId,
        linkPreview: telegramCfg.linkPreview,
        buttons,
      });
    },
    createPromptContextSequence,
    resolveFinalTextCandidate: () => resolveCurrentTurnTranscriptFinalText(),
    log: logVerbose,
    markDelivered: () => {
      deliveryState.markDelivered();
    },
  });
  state.materializeAnswerLaneBeforeRotation = async () => {
    if (
      !state.lastAnswerBlockPayload ||
      !answerLane.stream ||
      !answerLane.hasStreamedMessage ||
      answerLane.finalized ||
      state.activeAnswerDraftIsToolProgressOnly
    ) {
      return false;
    }
    const text =
      answerLane.lastPartialText || state.lastAnswerPartialText || state.lastAnswerBlockText;
    if (!text?.trim()) {
      return false;
    }
    // Skipped duplicate blocks must materialize before the next draft takes over.
    const wasSkippedDuplicate = state.skippedDuplicateAnswerBlockDraftDelivery;
    state.skippedDuplicateAnswerBlockDraftDelivery = false;
    const deliveredText = answerLane.stream.lastDeliveredText?.();
    const messageId = answerLane.stream.messageId();
    if (
      !state.lastAnswerBlockButtons &&
      !wasSkippedDuplicate &&
      deliveredText === text.trimEnd() &&
      typeof messageId === "number"
    ) {
      await answerLane.stream.stop();
      answerLane.finalized = true;
      deliveryState.markDelivered();
      // deliveredText === text.trimEnd() per the guard above: what was shown
      // already matches the logical content, so there is no prefix to reconcile.
      await recordFinalizedPreviewPromptContext(deliveredText, messageId);
      await emitPreviewFinalizedHook({
        kind: "preview-finalized",
        delivery: {
          content: text,
          messageId,
          receipt: createPreviewMessageReceipt({ id: messageId }),
        },
      });
      return true;
    }
    const result = await deliverLaneText({
      laneName: "answer",
      text,
      payload: state.lastAnswerBlockPayload,
      infoKind: "block",
      buttons: state.lastAnswerBlockButtons,
      finalizePreview: true,
      durable: false,
    });
    await emitPreviewFinalizedHook(result);
    return result.kind !== "skipped";
  };
  const resolveTranscriptBackedFinalText = async (text: string): Promise<string> => {
    const candidate = await resolveCurrentTurnTranscriptFinal();
    return await resolveTranscriptBackedChannelFinalText({
      finalText: text,
      resolveCandidateText: async () => candidate?.text,
    });
  };

  return {
    deliveryState,
    beginDeliveryCorrelation,
    endTelegramInboundEventDeliveryCorrelation,
    deliveryBaseOptions,
    resolveCurrentTurnTranscriptFinal,
    resolveCurrentTurnTranscriptFinalText,
    applyPeerImplicitReply,
    commitPeerImplicitReply,
    applyTextToPayload,
    normalizeDeliveryPayload,
    sendPayload,
    emitPreviewFinalizedHook,
    finalizeSkippedDuplicateAnswerBlockDraft,
    deliverLaneText,
    resolveTranscriptBackedFinalText,
  };
}

export type { TelegramInlineButtons };
