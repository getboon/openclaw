// Telegram plugin module implements the native slash-command dispatch handler.
import { loadModelCatalog } from "openclaw/plugin-sdk/agent-runtime";
import {
  buildCommandTextFromArgs,
  findCommandByNativeName,
  listNativeCommandSpecsForConfig,
  parseCommandArgs,
  resolveCommandArgMenu,
  resolveNativeCommandSessionTargets,
  type CommandArgs,
} from "openclaw/plugin-sdk/command-auth-native";
import { isSingleUseReplyToMode } from "openclaw/plugin-sdk/reply-reference";
import { getRuntimeConfigSnapshot } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { danger } from "openclaw/plugin-sdk/runtime-env";
import { resolveStorePath } from "openclaw/plugin-sdk/session-store-runtime";
import { withTelegramApiErrorLogging } from "./api-logging.js";
import type { TelegramNativeCommandDeps } from "./bot-native-command-deps.runtime.js";
import {
  isTelegramPeerBotMessage,
  resolveTelegramCommandAuth,
} from "./bot-native-commands.auth.js";
import { runTelegramNativeLoginCommand } from "./bot-native-commands.dispatch-login.js";
import { resolveTelegramNativeCommandDisableBlockStreaming } from "./bot-native-commands.dispatch-shared.js";
import type { TelegramNativeCommandRegistrationSetup } from "./bot-native-commands.dispatch-shared.js";
import {
  formatTelegramCommandArgMenuTitle,
  resolveTelegramCommandMenuModelContext,
  resolveTelegramFastCommandModelContext,
  resolveTelegramFastCommandState,
  resolveTelegramFastMenuCurrentStatus,
  resolveTelegramThinkMenuCurrentLevel,
} from "./bot-native-commands.menu-context.js";
import {
  EMPTY_RESPONSE_FALLBACK,
  loadTelegramNativeCommandDeliveryRuntime,
  loadTelegramNativeCommandRuntime,
} from "./bot-native-commands.runtime-loaders.js";
import type {
  RegisterTelegramNativeCommandsParams,
  TelegramNativeCommandContext,
  TelegramNativeReplyPayload,
} from "./bot-native-commands.types.js";
import {
  buildTelegramGroupFrom,
  buildTelegramRoutingTarget,
  buildSenderName,
  buildTelegramThreadParams,
  resolveTelegramBotHasTopicsEnabled,
} from "./bot/helpers.js";
import { isTelegramDeliveryErrorVisible } from "./delivery-error.js";
import { shouldSuppressLocalTelegramExecApprovalPrompt } from "./exec-approvals.js";
import { resolveTelegramGroupPromptSettings } from "./group-config-helpers.js";
import { buildInlineKeyboard } from "./inline-keyboard.js";
import { buildTelegramNativeCommandCallbackData } from "./native-command-callback-data.js";
import { runWithTelegramPeerBotTurn } from "./peer-bot-turn.js";
import { getTopicName, resolveTopicNameCacheScope } from "./topic-name-cache.js";

