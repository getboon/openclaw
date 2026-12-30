// Telegram plugin module implements per-chat session-state resolution and
// group mention-admission gating. Grouped together because mention admission
// resolves its activation/requireMention policy through the same session
// route (agent/session key) that resolveTelegramSessionState derives, and both
// feed the buffered-entry cancellation helpers they share.
import type { Message } from "grammy/types";
import {
  buildMentionRegexes,
  implicitMentionKindWhen,
  matchesMentionWithExplicit,
  resolveInboundMentionDecision,
} from "openclaw/plugin-sdk/channel-inbound";
import { resolveStoredModelOverride } from "openclaw/plugin-sdk/command-auth-native";
import { hasControlCommand } from "openclaw/plugin-sdk/command-detection";
import type {
  OpenClawConfig,
  TelegramGroupConfig,
  TelegramTopicConfig,
} from "openclaw/plugin-sdk/config-contracts";
import { resolveThreadSessionKeys } from "openclaw/plugin-sdk/routing";
import {
  getSessionEntry,
  listSessionEntries,
  readAmbientTranscriptWatermark,
  resolveAmbientTranscriptWatermarkKey,
  resolveStorePath,
} from "openclaw/plugin-sdk/session-store-runtime";
import type { NormalizedAllowFrom } from "./bot-access.js";
import { firstDefined } from "./bot-access.js";
import { resolveDefaultModelForAgent } from "./bot-handlers.agent.runtime.js";
import type {
  BufferedMediaGroupEntry,
  TelegramMentionAdmission,
  TextFragmentEntry,
} from "./bot-handlers.runtime.types.js";
import type { TelegramAmbientTranscriptWatermark } from "./bot-message-context.types.js";
import type {
  TelegramMessageProcessingResult,
  TelegramSpooledReplayDeferredParticipant,
} from "./bot-processing-outcome.js";
import {
  resolveTelegramForumThreadId,
  getTelegramTextParts,
  hasBotMention,
  resolveTelegramBotHasTopicsEnabled,
  shouldUseTelegramDmThreadSession,
} from "./bot/helpers.js";
import type { TelegramContext } from "./bot/types.js";
import {
  resolveTelegramConversationBaseSessionKey,
  resolveTelegramConversationRoute,
} from "./conversation-route.js";
import { isTelegramForumServiceMessage } from "./forum-service-message.js";
import { resolveTelegramCommandIngressAuthorization } from "./ingress.js";
import type { TelegramMessageDispatchReplayClaim } from "./message-dispatch-dedupe.js";
import type { TelegramThreadSpec } from "./thread-spec.js";

