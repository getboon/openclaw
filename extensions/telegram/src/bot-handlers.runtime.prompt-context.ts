// Telegram plugin module implements prompt-context assembly: turning cached
// reply-chain nodes plus the session transcript into the ordered
// TelegramPromptContextEntry[] processMessage() attaches to a turn, and the
// reply-chain media hydration that feeds it. Split out of
// bot-handlers.runtime.reply-chain.ts (its only caller) purely to stay under
// the max-lines cap; it has no other callers.
import type { Bot } from "grammy";
import type { Message } from "grammy/types";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { DEFAULT_GROUP_HISTORY_LIMIT } from "openclaw/plugin-sdk/reply-history";
import { stripInlineDirectiveTagsForDelivery } from "openclaw/plugin-sdk/text-chunking";
import type { TelegramMediaRuntimeOptions } from "./accounts.js";
import { hasInboundMedia, resolveInboundMediaFileId } from "./bot-handlers.media.js";
import type { createTelegramSessionAdmission } from "./bot-handlers.runtime.session-admission.js";
import type { PromptContextMessageSelection } from "./bot-handlers.runtime.types.js";
import type { TelegramMediaRef } from "./bot-message-context.js";
import type {
  TelegramMessageContextOptions,
  TelegramPromptContextEntry,
} from "./bot-message-context.types.js";
import { resolveMedia } from "./bot/delivery.resolve-media.js";
import { getTelegramTextParts, resolveTelegramBotHasTopicsEnabled } from "./bot/helpers.js";
import type { TelegramContext } from "./bot/types.js";
import { isTelegramHistoryEntryAfterAmbientWatermark } from "./group-history-window.js";
import {
  buildTelegramConversationContext,
  createTelegramMessageCache,
  isTelegramSessionBoundaryCommandText,
  type TelegramCachedMessageNode,
  type TelegramReplyChainEntry,
} from "./message-cache.js";
import { buildTelegramSessionTranscriptPromptMessages } from "./session-transcript-context.js";

type TelegramPromptContextMessageForDedupe = {
  body?: unknown;
  timestamp_ms?: unknown;
};

function resolvePromptContextTextDedupeKey(
  message: TelegramPromptContextMessageForDedupe,
): string | undefined {
  if (typeof message.body !== "string") {
    return undefined;
  }
  const visibleBody = stripInlineDirectiveTagsForDelivery(message.body).text.trim();
  if (!visibleBody) {
    return undefined;
  }
  if (typeof message.timestamp_ms !== "number" || !Number.isFinite(message.timestamp_ms)) {
    return undefined;
  }
  return `${message.timestamp_ms}:${visibleBody}`;
}