export function createTelegramNativeSlashCommandHandler(
  params: RegisterTelegramNativeCommandsParams & { telegramDeps: TelegramNativeCommandDeps },
  setup: TelegramNativeCommandRegistrationSetup,
  command: ReturnType<typeof listNativeCommandSpecsForConfig>[number],
  normalizedCommandName: string,
): (ctx: TelegramNativeCommandContext) => Promise<void> {
  const {
    bot,
    cfg,
    runtime,
    accountId,
    allowFrom,
    groupAllowFrom,
    replyToMode,
    useAccessGroups,
    resolveGroupPolicy,
    resolveTelegramGroupConfig,
    shouldSkipUpdate,
    telegramDeps,
    opts,
  } = params;
  const {
    peerBotReplyToMode,
    shouldSuppressPeerBotCommandLoop,
    admitAuthorizedPeerBotCommand,
    loadFreshRuntimeConfig,
    resolveFreshTelegramConfig,
    resolveCommandRuntimeContext,
    buildCommandDeliveryBaseOptions,
    resolveCommandTargetSessionKey,
  } = setup;
  return async (ctx: TelegramNativeCommandContext) => {
    const msg = ctx.message;
    if (!msg) {
      return;
    }
    if (msg.from?.id != null && msg.from.id === ctx.me?.id) {
      return;
    }
    if (shouldSkipUpdate(ctx)) {
      return;
    }
    const runtimeCfg = loadFreshRuntimeConfig();
    const runtimeTelegramCfg = resolveFreshTelegramConfig(runtimeCfg);
    const botId = ctx.me?.id ?? bot.botInfo?.id;
    const auth = await resolveTelegramCommandAuth({
      msg,
      bot,
      cfg: runtimeCfg,
      accountId,
      telegramCfg: runtimeTelegramCfg,
      replyToMode: peerBotReplyToMode,
      readChannelAllowFromStore: telegramDeps.readChannelAllowFromStore,
      allowFrom,
      groupAllowFrom,
      useAccessGroups,
      resolveGroupPolicy,
      resolveTelegramGroupConfig,
      requireAuth: true,
      shouldSuppressRejection: () => shouldSuppressPeerBotCommandLoop({ msg, botId, runtimeCfg }),
    });
    if (!auth) {
      return;
    }
    if (
      await admitAuthorizedPeerBotCommand({
        msg,
        botId,
        isAbortControl: normalizedCommandName === "stop",
        threadId: auth.admissionThreadId,
        runtimeCfg,
      })
    ) {
      return;
    }
    const {
      chatId,
      isGroup,
      isForum,
      resolvedThreadId,
      senderId,
      senderUsername,
      groupConfig,
      topicConfig,
      commandAuthorized,
      senderIsOwner,
    } = auth;
    const runtimeContext = await resolveCommandRuntimeContext({
      msg,
      runtimeCfg,
      isGroup,
      isForum,
      resolvedThreadId,
      senderId,
      topicAgentId: topicConfig?.agentId,
    });
    if (!runtimeContext) {
      return;
    }
    const { threadSpec, route, mediaAccess, tableMode, chunkMode } = runtimeContext;
    const threadParams = buildTelegramThreadParams(threadSpec) ?? {};
    const originatingTo = buildTelegramRoutingTarget(chatId, threadSpec);
    const executionCfg = getRuntimeConfigSnapshot() ?? cfg;

    const commandDefinition = findCommandByNativeName(command.name, "telegram");
    const rawText = ctx.match?.trim() ?? "";
    const commandArgs = commandDefinition
      ? parseCommandArgs(commandDefinition, rawText)
      : rawText
        ? ({ raw: rawText } satisfies CommandArgs)
        : undefined;
    const prompt = commandDefinition
      ? buildCommandTextFromArgs(commandDefinition, commandArgs)
      : rawText
        ? `/${command.name} ${rawText}`
        : `/${command.name}`;

    if (commandDefinition?.key === "login") {
      await runTelegramNativeLoginCommand({
        ctx,
        runtime,
        bot,
        chatId,
        threadParams,
        senderIsOwner,
        runtimeCfg,
        isGroup,
        commandArgs,
        route,
        threadSpec,
        telegramDeps,
        accountAbortSignal: opts.accountAbortSignal,
        senderId,
        resolveCommandTargetSessionKey,
      });
      return;
    }

    let cachedTargetSessionKey: string | undefined;
    let cachedNativeCommandRuntime:
      | Awaited<ReturnType<typeof loadTelegramNativeCommandRuntime>>
      | undefined;
    const resolveNativeCommandRuntime = async () => {
      cachedNativeCommandRuntime ??= await loadTelegramNativeCommandRuntime();
      return cachedNativeCommandRuntime;
    };
    const resolveTargetSessionKey = async (): Promise<string> => {
      if (cachedTargetSessionKey) {
        return cachedTargetSessionKey;
      }
      cachedTargetSessionKey = resolveCommandTargetSessionKey({
        runtimeCfg,
        route,
        chatId,
        isGroup,
        senderId,
        threadSpec,
        botHasTopicsEnabled: resolveTelegramBotHasTopicsEnabled(ctx.me),
        resolveThreadSessionKeys: (await resolveNativeCommandRuntime()).resolveThreadSessionKeys,
      });
      return cachedTargetSessionKey;
    };
    const menuNeedsModelContext =
      commandDefinition?.argsMenu &&
      !(commandArgs?.raw && !commandArgs.values) &&
      commandDefinition.args?.some(
        (arg) => typeof arg.choices === "function" && commandArgs?.values?.[arg.name] == null,
      );
    const targetSessionKeyForMenu =
      commandDefinition && menuNeedsModelContext ? await resolveTargetSessionKey() : "";
    const fastCommandState =
      commandDefinition?.key === "fast" && menuNeedsModelContext
        ? resolveTelegramFastCommandState({
            cfg: runtimeCfg,
            agentId: route.agentId,
            sessionKey: targetSessionKeyForMenu,
          })
        : undefined;
    const fastMenuModelContext =
      commandDefinition?.key === "fast" && menuNeedsModelContext
        ? resolveTelegramFastCommandModelContext({
            cfg: runtimeCfg,
            agentId: route.agentId,
            sessionKey: targetSessionKeyForMenu,
          })
        : undefined;
    const menuModelContext =
      commandDefinition && menuNeedsModelContext
        ? (fastMenuModelContext ??
          resolveTelegramCommandMenuModelContext({
            cfg: runtimeCfg,
            agentId: route.agentId,
            sessionKey: targetSessionKeyForMenu,
          }))
        : {};
    // Native /think must not wait on provider discovery; persisted rows retain its metadata.
    const menuModelCatalog =
      commandDefinition?.key === "think" && menuNeedsModelContext
        ? await loadModelCatalog({ config: runtimeCfg, readOnly: true })
        : undefined;
    const menu = commandDefinition
      ? resolveCommandArgMenu({
          command: commandDefinition,
          args: commandArgs,
          cfg: runtimeCfg,
          ...menuModelContext,
          ...(menuModelCatalog?.length ? { catalog: menuModelCatalog } : {}),
        })
      : null;
    if (menu && commandDefinition) {
      const title = formatTelegramCommandArgMenuTitle({
        command: commandDefinition,
        menu,
        currentThinkingLevel:
          commandDefinition.key === "think"
            ? await resolveTelegramThinkMenuCurrentLevel({
                cfg: runtimeCfg,
                agentId: route.agentId,
                ...menuModelContext,
                catalog: menuModelCatalog ?? [],
              })
            : undefined,
        currentFastModeStatus:
          commandDefinition.key === "fast"
            ? resolveTelegramFastMenuCurrentStatus({
                state:
                  fastCommandState ??
                  resolveTelegramFastCommandState({
                    cfg: runtimeCfg,
                    agentId: route.agentId,
                    sessionKey: targetSessionKeyForMenu,
                  }),
              })
            : undefined,
      });
      const rows: Array<Array<{ text: string; callback_data: string }>> = [];
      for (let i = 0; i < menu.choices.length; i += 2) {
        const slice = menu.choices.slice(i, i + 2);
        rows.push(
          slice.map((choice) => {
            const args: CommandArgs = {
              values: { [menu.arg.name]: choice.value },
            };
            return {
              text: choice.label,
              callback_data: buildTelegramNativeCommandCallbackData(
                buildCommandTextFromArgs(commandDefinition, args),
              ),
            };
          }),
        );
      }
      const replyMarkup = buildInlineKeyboard(rows);
      await withTelegramApiErrorLogging({
        operation: "sendMessage",
        runtime,
        fn: () =>
          bot.api.sendMessage(chatId, title, {
            ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
            ...(isTelegramPeerBotMessage(msg) && peerBotReplyToMode !== "off"
              ? {
                  reply_parameters: {
                    message_id: msg.message_id,
                    allow_sending_without_reply: true,
                  },
                }
              : {}),
            ...threadParams,
          }),
      });
      return;
    }
    const nativeCommandRuntime = await resolveNativeCommandRuntime();
    const sessionKey = await resolveTargetSessionKey();
    const { skillFilter, groupSystemPrompt } = resolveTelegramGroupPromptSettings({
      groupConfig,
      topicConfig,
    });
    const { sessionKey: commandSessionKey, commandTargetSessionKey } =
      resolveNativeCommandSessionTargets({
        agentId: route.agentId,
        sessionPrefix: "telegram:slash",
        userId: String(senderId || chatId),
        targetSessionKey: sessionKey,
      });
    const peerBotCommand = isTelegramPeerBotMessage(msg);
    const deliveryBaseOptions = buildCommandDeliveryBaseOptions({
      cfg: executionCfg,
      chatId,
      accountId: route.accountId,
      sessionKeyForInternalHooks: commandSessionKey,
      policySessionKey: commandTargetSessionKey,
      mirrorIsGroup: isGroup,
      mirrorGroupId: isGroup ? String(chatId) : undefined,
      mediaAccess,
      threadSpec,
      tableMode,
      chunkMode,
      linkPreview: runtimeTelegramCfg.linkPreview,
      richMessages: runtimeTelegramCfg.richMessages,
      standardMessages: peerBotCommand,
      defaultReplyToId: undefined,
    });
    let topicName: string | undefined;
    if (isForum && resolvedThreadId != null) {
      try {
        const storePath = resolveStorePath(executionCfg.session?.store, {
          agentId: route.accountId,
        });
        const scope = resolveTopicNameCacheScope(storePath);
        topicName = await getTopicName(chatId, resolvedThreadId, scope);
      } catch {
        // best-effort: topic name is supplementary metadata
      }
    }
    const conversationLabel = isGroup
      ? msg.chat.title
        ? `${msg.chat.title} id:${chatId}`
        : `group:${chatId}`
      : (buildSenderName(msg) ?? String(senderId || chatId));
    const ctxPayload = nativeCommandRuntime.finalizeInboundContext({
      Body: prompt,
      BodyForAgent: prompt,
      RawBody: prompt,
      CommandBody: prompt,
      CommandArgs: commandArgs,
      From: isGroup ? buildTelegramGroupFrom(chatId, resolvedThreadId) : `telegram:${chatId}`,
      To: `slash:${senderId || chatId}`,
      ChatType: isGroup ? "group" : "direct",
      ConversationLabel: conversationLabel,
      GroupSubject: isGroup ? (msg.chat.title ?? undefined) : undefined,
      GroupSystemPrompt: isGroup || (!isGroup && groupConfig) ? groupSystemPrompt : undefined,
      SenderName: buildSenderName(msg),
      SenderId: senderId || undefined,
      SenderUsername: senderUsername || undefined,
      Surface: "telegram",
      Provider: "telegram",
      MessageSid: String(msg.message_id),
      Timestamp: msg.date ? msg.date * 1000 : undefined,
      WasMentioned: true,
      CommandAuthorized: commandAuthorized,
      CommandTurn: {
        kind: "native" as const,
        source: "native" as const,
        authorized: commandAuthorized,
        body: prompt,
      },
      CommandSource: "native" as const,
      SessionKey: commandSessionKey,
      AccountId: route.accountId,
      CommandTargetSessionKey: commandTargetSessionKey,
      MessageThreadId: threadSpec.id,
      IsForum: isForum,
      TopicName: isForum && topicName ? topicName : undefined,
      // Originating context for sub-agent announce routing
      OriginatingChannel: "telegram" as const,
      OriginatingTo: originatingTo,
    });
    await nativeCommandRuntime.recordInboundSessionMetaSafe({
      cfg: executionCfg,
      agentId: route.agentId,
      sessionKey: commandTargetSessionKey,
      ctx: ctxPayload,
      onError: (err) =>
        runtime.error?.(danger(`telegram slash: failed updating session meta: ${String(err)}`)),
    });

    const disableBlockStreaming = isTelegramPeerBotMessage(msg)
      ? true
      : resolveTelegramNativeCommandDisableBlockStreaming(runtimeTelegramCfg);
    const deliveryState = {
      delivered: false,
      failedNonSilent: 0,
      skippedNonSilent: 0,
    };

    const { createChannelMessageReplyPipeline, deliverReplies } =
      await loadTelegramNativeCommandDeliveryRuntime();
    const { onModelSelected, ...replyPipeline } = createChannelMessageReplyPipeline({
      cfg: executionCfg,
      agentId: route.agentId,
      channel: "telegram",
      accountId: route.accountId,
    });
    const peerBotTurn =
      peerBotCommand && msg.from?.id != null
        ? {
            accountId: route.accountId,
            chatAliases: [msg.chat.username]
              .filter((value): value is string => Boolean(value))
              .map((value) => `@${value}`),
            chatId: String(chatId),
            messageId: msg.message_id,
            senderAliases: [msg.from?.username]
              .filter((value): value is string => Boolean(value))
              .map((value) => `@${value}`),
            senderId: String(msg.from.id),
            ...(threadSpec.id != null ? { threadId: threadSpec.id } : {}),
          }
        : undefined;
    const effectiveNativeReplyToMode = peerBotCommand ? peerBotReplyToMode : replyToMode;
    let peerImplicitReplyAvailable = true;
    const applyPeerImplicitReply = (payload: TelegramNativeReplyPayload) => {
      if (
        effectiveNativeReplyToMode === "off" ||
        payload.replyToId != null ||
        (isSingleUseReplyToMode(effectiveNativeReplyToMode) && !peerImplicitReplyAvailable)
      ) {
        return payload;
      }
      return {
        ...payload,
        replyToId: String(msg.message_id),
        replyToIdSource: "implicit" as const,
      };
    };
    const commitPeerImplicitReply = (payload: TelegramNativeReplyPayload) => {
      if (
        payload.replyToIdSource === "implicit" &&
        isSingleUseReplyToMode(effectiveNativeReplyToMode)
      ) {
        peerImplicitReplyAvailable = false;
      }
    };
    const transformQueuedPeerBotPayload = (payload: TelegramNativeReplyPayload) => {
      const addressedPayload = applyPeerImplicitReply(payload);
      return {
        ...addressedPayload,
        channelData: {
          ...addressedPayload.channelData,
          telegram: {
            // SAFETY: channelData.telegram is a plugin-defined free-form bag; spreading it as an unknown-keyed record preserves caller-set fields.
            ...(addressedPayload.channelData?.telegram as Record<string, unknown> | undefined),
            standardMessage: true,
          },
        },
      };
    };

    const dispatchNativeCommand = async () =>
      await telegramDeps.dispatchReplyWithBufferedBlockDispatcher({
        ctx: ctxPayload,
        cfg: executionCfg,
        dispatcherOptions: {
          ...replyPipeline,
          beforeDeliver: async (payload) => payload,
          deliver: async (payload, _info) => {
            if (
              shouldSuppressLocalTelegramExecApprovalPrompt({
                cfg: executionCfg,
                accountId: route.accountId,
                payload,
              })
            ) {
              deliveryState.delivered = true;
              return;
            }
            const addressedPayload = applyPeerImplicitReply(payload);
            let result: Awaited<ReturnType<typeof deliverReplies>>;
            try {
              result = await deliverReplies({
                replies: [addressedPayload],
                ...deliveryBaseOptions,
                silent: runtimeTelegramCfg.silentErrorReplies === true && payload.isError === true,
              });
            } catch (error) {
              if (isTelegramDeliveryErrorVisible(error)) {
                commitPeerImplicitReply(addressedPayload);
                deliveryState.delivered = true;
              }
              const silentFailure =
                runtimeTelegramCfg.silentErrorReplies === true && payload.isError === true;
              if (!silentFailure) {
                deliveryState.failedNonSilent += 1;
              }
              throw error;
            }
            if (result.delivered) {
              commitPeerImplicitReply(addressedPayload);
              deliveryState.delivered = true;
            }
          },
          onSkip: (_payload, info) => {
            if (info.reason !== "silent") {
              deliveryState.skippedNonSilent += 1;
            }
          },
          onError: (err, info) => {
            runtime.error?.(danger(`telegram slash ${info.kind} reply failed: ${String(err)}`));
          },
        },
        replyOptions: {
          skillFilter,
          disableBlockStreaming,
          queuedDeliveryPayloadTransform: peerBotCommand
            ? transformQueuedPeerBotPayload
            : undefined,
          queuedDeliveryReplyToMode: peerBotCommand ? effectiveNativeReplyToMode : undefined,
          queuedDeliveryPayloadDidDeliver: peerBotCommand ? commitPeerImplicitReply : undefined,
          queuedExecutionContext: peerBotTurn
            ? (run) => runWithTelegramPeerBotTurn(peerBotTurn, run)
            : undefined,
          onModelSelected,
        },
      });
    await (peerBotTurn
      ? runWithTelegramPeerBotTurn(peerBotTurn, dispatchNativeCommand)
      : dispatchNativeCommand());
    if (
      !deliveryState.delivered &&
      deliveryState.skippedNonSilent + deliveryState.failedNonSilent > 0
    ) {
      const fallbackPayload = applyPeerImplicitReply({ text: EMPTY_RESPONSE_FALLBACK });
      const fallbackResult = await deliverReplies({
        replies: [fallbackPayload],
        ...deliveryBaseOptions,
      });
      if (fallbackResult.delivered) {
        commitPeerImplicitReply(fallbackPayload);
      }
    }
  };
}
