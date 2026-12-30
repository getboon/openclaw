import type {
  DmPolicy,
  OpenClawConfig,
  TelegramGroupConfig,
  TelegramTopicConfig,
} from "openclaw/plugin-sdk/config-contracts";
import { logVerbose, sleepWithAbort } from "openclaw/plugin-sdk/runtime-env";
import { expandTelegramAllowFromWithAccessGroups } from "./access-groups.js";
// Telegram plugin module implements the shared event-authorization gate used
// by reactions, callback queries, and model-selection callbacks: resolving the
// group-allow context once per event and applying the per-mode dm/group
// allowlist rules, plus the plugin-callback submitText replay helper that
// reuses the same processMessageWithReplyChain retry/settlement shape.
import { normalizeDmAllowFromWithStore, resolveTelegramEffectiveDmPolicy } from "./bot-access.js";
import type { createTelegramDispatchPolicy } from "./bot-handlers.runtime.dispatch-policy.js";
import type { createTelegramReplyChainPipeline } from "./bot-handlers.runtime.reply-chain.js";
import {
  TelegramRetryableCallbackError,
  type TelegramEventAuthorizationContext,
  type TelegramEventAuthorizationMode,
  type TelegramGroupAllowContext,
} from "./bot-handlers.runtime.types.js";
import {
  createTelegramSpooledReplayDeferredParticipant,
  getTelegramSpooledReplayDeferredParticipant,
  isTelegramSpooledReplayUpdate,
  type TelegramMessageProcessingResult,
} from "./bot-processing-outcome.js";
import {
  isTelegramCommandsAllowFromConfigured,
  resolveTelegramCommandAuthorization,
  resolveTelegramGroupAllowFromContext,
} from "./bot/helpers.js";
import type { TelegramGetChat } from "./bot/types.js";
import {
  resolveTelegramCommandIngressAuthorization,
  resolveTelegramEventIngressAuthorization,
} from "./ingress.js";
import {
  isTelegramEditTargetMissingError,
  isTelegramMessageHasNoTextError,
} from "./network-errors.js";

const TELEGRAM_PLUGIN_CALLBACK_SUBMIT_RETRY_DELAYS_MS = [250, 1000, 2500] as const;
const REPLY_SESSION_INIT_CONFLICT_MESSAGE_RE = /reply session initialization conflicted for \S+/u;

const TELEGRAM_EVENT_AUTH_RULES: Record<
  TelegramEventAuthorizationMode,
  {
    enforceDirectAuthorization: boolean;
    enforceGroupAllowlistAuthorization: boolean;
    deniedDmReason: string;
    deniedGroupReason: string;
  }
> = {
  reaction: {
    enforceDirectAuthorization: true,
    enforceGroupAllowlistAuthorization: false,
    deniedDmReason: "reaction unauthorized by dm policy/allowlist",
    deniedGroupReason: "reaction unauthorized by group allowlist",
  },
  "callback-scope": {
    enforceDirectAuthorization: false,
    enforceGroupAllowlistAuthorization: false,
    deniedDmReason: "callback unauthorized by inlineButtonsScope",
    deniedGroupReason: "callback unauthorized by inlineButtonsScope",
  },
  "callback-allowlist": {
    enforceDirectAuthorization: true,
    // Group auth is already enforced by shouldSkipGroupMessage (group policy + allowlist).
    // An extra allowlist gate here would block users whose original command was authorized.
    enforceGroupAllowlistAuthorization: false,
    deniedDmReason: "callback unauthorized by inlineButtonsScope allowlist",
    deniedGroupReason: "callback unauthorized by inlineButtonsScope allowlist",
  },
};

const isPermanentTelegramCallbackEditError = (err: unknown): boolean =>
  isTelegramEditTargetMissingError(err) || isTelegramMessageHasNoTextError(err);

const resolvePluginCallbackSubmitText = (submitText: unknown): string | undefined => {
  if (typeof submitText !== "string") {
    return undefined;
  }
  const trimmed = submitText.trim();
  return trimmed ? trimmed : undefined;
};

const isReplySessionInitConflictError = (err: unknown): boolean =>
  REPLY_SESSION_INIT_CONFLICT_MESSAGE_RE.test(String(err instanceof Error ? err.message : err));

const isReplySessionInitConflictResult = (result: TelegramMessageProcessingResult): boolean =>
  result.kind === "failed-retryable" && isReplySessionInitConflictError(result.error);