export function createTelegramPromptContextBuilder(deps: {
  cfg: OpenClawConfig;
  accountId: string;
  telegramCfg: { historyLimit?: number };
  logger: { warn: (obj: unknown, msg: string) => void };
  bot: Bot;
  mediaMaxBytes: number;
  mediaRuntimeWithAbort: TelegramMediaRuntimeOptions & { abortSignal?: AbortSignal };
  messageCache: ReturnType<typeof createTelegramMessageCache>;
  resolveTelegramSessionState: ReturnType<
    typeof createTelegramSessionAdmission
  >["resolveTelegramSessionState"];
}) {
  const {
    cfg,
    accountId,
    telegramCfg,
    logger,
    bot,
    mediaMaxBytes,
    mediaRuntimeWithAbort,
    messageCache,
    resolveTelegramSessionState,
  } = deps;

  const toReplyChainEntry = (
    node: TelegramCachedMessageNode,
    media?: TelegramMediaRef,
  ): TelegramReplyChainEntry => {
    const { sourceMessage: _sourceMessage, ...entry } = node;
    if (!media?.path) {
      return entry;
    }
    const { mediaRef: _mediaRef, ...entryWithoutProviderMediaRef } = entry;
    return {
      ...entryWithoutProviderMediaRef,
      mediaPath: media.path,
      mediaKind: media.kind,
      ...(media?.contentType ? { mediaType: media.contentType } : {}),
    };
  };

  const toPromptContextMessage = (
    node: TelegramCachedMessageNode,
    flags?: { replyTarget?: boolean },
    media?: TelegramMediaRef,
  ) => ({
    message_id: node.messageId,
    thread_id: node.threadId,
    sender: node.sender,
    sender_id: node.senderId,
    sender_username: node.senderUsername,
    timestamp_ms: node.timestamp,
    body: node.body,
    media_type: media?.contentType ?? node.mediaType,
    media_path: media?.path,
    media_ref: media?.path ? undefined : node.mediaRef,
    reply_to_id: node.replyToId,
    is_reply_target: flags?.replyTarget === true ? true : undefined,
  });

  const buildPromptContextForMessage = async (
    ctx: TelegramContext,
    msg: Message,
    replyChainNodes: TelegramCachedMessageNode[],
    options?: TelegramMessageContextOptions,
    mediaByMessageId?: ReadonlyMap<string, TelegramMediaRef>,
    selectedMessageIds?: PromptContextMessageSelection,
  ): Promise<TelegramPromptContextEntry[]> => {
    const isGroup = msg.chat.type === "group" || msg.chat.type === "supergroup";
    const groupHistoryLimit = Math.max(
      0,
      telegramCfg.historyLimit ??
        cfg.messages?.groupChat?.historyLimit ??
        DEFAULT_GROUP_HISTORY_LIMIT,
    );
    const messageId = typeof msg.message_id === "number" ? String(msg.message_id) : undefined;
    const currentNode = await messageCache.get({
      accountId,
      chatId: msg.chat.id,
      messageId,
    });
    const threadId =
      options?.promptContextThreadId ??
      (currentNode?.threadId ? Number(currentNode.threadId) : undefined);
    const sessionBeforeTimestampMs =
      options?.receivedAtMs ?? (msg.date ? msg.date * 1000 : undefined);
    const isSessionBoundaryMessage = isTelegramSessionBoundaryCommandText(
      getTelegramTextParts(msg).text,
    );
    const sessionPromptMessages =
      isGroup || isSessionBoundaryMessage
        ? []
        : await buildTelegramSessionTranscriptPromptMessages({
            ...resolveTelegramSessionState({
              chatId: msg.chat.id,
              isGroup: false,
              isForum: false,
              messageThreadId: msg.message_thread_id,
              botHasTopicsEnabled: resolveTelegramBotHasTopicsEnabled(ctx.me),
              senderId: msg.from?.id,
            }),
            limit: 10,
            ...(sessionBeforeTimestampMs !== undefined
              ? { beforeTimestampMs: sessionBeforeTimestampMs }
              : {}),
            ...(options?.promptContextMinTimestampMs !== undefined
              ? { minTimestampMs: options.promptContextMinTimestampMs }
              : {}),
          });
    const conversationContext =
      isGroup && groupHistoryLimit <= 0
        ? []
        : await buildTelegramConversationContext({
            cache: messageCache,
            messageId,
            accountId,
            chatId: msg.chat.id,
            ...(Number.isFinite(threadId) ? { threadId } : {}),
            replyChainNodes,
            recentLimit: isGroup ? groupHistoryLimit : 10,
            replyTargetWindowSize: 2,
            ...(options?.promptContextMinTimestampMs !== undefined
              ? { minTimestampMs: options.promptContextMinTimestampMs }
              : {}),
            ...(isGroup && options?.promptContextAmbientWatermark !== undefined
              ? {
                  includeNode: (
                    node: TelegramCachedMessageNode,
                    flags?: { replyTarget?: boolean },
                  ) =>
                    // Explicit reply targets stay visible so the current turn is not shown
                    // as a reply to invisible transcript-owned text.
                    flags?.replyTarget === true ||
                    isTelegramHistoryEntryAfterAmbientWatermark(
                      node,
                      options.promptContextAmbientWatermark,
                    ),
                }
              : {}),
          });
    const conversationContextById = new Map(
      conversationContext.flatMap((entry) =>
        entry.node.messageId ? [[entry.node.messageId, entry] as const] : [],
      ),
    );
    for (const [selectedMessageId, selection] of selectedMessageIds ?? []) {
      if (selection === "exclude") {
        conversationContextById.delete(selectedMessageId);
        continue;
      }
      if (selectedMessageId === messageId || conversationContextById.has(selectedMessageId)) {
        continue;
      }
      const node = await messageCache.get({
        accountId,
        chatId: msg.chat.id,
        messageId: selectedMessageId,
      });
      if (node?.messageId) {
        conversationContextById.set(node.messageId, { node });
      }
    }
    const cachePromptMessages = Array.from(conversationContextById.values()).map((entry) =>
      toPromptContextMessage(
        entry.node,
        { replyTarget: entry.isReplyTarget },
        entry.node.messageId ? mediaByMessageId?.get(entry.node.messageId) : undefined,
      ),
    );
    const cacheTextKeys = new Set(
      cachePromptMessages
        .map((message) => resolvePromptContextTextDedupeKey(message))
        .filter((key) => key !== undefined),
    );
    const sessionOnlyPromptMessages = sessionPromptMessages.filter((message) => {
      const key = resolvePromptContextTextDedupeKey(message);
      return key === undefined || !cacheTextKeys.has(key);
    });
    const promptMessages = [...sessionOnlyPromptMessages, ...cachePromptMessages].toSorted(
      (left, right) => (left.timestamp_ms ?? 0) - (right.timestamp_ms ?? 0),
    );
    return promptMessages.length > 0
      ? [
          {
            label: "Conversation context",
            source: sessionOnlyPromptMessages.length > 0 ? "session" : "telegram",
            type: "chat_window",
            payload: {
              order: "chronological",
              relation: "selected_for_current_message",
              messages: promptMessages,
            },
          },
        ]
      : [];
  };

  const resolveReplyMediaForChain = async (
    ctx: TelegramContext,
    chain: TelegramCachedMessageNode[],
    shouldHydrateMedia: (node: TelegramCachedMessageNode, index: number) => Promise<boolean>,
  ): Promise<{ replyMedia: TelegramMediaRef[]; replyChain: TelegramReplyChainEntry[] }> => {
    const replyMedia: TelegramMediaRef[] = [];
    const replyChain: TelegramReplyChainEntry[] = [];
    for (const [index, node] of chain.entries()) {
      let mediaRef: TelegramMediaRef | undefined;
      const replyFileId = resolveInboundMediaFileId(node.sourceMessage);
      if (
        replyFileId &&
        hasInboundMedia(node.sourceMessage) &&
        (await shouldHydrateMedia(node, index))
      ) {
        try {
          const media = await resolveMedia({
            ctx: {
              message: node.sourceMessage,
              me: ctx.me,
              getFile: async () => await bot.api.getFile(replyFileId),
            },
            maxBytes: mediaMaxBytes,
            ...mediaRuntimeWithAbort,
          });
          mediaRef = media
            ? {
                kind: media.kind,
                path: media.path,
                ...(media.contentType ? { contentType: media.contentType } : {}),
                ...(media.stickerMetadata ? { stickerMetadata: media.stickerMetadata } : {}),
              }
            : undefined;
        } catch (err) {
          logger.warn(
            { chatId: ctx.message.chat.id, error: String(err) },
            "reply media fetch failed",
          );
        }
      }
      if (mediaRef) {
        replyMedia.push(mediaRef);
      }
      replyChain.push(toReplyChainEntry(node, mediaRef));
    }
    return { replyMedia, replyChain };
  };

  return {
    toReplyChainEntry,
    toPromptContextMessage,
    buildPromptContextForMessage,
    resolveReplyMediaForChain,
  };
}

export type TelegramPromptContextBuilder = ReturnType<typeof createTelegramPromptContextBuilder>;
