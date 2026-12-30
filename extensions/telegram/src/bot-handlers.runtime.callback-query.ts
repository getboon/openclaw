// Telegram plugin module implements the single bot.on("callback_query")
// handler: inline-keyboard dispatch for plugin callbacks, OpenClaw-managed
// select/multiselect buttons, exec-approval decisions, command pagination,
// and native-command callback text replay. The /models sub-flow is delegated
// to handleTelegramModelCallback (bot-handlers.runtime.model-callback.ts) to
// keep this handler under the max-lines cap; everything else stays inline
// because it shares the per-callback edit/reply closures defined at the top
// of the handler.
import type { Bot } from "grammy";
import { parseExecApprovalCommandText } from "openclaw/plugin-sdk/approval-reply-runtime";
import { buildCommandsMessagePaginated } from "openclaw/plugin-sdk/command-status";
import type { OpenClawConfig, TelegramGroupConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  buildPluginBindingResolvedText,
  parsePluginBindingApprovalCustomId,
  resolvePluginConversationBindingApproval,
} from "openclaw/plugin-sdk/conversation-runtime";
import { isApprovalNotFoundError } from "openclaw/plugin-sdk/error-runtime";
import { parseStrictPositiveInteger } from "openclaw/plugin-sdk/number-runtime";
import { danger, logVerbose } from "openclaw/plugin-sdk/runtime-env";
import type { RuntimeEnv } from "openclaw/plugin-sdk/runtime-env";
import type { resolveStorePath } from "openclaw/plugin-sdk/session-store-runtime";
import type { listSkillCommandsForAgents } from "openclaw/plugin-sdk/skill-commands-runtime";
import { withTelegramApiErrorLogging } from "./api-logging.js";
import { resolveDefaultAgentId } from "./bot-handlers.agent.runtime.js";
import {
  cloneInlineKeyboardButtons,
  parseTelegramManagedSelectCallback,
  resolveMultiSelectedValues,
  updateMultiSelectKeyboard,
} from "./bot-handlers.managed-select-buttons.js";
import type { createTelegramEventAuthorization } from "./bot-handlers.runtime.event-auth.js";
import { handleTelegramModelCallback } from "./bot-handlers.runtime.model-callback.js";
import type { createTelegramReplyChainPipeline } from "./bot-handlers.runtime.reply-chain.js";
import type { createTelegramSessionAdmission } from "./bot-handlers.runtime.session-admission.js";
import { TelegramRetryableCallbackError } from "./bot-handlers.runtime.types.js";
import {
  buildCallbackSyntheticTextContext,
  buildSyntheticContext,
  buildSyntheticTextMessage,
} from "./bot-handlers.synthetic-message.js";
import { parseTelegramNativeCommandCallbackData } from "./bot-native-commands.js";
import {
  isTelegramSpooledReplayUpdate,
  recordTelegramMessageProcessingResult,
} from "./bot-processing-outcome.js";
import type { TelegramUpdateKeyContext } from "./bot-updates.js";
import {
  buildTelegramThreadParams,
  resolveTelegramForumFlag,
  resolveTelegramThreadSpec,
  withResolvedTelegramForumFlag,
} from "./bot/helpers.js";
import { getTelegramCallbackQueryAnswerPromise } from "./callback-query-answer-state.js";
import { buildCommandsPaginationKeyboard, buildTelegramModelsMenuButtons } from "./command-ui.js";
import { resolveTelegramExecApproval } from "./exec-approval-resolver.js";
import {
  isTelegramExecApprovalApprover,
  isTelegramExecApprovalAuthorizedSender,
  shouldEnableTelegramExecApprovalButtons,
} from "./exec-approvals.js";
import { resolveTelegramInlineButtonsScope } from "./inline-buttons.js";
import { dispatchTelegramPluginInteractiveHandler } from "./interactive-dispatch.js";
import { parseModelCallbackData } from "./model-buttons.js";
import { parseTelegramOpaqueCallbackData } from "./native-command-callback-data.js";
import { buildInlineKeyboard } from "./send.js";

