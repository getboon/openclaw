// Telegram plugin module implements bot native commands behavior.
import {
  listNativeCommandSpecs,
  listNativeCommandSpecsForConfig,
} from "openclaw/plugin-sdk/command-auth-native";
import type { OpenClawConfig, TelegramAccountConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveMarkdownTableMode } from "openclaw/plugin-sdk/markdown-table-runtime";
import { resolveAgentRoute } from "openclaw/plugin-sdk/routing";
import { danger, logVerbose } from "openclaw/plugin-sdk/runtime-env";
import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveTelegramAccount } from "./accounts.js";
import { withTelegramApiErrorLogging } from "./api-logging.js";
import { defaultTelegramNativeCommandDeps } from "./bot-native-command-deps.runtime.js";
import type { TelegramNativeCommandDeps } from "./bot-native-command-deps.runtime.js";
import {
  buildCappedTelegramMenuCommands,
  buildPluginTelegramMenuCommands,
  syncTelegramMenuCommands as syncTelegramMenuCommandsRuntime,
  type TelegramMenuCommand,
} from "./bot-native-command-menu.js";
import {
  isTelegramPeerBotMessage,
  shouldSuppressTelegramBotCommandLoop,
} from "./bot-native-commands.auth.js";
import { createTelegramNativePluginCommandHandler } from "./bot-native-commands.dispatch-plugin.js";
import type { TelegramNativeCommandRegistrationSetup } from "./bot-native-commands.dispatch-shared.js";
import { createTelegramNativeSlashCommandHandler } from "./bot-native-commands.dispatch-slash.js";
import {
  loadTelegramNativeCommandRuntime,
  type TelegramNativeCommandRuntime,
} from "./bot-native-commands.runtime-loaders.js";
import type {
  RegisterTelegramNativeCommandsParams,
  TelegramChunkMode,
  TelegramNativeCommandContext,
} from "./bot-native-commands.types.js";
import {
  buildTelegramThreadParams,
  resolveTelegramThreadSpec,
  shouldUseTelegramDmThreadSession,
} from "./bot/helpers.js";
import {
  normalizeTelegramCommandName,
  resolveTelegramCustomCommands,
  TELEGRAM_COMMAND_NAME_PATTERN,
} from "./command-config.js";
import {
  resolveTelegramConversationBaseSessionKey,
  resolveTelegramConversationRoute,
} from "./conversation-route.js";
import {
  buildTelegramPeerBotAdmissionKey,
  createTelegramPeerBotAdmissionCoordinator,
} from "./peer-bot-admission.js";

export {
  buildTelegramNativeCommandCallbackData,
  parseTelegramNativeCommandCallbackData,
} from "./native-command-callback-data.js";
export type {
  RegisterTelegramHandlerParams,
  RegisterTelegramNativeCommandsParams,
} from "./bot-native-commands.types.js";
export { resolveTelegramNativeCommandDisableBlockStreaming } from "./bot-native-commands.dispatch-shared.js";

export const testing = {
  loadNativeCommandRuntime: loadTelegramNativeCommandRuntime,
};
export { testing as __testing };

