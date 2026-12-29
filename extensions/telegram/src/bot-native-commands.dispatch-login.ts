import type { Bot } from "grammy";
import type { CommandArgs } from "openclaw/plugin-sdk/command-auth-native";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
// Telegram plugin module implements the native /login command's Codex device-code flow.
import { codexChannelLoginRuntime } from "openclaw/plugin-sdk/provider-auth-login-flow-runtime";
import { danger, type RuntimeEnv } from "openclaw/plugin-sdk/runtime-env";
import {
  resolveStorePath,
  updateSessionStoreEntry,
} from "openclaw/plugin-sdk/session-store-runtime";
import { withTelegramApiErrorLogging } from "./api-logging.js";
import {
  defaultTelegramNativeCommandDeps,
  type TelegramNativeCommandDeps,
} from "./bot-native-command-deps.runtime.js";
import type { TelegramNativeCommandRegistrationSetup } from "./bot-native-commands.dispatch-shared.js";
import {
  buildTelegramCodexLoginFlowKey,
  resolveTelegramCodexLoginProviderInput,
} from "./bot-native-commands.menu-context.js";
import {
  activeTelegramCodexLoginFlows,
  loadTelegramNativeCommandRuntime,
} from "./bot-native-commands.runtime-loaders.js";
import type { TelegramNativeCommandContext } from "./bot-native-commands.types.js";
import type { TelegramBotOptions } from "./bot.types.js";
import {
  buildTelegramThreadParams,
  resolveTelegramBotHasTopicsEnabled,
  resolveTelegramThreadSpec,
} from "./bot/helpers.js";
import { resolveTelegramConversationRoute } from "./conversation-route.js";

