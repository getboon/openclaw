// Telegram plugin module implements the shared inbound authorization gate
// (fresh messages, edits, channel posts all funnel through it before any
// cache/dedupe side effect), channel-post normalization into the standard
// message shape, and edit recording. Split out of
// bot-handlers.runtime.message-like.ts (its only caller) purely to stay under
// the max-lines cap.
import type { Bot } from "grammy";
import type { Message } from "grammy/types";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { upsertChannelPairingRequest } from "openclaw/plugin-sdk/conversation-runtime";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import { expandTelegramAllowFromWithAccessGroups } from "./access-groups.js";
import { normalizeDmAllowFromWithStore } from "./bot-access.js";
import type { createTelegramEventAuthorization } from "./bot-handlers.runtime.event-auth.js";
import type { createTelegramReplyChainPipeline } from "./bot-handlers.runtime.reply-chain.js";
import type { TelegramInboundGate } from "./bot-handlers.runtime.types.js";
import type { TelegramUpdateKeyContext } from "./bot-updates.js";
import { resolveTelegramForumFlag, withResolvedTelegramForumFlag } from "./bot/helpers.js";
import { enforceTelegramDmAccess, isTelegramDmAccessAllowed } from "./dm-access.js";

export function createTelegramInboundMessageGate(deps: {
  cfg: OpenClawConfig;
  accountId: string;
  allowFrom: Array<string | number> | undefined;
  bot: Bot;
  logger: { warn: (obj: unknown, msg: string) => void; info: (obj: unknown, msg: string) => void };
  shouldSkipUpdate: (ctx: TelegramUpdateKeyContext) => boolean;
  telegramDeps: { upsertChannelPairingRequest?: typeof upsertChannelPairingRequest };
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
}) {
  const {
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
  } = deps;

  const normalizeChannelPostMessage = (post: Message): Message => {
    const chatId = post.chat.id;
    const syntheticFrom = post.sender_chat
      ? {
          id: post.sender_chat.id,
          is_bot: true as const,
          first_name: post.sender_chat.title || "Channel",
          username: post.sender_chat.username,
        }
      : {
          id: chatId,
          is_bot: true as const,
          first_name: post.chat.title || "Channel",
          username: post.chat.username,
        };
    return {
      ...post,
      from: post.from ?? syntheticFrom,
      sender_chat: post.sender_chat ?? post.chat,
      chat: {
        ...post.chat,
        type: "supergroup" as const,
      },
    } as Message;
  };

  // Single authorization gate for every message-like update that can reach the
  // reply-chain cache or dispatch: fresh messages, edits, channel posts. Must run
  // before any cache/dedupe side effect so blocked content is never recorded.
  // dmAccess "challenge" may send a pairing reply; "silent" only decides (edits
  // must never reply).
  const authorizeInboundMessage = async (params: {
    msg: Message;
    chatId: number;
    isGroup: boolean;
    isForum: boolean;
    messageThreadId?: number;
    senderId: string;
    senderUsername: string;
    requireConfiguredGroup: boolean;
    dmAccess: "challenge" | "silent";
  }): Promise<TelegramInboundGate> => {
    const context = await resolveTelegramEventAuthorizationContext({
      chatId: params.chatId,
      isGroup: params.isGroup,
      isForum: params.isForum,
      senderId: params.senderId,
      messageThreadId: params.messageThreadId,
    });
    const {
      dmPolicy,
      resolvedThreadId,
      dmThreadId,
      storeAllowFrom,
      groupConfig,
      topicConfig,
      groupAllowOverride,
      effectiveGroupAllow,
      hasGroupAllowOverride,
    } = context;
    // For DMs, prefer per-DM/topic allowFrom (groupAllowOverride) over account-level allowFrom
    const expandedDmAllowFrom = await expandTelegramAllowFromWithAccessGroups({
      cfg,
      allowFrom: groupAllowOverride ?? allowFrom,
      accountId,
      senderId: params.senderId,
    });
    const effectiveDmAllow = normalizeDmAllowFromWithStore({
      allowFrom: expandedDmAllowFrom,
      storeAllowFrom,
      dmPolicy,
    });

    if (params.requireConfiguredGroup && (!groupConfig || groupConfig.enabled === false)) {
      logVerbose(`Blocked telegram channel ${params.chatId} (channel disabled)`);
      return { allowed: false };
    }

    if (
      shouldSkipGroupMessage({
        isGroup: params.isGroup,
        chatId: params.chatId,
        chatTitle: params.msg.chat.title,
        resolvedThreadId,
        senderId: params.senderId,
        senderUsername: params.senderUsername,
        effectiveGroupAllow,
        hasGroupAllowOverride,
        groupConfig,
        topicConfig,
      })
    ) {
      return { allowed: false };
    }

    if (!params.isGroup) {
      const requireTopic =
        groupConfig && "requireTopic" in groupConfig ? groupConfig.requireTopic : undefined;
      if (requireTopic === true && dmThreadId == null) {
        logVerbose(`Blocked telegram DM ${params.chatId}: requireTopic=true but no topic present`);
        return { allowed: false };
      }
      const dmAuthorized =
        params.dmAccess === "challenge"
          ? await enforceTelegramDmAccess({
              isGroup: params.isGroup,
              dmPolicy,
              msg: params.msg,
              chatId: params.chatId,
              effectiveDmAllow,
              accountId,
              bot,
              logger,
              upsertPairingRequest: telegramDeps.upsertChannelPairingRequest,
            })
          : await isTelegramDmAccessAllowed({
              dmPolicy,
              msg: params.msg,
              chatId: params.chatId,
              effectiveDmAllow,
              accountId,
            });
      if (!dmAuthorized) {
        return { allowed: false };
      }
    }

    return { allowed: true, context, effectiveDmAllow };
  };

  const recordEditedMessageForReplyChain = async (params: {
    ctxForDedupe: TelegramUpdateKeyContext;
    msg: Message;
    requireConfiguredGroup: boolean;
  }) => {
    if (shouldSkipUpdate(params.ctxForDedupe)) {
      return;
    }
    const msg = params.msg;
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
    const gate = await authorizeInboundMessage({
      msg: normalizedMsg,
      chatId: normalizedMsg.chat.id,
      isGroup,
      isForum,
      messageThreadId: normalizedMsg.message_thread_id,
      senderId: normalizedMsg.from?.id != null ? String(normalizedMsg.from.id) : "",
      senderUsername: normalizedMsg.from?.username ?? "",
      requireConfiguredGroup: params.requireConfiguredGroup,
      dmAccess: "silent",
    });
    if (!gate.allowed) {
      return;
    }
    const { resolvedThreadId, dmThreadId } = gate.context;
    await recordMessageForReplyChain(normalizedMsg, resolvedThreadId ?? dmThreadId);
  };

  return { normalizeChannelPostMessage, authorizeInboundMessage, recordEditedMessageForReplyChain };
}

export type TelegramInboundMessageGate = ReturnType<typeof createTelegramInboundMessageGate>;
