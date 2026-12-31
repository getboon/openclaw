// Telegram plugin module implements the final message-like entry points:
// the single authorization gate shared by fresh messages, edits, and channel
// posts (authorizeInboundMessage), the peer-bot/text-fragment/media-group
// admission ordering that funnels a fresh message into processInboundMessage
// (handleInboundMessageLike), and the bot.on("message"/"edited_message"/
// "channel_post"/"edited_channel_post") registrations that normalize updates
// into that shared pipeline.
import type { Bot } from "grammy";
import { isAbortRequestText } from "openclaw/plugin-sdk/command-primitives-runtime";
import type { OpenClawConfig, TelegramGroupConfig } from "openclaw/plugin-sdk/config-contracts";
import { upsertChannelPairingRequest } from "openclaw/plugin-sdk/conversation-runtime";
import { normalizeAccountId } from "openclaw/plugin-sdk/routing";
import { danger } from "openclaw/plugin-sdk/runtime-env";
import type { RuntimeEnv } from "openclaw/plugin-sdk/runtime-env";
import { resolveDefaultTelegramAccountId } from "./accounts.js";
import { withTelegramApiErrorLogging } from "./api-logging.js";
import { createTelegramInboundMessageGate } from "./bot-handlers.runtime.channel-post-gate.js";
import type { createTelegramDispatchPolicy } from "./bot-handlers.runtime.dispatch-policy.js";
import type { createTelegramEventAuthorization } from "./bot-handlers.runtime.event-auth.js";
import type { createTelegramMediaTextBuffers } from "./bot-handlers.runtime.media-text-buffers.js";
import type { createTelegramInboundMessageProcessor } from "./bot-handlers.runtime.process-inbound.js";
import type { createTelegramReplyChainPipeline } from "./bot-handlers.runtime.reply-chain.js";
import type { createTelegramSessionAdmission } from "./bot-handlers.runtime.session-admission.js";
import type {
  BufferedMediaGroupEntry,
  InboundTelegramEvent,
  TextFragmentEntry,
} from "./bot-handlers.runtime.types.js";
import { buildSyntheticContext } from "./bot-handlers.synthetic-message.js";
import {
  isTelegramSpooledReplayUpdate,
  recordTelegramMessageProcessingResult,
} from "./bot-processing-outcome.js";
import type { TelegramUpdateKeyContext } from "./bot-updates.js";
import {
  resolveTelegramBotHasTopicsEnabled,
  resolveTelegramForumFlag,
  TelegramPairingStoreReadError,
  withResolvedTelegramForumFlag,
} from "./bot/helpers.js";
import type { TelegramDeferredAdmissionCallback } from "./deferred-admission.js";
import type { TelegramMessageDispatchReplayClaim } from "./message-dispatch-dedupe.js";
import {
  buildTelegramPeerBotAdmissionKey,
  type createTelegramPeerBotAdmissionCoordinator,
} from "./peer-bot-admission.js";
import { shouldSuppressTelegramPeerBotTurn } from "./peer-bot-loop.js";
import { resolveTelegramStandardFragmentFrame } from "./standard-text.js";

const TELEGRAM_PEER_BOT_MAX_ACTIVE_TEXT_BATCHES = 4;

