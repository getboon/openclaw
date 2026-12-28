// Telegram plugin module implements shared types for native command dispatch handlers.
import type { Bot } from "grammy";
import { resolveChannelStreamingBlockEnabled } from "openclaw/plugin-sdk/channel-outbound";
import type {
  OpenClawConfig,
  ReplyToMode,
  TelegramAccountConfig,
} from "openclaw/plugin-sdk/config-contracts";
import { resolveMarkdownTableMode } from "openclaw/plugin-sdk/markdown-table-runtime";
import type { RuntimeEnv } from "openclaw/plugin-sdk/runtime-env";
import type { TelegramNativeCommandRuntime } from "./bot-native-commands.runtime-loaders.js";
import type {
  TelegramChunkMode,
  TelegramNativeCommandContext,
} from "./bot-native-commands.types.js";
import { resolveTelegramThreadSpec } from "./bot/helpers.js";
import { resolveTelegramConversationRoute } from "./conversation-route.js";

export function resolveTelegramNativeCommandDisableBlockStreaming(
  telegramCfg: TelegramAccountConfig,
): boolean | undefined {
  const blockStreamingEnabled = resolveChannelStreamingBlockEnabled(telegramCfg);
  return typeof blockStreamingEnabled === "boolean" ? !blockStreamingEnabled : undefined;
}

export type TelegramNativeCommandRuntimeContext = {
  chatId: number;
  threadSpec: ReturnType<typeof resolveTelegramThreadSpec>;
  route: ReturnType<typeof resolveTelegramConversationRoute>["route"];
  mediaAccess: ReturnType<TelegramNativeCommandRuntime["resolveAgentScopedOutboundMediaAccess"]>;
  tableMode: ReturnType<typeof resolveMarkdownTableMode>;
  chunkMode: TelegramChunkMode;
};

export type TelegramNativeCommandDeliveryBaseOptions = {
  cfg: OpenClawConfig;
  chatId: string;
  accountId: string;
  sessionKeyForInternalHooks?: string;
  policySessionKey?: string;
  mirrorIsGroup?: boolean;
  mirrorGroupId?: string;
  token: string;
  runtime: RuntimeEnv;
  bot: Bot;
  mediaAccess?: ReturnType<TelegramNativeCommandRuntime["resolveAgentScopedOutboundMediaAccess"]>;
  mediaMaxBytes?: number;
  replyToMode: ReplyToMode;
  textLimit: number;
  thread: ReturnType<typeof resolveTelegramThreadSpec>;
  tableMode: ReturnType<typeof resolveMarkdownTableMode>;
  chunkMode: TelegramChunkMode;
  linkPreview?: boolean;
  richMessages?: boolean;
  standardMessages?: boolean;
  defaultReplyToId?: string;
};

// Bundles the per-registration closures `registerTelegramNativeCommands` builds
// over its own params, so the (large) per-command handlers below can stay
// standalone functions instead of nested closures.
export type TelegramNativeCommandRegistrationSetup = {
  peerBotReplyToMode: ReplyToMode;
  shouldSuppressPeerBotCommandLoop: (params: {
    msg: NonNullable<TelegramNativeCommandContext["message"]>;
    botId?: number;
    runtimeCfg: OpenClawConfig;
  }) => boolean;
  admitAuthorizedPeerBotCommand: (params: {
    msg: NonNullable<TelegramNativeCommandContext["message"]>;
    botId?: number;
    isAbortControl: boolean;
    threadId?: number;
    runtimeCfg: OpenClawConfig;
  }) => Promise<boolean>;
  loadFreshRuntimeConfig: () => OpenClawConfig;
  resolveFreshTelegramConfig: (runtimeCfg: OpenClawConfig) => TelegramAccountConfig;
  resolveCommandRuntimeContext: (params: {
    msg: NonNullable<TelegramNativeCommandContext["message"]>;
    runtimeCfg: OpenClawConfig;
    isGroup: boolean;
    isForum: boolean;
    resolvedThreadId?: number;
    senderId?: string;
    topicAgentId?: string;
  }) => Promise<TelegramNativeCommandRuntimeContext | null>;
  buildCommandDeliveryBaseOptions: (params: {
    cfg: OpenClawConfig;
    chatId: string | number;
    accountId: string;
    sessionKeyForInternalHooks?: string;
    policySessionKey?: string;
    mirrorIsGroup?: boolean;
    mirrorGroupId?: string;
    mediaAccess?: ReturnType<TelegramNativeCommandRuntime["resolveAgentScopedOutboundMediaAccess"]>;
    threadSpec: ReturnType<typeof resolveTelegramThreadSpec>;
    tableMode: ReturnType<typeof resolveMarkdownTableMode>;
    chunkMode: TelegramChunkMode;
    linkPreview?: boolean;
    richMessages?: boolean;
    standardMessages?: boolean;
    defaultReplyToId?: string;
  }) => TelegramNativeCommandDeliveryBaseOptions;
  resolveCommandTargetSessionKey: (params: {
    runtimeCfg: OpenClawConfig;
    route: ReturnType<typeof resolveTelegramConversationRoute>["route"];
    chatId: number;
    isGroup: boolean;
    senderId?: string;
    threadSpec: ReturnType<typeof resolveTelegramThreadSpec>;
    botHasTopicsEnabled?: boolean;
    resolveThreadSessionKeys: TelegramNativeCommandRuntime["resolveThreadSessionKeys"];
  }) => string;
};