export const registerTelegramNativeCommands = ({
  bot,
  cfg,
  runtime,
  accountId,
  telegramCfg,
  allowFrom,
  groupAllowFrom,
  replyToMode,
  textLimit,
  mediaMaxBytes,
  useAccessGroups,
  nativeEnabled,
  nativeSkillsEnabled,
  nativeDisabledExplicit,
  resolveGroupPolicy,
  resolveTelegramGroupConfig,
  shouldSkipUpdate,
  telegramDeps = defaultTelegramNativeCommandDeps,
  opts,
  peerBotAdmission = createTelegramPeerBotAdmissionCoordinator(),
}: RegisterTelegramNativeCommandsParams) => {
  // Peer-bot replies default to explicit threading for Telegram visibility.
  // Operators can still disable the exception with replyToMode: "off".
  const peerBotReplyToMode = opts.replyToMode ?? telegramCfg.replyToMode ?? "all";
  const shouldSuppressPeerBotCommandLoop = (params: {
    msg: NonNullable<TelegramNativeCommandContext["message"]>;
    botId?: number;
    runtimeCfg: OpenClawConfig;
  }): boolean =>
    shouldSuppressTelegramBotCommandLoop({
      msg: params.msg,
      botId: params.botId,
      accountId,
      cfg: params.runtimeCfg,
    });
  const admitAuthorizedPeerBotCommand = async (params: {
    msg: NonNullable<TelegramNativeCommandContext["message"]>;
    botId?: number;
    isAbortControl: boolean;
    threadId?: number;
    runtimeCfg: OpenClawConfig;
  }): Promise<boolean> => {
    if (!isTelegramPeerBotMessage(params.msg) || params.botId == null || !params.msg.from) {
      return false;
    }
    const admissionKey = buildTelegramPeerBotAdmissionKey({
      accountId,
      chatId: params.msg.chat.id,
      threadId: params.threadId,
      senderId: String(params.msg.from.id),
      receiverId: params.botId,
    });
    if (params.isAbortControl) {
      // Authorized stop always cancels buffered peer work, even when loop
      // protection suppresses its command response.
      await peerBotAdmission.cancel(admissionKey);
      if (
        shouldSuppressPeerBotCommandLoop({
          msg: params.msg,
          botId: params.botId,
          runtimeCfg: params.runtimeCfg,
        })
      ) {
        return true;
      }
      return false;
    }
    return await peerBotAdmission.reserve(
      admissionKey,
      (admitted) =>
        admitted &&
        shouldSuppressPeerBotCommandLoop({
          msg: params.msg,
          botId: params.botId,
          runtimeCfg: params.runtimeCfg,
        }),
    )(true);
  };
  const boundRoute =
    nativeEnabled && nativeSkillsEnabled
      ? resolveAgentRoute({ cfg, channel: "telegram", accountId })
      : null;
  if (nativeEnabled && nativeSkillsEnabled && !boundRoute) {
    runtime.log?.(
      "nativeSkillsEnabled is true but no agent route is bound for this Telegram account; skill commands will not appear in the native menu.",
    );
  }
  const skillCommands =
    nativeEnabled && nativeSkillsEnabled && boundRoute
      ? telegramDeps.listSkillCommandsForAgents({
          cfg,
          agentIds: [boundRoute.agentId],
        })
      : [];
  const pluginCommandSpecs =
    (
      telegramDeps.getPluginCommandSpecs ?? defaultTelegramNativeCommandDeps.getPluginCommandSpecs
    )?.("telegram", { config: cfg }) ?? [];
  const resolveTelegramMenuCommandCatalog = (
    activeSkillCommands: typeof skillCommands,
    reservedSkillCommands = activeSkillCommands,
  ) => {
    const nativeCommands = nativeEnabled
      ? listNativeCommandSpecsForConfig(cfg, {
          skillCommands: activeSkillCommands,
          provider: "telegram",
        })
      : [];
    const reservedCommands = new Set(
      listNativeCommandSpecs().map((command) => normalizeTelegramCommandName(command.name)),
    );
    for (const command of reservedSkillCommands) {
      reservedCommands.add(normalizeLowercaseStringOrEmpty(command.name));
    }
    const customResolution = resolveTelegramCustomCommands({
      commands: telegramCfg.customCommands,
      reservedCommands,
    });
    for (const issue of customResolution.issues) {
      runtime.error?.(danger(issue.message));
    }
    const customCommands = customResolution.commands;
    const existingCommands = new Set(
      [
        ...nativeCommands.map((command) => normalizeTelegramCommandName(command.name)),
        ...customCommands.map((command) => command.command),
      ].map((command) => normalizeLowercaseStringOrEmpty(command)),
    );
    for (const command of reservedSkillCommands) {
      existingCommands.add(normalizeTelegramCommandName(command.name));
    }
    const pluginCatalog = buildPluginTelegramMenuCommands({
      specs: pluginCommandSpecs,
      existingCommands,
    });
    for (const issue of pluginCatalog.issues) {
      runtime.error?.(danger(issue));
    }
    const allCommandsFull: TelegramMenuCommand[] = [
      ...nativeCommands
        .map((command): TelegramMenuCommand | null => {
          const normalized = normalizeTelegramCommandName(command.name);
          if (!TELEGRAM_COMMAND_NAME_PATTERN.test(normalized)) {
            runtime.error?.(
              danger(
                `Native command "${command.name}" is invalid for Telegram (resolved to "${normalized}"). Skipping.`,
              ),
            );
            return null;
          }
          const menuCommand: TelegramMenuCommand = {
            command: normalized,
            description: command.description,
          };
          if (command.isAlias) {
            menuCommand.isAlias = true;
          }
          if (command.descriptionLocalizations) {
            menuCommand.descriptionLocalizations = command.descriptionLocalizations;
          }
          return menuCommand;
        })
        .filter((cmd) => cmd !== null),
      ...(nativeEnabled ? pluginCatalog.commands : []),
      ...customCommands,
    ];
    return {
      nativeCommands,
      customCommands,
      pluginCatalog,
      ...buildCappedTelegramMenuCommands({
        allCommands: allCommandsFull,
      }),
    };
  };
  const fullCommandCatalog = resolveTelegramMenuCommandCatalog(skillCommands);
  let menuCommandCatalog = fullCommandCatalog;
  if (
    nativeEnabled &&
    nativeSkillsEnabled &&
    skillCommands.length > 0 &&
    fullCommandCatalog.overflowCount > 0
  ) {
    const initialCommandCount = fullCommandCatalog.totalCommands;
    menuCommandCatalog = resolveTelegramMenuCommandCatalog([], skillCommands);
    runtime.log?.(
      `Telegram: ${initialCommandCount} commands exceeds limit; removing per-skill commands and keeping /skill.`,
    );
  }
  const { nativeCommands, pluginCatalog } = fullCommandCatalog;
  const loadFreshRuntimeConfig = (): OpenClawConfig => telegramDeps.getRuntimeConfig();
  const resolveFreshTelegramConfig = (runtimeCfg: OpenClawConfig): TelegramAccountConfig => {
    try {
      return resolveTelegramAccount({
        cfg: runtimeCfg,
        accountId,
      }).config;
    } catch (error) {
      logVerbose(
        `telegram native command: failed to load fresh account config for ${accountId}; using startup snapshot: ${String(error)}`,
      );
      return telegramCfg;
    }
  };
  const {
    commandsToRegister,
    totalCommands,
    maxCommands,
    overflowCount,
    maxTotalChars,
    descriptionTrimmed,
    textBudgetDropCount,
  } = menuCommandCatalog;
  if (overflowCount > 0) {
    runtime.log?.(
      `Telegram limits bots to ${maxCommands} commands. ` +
        `${totalCommands} configured; registering first ${maxCommands}. ` +
        `Use channels.telegram.commands.native: false to disable, or reduce plugin/skill/custom commands.`,
    );
  }
  if (descriptionTrimmed) {
    runtime.log?.(
      `Telegram menu text exceeded the conservative ${maxTotalChars}-character payload budget; shortening descriptions to keep ${commandsToRegister.length} commands visible.`,
    );
  }
  if (textBudgetDropCount > 0) {
    runtime.log?.(
      `Telegram menu text still exceeded the conservative ${maxTotalChars}-character payload budget after shortening descriptions; registering first ${commandsToRegister.length} commands.`,
    );
  }
  const syncTelegramMenuCommands =
    telegramDeps.syncTelegramMenuCommands ?? syncTelegramMenuCommandsRuntime;
  // Telegram only limits the setMyCommands payload (menu entries).
  // Keep hidden commands callable by registering handlers for the full catalog.
  syncTelegramMenuCommands({
    bot,
    runtime,
    commandsToRegister,
    accountId,
    botToken: opts.token,
  });

  const resolveCommandRuntimeContext = async (params: {
    msg: NonNullable<TelegramNativeCommandContext["message"]>;
    runtimeCfg: OpenClawConfig;
    isGroup: boolean;
    isForum: boolean;
    resolvedThreadId?: number;
    senderId?: string;
    topicAgentId?: string;
  }): Promise<{
    chatId: number;
    threadSpec: ReturnType<typeof resolveTelegramThreadSpec>;
    route: ReturnType<typeof resolveTelegramConversationRoute>["route"];
    mediaAccess: ReturnType<TelegramNativeCommandRuntime["resolveAgentScopedOutboundMediaAccess"]>;
    tableMode: ReturnType<typeof resolveMarkdownTableMode>;
    chunkMode: TelegramChunkMode;
  } | null> => {
    const { msg, runtimeCfg, isGroup, isForum, resolvedThreadId, senderId, topicAgentId } = params;
    const chatId = msg.chat.id;
    const messageThreadId = (msg as { message_thread_id?: number }).message_thread_id;
    const threadSpec = resolveTelegramThreadSpec({
      isGroup,
      isForum,
      messageThreadId: resolvedThreadId ?? messageThreadId,
    });
    const { route, bindingMode } = resolveTelegramConversationRoute({
      cfg: runtimeCfg,
      accountId,
      chatId,
      isGroup,
      threadSpec,
      senderId,
      topicAgentId,
    });
    const nativeCommandRuntime = await loadTelegramNativeCommandRuntime();
    if (bindingMode.kind === "configured") {
      const ensured = await nativeCommandRuntime.ensureConfiguredBindingRouteReady({
        cfg: runtimeCfg,
        bindingResolution: bindingMode.binding,
      });
      if (!ensured.ok) {
        logVerbose(
          `telegram native command: configured ACP binding unavailable for topic ${bindingMode.binding.record.conversation.conversationId}: ${ensured.error}`,
        );
        await withTelegramApiErrorLogging({
          operation: "sendMessage",
          runtime,
          fn: () =>
            bot.api.sendMessage(
              chatId,
              "Configured ACP binding is unavailable right now. Please try again.",
              {
                ...buildTelegramThreadParams(threadSpec),
                ...(isTelegramPeerBotMessage(msg) && peerBotReplyToMode !== "off"
                  ? {
                      reply_parameters: {
                        message_id: msg.message_id,
                        allow_sending_without_reply: true,
                      },
                    }
                  : {}),
              },
            ),
        });
        return null;
      }
    }
    // Roots alone are not enough: a relative attachment path (e.g. from the
    // message tool) must resolve against the agent workspace before the
    // allowed-directory check runs, or it falls through to the gateway cwd
    // and is rejected even though the workspace is an allowed root.
    const mediaAccess = nativeCommandRuntime.resolveAgentScopedOutboundMediaAccess({
      cfg: runtimeCfg,
      agentId: route.agentId,
      sessionKey: route.sessionKey,
      accountId: route.accountId,
    });
    const tableMode = resolveMarkdownTableMode({
      cfg: runtimeCfg,
      channel: "telegram",
      accountId: route.accountId,
      supportsBlockTables: true,
    });
    const chunkMode = nativeCommandRuntime.resolveChunkMode(
      runtimeCfg,
      "telegram",
      route.accountId,
    );
    return { chatId, threadSpec, route, mediaAccess, tableMode, chunkMode };
  };
  const buildCommandDeliveryBaseOptions = (params: {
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
  }) => ({
    cfg: params.cfg,
    chatId: String(params.chatId),
    accountId: params.accountId,
    sessionKeyForInternalHooks: params.sessionKeyForInternalHooks,
    policySessionKey: params.policySessionKey,
    mirrorIsGroup: params.mirrorIsGroup,
    mirrorGroupId: params.mirrorGroupId,
    token: opts.token,
    runtime,
    bot,
    mediaAccess: params.mediaAccess,
    mediaMaxBytes,
    replyToMode: params.standardMessages ? peerBotReplyToMode : replyToMode,
    textLimit,
    thread: params.threadSpec,
    tableMode: params.tableMode,
    chunkMode: params.chunkMode,
    linkPreview: params.linkPreview,
    richMessages: params.richMessages,
    standardMessages: params.standardMessages,
    defaultReplyToId: params.defaultReplyToId,
  });
  const resolveCommandTargetSessionKey = (params: {
    runtimeCfg: OpenClawConfig;
    route: ReturnType<typeof resolveTelegramConversationRoute>["route"];
    chatId: number;
    isGroup: boolean;
    senderId?: string;
    threadSpec: ReturnType<typeof resolveTelegramThreadSpec>;
    botHasTopicsEnabled?: boolean;
    resolveThreadSessionKeys: TelegramNativeCommandRuntime["resolveThreadSessionKeys"];
  }): string => {
    const baseSessionKey = resolveTelegramConversationBaseSessionKey({
      cfg: params.runtimeCfg,
      route: params.route,
      chatId: params.chatId,
      isGroup: params.isGroup,
      senderId: params.senderId,
    });
    const dmThreadId = params.threadSpec.scope === "dm" ? params.threadSpec.id : undefined;
    const threadKeys =
      shouldUseTelegramDmThreadSession({
        dmThreadId,
        botHasTopicsEnabled: params.botHasTopicsEnabled,
      }) && dmThreadId != null
        ? params.resolveThreadSessionKeys({
            baseSessionKey,
            threadId: `${params.chatId}:${dmThreadId}`,
          })
        : null;
    return threadKeys?.sessionKey ?? baseSessionKey;
  };

  if (commandsToRegister.length > 0 || pluginCatalog.commands.length > 0) {
    const handlerParams: RegisterTelegramNativeCommandsParams & {
      telegramDeps: TelegramNativeCommandDeps;
    } = {
      bot,
      cfg,
      runtime,
      accountId,
      telegramCfg,
      allowFrom,
      groupAllowFrom,
      replyToMode,
      textLimit,
      mediaMaxBytes,
      useAccessGroups,
      nativeEnabled,
      nativeSkillsEnabled,
      nativeDisabledExplicit,
      resolveGroupPolicy,
      resolveTelegramGroupConfig,
      shouldSkipUpdate,
      telegramDeps,
      opts,
      peerBotAdmission,
    };
    const handlerSetup: TelegramNativeCommandRegistrationSetup = {
      peerBotReplyToMode,
      shouldSuppressPeerBotCommandLoop,
      admitAuthorizedPeerBotCommand,
      loadFreshRuntimeConfig,
      resolveFreshTelegramConfig,
      resolveCommandRuntimeContext,
      buildCommandDeliveryBaseOptions,
      resolveCommandTargetSessionKey,
    };
    for (const command of nativeCommands) {
      const normalizedCommandName = normalizeTelegramCommandName(command.name);
      bot.command(
        normalizedCommandName,
        createTelegramNativeSlashCommandHandler(
          handlerParams,
          handlerSetup,
          command,
          normalizedCommandName,
        ),
      );
    }

    for (const pluginCommand of pluginCatalog.commands) {
      bot.command(
        pluginCommand.command,
        createTelegramNativePluginCommandHandler(handlerParams, handlerSetup, pluginCommand),
      );
    }
  } else if (nativeDisabledExplicit) {
    withTelegramApiErrorLogging({
      operation: "setMyCommands",
      runtime,
      fn: () => bot.api.setMyCommands([]),
    }).catch(() => {});
    withTelegramApiErrorLogging({
      operation: "setMyCommands(all_group_chats)",
      runtime,
      fn: () => bot.api.setMyCommands([], { scope: { type: "all_group_chats" } }),
    }).catch(() => {});
  }
};
