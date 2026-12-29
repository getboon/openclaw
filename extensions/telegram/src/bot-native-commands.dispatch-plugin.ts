// Telegram plugin module implements the native plugin-command dispatch handler.
import { withTelegramApiErrorLogging } from "./api-logging.js";
import type { TelegramNativeCommandDeps } from "./bot-native-command-deps.runtime.js";
import type { TelegramMenuCommand } from "./bot-native-command-menu.js";
import {
  isTelegramPeerBotMessage,
  resolveTelegramCommandAuth,
  resolveTelegramNativeCommandThreadContext,
} from "./bot-native-commands.auth.js";
import type { TelegramNativeCommandRegistrationSetup } from "./bot-native-commands.dispatch-shared.js";
import {
  resolveTelegramCommandTranscriptContext,
  resolveTelegramProgressPlaceholder,
} from "./bot-native-commands.menu-context.js";
import {
  cleanupTelegramProgressPlaceholder,
  hasRenderableTelegramNativeReplyPayload,
  isEditableTelegramProgressResult,
  isSuppressedTelegramNativeReplyPayload,
  normalizeTelegramNativeReplyPayload,
  resolveTelegramNativeReplyChannelData,
} from "./bot-native-commands.reply-payload.js";
import {
  EMPTY_RESPONSE_FALLBACK,
  loadTelegramNativeCommandDeliveryRuntime,
  loadTelegramNativeCommandRuntime,
} from "./bot-native-commands.runtime-loaders.js";
import type {
  RegisterTelegramNativeCommandsParams,
  TelegramNativeCommandContext,
} from "./bot-native-commands.types.js";
import {
  buildTelegramGroupFrom,
  buildTelegramThreadParams,
  resolveTelegramBotHasTopicsEnabled,
} from "./bot/helpers.js";
import { shouldSuppressLocalTelegramExecApprovalPrompt } from "./exec-approvals.js";
import { recordSentMessage } from "./sent-message-cache.js";