export async function runTelegramNativeLoginCommand(params: {
  ctx: TelegramNativeCommandContext;
  runtime: RuntimeEnv;
  bot: Bot;
  chatId: number;
  threadParams: ReturnType<typeof buildTelegramThreadParams>;
  senderIsOwner: boolean;
  runtimeCfg: OpenClawConfig;
  isGroup: boolean;
  commandArgs: CommandArgs | undefined;
  route: ReturnType<typeof resolveTelegramConversationRoute>["route"];
  threadSpec: ReturnType<typeof resolveTelegramThreadSpec>;
  telegramDeps: TelegramNativeCommandDeps;
  accountAbortSignal: Pick<TelegramBotOptions, "accountAbortSignal">["accountAbortSignal"];
  senderId: string | undefined;
  resolveCommandTargetSessionKey: TelegramNativeCommandRegistrationSetup["resolveCommandTargetSessionKey"];
}): Promise<void> {
  const {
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
    accountAbortSignal,
    senderId,
    resolveCommandTargetSessionKey,
  } = params;
  const opts = { accountAbortSignal };
  const sendLoginMessage = async (text: string) => {
    await withTelegramApiErrorLogging({
      operation: "sendMessage",
      runtime,
      fn: () => bot.api.sendMessage(chatId, text, threadParams),
    });
  };
  if (!senderIsOwner || !codexChannelLoginRuntime.hasConfiguredCommandOwnerAllowlist(runtimeCfg)) {
    await sendLoginMessage("Only a configured OpenClaw owner can start Codex login from Telegram.");
    return;
  }
  if (isGroup) {
    await sendLoginMessage(
      "For safety, Codex login codes are only sent in a private chat with this bot. DM this bot `/login codex` to pair Codex.",
    );
    return;
  }
  const loginProvider = codexChannelLoginRuntime.resolveProvider(
    resolveTelegramCodexLoginProviderInput(commandArgs),
  );
  if (!loginProvider) {
    await sendLoginMessage("Unsupported login provider. Use `/login codex`.");
    return;
  }
  const flowKey = buildTelegramCodexLoginFlowKey({
    accountId: route.accountId,
    chatId,
    threadSpec,
    agentId: route.agentId,
    provider: loginProvider,
  });
  const reservation = codexChannelLoginRuntime.reserveFlow({
    flows: activeTelegramCodexLoginFlows,
    flowKey,
  });
  if (reservation.status === "active") {
    await sendLoginMessage(
      "A Codex login code is already active for this Telegram chat. Complete it, or wait for it to expire before requesting a new one.",
    );
    return;
  }
  try {
    const loginFlow =
      telegramDeps.runModelsAuthLoginFlow ??
      defaultTelegramNativeCommandDeps.runModelsAuthLoginFlow;
    if (!loginFlow) {
      throw new Error("Codex login flow is unavailable.");
    }
    const nativeCommandRuntime = await loadTelegramNativeCommandRuntime();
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
    const loginResult = await codexChannelLoginRuntime.runDeviceLoginFlow({
      runLoginFlow: loginFlow,
      provider: loginProvider,
      agentId: route.agentId,
      config: runtimeCfg,
      runtime,
      sendMessage: sendLoginMessage,
      unsupportedPromptMessage: "Telegram /login supports only fixed Codex device-code auth.",
      signal: opts.accountAbortSignal,
    });
    const nextProfileId = loginResult.profiles.find(
      (profile) => profile.provider === loginProvider,
    )?.profileId;
    if (!nextProfileId) {
      await sendLoginMessage(
        "Codex login completed, but this Telegram session could not switch to the newly authenticated profile. Retry `/login codex`, or select the profile manually.",
      );
      return;
    }
    const needsSessionUpdate =
      targetSessionEntry &&
      (targetSessionEntry.authProfileOverride !== nextProfileId ||
        targetSessionEntry.authProfileOverrideSource !== "user" ||
        targetSessionEntry.authProfileOverrideCompactionCount !== undefined);
    if (targetSessionEntry) {
      try {
        const storePath = resolveStorePath(runtimeCfg.session?.store, {
          agentId: route.agentId,
        });
        let snapshotMatched = false;
        const persisted = await updateSessionStoreEntry({
          sessionKey: targetSessionKey,
          storePath,
          requireWriteSuccess: true,
          skipMaintenance: true,
          update: (entry) => {
            if (
              entry.sessionId !== targetSessionEntry.sessionId ||
              entry.authProfileOverride !== targetSessionEntry.authProfileOverride ||
              entry.authProfileOverrideSource !== targetSessionEntry.authProfileOverrideSource ||
              entry.authProfileOverrideCompactionCount !==
                targetSessionEntry.authProfileOverrideCompactionCount
            ) {
              return null;
            }
            snapshotMatched = true;
            return needsSessionUpdate
              ? {
                  authProfileOverride: nextProfileId,
                  authProfileOverrideSource: "user",
                  authProfileOverrideCompactionCount: undefined,
                }
              : null;
          },
        });
        if (
          !snapshotMatched ||
          !persisted ||
          persisted.authProfileOverride !== nextProfileId ||
          persisted.authProfileOverrideSource !== "user" ||
          persisted.authProfileOverrideCompactionCount !== undefined
        ) {
          await sendLoginMessage(
            "Codex login completed, but this Telegram session could not switch to the newly authenticated profile. Retry `/login codex`, or select the profile manually.",
          );
          return;
        }
      } catch (error) {
        runtime.error?.(
          danger(
            `telegram /login codex completed but failed to update session auth profile: ${String(
              error,
            )}`,
          ),
        );
        await sendLoginMessage(
          "Codex login completed, but this Telegram session could not switch to the newly authenticated profile. Retry `/login codex`, or select the profile manually.",
        );
        return;
      }
    }
    await sendLoginMessage("Codex login complete. Try your request again now.");
  } catch {
    runtime.error?.(danger("telegram /login codex failed"));
    await sendLoginMessage(
      "Codex login did not complete. Send `/login codex` to request a new code.",
    );
  } finally {
    codexChannelLoginRuntime.releaseFlow({
      flows: activeTelegramCodexLoginFlows,
      flowKey,
      record: reservation.record,
    });
  }
}
