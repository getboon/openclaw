// Telegram plugin module implements the /models inline-keyboard callback flow
// (provider list -> model list -> model select) invoked from the callback_query
// handler. Kept as its own module because the provider/model keyboard paging
// and the session-override write are one self-contained product surface with
// no other callers.
import { randomUUID } from "node:crypto";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { applyModelOverrideToSessionEntry } from "openclaw/plugin-sdk/model-session-runtime";
import { formatModelsAvailableHeader } from "openclaw/plugin-sdk/models-provider-runtime";
import { patchSessionEntry, resolveStorePath } from "openclaw/plugin-sdk/session-store-runtime";
import { resolveAgentDir, resolveDefaultModelForAgent } from "./bot-handlers.agent.runtime.js";
import type { createTelegramEventAuthorization } from "./bot-handlers.runtime.event-auth.js";
import type { createTelegramSessionAdmission } from "./bot-handlers.runtime.session-admission.js";
import {
  TelegramRetryableCallbackError,
  type TelegramEventAuthorizationContext,
} from "./bot-handlers.runtime.types.js";
import { resolveTelegramBotHasTopicsEnabled } from "./bot/helpers.js";
import type { TelegramContext } from "./bot/types.js";
import { buildTelegramModelsMenuButtons } from "./command-ui.js";
import {
  buildModelsKeyboard,
  buildProviderKeyboard,
  calculateTotalPages,
  getModelsPageSize,
  resolveModelSelection,
  type ParsedModelCallback,
  type ProviderInfo,
} from "./model-buttons.js";
import { buildInlineKeyboard } from "./send.js";