export function createTelegramSessionAdmission(deps: {
  telegramDeps: {
    getRuntimeConfig: () => OpenClawConfig;
    getSessionEntry?: typeof getSessionEntry;
    resolveStorePath: typeof resolveStorePath;
    resolveAmbientTranscriptWatermarkKey?: typeof resolveAmbientTranscriptWatermarkKey;
    readAmbientTranscriptWatermark?: typeof readAmbientTranscriptWatermark;
  };
  accountId: string;
  resolveTelegramGroupConfig: (
    chatId: number | string,
    threadId: number | undefined,
  ) => { groupConfig?: TelegramGroupConfig; topicConfig?: TelegramTopicConfig };
  resolveGroupActivation: (params: {
    sessionKey: string;
    agentId: string;
    cfg: OpenClawConfig;
  }) => boolean | undefined;
  resolveGroupRequireMention: (chatId: number | string) => boolean | undefined;
  logger: { info: (obj: unknown, msg: string) => void };
  releaseDispatchDedupeKeys: (
    claims: readonly TelegramMessageDispatchReplayClaim[],
    error?: unknown,
  ) => void;
  settleSpooledReplayParticipants: (
    participants: readonly TelegramSpooledReplayDeferredParticipant[],
    result: TelegramMessageProcessingResult,
  ) => void;
}) {
  const {
    telegramDeps,
    accountId,
    resolveTelegramGroupConfig,
    resolveGroupActivation,
    resolveGroupRequireMention,
    logger,
    releaseDispatchDedupeKeys,
    settleSpooledReplayParticipants,
  } = deps;

  const resolveTelegramSessionState = (params: {
    chatId: number | string;
    isGroup: boolean;
    isForum: boolean;
    messageThreadId?: number;
    resolvedThreadId?: number;
    botHasTopicsEnabled?: boolean;
    senderId?: string | number;
    runtimeCfg?: OpenClawConfig;
  }): {
    agentId: string;
    sessionEntry: ReturnType<typeof getSessionEntry>;
    bindingMode: ReturnType<typeof resolveTelegramConversationRoute>["bindingMode"];
    route: ReturnType<typeof resolveTelegramConversationRoute>["route"];
    runtimeCfg: OpenClawConfig;
    sessionKey: string;
    storePath: string;
    model?: string;
  } => {
    const runtimeCfg = params.runtimeCfg ?? telegramDeps.getRuntimeConfig();
    const resolvedThreadId =
      params.resolvedThreadId ??
      resolveTelegramForumThreadId({
        isForum: params.isForum,
        messageThreadId: params.messageThreadId,
      });
    const dmThreadId = !params.isGroup ? params.messageThreadId : undefined;
    const topicThreadId = resolvedThreadId ?? dmThreadId;
    const { topicConfig } = resolveTelegramGroupConfig(params.chatId, topicThreadId);
    // Mirrors resolveTelegramThreadSpec's branching but reuses the
    // already-resolved (possibly caller-overridden) resolvedThreadId/dmThreadId
    // above instead of re-deriving from raw isForum/messageThreadId inputs.
    const threadSpec: TelegramThreadSpec = params.isGroup
      ? resolvedThreadId === undefined
        ? { scope: "none" }
        : { id: resolvedThreadId, scope: "forum" }
      : dmThreadId === undefined
        ? { scope: "dm" }
        : { id: dmThreadId, scope: "dm" };
    const { route, bindingMode } = resolveTelegramConversationRoute({
      cfg: runtimeCfg,
      accountId,
      chatId: params.chatId,
      isGroup: params.isGroup,
      threadSpec,
      senderId: params.senderId,
      topicAgentId: topicConfig?.agentId,
    });
    const baseSessionKey = resolveTelegramConversationBaseSessionKey({
      cfg: runtimeCfg,
      route,
      chatId: params.chatId,
      isGroup: params.isGroup,
      senderId: params.senderId,
    });
    const threadKeys =
      shouldUseTelegramDmThreadSession({
        dmThreadId,
        botHasTopicsEnabled: params.botHasTopicsEnabled,
      }) && dmThreadId != null
        ? resolveThreadSessionKeys({ baseSessionKey, threadId: `${params.chatId}:${dmThreadId}` })
        : null;
    const sessionKey = threadKeys?.sessionKey ?? baseSessionKey;
    const storePath = telegramDeps.resolveStorePath(runtimeCfg.session?.store, {
      agentId: route.agentId,
    });
    const entry = (telegramDeps.getSessionEntry ?? getSessionEntry)({ storePath, sessionKey });
    const store = Object.fromEntries(
      listSessionEntries({ storePath }).map(({ sessionKey: key, entry: value }) => [key, value]),
    );
    const routeState = { bindingMode, route, runtimeCfg };
    const storedOverride = resolveStoredModelOverride({
      sessionEntry: entry,
      sessionStore: store,
      sessionKey,
      defaultProvider: resolveDefaultModelForAgent({
        cfg: runtimeCfg,
        agentId: route.agentId,
      }).provider,
    });
    if (storedOverride) {
      return {
        ...routeState,
        agentId: route.agentId,
        sessionEntry: entry,
        sessionKey,
        storePath,
        model: storedOverride.provider
          ? `${storedOverride.provider}/${storedOverride.model}`
          : storedOverride.model,
      };
    }
    const provider = entry?.modelProvider?.trim();
    const model = entry?.model?.trim();
    if (provider && model) {
      return {
        ...routeState,
        agentId: route.agentId,
        sessionEntry: entry,
        sessionKey,
        storePath,
        model: `${provider}/${model}`,
      };
    }
    const modelCfg = runtimeCfg.agents?.defaults?.model;
    return {
      ...routeState,
      agentId: route.agentId,
      sessionEntry: entry,
      sessionKey,
      storePath,
      model: typeof modelCfg === "string" ? modelCfg : modelCfg?.primary,
    };
  };

  const resolvePromptContextAmbientWatermark = (params: {
    chatId: number | string;
    isGroup: boolean;
    resolvedThreadId?: number;
    sessionKey: string;
    storePath: string;
  }): TelegramAmbientTranscriptWatermark | undefined => {
    if (!params.isGroup) {
      return undefined;
    }
    const key = (
      telegramDeps.resolveAmbientTranscriptWatermarkKey ?? resolveAmbientTranscriptWatermarkKey
    )({
      channel: "telegram",
      accountId,
      conversationId: String(params.chatId),
      ...(params.resolvedThreadId !== undefined ? { threadId: params.resolvedThreadId } : {}),
    });
    return (telegramDeps.readAmbientTranscriptWatermark ?? readAmbientTranscriptWatermark)({
      storePath: params.storePath,
      sessionKey: params.sessionKey,
      key,
    });
  };

  const mediaMayNeedDownloadForMentionDetection = (msg: Message): boolean => {
    const textParts = getTelegramTextParts(msg);
    if (textParts.text.trim()) {
      return false;
    }
    const documentMime = msg.document?.mime_type?.split(";")[0]?.trim().toLowerCase();
    return Boolean(msg.audio ?? msg.voice ?? documentMime?.startsWith("audio/"));
  };

  const resolveMediaDownloadMentionAdmission = async (params: {
    ctx: TelegramContext;
    msg: Message;
    chatId: number;
    isGroup: boolean;
    isForum: boolean;
    resolvedThreadId?: number;
    dmThreadId?: number;
    senderId: string;
    effectiveGroupAllow: NormalizedAllowFrom;
    effectiveDmAllow: NormalizedAllowFrom;
    groupConfig?: TelegramGroupConfig;
    topicConfig?: TelegramTopicConfig;
  }): Promise<TelegramMentionAdmission> => {
    const {
      ctx,
      msg,
      chatId,
      isGroup,
      isForum,
      resolvedThreadId,
      dmThreadId,
      senderId,
      effectiveGroupAllow,
      effectiveDmAllow,
      groupConfig,
      topicConfig,
    } = params;
    if (!isGroup) {
      return "accepted";
    }
    const runtimeCfg = telegramDeps.getRuntimeConfig();
    const sessionState = resolveTelegramSessionState({
      chatId,
      isGroup,
      isForum,
      resolvedThreadId,
      messageThreadId: resolvedThreadId ?? dmThreadId,
      senderId,
      runtimeCfg,
    });
    const activationOverride = resolveGroupActivation({
      sessionKey: sessionState.sessionKey,
      agentId: sessionState.agentId,
      cfg: runtimeCfg,
    });
    const requireMention = firstDefined(
      topicConfig?.requireMention,
      activationOverride,
      groupConfig?.requireMention,
      resolveGroupRequireMention(chatId),
    );
    if (!requireMention) {
      return "accepted";
    }

    const botUsername = ctx.me?.username?.trim().toLowerCase();
    const mentionRegexes = buildMentionRegexes(runtimeCfg, sessionState.agentId);
    const messageTextParts = getTelegramTextParts(msg);
    const hasAnyMention = messageTextParts.entities.some((ent) => ent.type === "mention");
    const explicitlyMentioned = botUsername ? hasBotMention(msg, botUsername) : false;
    const wasMentioned = matchesMentionWithExplicit({
      text: messageTextParts.text,
      mentionRegexes,
      explicit: {
        hasAnyMention,
        isExplicitlyMentioned: explicitlyMentioned,
        canResolveExplicit: Boolean(botUsername),
      },
    });
    const botId = ctx.me?.id;
    const replyFromId = msg.reply_to_message?.from?.id;
    const replyToBotMessage = botId != null && replyFromId === botId;
    const isReplyToServiceMessage =
      replyToBotMessage && isTelegramForumServiceMessage(msg.reply_to_message);
    const implicitMentionKinds = implicitMentionKindWhen(
      "reply_to_bot",
      replyToBotMessage && !isReplyToServiceMessage,
    );
    const canDetectMention = Boolean(botUsername) || mentionRegexes.length > 0;
    const hasControlCommandInMessage = hasControlCommand(messageTextParts.text, runtimeCfg, {
      botUsername,
    });
    const commandGate = await resolveTelegramCommandIngressAuthorization({
      accountId,
      cfg: runtimeCfg,
      dmPolicy: "pairing",
      isGroup,
      chatId,
      resolvedThreadId,
      senderId,
      effectiveDmAllow,
      effectiveGroupAllow,
      ownerAccess: { ownerList: [], senderIsOwner: false },
      eventKind: "message",
      allowTextCommands: true,
      hasControlCommand: hasControlCommandInMessage,
      modeWhenAccessGroupsOff: "allow",
      includeDmAllowForGroupCommands: false,
    });
    const mentionDecision = resolveInboundMentionDecision({
      facts: {
        canDetectMention,
        wasMentioned,
        hasAnyMention,
        implicitMentionKinds,
      },
      policy: {
        isGroup,
        requireMention: true,
        allowTextCommands: true,
        hasControlCommand: hasControlCommandInMessage,
        commandAuthorized: commandGate.authorized,
      },
    });
    if (!mentionDecision.shouldSkip) {
      return "accepted";
    }
    if (mediaMayNeedDownloadForMentionDetection(msg)) {
      return "deferred";
    }
    logger.info({ chatId, reason: "no-mention" }, "skipping group media before download");
    return "skipped";
  };

  const releasePeerBotAdmissionCancellation = (entry: { cancelPeerBotAdmission?: () => void }) => {
    entry.cancelPeerBotAdmission?.();
    entry.cancelPeerBotAdmission = undefined;
  };

  const completeCanceledBufferedEntry = (
    entry: Pick<
      BufferedMediaGroupEntry | TextFragmentEntry,
      "dispatchDedupeKeys" | "spooledReplayParticipants" | "peerBotCancellationCleanupComplete"
    >,
  ) => {
    if (entry.peerBotCancellationCleanupComplete) {
      return;
    }
    entry.peerBotCancellationCleanupComplete = true;
    releaseDispatchDedupeKeys(entry.dispatchDedupeKeys);
    settleSpooledReplayParticipants(entry.spooledReplayParticipants, { kind: "skipped" });
  };

  return {
    resolveTelegramSessionState,
    resolvePromptContextAmbientWatermark,
    mediaMayNeedDownloadForMentionDetection,
    resolveMediaDownloadMentionAdmission,
    releasePeerBotAdmissionCancellation,
    completeCanceledBufferedEntry,
  };
}

export type TelegramSessionAdmission = ReturnType<typeof createTelegramSessionAdmission>;