export function createTelegramNativePluginCommandHandler(
  params: RegisterTelegramNativeCommandsParams & { telegramDeps: TelegramNativeCommandDeps },
  setup: TelegramNativeCommandRegistrationSetup,
  pluginCommand: TelegramMenuCommand,
): (ctx: TelegramNativeCommandContext) => Promise<void> {
  const {
    bot,
    runtime,
    accountId,
    allowFrom,
    groupAllowFrom,
    useAccessGroups,
    resolveGroupPolicy,
    resolveTelegramGroupConfig,
    shouldSkipUpdate,
    telegramDeps,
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
    const chatId = msg.chat.id;
    const runtimeCfg = loadFreshRuntimeConfig();
    const runtimeTelegramCfg = resolveFreshTelegramConfig(runtimeCfg);
    const botId = ctx.me?.id ?? bot.botInfo?.id;
    const { threadParams } = await resolveTelegramNativeCommandThreadContext({ msg, bot });
    const rawText = ctx.match?.trim() ?? "";
    const commandBody = `/${pluginCommand.command}${rawText ? ` ${rawText}` : ""}`;
    const nativeCommandRuntime = await loadTelegramNativeCommandRuntime();
    const match = nativeCommandRuntime.matchPluginCommand(commandBody);
    if (!match) {
      if (shouldSuppressPeerBotCommandLoop({ msg, botId, runtimeCfg })) {
        return;
      }
      await withTelegramApiErrorLogging({
        operation: "sendMessage",
        runtime,
        fn: () =>
          bot.api.sendMessage(chatId, "Command not found.", {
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
      requireAuth: match.command.requireAuth !== false,
      shouldSuppressRejection: () => shouldSuppressPeerBotCommandLoop({ msg, botId, runtimeCfg }),
    });
    if (!auth) {
      return;
    }
    if (
      await admitAuthorizedPeerBotCommand({
        msg,
        botId,
        isAbortControl: false,
        threadId: auth.admissionThreadId,
        runtimeCfg,
      })
    ) {
      return;
    }
    const { senderId, commandAuthorized, senderIsOwner, isGroup, isForum, resolvedThreadId } = auth;
    const runtimeContext = await resolveCommandRuntimeContext({
      msg,
      runtimeCfg,
      isGroup,
      isForum,
      resolvedThreadId,
      senderId,
      topicAgentId: auth.topicConfig?.agentId,
    });
    if (!runtimeContext) {
      return;
    }
    const { threadSpec, route, mediaAccess, tableMode, chunkMode } = runtimeContext;
    const targetSessionKey = resolveCommandTargetSessionKey({
      runtimeCfg,
      route,
      chatId,
      isGroup,
      senderId,
      threadSpec,
      botHasTopicsEnabled: resolveTelegramBotHasTopicsEnabled(ctx.me),
      resolveThreadSessionKeys: nativeCommandRuntime.resolveThreadSessionKeys,
    });
    const targetSessionEntry = nativeCommandRuntime.getSessionEntry({
      agentId: route.agentId,
      sessionKey: targetSessionKey,
    });
    const deliveryBaseOptions = buildCommandDeliveryBaseOptions({
      cfg: runtimeCfg,
      chatId,
      accountId: route.accountId,
      sessionKeyForInternalHooks: targetSessionKey,
      policySessionKey: targetSessionKey,
      mirrorIsGroup: isGroup,
      mirrorGroupId: isGroup ? String(chatId) : undefined,
      mediaAccess,
      threadSpec,
      tableMode,
      chunkMode,
      linkPreview: runtimeTelegramCfg.linkPreview,
      richMessages: runtimeTelegramCfg.richMessages,
      standardMessages: isTelegramPeerBotMessage(msg),
      defaultReplyToId:
        isTelegramPeerBotMessage(msg) && peerBotReplyToMode !== "off"
          ? String(msg.message_id)
          : undefined,
    });
    const from = isGroup ? buildTelegramGroupFrom(chatId, threadSpec.id) : `telegram:${chatId}`;
    const to = `telegram:${chatId}`;
    const { deliverReplies, emitTelegramMessageSentHooks } =
      await loadTelegramNativeCommandDeliveryRuntime();
    let progressMessageId: number | undefined;
    const progressPlaceholder = resolveTelegramProgressPlaceholder(match.command);

    // Peer bots do not receive rich edits, so bot-originated commands must
    // wait for the observable standard final instead of a progress placeholder.
    if (progressPlaceholder && deliveryBaseOptions.standardMessages !== true) {
      try {
        const sent = await withTelegramApiErrorLogging({
          operation: "sendMessage",
          runtime,
          fn: () =>
            bot.api.sendMessage(chatId, progressPlaceholder, buildTelegramThreadParams(threadSpec)),
        });
        // SAFETY: sendMessage resolves a Telegram Message, which always carries message_id; this narrows past grammY's broader resolved-value typing.
        const maybeMessageId = (sent as { message_id?: unknown } | undefined)?.message_id;
        if (typeof maybeMessageId === "number") {
          progressMessageId = maybeMessageId;
        }
      } catch {
        // Fall back to the normal final reply path if the placeholder send fails.
      }
    }

    const transcriptContext = await resolveTelegramCommandTranscriptContext({
      cfg: runtimeCfg,
      agentId: route.agentId,
      sessionKey: targetSessionKey,
      threadId: threadSpec.id,
    });

    const result = normalizeTelegramNativeReplyPayload(
      await nativeCommandRuntime.executePluginCommand({
        command: match.command,
        args: match.args,
        senderId,
        channel: "telegram",
        isAuthorizedSender: commandAuthorized,
        senderIsOwner,
        agentId: route.agentId,
        sessionKey: targetSessionKey,
        sessionId: transcriptContext.sessionId,
        sessionFile: transcriptContext.sessionFile,
        authProfileId: transcriptContext.authProfileId ?? targetSessionEntry?.authProfileOverride,
        commandBody,
        config: runtimeCfg,
        from,
        to,
        accountId,
        messageThreadId: threadSpec.id,
      }),
    );

    const suppressTelegramNativeReply =
      shouldSuppressLocalTelegramExecApprovalPrompt({
        cfg: runtimeCfg,
        accountId: route.accountId,
        payload: result,
      }) || isSuppressedTelegramNativeReplyPayload(result);
    if (suppressTelegramNativeReply) {
      await cleanupTelegramProgressPlaceholder({
        bot,
        chatId,
        progressMessageId,
        runtime,
      });
      return;
    }

    const baseDeliverableResult = hasRenderableTelegramNativeReplyPayload(result)
      ? result
      : ({ text: EMPTY_RESPONSE_FALLBACK } as typeof result); // SAFETY: every field of `result`'s type is optional, so this fallback literal is structurally assignable; the cast only names the branch type.
    const deliverableResult =
      isTelegramPeerBotMessage(msg) &&
      peerBotReplyToMode !== "off" &&
      baseDeliverableResult.replyToId == null
        ? {
            ...baseDeliverableResult,
            replyToId: String(msg.message_id),
            replyToIdSource: "implicit" as const,
          }
        : baseDeliverableResult;
    const progressResultText =
      typeof deliverableResult.text === "string" && deliverableResult.text.trim().length > 0
        ? deliverableResult.text
        : null;
    const telegramResultData = resolveTelegramNativeReplyChannelData(deliverableResult);
    if (
      progressMessageId != null &&
      telegramDeps.editMessageTelegram &&
      progressResultText &&
      isEditableTelegramProgressResult(deliverableResult)
    ) {
      try {
        await telegramDeps.editMessageTelegram(chatId, progressMessageId, progressResultText, {
          cfg: runtimeCfg,
          accountId: route.accountId,
          textMode: "markdown",
          linkPreview: runtimeTelegramCfg.linkPreview,
          buttons: telegramResultData?.buttons,
        });
        recordSentMessage(chatId, progressMessageId, runtimeCfg);
        emitTelegramMessageSentHooks({
          sessionKeyForInternalHooks: targetSessionKey,
          chatId: String(chatId),
          accountId: route.accountId,
          content: progressResultText,
          success: true,
          messageId: progressMessageId,
          isGroup,
          groupId: isGroup ? String(chatId) : undefined,
        });
        return;
      } catch {
        // Fall through to cleanup + normal delivered reply if editing fails.
      }
    }
    await cleanupTelegramProgressPlaceholder({
      bot,
      chatId,
      progressMessageId,
      runtime,
    });
    await deliverReplies({
      replies: [deliverableResult],
      ...deliveryBaseOptions,
      silent: runtimeTelegramCfg.silentErrorReplies === true && deliverableResult.isError === true,
    });
  };
}