export async function handleTelegramModelCallback(params: {
  modelCallback: ParsedModelCallback;
  chatId: number;
  isGroup: boolean;
  isForum: boolean;
  senderId: string;
  senderUsername: string;
  messageThreadId?: number;
  resolvedThreadId?: number;
  ctx: Pick<TelegramContext, "me">;
  cfg: OpenClawConfig;
  runtimeCfg: OpenClawConfig;
  eventAuthContext: TelegramEventAuthorizationContext;
  telegramDeps: {
    buildModelsProviderData: (
      cfg: OpenClawConfig,
      agentId: string,
    ) => Promise<{
      byProvider: Map<string, Set<string>>;
      providers: string[];
      modelNames: Map<string, string>;
      resolvedDefault: { provider: string; model: string };
    }>;
    resolveStorePath: typeof resolveStorePath;
  };
  isTelegramModelCallbackAuthorized: ReturnType<
    typeof createTelegramEventAuthorization
  >["isTelegramModelCallbackAuthorized"];
  resolveTelegramSessionState: ReturnType<
    typeof createTelegramSessionAdmission
  >["resolveTelegramSessionState"];
  editCallbackMessage: (text: string, params?: Record<string, unknown>) => Promise<unknown>;
  deleteCallbackMessage: () => Promise<unknown>;
  replyToCallbackChat: (text: string, params?: Record<string, unknown>) => Promise<unknown>;
}): Promise<void> {
  const {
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
  } = params;

  if (
    !(await isTelegramModelCallbackAuthorized({
      chatId,
      isGroup,
      senderId,
      senderUsername,
      context: eventAuthContext,
      cfg: runtimeCfg,
    }))
  ) {
    return;
  }
  let sessionState: ReturnType<typeof resolveTelegramSessionState>;
  let modelData: Awaited<ReturnType<typeof telegramDeps.buildModelsProviderData>>;
  try {
    // Retry only the callback preflight that happens before any visible chat mutation.
    sessionState = resolveTelegramSessionState({
      chatId,
      isGroup,
      isForum,
      messageThreadId,
      resolvedThreadId,
      botHasTopicsEnabled: resolveTelegramBotHasTopicsEnabled(ctx.me),
      senderId,
    });
    modelData = await telegramDeps.buildModelsProviderData(runtimeCfg, sessionState.agentId);
  } catch (err) {
    throw new TelegramRetryableCallbackError(err);
  }
  const { byProvider, providers, modelNames, resolvedDefault: activeResolvedDefault } = modelData;

  const editMessageWithButtons = async (
    text: string,
    buttons: ReturnType<typeof buildProviderKeyboard>,
    extra?: { parse_mode?: "HTML" | "Markdown" | "MarkdownV2" },
  ) => {
    const keyboard = buildInlineKeyboard(buttons);
    const editParams = keyboard ? { reply_markup: keyboard, ...extra } : extra;
    try {
      await editCallbackMessage(text, editParams);
    } catch (editErr) {
      const errStr = String(editErr);
      if (errStr.includes("no text in the message")) {
        try {
          await deleteCallbackMessage();
        } catch {}
        await replyToCallbackChat(text, keyboard ? { reply_markup: keyboard, ...extra } : extra);
      } else if (!errStr.includes("message is not modified")) {
        throw editErr;
      }
    }
  };

  if (modelCallback.type === "providers" || modelCallback.type === "back") {
    if (providers.length === 0) {
      try {
        await editMessageWithButtons("No providers available.", []);
      } catch (err) {
        throw new TelegramRetryableCallbackError(err);
      }
      return;
    }
    const providerInfos: ProviderInfo[] = providers.map((p) => ({
      id: p,
      count: byProvider.get(p)?.size ?? 0,
    }));
    const buttons = buildTelegramModelsMenuButtons({ providers: providerInfos });
    try {
      await editMessageWithButtons("Select a provider:", buttons);
    } catch (err) {
      throw new TelegramRetryableCallbackError(err);
    }
    return;
  }

  if (modelCallback.type === "list") {
    const { provider, page } = modelCallback;
    const modelSet = byProvider.get(provider);
    if (!modelSet || modelSet.size === 0) {
      // Provider not found or no models - show providers list
      const providerInfos: ProviderInfo[] = providers.map((p) => ({
        id: p,
        count: byProvider.get(p)?.size ?? 0,
      }));
      const buttons = buildTelegramModelsMenuButtons({ providers: providerInfos });
      try {
        await editMessageWithButtons(
          `Unknown provider: ${provider}\n\nSelect a provider:`,
          buttons,
        );
      } catch (err) {
        throw new TelegramRetryableCallbackError(err);
      }
      return;
    }
    const models = [...modelSet].toSorted((left, right) => left.localeCompare(right));
    const pageSize = getModelsPageSize();
    const totalPages = calculateTotalPages(models.length, pageSize);
    const safePage = Math.max(1, Math.min(page, totalPages));

    // Resolve current model from session (prefer overrides), then the active default.
    const currentModel =
      sessionState.model || `${activeResolvedDefault.provider}/${activeResolvedDefault.model}`;

    const buttons = buildModelsKeyboard({
      provider,
      models,
      currentModel,
      currentPage: safePage,
      totalPages,
      pageSize,
      modelNames,
    });
    const text = formatModelsAvailableHeader({
      provider,
      total: models.length,
      cfg: runtimeCfg,
      agentDir: resolveAgentDir(runtimeCfg, sessionState.agentId),
      sessionEntry: sessionState.sessionEntry,
    });
    try {
      await editMessageWithButtons(text, buttons);
    } catch (err) {
      throw new TelegramRetryableCallbackError(err);
    }
    return;
  }

  if (modelCallback.type === "select") {
    const selection = resolveModelSelection({
      callback: modelCallback,
      providers,
      byProvider,
    });
    if (selection.kind !== "resolved") {
      const providerInfos: ProviderInfo[] = providers.map((p) => ({
        id: p,
        count: byProvider.get(p)?.size ?? 0,
      }));
      const buttons = buildTelegramModelsMenuButtons({ providers: providerInfos });
      try {
        await editMessageWithButtons(
          `Could not resolve model "${selection.model}".\n\nSelect a provider:`,
          buttons,
        );
      } catch (err) {
        throw new TelegramRetryableCallbackError(err);
      }
      return;
    }

    const modelSet = byProvider.get(selection.provider);
    if (!modelSet?.has(selection.model)) {
      try {
        await editMessageWithButtons(
          `❌ Model "${selection.provider}/${selection.model}" is not allowed.`,
          [],
        );
      } catch (err) {
        throw new TelegramRetryableCallbackError(err);
      }
      return;
    }

    // Directly set model override in session
    try {
      // Use the fresh runtimeCfg (loaded at callback entry) so store path
      // and default-model resolution stay consistent with the next
      // inbound message.  The outer `cfg` is a snapshot captured at
      // handler-registration time and becomes stale after config reloads,
      // which can cause the override to be written to the wrong store or
      // incorrectly treated as the default model (clearing the override).
      const storePath = telegramDeps.resolveStorePath(runtimeCfg.session?.store, {
        agentId: sessionState.agentId,
      });

      const resolvedDefault = resolveDefaultModelForAgent({
        cfg: runtimeCfg,
        agentId: sessionState.agentId,
      });
      const isDefaultSelection =
        selection.provider === resolvedDefault.provider &&
        selection.model === resolvedDefault.model;

      try {
        await patchSessionEntry({
          storePath,
          sessionKey: sessionState.sessionKey,
          fallbackEntry: {
            sessionId: randomUUID(),
            updatedAt: Date.now(),
          },
          replaceEntry: true,
          update: (entry) => {
            applyModelOverrideToSessionEntry({
              entry,
              selection: {
                provider: selection.provider,
                model: selection.model,
                isDefault: isDefaultSelection,
              },
            });
            return entry;
          },
        });
      } catch (err) {
        throw new TelegramRetryableCallbackError(err);
      }

      // Update message to show success with visual feedback
      const escapeHtml = (text: string) =>
        text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
      const actionText = isDefaultSelection
        ? "reset to default"
        : `changed to <b>${escapeHtml(selection.provider)}/${escapeHtml(selection.model)}</b>`;
      const scopeText = isDefaultSelection
        ? "Session selection cleared. Runtime unchanged. New replies use the agent's configured default."
        : `Session-only model selection. Runtime unchanged. Use /model ${escapeHtml(selection.provider)}/${escapeHtml(selection.model)} --runtime &lt;runtime&gt; to switch harnesses. The agent default in openclaw.json is unchanged; /reset or a new session may return to that default.`;
      await editMessageWithButtons(
        `✅ Model ${actionText}\n\n${scopeText}`,
        [], // Empty buttons = remove inline keyboard
        { parse_mode: "HTML" },
      );
    } catch (err) {
      if (err instanceof TelegramRetryableCallbackError) {
        throw err;
      }
      await editMessageWithButtons(`❌ Failed to change model: ${String(err)}`, []);
    }
    return;
  }

  return;
}