export function createTelegramEventAuthorization(deps: {
  bot: { api: { getChat: TelegramGetChat } };
  cfg: OpenClawConfig;
  accountId: string;
  telegramCfg: { dmPolicy?: DmPolicy };
  allowFrom: Array<string | number> | undefined;
  groupAllowFrom: Array<string | number> | undefined;
  telegramDeps: {
    readChannelAllowFromStore?: Parameters<
      typeof resolveTelegramGroupAllowFromContext
    >[0]["readChannelAllowFromStore"];
  };
  resolveTelegramGroupConfig: (
    chatId: number | string,
    threadId: number | undefined,
  ) => { groupConfig?: TelegramGroupConfig; topicConfig?: TelegramTopicConfig };
  shouldSkipGroupMessage: ReturnType<
    typeof createTelegramReplyChainPipeline
  >["shouldSkipGroupMessage"];
  processMessageWithReplyChain: ReturnType<
    typeof createTelegramReplyChainPipeline
  >["processMessageWithReplyChain"];
  buildFailedProcessingResult: ReturnType<
    typeof createTelegramDispatchPolicy
  >["buildFailedProcessingResult"];
}) {
  const {
    bot,
    cfg,
    accountId,
    telegramCfg,
    allowFrom,
    groupAllowFrom,
    telegramDeps,
    resolveTelegramGroupConfig,
    shouldSkipGroupMessage,
    processMessageWithReplyChain,
    buildFailedProcessingResult,
  } = deps;

  const getChat: TelegramGetChat = bot.api.getChat.bind(bot.api);

  const processPluginCallbackSubmitText = async (params: {
    callbackId: string;
    syntheticCtx: Parameters<typeof processMessageWithReplyChain>[0]["ctx"];
    syntheticMessage: Parameters<typeof processMessageWithReplyChain>[0]["msg"];
    storeAllowFrom: Parameters<typeof processMessageWithReplyChain>[0]["storeAllowFrom"];
  }): Promise<"completed" | "skipped"> => {
    const spooledReplayParticipant = isTelegramSpooledReplayUpdate(params.syntheticCtx.update)
      ? (getTelegramSpooledReplayDeferredParticipant() ??
        createTelegramSpooledReplayDeferredParticipant(
          `plugin-callback-submit:${params.callbackId}`,
        ) ??
        undefined)
      : undefined;
    const settleFinalResult = (result: TelegramMessageProcessingResult) => {
      spooledReplayParticipant?.settle(result);
      return result.kind;
    };
    for (let attempt = 0; ; attempt++) {
      try {
        const result = await processMessageWithReplyChain({
          ctx: params.syntheticCtx,
          msg: params.syntheticMessage,
          allMedia: [],
          storeAllowFrom: params.storeAllowFrom,
          options: {
            spooledReplay: true,
            isolateSpooledReplaySettlement: true,
            forceWasMentioned: true,
            messageIdOverride: params.callbackId,
          },
          spooledReplayAbortSignal: spooledReplayParticipant?.abortSignal,
        });
        if (result.kind === "completed") {
          settleFinalResult(result);
          return "completed";
        }
        if (result.kind === "skipped") {
          settleFinalResult(result);
          return "skipped";
        }
        const retryDelayMs = TELEGRAM_PLUGIN_CALLBACK_SUBMIT_RETRY_DELAYS_MS[attempt];
        if (!isReplySessionInitConflictResult(result) || retryDelayMs === undefined) {
          throw new TelegramRetryableCallbackError(result.error);
        }
        logVerbose(
          `telegram plugin callback submitText hit active reply session; retrying in ${retryDelayMs}ms`,
        );
        await sleepWithAbort(retryDelayMs, spooledReplayParticipant?.abortSignal);
        continue;
      } catch (err) {
        const retryDelayMs = TELEGRAM_PLUGIN_CALLBACK_SUBMIT_RETRY_DELAYS_MS[attempt];
        if (!isReplySessionInitConflictError(err) || retryDelayMs === undefined) {
          settleFinalResult(buildFailedProcessingResult(err));
          throw err;
        }
        logVerbose(
          `telegram plugin callback submitText hit active reply session; retrying in ${retryDelayMs}ms`,
        );
        await sleepWithAbort(retryDelayMs, spooledReplayParticipant?.abortSignal);
      }
    }
  };

  const resolveTelegramEventAuthorizationContext = async (params: {
    chatId: number;
    isGroup: boolean;
    isForum: boolean;
    senderId?: string;
    messageThreadId?: number;
    groupAllowContext?: TelegramGroupAllowContext;
  }): Promise<TelegramEventAuthorizationContext> => {
    const groupAllowContext =
      params.groupAllowContext ??
      (await resolveTelegramGroupAllowFromContext({
        cfg,
        chatId: params.chatId,
        accountId,
        dmPolicy: telegramCfg.dmPolicy,
        allowFrom,
        senderId: params.senderId,
        isGroup: params.isGroup,
        isForum: params.isForum,
        messageThreadId: params.messageThreadId,
        groupAllowFrom,
        readChannelAllowFromStore: telegramDeps.readChannelAllowFromStore,
        resolveTelegramGroupConfig,
      }));
    const effectiveDmPolicy = resolveTelegramEffectiveDmPolicy({
      isGroup: params.isGroup,
      groupConfig: groupAllowContext.groupConfig,
      dmPolicy: telegramCfg.dmPolicy,
    });
    return { dmPolicy: effectiveDmPolicy, ...groupAllowContext };
  };

  const authorizeTelegramEventSender = async (params: {
    chatId: number;
    chatTitle?: string;
    isGroup: boolean;
    senderId: string;
    senderUsername: string;
    mode: TelegramEventAuthorizationMode;
    context: TelegramEventAuthorizationContext;
  }): Promise<boolean> => {
    const { chatId, chatTitle, isGroup, senderId, senderUsername, mode, context } = params;
    const {
      dmPolicy,
      resolvedThreadId,
      storeAllowFrom,
      groupConfig,
      topicConfig,
      groupAllowOverride,
      effectiveGroupAllow,
      hasGroupAllowOverride,
    } = context;
    const authRules = TELEGRAM_EVENT_AUTH_RULES[mode];
    const {
      enforceDirectAuthorization,
      enforceGroupAllowlistAuthorization,
      deniedDmReason,
      deniedGroupReason,
    } = authRules;
    if (
      shouldSkipGroupMessage({
        isGroup,
        chatId,
        chatTitle,
        resolvedThreadId,
        senderId,
        senderUsername,
        effectiveGroupAllow,
        hasGroupAllowOverride,
        groupConfig,
        topicConfig,
      })
    ) {
      return false;
    }

    if (!isGroup && enforceDirectAuthorization) {
      // For DMs, prefer per-DM/topic allowFrom (groupAllowOverride) over account-level allowFrom.
      const dmAllowFrom = groupAllowOverride ?? allowFrom;
      const expandedDmAllowFrom = await expandTelegramAllowFromWithAccessGroups({
        cfg,
        allowFrom: dmAllowFrom,
        accountId,
        senderId,
      });
      const effectiveDmAllow = normalizeDmAllowFromWithStore({
        allowFrom: expandedDmAllowFrom,
        storeAllowFrom,
        dmPolicy,
      });
      const eventAccess = await resolveTelegramEventIngressAuthorization({
        accountId,
        dmPolicy,
        isGroup,
        chatId,
        resolvedThreadId,
        senderId,
        effectiveDmAllow,
        effectiveGroupAllow,
        enforceGroupAuthorization: false,
        eventKind: mode === "reaction" ? "reaction" : "button",
      });
      if (eventAccess.decision !== "allow") {
        if (eventAccess.reasonCode === "dm_policy_disabled") {
          logVerbose(
            `Blocked telegram direct event from ${senderId || "unknown"} (${deniedDmReason})`,
          );
          return false;
        }
        logVerbose(`Blocked telegram direct sender ${senderId || "unknown"} (${deniedDmReason})`);
        return false;
      }
    }
    if (isGroup && enforceGroupAllowlistAuthorization) {
      const eventAccess = await resolveTelegramEventIngressAuthorization({
        accountId,
        dmPolicy,
        isGroup,
        chatId,
        resolvedThreadId,
        senderId,
        effectiveDmAllow: normalizeDmAllowFromWithStore({ allowFrom: [], dmPolicy }),
        effectiveGroupAllow,
        enforceGroupAuthorization: true,
        eventKind: mode === "reaction" ? "reaction" : "button",
      });
      if (eventAccess.decision !== "allow") {
        logVerbose(`Blocked telegram group sender ${senderId || "unknown"} (${deniedGroupReason})`);
        return false;
      }
    }
    return true;
  };

  const isTelegramModelCallbackAuthorized = async (params: {
    chatId: number;
    isGroup: boolean;
    senderId: string;
    senderUsername: string;
    context: TelegramEventAuthorizationContext;
    cfg: OpenClawConfig;
  }): Promise<boolean> => {
    const { chatId, isGroup, senderId, senderUsername, context, cfg: cfgLocal } = params;
    const dmAllowFrom = context.groupAllowOverride ?? allowFrom;
    if (isTelegramCommandsAllowFromConfigured(cfgLocal)) {
      return resolveTelegramCommandAuthorization({
        cfg: cfgLocal,
        accountId,
        chatId,
        isGroup,
        threadSpec: context.threadSpec,
        senderId,
        senderUsername,
      }).isAuthorizedSender;
    }

    const expandedDmAllowFrom = await expandTelegramAllowFromWithAccessGroups({
      cfg: cfgLocal,
      allowFrom: dmAllowFrom,
      accountId,
      senderId,
    });
    const dmAllow = normalizeDmAllowFromWithStore({
      allowFrom: expandedDmAllowFrom,
      storeAllowFrom: isGroup ? [] : context.storeAllowFrom,
      dmPolicy: context.dmPolicy,
    });
    return (
      await resolveTelegramCommandIngressAuthorization({
        accountId,
        cfg: cfgLocal,
        dmPolicy: context.dmPolicy,
        isGroup,
        chatId,
        resolvedThreadId: context.resolvedThreadId,
        senderId,
        effectiveDmAllow: dmAllow,
        effectiveGroupAllow: context.effectiveGroupAllow,
        ownerAccess: { ownerList: [], senderIsOwner: false },
        eventKind: "button",
      })
    ).authorized;
  };

  return {
    getChat,
    isPermanentTelegramCallbackEditError,
    resolvePluginCallbackSubmitText,
    isReplySessionInitConflictError,
    isReplySessionInitConflictResult,
    processPluginCallbackSubmitText,
    resolveTelegramEventAuthorizationContext,
    authorizeTelegramEventSender,
    isTelegramModelCallbackAuthorized,
  };
}

export type TelegramEventAuthorization = ReturnType<typeof createTelegramEventAuthorization>;