export function registerTelegramCallbackQueryHandler(
  bot: Bot,
  deps: {
    shouldSkipUpdate: (ctx: TelegramUpdateKeyContext) => boolean;
    runtime: RuntimeEnv;
    cfg: OpenClawConfig;
    accountId: string;
    telegramDeps: {
      getRuntimeConfig: () => OpenClawConfig;
      listSkillCommandsForAgents: typeof listSkillCommandsForAgents;
      buildModelsProviderData: Parameters<
        typeof handleTelegramModelCallback
      >[0]["telegramDeps"]["buildModelsProviderData"];
      resolveStorePath: typeof resolveStorePath;
    };
    getChat: ReturnType<typeof createTelegramEventAuthorization>["getChat"];
    resolveTelegramEventAuthorizationContext: ReturnType<
      typeof createTelegramEventAuthorization
    >["resolveTelegramEventAuthorizationContext"];
    authorizeTelegramEventSender: ReturnType<
      typeof createTelegramEventAuthorization
    >["authorizeTelegramEventSender"];
    isTelegramModelCallbackAuthorized: ReturnType<
      typeof createTelegramEventAuthorization
    >["isTelegramModelCallbackAuthorized"];
    isPermanentTelegramCallbackEditError: ReturnType<
      typeof createTelegramEventAuthorization
    >["isPermanentTelegramCallbackEditError"];
    resolvePluginCallbackSubmitText: ReturnType<
      typeof createTelegramEventAuthorization
    >["resolvePluginCallbackSubmitText"];
    processPluginCallbackSubmitText: ReturnType<
      typeof createTelegramEventAuthorization
    >["processPluginCallbackSubmitText"];
    resolveTelegramSessionState: ReturnType<
      typeof createTelegramSessionAdmission
    >["resolveTelegramSessionState"];
    processMessageWithReplyChain: ReturnType<
      typeof createTelegramReplyChainPipeline
    >["processMessageWithReplyChain"];
  },
) {
  const {
    shouldSkipUpdate,
    runtime,
    cfg,
    accountId,
    telegramDeps,
    getChat,
    resolveTelegramEventAuthorizationContext,
    authorizeTelegramEventSender,
    isTelegramModelCallbackAuthorized,
    isPermanentTelegramCallbackEditError,
    resolvePluginCallbackSubmitText,
    processPluginCallbackSubmitText,
    resolveTelegramSessionState,
    processMessageWithReplyChain,
  } = deps;

  bot.on("callback_query", async (ctx) => {
    const callback = ctx.callbackQuery;
    if (!callback) {
      return;
    }
    if (shouldSkipUpdate(ctx)) {
      return;
    }
    const answerCallbackQuery = async () => {
      // Answer immediately to prevent Telegram from retrying while we process.
      // Pre-sequentialize middleware usually does this first; this remains the
      // fallback for failed early answers and direct handler tests.
      await withTelegramApiErrorLogging({
        operation: "answerCallbackQuery",
        runtime,
        fn: () => bot.api.answerCallbackQuery(callback.id),
      }).catch(() => {});
    };
    const earlyAnswerPromise = getTelegramCallbackQueryAnswerPromise(ctx);
    if (earlyAnswerPromise) {
      await earlyAnswerPromise.catch(answerCallbackQuery);
    } else {
      await answerCallbackQuery();
    }
    try {
      const data = (callback.data ?? "").trim();
      const callbackMessage = callback.message;
      if (!data || !callbackMessage) {
        return;
      }
      const callbackBusinessParams =
        callbackMessage.business_connection_id !== undefined
          ? { business_connection_id: callbackMessage.business_connection_id }
          : undefined;
      const withCallbackBusinessParams = <T extends object>(params: T) =>
        callbackBusinessParams ? { ...callbackBusinessParams, ...params } : params;
      const editCallbackMessage = async (
        text: string,
        params?: Parameters<typeof bot.api.editMessageText>[3],
      ) => {
        return await bot.api.editMessageText(
          callbackMessage.chat.id,
          callbackMessage.message_id,
          text,
          params ? withCallbackBusinessParams(params) : callbackBusinessParams,
        );
      };
      const clearCallbackButtons = async () => {
        const emptyKeyboard = { inline_keyboard: [] };
        const replyMarkup = { reply_markup: emptyKeyboard };
        return await bot.api.editMessageReplyMarkup(
          callbackMessage.chat.id,
          callbackMessage.message_id,
          withCallbackBusinessParams(replyMarkup),
        );
      };
      const editCallbackButtons = async (
        buttons: Array<
          Array<{ text: string; callback_data: string; style?: "danger" | "success" | "primary" }>
        >,
      ) => {
        const keyboard = buildInlineKeyboard(buttons) ?? { inline_keyboard: [] };
        const replyMarkup = { reply_markup: keyboard };
        return await bot.api.editMessageReplyMarkup(
          callbackMessage.chat.id,
          callbackMessage.message_id,
          withCallbackBusinessParams(replyMarkup),
        );
      };
      const deleteCallbackMessage = async () => {
        return await bot.api.deleteMessage(callbackMessage.chat.id, callbackMessage.message_id);
      };
      const replyToCallbackChat = async (
        text: string,
        params?: Parameters<typeof bot.api.sendMessage>[2],
      ) => {
        const threadParams = buildTelegramThreadParams(
          resolveTelegramThreadSpec({
            isGroup,
            isForum,
            messageThreadId: callbackMessage.message_thread_id,
          }),
        );
        const topicParams = {
          ...callbackBusinessParams,
          ...threadParams,
          ...(callbackMessage.direct_messages_topic?.topic_id != null
            ? { direct_messages_topic_id: callbackMessage.direct_messages_topic.topic_id }
            : {}),
        };
        const replyParams =
          Object.keys(topicParams).length > 0 || params ? { ...topicParams, ...params } : params;
        return await bot.api.sendMessage(callbackMessage.chat.id, text, replyParams);
      };

      const chatId = callbackMessage.chat.id;
      const isGroup =
        callbackMessage.chat.type === "group" || callbackMessage.chat.type === "supergroup";
      const nativeCallbackCommand = parseTelegramNativeCommandCallbackData(data);
      const opaqueCallbackData = parseTelegramOpaqueCallbackData(data);
      const genericCallbackText = data.startsWith("/") ? data : `callback_data: ${data}`;
      const callbackCommandText =
        nativeCallbackCommand ?? (opaqueCallbackData ? "" : genericCallbackText);
      const pluginCallbackData = opaqueCallbackData ?? data;
      const approvalCallback = parseExecApprovalCommandText(
        nativeCallbackCommand ?? (opaqueCallbackData ? "" : data),
      );
      const isApprovalCallback = approvalCallback !== null;
      const inlineButtonsScope = resolveTelegramInlineButtonsScope({
        cfg,
        accountId,
      });
      const execApprovalButtonsEnabled =
        isApprovalCallback &&
        shouldEnableTelegramExecApprovalButtons({
          cfg,
          accountId,
          to: String(chatId),
        });
      if (!execApprovalButtonsEnabled) {
        if (inlineButtonsScope === "off") {
          return;
        }
        if (inlineButtonsScope === "dm" && isGroup) {
          return;
        }
        if (inlineButtonsScope === "group" && !isGroup) {
          return;
        }
      }

      const messageThreadId = callbackMessage.message_thread_id;
      const isForum = await resolveTelegramForumFlag({
        chatId,
        chatType: callbackMessage.chat.type,
        isGroup,
        isForum: callbackMessage.chat.is_forum,
        isTopicMessage: callbackMessage.is_topic_message,
        getChat,
      });
      const senderId = callback.from?.id ? String(callback.from.id) : "";
      const senderUsername = callback.from?.username ?? "";
      const eventAuthContext = await resolveTelegramEventAuthorizationContext({
        chatId,
        isGroup,
        isForum,
        senderId,
        messageThreadId,
      });
      const { resolvedThreadId, dmThreadId, storeAllowFrom, groupConfig } = eventAuthContext;
      const requireTopic = (groupConfig as { requireTopic?: boolean } | undefined)?.requireTopic;
      if (!isGroup && requireTopic === true && dmThreadId == null) {
        logVerbose(
          `Blocked telegram callback in DM ${chatId}: requireTopic=true but no topic present`,
        );
        return;
      }
      const authorizationMode =
        !isGroup || (!execApprovalButtonsEnabled && inlineButtonsScope === "allowlist")
          ? ("callback-allowlist" as const)
          : ("callback-scope" as const);
      const senderAuthorization = await authorizeTelegramEventSender({
        chatId,
        chatTitle: callbackMessage.chat.title,
        isGroup,
        senderId,
        senderUsername,
        mode: authorizationMode,
        context: eventAuthContext,
      });
      if (!senderAuthorization) {
        return;
      }

      const callbackThreadId = resolvedThreadId ?? dmThreadId;
      const callbackConversationId =
        callbackThreadId != null ? `${chatId}:topic:${callbackThreadId}` : String(chatId);
      const pluginBindingApproval = parsePluginBindingApprovalCustomId(data);
      if (pluginBindingApproval) {
        let resolved: Awaited<ReturnType<typeof resolvePluginConversationBindingApproval>>;
        try {
          resolved = await resolvePluginConversationBindingApproval({
            approvalId: pluginBindingApproval.approvalId,
            decision: pluginBindingApproval.decision,
            senderId: senderId || undefined,
          });
        } catch (err) {
          throw new TelegramRetryableCallbackError(err);
        }
        await clearCallbackButtons();
        await replyToCallbackChat(buildPluginBindingResolvedText(resolved));
        return;
      }
      const runtimeCfg = telegramDeps.getRuntimeConfig();
      const pluginCallback = await dispatchTelegramPluginInteractiveHandler({
        data: pluginCallbackData,
        callbackId: callback.id,
        ctx: {
          accountId,
          callbackId: callback.id,
          conversationId: callbackConversationId,
          parentConversationId: callbackThreadId != null ? String(chatId) : undefined,
          senderId: senderId || undefined,
          senderUsername: senderUsername || undefined,
          threadId: callbackThreadId,
          isGroup,
          isForum,
          auth: {
            isAuthorizedSender: await isTelegramModelCallbackAuthorized({
              chatId,
              isGroup,
              senderId,
              senderUsername,
              context: eventAuthContext,
              cfg: runtimeCfg,
            }),
          },
          callbackMessage: {
            messageId: callbackMessage.message_id,
            chatId: String(chatId),
            messageText: callbackMessage.text ?? callbackMessage.caption,
          },
        },
        respond: {
          reply: async ({ text, buttons }) => {
            await replyToCallbackChat(
              text,
              buttons ? { reply_markup: buildInlineKeyboard(buttons) } : undefined,
            );
          },
          editMessage: async ({ text, buttons }) => {
            await editCallbackMessage(
              text,
              buttons ? { reply_markup: buildInlineKeyboard(buttons) } : undefined,
            );
          },
          editButtons: async ({ buttons }) => {
            await editCallbackButtons(buttons);
          },
          clearButtons: async () => {
            await clearCallbackButtons();
          },
          deleteMessage: async () => {
            await deleteCallbackMessage();
          },
        },
        afterInvoke: async (result) => {
          if (result?.handled === false) {
            return;
          }
          const submitText = resolvePluginCallbackSubmitText(result?.submitText);
          if (!submitText) {
            return;
          }
          const { ctx: syntheticCtx, message: syntheticMessage } =
            buildCallbackSyntheticTextContext({
              ctx,
              callbackMessage,
              callback,
              text: submitText,
              isForum,
            });
          const submitOutcome = await processPluginCallbackSubmitText({
            callbackId: callback.id,
            syntheticCtx,
            syntheticMessage,
            storeAllowFrom,
          });
          if (submitOutcome === "skipped") {
            return;
          }
          // The agent turn already completed. Cleanup failure must not release
          // callback dedupe and replay the submitted turn.
          await clearCallbackButtons().catch((err: unknown) => {
            logVerbose(`telegram plugin callback button cleanup skipped: ${String(err)}`);
          });
        },
      });
      if (pluginCallback.handled) {
        return;
      }

      const managedSelectCallback = parseTelegramManagedSelectCallback(data);
      if (managedSelectCallback) {
        if (
          managedSelectCallback.type === "multi-toggle" ||
          managedSelectCallback.type === "multi-clear"
        ) {
          const buttons = updateMultiSelectKeyboard(
            callbackMessage,
            managedSelectCallback.type === "multi-clear" ? "clear" : "toggle",
            managedSelectCallback.type === "multi-toggle" ? managedSelectCallback.value : "",
          );
          if (buttons.length > 0) {
            try {
              await editCallbackButtons(buttons);
            } catch (editErr) {
              if (!String(editErr).includes("message is not modified")) {
                throw new TelegramRetryableCallbackError(editErr);
              }
            }
          }
          return;
        }

        if (managedSelectCallback.type === "multi-submit") {
          const selected = resolveMultiSelectedValues(cloneInlineKeyboardButtons(callbackMessage));
          const synthetic = buildCallbackSyntheticTextContext({
            ctx,
            callbackMessage,
            callback,
            text: `Multi-select submitted: ${selected.length > 0 ? selected.join(", ") : "none"}`,
            isForum,
          });
          await processMessageWithReplyChain({
            ctx: synthetic.ctx,
            msg: synthetic.message,
            allMedia: [],
            storeAllowFrom,
            options: {
              forceWasMentioned: true,
              messageIdOverride: callback.id,
            },
          });
          return;
        }

        try {
          await clearCallbackButtons();
        } catch (editErr) {
          const errStr = String(editErr);
          if (
            !errStr.includes("message is not modified") &&
            !errStr.includes("there is no text in the message to edit")
          ) {
            throw new TelegramRetryableCallbackError(editErr);
          }
        }
        const synthetic = buildCallbackSyntheticTextContext({
          ctx,
          callbackMessage,
          callback,
          text: `Single-select submitted: ${managedSelectCallback.value}`,
          isForum,
        });
        await processMessageWithReplyChain({
          ctx: synthetic.ctx,
          msg: synthetic.message,
          allMedia: [],
          storeAllowFrom,
          options: {
            forceWasMentioned: true,
            messageIdOverride: callback.id,
          },
        });
        return;
      }

      if (approvalCallback) {
        const isPluginApproval = approvalCallback.approvalId.startsWith("plugin:");
        const pluginApprovalAuthorizedSender = isTelegramExecApprovalApprover({
          cfg: runtimeCfg,
          accountId,
          senderId,
        });
        const execApprovalAuthorizedSender = isTelegramExecApprovalAuthorizedSender({
          cfg: runtimeCfg,
          accountId,
          senderId,
        });
        const authorizedApprovalSender = isPluginApproval
          ? pluginApprovalAuthorizedSender
          : execApprovalAuthorizedSender || pluginApprovalAuthorizedSender;
        if (!authorizedApprovalSender) {
          logVerbose(
            `Blocked telegram approval callback from ${senderId || "unknown"} (not authorized)`,
          );
          return;
        }
        try {
          // Resolve approval callbacks directly so Telegram approvers are not forced through
          // the generic chat-command authorization path.
          await resolveTelegramExecApproval({
            cfg: runtimeCfg,
            approvalId: approvalCallback.approvalId,
            decision: approvalCallback.decision,
            senderId,
            allowPluginFallback: pluginApprovalAuthorizedSender,
          });
        } catch (resolveErr) {
          const errStr = String(resolveErr);
          logVerbose(
            `telegram: failed to resolve approval callback ${approvalCallback.approvalId}: ${errStr}`,
          );
          if (isApprovalNotFoundError(resolveErr)) {
            if (isPluginApproval || pluginApprovalAuthorizedSender) {
              try {
                await clearCallbackButtons();
              } catch (editErr) {
                logVerbose(
                  `telegram: failed to clear expired approval callback buttons: ${String(editErr)}`,
                );
              }
            }
            return;
          }
          throw new TelegramRetryableCallbackError(resolveErr);
        }
        try {
          await clearCallbackButtons();
        } catch (editErr) {
          const errStr = String(editErr);
          if (
            errStr.includes("message is not modified") ||
            errStr.includes("there is no text in the message to edit")
          ) {
            return;
          }
          logVerbose(`telegram: failed to clear approval callback buttons: ${errStr}`);
        }
        return;
      }

      if (opaqueCallbackData) {
        return;
      }

      const paginationMatch = data.match(/^commands_page_(\d+|noop)(?::(.+))?$/);
      if (paginationMatch) {
        const pageValue = paginationMatch[1];
        if (pageValue === "noop") {
          return;
        }

        const page = parseStrictPositiveInteger(pageValue);
        if (page === undefined) {
          return;
        }

        const agentId = paginationMatch[2]?.trim() || resolveDefaultAgentId(runtimeCfg);
        let result: ReturnType<typeof buildCommandsMessagePaginated>;
        try {
          const skillCommands = telegramDeps.listSkillCommandsForAgents({
            cfg: runtimeCfg,
            agentIds: [agentId],
          });
          result = buildCommandsMessagePaginated(runtimeCfg, skillCommands, {
            page,
            forcePaginatedList: true,
            surface: "telegram",
          });
        } catch (err) {
          throw new TelegramRetryableCallbackError(err);
        }

        const keyboard =
          result.totalPages > 1
            ? buildInlineKeyboard(
                buildCommandsPaginationKeyboard(result.currentPage, result.totalPages, agentId),
              )
            : undefined;

        try {
          await editCallbackMessage(result.text, keyboard ? { reply_markup: keyboard } : undefined);
        } catch (editErr) {
          const errStr = String(editErr);
          if (!errStr.includes("message is not modified")) {
            throw new TelegramRetryableCallbackError(editErr);
          }
        }
        return;
      }

      // Model selection callback handler (mdl_prov, mdl_list_*, mdl_sel_*, mdl_back)
      const modelCallback = parseModelCallbackData(data);
      if (modelCallback) {
        await handleTelegramModelCallback({
          modelCallback,
          chatId,
          isGroup,
          isForum,
          senderId,
          senderUsername,
          messageThreadId,
          resolvedThreadId,
          ctx,
          cfg,
          runtimeCfg,
          eventAuthContext,
          telegramDeps,
          isTelegramModelCallbackAuthorized,
          resolveTelegramSessionState,
          editCallbackMessage,
          deleteCallbackMessage,
          replyToCallbackChat,
        });
        return;
      }

      const syntheticMessage = buildSyntheticTextMessage({
        base: withResolvedTelegramForumFlag(callbackMessage, isForum),
        from: callback.from,
        text: callbackCommandText,
      });
      const syntheticCtx = buildSyntheticContext(ctx, syntheticMessage);
      await processMessageWithReplyChain({
        ctx: syntheticCtx,
        msg: syntheticMessage,
        allMedia: [],
        storeAllowFrom,
        options: {
          ...(nativeCallbackCommand ? { commandSource: "native" as const } : {}),
          forceWasMentioned: true,
          messageIdOverride: callback.id,
        },
      });
    } catch (err) {
      if (err instanceof TelegramRetryableCallbackError) {
        if (isPermanentTelegramCallbackEditError(err.cause)) {
          logVerbose(`telegram: swallowing permanent callback edit error: ${String(err.cause)}`);
          return;
        }
        runtime.error?.(danger(`callback handler failed: ${String(err)}`));
        throw err.cause;
      }
      runtime.error?.(danger(`callback handler failed: ${String(err)}`));
      if (isTelegramSpooledReplayUpdate(ctx.update)) {
        recordTelegramMessageProcessingResult({ kind: "failed-retryable", error: err });
      }
    }
  });
}