export function createTelegramMessageLikeHandlers(deps: {
  cfg: OpenClawConfig;
  accountId: string;
  allowFrom: Array<string | number> | undefined;
  bot: Bot;
  logger: { warn: (obj: unknown, msg: string) => void; info: (obj: unknown, msg: string) => void };
  runtime: RuntimeEnv;
  shouldSkipUpdate: (ctx: TelegramUpdateKeyContext) => boolean;
  telegramDeps: {
    getRuntimeConfig: () => OpenClawConfig;
    upsertChannelPairingRequest?: typeof upsertChannelPairingRequest;
  };
  peerBotAdmission: ReturnType<typeof createTelegramPeerBotAdmissionCoordinator>;
  mediaGroupBuffer: Map<string, BufferedMediaGroupEntry>;
  textFragmentBuffer: Map<string, TextFragmentEntry>;
  TELEGRAM_TEXT_FRAGMENT_START_THRESHOLD_CHARS: number;
  getChat: ReturnType<typeof createTelegramEventAuthorization>["getChat"];
  resolveTelegramEventAuthorizationContext: ReturnType<
    typeof createTelegramEventAuthorization
  >["resolveTelegramEventAuthorizationContext"];
  shouldSkipGroupMessage: ReturnType<
    typeof createTelegramReplyChainPipeline
  >["shouldSkipGroupMessage"];
  recordMessageForReplyChain: ReturnType<
    typeof createTelegramReplyChainPipeline
  >["recordMessageForReplyChain"];
  resolveTelegramSessionState: ReturnType<
    typeof createTelegramSessionAdmission
  >["resolveTelegramSessionState"];
  resolveMediaDownloadMentionAdmission: ReturnType<
    typeof createTelegramSessionAdmission
  >["resolveMediaDownloadMentionAdmission"];
  normalizePromptContextMinTimestampMs: ReturnType<
    typeof createTelegramDispatchPolicy
  >["normalizePromptContextMinTimestampMs"];
  promptContextBoundaryOptions: ReturnType<
    typeof createTelegramDispatchPolicy
  >["promptContextBoundaryOptions"];
  claimMessageDispatchDedupe: ReturnType<
    typeof createTelegramDispatchPolicy
  >["claimMessageDispatchDedupe"];
  releaseDispatchDedupeKeys: ReturnType<
    typeof createTelegramDispatchPolicy
  >["releaseDispatchDedupeKeys"];
  buildTextFragmentBufferKey: ReturnType<
    typeof createTelegramDispatchPolicy
  >["buildTextFragmentBufferKey"];
  listFramedTextFragmentEntries: ReturnType<
    typeof createTelegramDispatchPolicy
  >["listFramedTextFragmentEntries"];
  createSpooledReplayParticipantForBufferedWork: ReturnType<
    typeof createTelegramDispatchPolicy
  >["createSpooledReplayParticipantForBufferedWork"];
  settleSpooledReplayParticipants: ReturnType<
    typeof createTelegramDispatchPolicy
  >["settleSpooledReplayParticipants"];
  buildFailedProcessingResult: ReturnType<
    typeof createTelegramDispatchPolicy
  >["buildFailedProcessingResult"];
  dropTextFragmentEntry: ReturnType<typeof createTelegramMediaTextBuffers>["dropTextFragmentEntry"];
  processInboundMessage: ReturnType<
    typeof createTelegramInboundMessageProcessor
  >["processInboundMessage"];
  resolvePromptContextAmbientWatermark: ReturnType<
    typeof createTelegramSessionAdmission
  >["resolvePromptContextAmbientWatermark"];
}) {
  const {
    cfg,
    accountId,
    allowFrom,
    bot,
    logger,
    runtime,
    shouldSkipUpdate,
    telegramDeps,
    peerBotAdmission,
    mediaGroupBuffer,
    textFragmentBuffer,
    TELEGRAM_TEXT_FRAGMENT_START_THRESHOLD_CHARS,
    getChat,
    resolveTelegramEventAuthorizationContext,
    shouldSkipGroupMessage,
    recordMessageForReplyChain,
    resolveTelegramSessionState,
    resolveMediaDownloadMentionAdmission,
    normalizePromptContextMinTimestampMs,
    promptContextBoundaryOptions,
    claimMessageDispatchDedupe,
    releaseDispatchDedupeKeys,
    buildTextFragmentBufferKey,
    listFramedTextFragmentEntries,
    createSpooledReplayParticipantForBufferedWork,
    settleSpooledReplayParticipants,
    buildFailedProcessingResult,
    dropTextFragmentEntry,
    processInboundMessage,
    resolvePromptContextAmbientWatermark,
  } = deps;

  const { normalizeChannelPostMessage, authorizeInboundMessage, recordEditedMessageForReplyChain } =
    createTelegramInboundMessageGate({
      cfg,
      accountId,
      allowFrom,
      bot,
      logger,
      shouldSkipUpdate,
      telegramDeps,
      getChat,
      resolveTelegramEventAuthorizationContext,
      shouldSkipGroupMessage,
      recordMessageForReplyChain,
    });

  const handleInboundMessageLike = async (event: InboundTelegramEvent) => {
    let dispatchDedupeKeys: TelegramMessageDispatchReplayClaim[] = [];
    let pendingPeerBotAdmission: TelegramDeferredAdmissionCallback | undefined;
    try {
      if (shouldSkipUpdate(event.ctxForDedupe)) {
        return;
      }
      const gate = await authorizeInboundMessage({
        msg: event.msg,
        chatId: event.chatId,
        isGroup: event.isGroup,
        isForum: event.isForum,
        messageThreadId: event.messageThreadId,
        senderId: event.senderId,
        senderUsername: event.senderUsername,
        requireConfiguredGroup: event.requireConfiguredGroup,
        dmAccess: "challenge",
      });
      if (!gate.allowed) {
        return;
      }
      const { effectiveDmAllow } = gate;
      const {
        dmPolicy,
        resolvedThreadId,
        dmThreadId,
        storeAllowFrom,
        groupConfig,
        topicConfig,
        effectiveGroupAllow,
      } = gate.context;

      const inboundRuntimeCfg = telegramDeps.getRuntimeConfig();
      const sessionState = resolveTelegramSessionState({
        chatId: event.chatId,
        isGroup: event.isGroup,
        isForum: event.isForum,
        messageThreadId: event.messageThreadId,
        resolvedThreadId,
        botHasTopicsEnabled: resolveTelegramBotHasTopicsEnabled(event.ctx.me),
        senderId: event.senderId,
        runtimeCfg: inboundRuntimeCfg,
      });
      const promptContextMinTimestampMs = normalizePromptContextMinTimestampMs(
        sessionState.sessionEntry?.sessionStartedAt,
      );
      const promptContextAmbientWatermark = resolvePromptContextAmbientWatermark({
        chatId: event.chatId,
        isGroup: event.isGroup,
        resolvedThreadId,
        sessionKey: sessionState.sessionKey,
        storePath: sessionState.storePath,
      });

      const dispatchDedupe = await claimMessageDispatchDedupe(event.msg, event.ctx.me?.id);
      if (!dispatchDedupe.process) {
        return;
      }
      dispatchDedupeKeys = dispatchDedupe.keys;
      const isPeerBotEvent = event.msg.from?.is_bot === true && event.msg.sender_chat == null;
      const botMentionAdmission = isPeerBotEvent
        ? await resolveMediaDownloadMentionAdmission({
            ctx: event.ctx,
            msg: event.msg,
            chatId: event.chatId,
            isGroup: event.isGroup,
            isForum: event.isForum,
            resolvedThreadId,
            dmThreadId,
            senderId: event.senderId,
            effectiveGroupAllow,
            effectiveDmAllow,
            groupConfig: event.isGroup
              ? (groupConfig as TelegramGroupConfig | undefined) // SAFETY: isGroup is the discriminant.
              : undefined,
            topicConfig,
          })
        : undefined;
      const deferPeerBotMediaGroupAdmission = isPeerBotEvent && Boolean(event.msg.media_group_id);
      const eventText = typeof event.msg.text === "string" ? event.msg.text : undefined;
      const isPeerBotAbortControl =
        isPeerBotEvent &&
        eventText !== undefined &&
        isAbortRequestText(eventText, { botUsername: event.ctx.me?.username });
      const eventStandardFragment =
        isPeerBotEvent && eventText !== undefined
          ? resolveTelegramStandardFragmentFrame(eventText)
          : undefined;
      const textFragmentKey = buildTextFragmentBufferKey({
        chatId: event.chatId,
        threadId: resolvedThreadId ?? dmThreadId,
        senderId: event.senderId || "unknown",
        frameBatchId: eventStandardFragment?.batchId,
      });
      const textFragmentBaseKey = buildTextFragmentBufferKey({
        chatId: event.chatId,
        threadId: resolvedThreadId ?? dmThreadId,
        senderId: event.senderId || "unknown",
      });
      const activeFramedBatches = isPeerBotEvent
        ? listFramedTextFragmentEntries(textFragmentBaseKey)
        : [];
      if (isPeerBotEvent) {
        if (eventStandardFragment?.kind === "abort") {
          const abortedBatch = textFragmentBuffer.get(textFragmentKey);
          if (abortedBatch) {
            await dropTextFragmentEntry(abortedBatch);
          }
          releaseDispatchDedupeKeys(dispatchDedupeKeys);
          return;
        }
        if (eventStandardFragment?.kind === "start") {
          const sameBatch = textFragmentBuffer.get(textFragmentKey);
          if (sameBatch) {
            await dropTextFragmentEntry(sameBatch);
          }
          const retireCount = Math.max(
            0,
            activeFramedBatches.length - TELEGRAM_PEER_BOT_MAX_ACTIVE_TEXT_BATCHES + 1,
          );
          for (const entry of activeFramedBatches.slice(0, retireCount)) {
            await dropTextFragmentEntry(entry);
          }
        } else if (
          eventStandardFragment !== undefined &&
          !textFragmentBuffer.has(textFragmentKey)
        ) {
          // Lost or retired batches cannot own admission or message-cache state.
          releaseDispatchDedupeKeys(dispatchDedupeKeys);
          return;
        }
      }
      const mediaGroupKey = event.msg.media_group_id
        ? `media:${event.chatId}:${resolvedThreadId ?? dmThreadId ?? "main"}:${event.msg.media_group_id}`
        : undefined;
      const deferPeerBotTextFragmentAdmission =
        isPeerBotEvent &&
        eventText !== undefined &&
        !eventText.trim().startsWith("/") &&
        !isPeerBotAbortControl &&
        (eventText.length >= TELEGRAM_TEXT_FRAGMENT_START_THRESHOLD_CHARS ||
          eventStandardFragment?.kind === "start" ||
          textFragmentBuffer.has(textFragmentKey));
      const deferStandalonePeerBehindFrames =
        isPeerBotEvent &&
        eventStandardFragment === undefined &&
        !isPeerBotAbortControl &&
        !deferPeerBotMediaGroupAdmission &&
        activeFramedBatches.length > 0;
      const deferPeerBotBufferedAdmission =
        deferPeerBotMediaGroupAdmission ||
        deferPeerBotTextFragmentAdmission ||
        deferStandalonePeerBehindFrames;
      const recordCurrentMessage = async () =>
        await recordMessageForReplyChain(event.msg, resolvedThreadId ?? dmThreadId);
      let currentMessageRecorded = false;
      const isFirstBufferedPeerBotEvent =
        (deferPeerBotMediaGroupAdmission &&
          mediaGroupKey !== undefined &&
          !mediaGroupBuffer.has(mediaGroupKey)) ||
        (deferPeerBotTextFragmentAdmission && !textFragmentBuffer.has(textFragmentKey)) ||
        deferStandalonePeerBehindFrames;
      const shouldReservePeerBotAdmission =
        isPeerBotEvent &&
        // Abort controls must bypass ordering so they can cancel the reservation
        // they would otherwise wait behind.
        !isPeerBotAbortControl &&
        (botMentionAdmission === "accepted" ||
          botMentionAdmission === "deferred" ||
          deferPeerBotBufferedAdmission) &&
        (!deferPeerBotBufferedAdmission || isFirstBufferedPeerBotEvent);
      const peerBotAdmissionKey = isPeerBotEvent
        ? buildTelegramPeerBotAdmissionKey({
            accountId,
            chatId: event.chatId,
            threadId: resolvedThreadId ?? dmThreadId,
            senderId: event.senderId,
            receiverId: event.ctx.me?.id,
          })
        : undefined;
      const orderedPeerBotAdmission =
        shouldReservePeerBotAdmission && peerBotAdmissionKey
          ? peerBotAdmission.reserve(
              peerBotAdmissionKey,
              async (admitted) =>
                admitted && shouldSuppressTelegramPeerBotTurn({ ctx: event.ctx, cfg, accountId }),
            )
          : undefined;
      const shouldFinalizePeerBotAdmission =
        orderedPeerBotAdmission !== undefined ||
        botMentionAdmission === "deferred" ||
        deferPeerBotBufferedAdmission;
      let afterAdmissionShouldDrop: TelegramDeferredAdmissionCallback | undefined =
        shouldFinalizePeerBotAdmission
          ? async (admitted: boolean, cacheMessage = true) => {
              if (orderedPeerBotAdmission && (await orderedPeerBotAdmission(admitted))) {
                return true;
              }
              if (cacheMessage && !currentMessageRecorded) {
                await recordCurrentMessage();
                currentMessageRecorded = true;
              }
              return false;
            }
          : undefined;
      pendingPeerBotAdmission = afterAdmissionShouldDrop ?? orderedPeerBotAdmission;
      const routeNeedsLateAdmission =
        sessionState.bindingMode.kind === "configured" ||
        (event.isGroup &&
          sessionState.route.matchedBy === "default" &&
          normalizeAccountId(sessionState.route.accountId) !==
            normalizeAccountId(resolveDefaultTelegramAccountId(sessionState.runtimeCfg)));
      const canFinalizePeerBotBeforeMedia =
        botMentionAdmission === "accepted" &&
        !deferPeerBotBufferedAdmission &&
        !routeNeedsLateAdmission;
      if (afterAdmissionShouldDrop && canFinalizePeerBotBeforeMedia) {
        if (await afterAdmissionShouldDrop(true)) {
          releaseDispatchDedupeKeys(dispatchDedupeKeys);
          return;
        }
        pendingPeerBotAdmission = undefined;
        afterAdmissionShouldDrop = undefined;
      }
      if (!afterAdmissionShouldDrop && !currentMessageRecorded) {
        await recordCurrentMessage();
        currentMessageRecorded = true;
      }
      const processInboundParams: Parameters<typeof processInboundMessage>[0] = {
        ctx: event.ctx,
        msg: event.msg,
        chatId: event.chatId,
        isGroup: event.isGroup,
        isForum: event.isForum,
        resolvedThreadId,
        dmThreadId,
        dmPolicy,
        storeAllowFrom,
        senderId: event.senderId,
        effectiveGroupAllow,
        effectiveDmAllow,
        // SAFETY: event.isGroup is the runtime discriminant TS can't see through the union.
        groupConfig: event.isGroup ? (groupConfig as TelegramGroupConfig | undefined) : undefined,
        topicConfig,
        sendOversizeWarning: event.sendOversizeWarning,
        oversizeLogMessage: event.oversizeLogMessage,
        afterAdmissionShouldDrop,
        onAdmissionCallbackChanged: (callback) => {
          pendingPeerBotAdmission = callback;
        },
        peerBotAdmissionKey,
        mentionAdmissionAccepted: botMentionAdmission === "accepted",
        dispatchDedupeKeys,
        ...promptContextBoundaryOptions(promptContextMinTimestampMs, promptContextAmbientWatermark),
      };
      if (deferStandalonePeerBehindFrames) {
        // Wait off the Telegram sequential lane so the framed batch's end can
        // arrive, while preserving admission order for this standalone turn.
        const spooledReplayParticipant = createSpooledReplayParticipantForBufferedWork(
          `peer-standalone:${peerBotAdmissionKey}:${event.msg.message_id}`,
        );
        void (async () => {
          try {
            await processInboundMessage({
              ...processInboundParams,
              ...(spooledReplayParticipant ? { spooledReplayParticipant } : {}),
            });
            if (spooledReplayParticipant) {
              settleSpooledReplayParticipants([spooledReplayParticipant], { kind: "completed" });
            }
          } catch (err) {
            releaseDispatchDedupeKeys(dispatchDedupeKeys, err);
            await afterAdmissionShouldDrop?.(false, false);
            if (spooledReplayParticipant) {
              settleSpooledReplayParticipants(
                [spooledReplayParticipant],
                buildFailedProcessingResult(err),
              );
            }
            runtime.error?.(danger(`${event.errorMessage}: ${String(err)}`));
          }
        })();
        return;
      }
      await processInboundMessage(processInboundParams);
    } catch (err) {
      releaseDispatchDedupeKeys(dispatchDedupeKeys, err);
      try {
        await pendingPeerBotAdmission?.(false, false);
      } catch (cleanupErr) {
        runtime.error?.(
          danger(`${event.errorMessage} admission cleanup failed: ${String(cleanupErr)}`),
        );
      }
      runtime.error?.(danger(`${event.errorMessage}: ${String(err)}`));
      const spooledReplay = isTelegramSpooledReplayUpdate(event.ctx.update);
      if (err instanceof TelegramPairingStoreReadError || spooledReplay) {
        recordTelegramMessageProcessingResult({ kind: "failed-retryable", error: err });
        // Spooled replays are durably retried; live updates get one apology
        // because they are acked without replay.
        if (spooledReplay) {
          return;
        }
        await withTelegramApiErrorLogging({
          operation: "sendMessage",
          runtime,
          fn: () =>
            bot.api.sendMessage(
              event.chatId,
              "⚠️ Couldn't process this message, please try again in a moment.",
              {
                reply_parameters: {
                  message_id: event.msg.message_id,
                  allow_sending_without_reply: true,
                },
              },
            ),
        }).catch(() => {});
      }
    }
  };

  const registerTelegramMessageHandlers = () => {
    bot.on("message", async (ctx) => {
      const msg = ctx.message;
      if (!msg) {
        return;
      }
      // Bot-authored message updates can be echoed back by Telegram. Skip them here
      // and rely on the dedicated channel_post handler for channel-originated posts.
      if (msg.from?.id != null && msg.from.id === ctx.me?.id) {
        return;
      }
      const isGroup = msg.chat.type === "group" || msg.chat.type === "supergroup";
      const isForum = await resolveTelegramForumFlag({
        chatId: msg.chat.id,
        chatType: msg.chat.type,
        isGroup,
        isForum: msg.chat.is_forum,
        isTopicMessage: msg.is_topic_message,
        getChat,
      });
      const normalizedMsg = withResolvedTelegramForumFlag(msg, isForum);
      await handleInboundMessageLike({
        ctxForDedupe: ctx,
        ctx: buildSyntheticContext(ctx, normalizedMsg),
        msg: normalizedMsg,
        chatId: normalizedMsg.chat.id,
        isGroup,
        isForum,
        messageThreadId: normalizedMsg.message_thread_id,
        senderId: normalizedMsg.from?.id != null ? String(normalizedMsg.from.id) : "",
        senderUsername: normalizedMsg.from?.username ?? "",
        requireConfiguredGroup: false,
        sendOversizeWarning: true,
        oversizeLogMessage: "media exceeds size limit",
        errorMessage: "handler failed",
      });
    });

    bot.on("edited_message", async (ctx) => {
      const msg = ctx.editedMessage;
      if (!msg) {
        return;
      }
      await recordEditedMessageForReplyChain({
        ctxForDedupe: ctx,
        msg,
        requireConfiguredGroup: false,
      });
    });

    // Handle channel posts — enables bot-to-bot communication via Telegram channels.
    // Telegram bots cannot see other bot messages in groups, but CAN in channels.
    // This handler normalizes channel_post updates into the standard message pipeline.
    bot.on("channel_post", async (ctx) => {
      const post = ctx.channelPost;
      if (!post) {
        return;
      }

      const chatId = post.chat.id;
      const syntheticMsg = normalizeChannelPostMessage(post);

      await handleInboundMessageLike({
        ctxForDedupe: ctx,
        ctx: buildSyntheticContext(ctx, syntheticMsg),
        msg: syntheticMsg,
        chatId,
        isGroup: true,
        isForum: false,
        senderId:
          post.sender_chat?.id != null
            ? String(post.sender_chat.id)
            : post.from?.id != null
              ? String(post.from.id)
              : "",
        senderUsername: post.sender_chat?.username ?? post.from?.username ?? "",
        requireConfiguredGroup: true,
        sendOversizeWarning: false,
        oversizeLogMessage: "channel post media exceeds size limit",
        errorMessage: "channel_post handler failed",
      });
    });

    bot.on("edited_channel_post", async (ctx) => {
      const post = ctx.editedChannelPost;
      if (!post) {
        return;
      }
      await recordEditedMessageForReplyChain({
        ctxForDedupe: ctx,
        msg: normalizeChannelPostMessage(post),
        requireConfiguredGroup: true,
      });
    });
  };

  return { registerTelegramMessageHandlers };
}
