// Telegram plugin module implements the reply-chain/prompt-context assembly
// pipeline: everything processMessageWithReplyChain needs to turn one inbound
// Telegram message into a processMessage() call with reply media, reply chain,
// and prompt context attached. Grouped together because they share the
// message cache and because buildPromptContextForMessage, resolveReplyMediaForChain,
// and shouldSkipGroupMessage have no other callers outside this pipeline.
import type { Bot } from "grammy";
import type { Message } from "grammy/types";
import type {
  ChannelGroupPolicy,
  DmPolicy,
  OpenClawConfig,
  TelegramGroupConfig,
  TelegramTopicConfig,
} from "openclaw/plugin-sdk/config-contracts";
import { resolveChannelContextVisibilityMode } from "openclaw/plugin-sdk/context-visibility-runtime";
import type { readChannelAllowFromStore } from "openclaw/plugin-sdk/conversation-runtime";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import { evaluateSupplementalContextVisibility } from "openclaw/plugin-sdk/security-runtime";
import { expandTelegramAllowFromWithAccessGroups } from "./access-groups.js";
import { resolveTelegramAccount, type TelegramMediaRuntimeOptions } from "./accounts.js";
import {
  firstDefined,
  normalizeAllowFrom,
  isSenderAllowed,
  resolveTelegramEffectiveDmPolicy,
  type NormalizedAllowFrom,
} from "./bot-access.js";
import type { createTelegramDispatchPolicy } from "./bot-handlers.runtime.dispatch-policy.js";
import { createTelegramPromptContextBuilder } from "./bot-handlers.runtime.prompt-context.js";
import type { createTelegramSessionAdmission } from "./bot-handlers.runtime.session-admission.js";
import type { PromptContextMessageSelection } from "./bot-handlers.runtime.types.js";
import type { TelegramMediaRef } from "./bot-message-context.js";
import type { TelegramMessageContextOptions } from "./bot-message-context.types.js";
import type { RegisterTelegramHandlerParams } from "./bot-native-commands.js";
import {
  createTelegramSpooledReplayParticipant,
  createTelegramSpooledReplayDeferredParticipant,
  getTelegramSpooledReplayDeferredParticipant,
  isTelegramSpooledReplayUpdate,
  type TelegramMessageProcessingResult,
  type TelegramSpooledReplayDeferredParticipant,
} from "./bot-processing-outcome.js";
import { resolveTelegramForumThreadId, loadTelegramPairingStoreIfNeeded } from "./bot/helpers.js";
import type { TelegramContext } from "./bot/types.js";
import {
  evaluateTelegramGroupBaseAccess,
  evaluateTelegramGroupPolicyAccess,
} from "./group-access.js";
import { resolveTelegramScopedGroupConfig } from "./group-config-helpers.js";
import {
  buildTelegramReplyChain,
  createTelegramMessageCache,
  type TelegramCachedMessageNode,
} from "./message-cache.js";
import type { TelegramMessageDispatchReplayClaim } from "./message-dispatch-dedupe.js";
import { resolveTelegramPromptMediaPath } from "./prompt-media-path.js";

export function createTelegramReplyChainPipeline(deps: {
  cfg: OpenClawConfig;
  accountId: string;
  telegramCfg: { dmPolicy?: DmPolicy; historyLimit?: number };
  allowFrom: Array<string | number> | undefined;
  opts: Pick<RegisterTelegramHandlerParams["opts"], "groupAllowFrom" | "allowFrom">;
  resolveTelegramGroupConfig: (
    chatId: number | string,
    threadId: number | undefined,
  ) => { groupConfig?: TelegramGroupConfig; topicConfig?: TelegramTopicConfig };
  resolveGroupPolicy: (chatId: number | string, cfg: OpenClawConfig) => ChannelGroupPolicy;
  logger: { warn: (obj: unknown, msg: string) => void; info: (obj: unknown, msg: string) => void };
  bot: Bot;
  mediaMaxBytes: number;
  mediaRuntimeWithAbort: TelegramMediaRuntimeOptions & { abortSignal?: AbortSignal };
  messageCache: ReturnType<typeof createTelegramMessageCache>;
  telegramDeps: {
    getRuntimeConfig: () => OpenClawConfig;
    readChannelAllowFromStore?: typeof readChannelAllowFromStore;
  };
  processMessage: RegisterTelegramHandlerParams["processMessage"];
  resolveTelegramSessionState: ReturnType<
    typeof createTelegramSessionAdmission
  >["resolveTelegramSessionState"];
  commitDispatchDedupeKeys: ReturnType<
    typeof createTelegramDispatchPolicy
  >["commitDispatchDedupeKeys"];
  releaseDispatchDedupeKeys: ReturnType<
    typeof createTelegramDispatchPolicy
  >["releaseDispatchDedupeKeys"];
  buildFailedProcessingResult: ReturnType<
    typeof createTelegramDispatchPolicy
  >["buildFailedProcessingResult"];
  beginSpooledReplaySettlementHolds: ReturnType<
    typeof createTelegramDispatchPolicy
  >["beginSpooledReplaySettlementHolds"];
  settleSpooledReplayParticipants: ReturnType<
    typeof createTelegramDispatchPolicy
  >["settleSpooledReplayParticipants"];
}) {
  const {
    cfg,
    accountId,
    telegramCfg,
    allowFrom,
    opts,
    resolveTelegramGroupConfig,
    resolveGroupPolicy,
    logger,
    bot,
    mediaMaxBytes,
    mediaRuntimeWithAbort,
    messageCache,
    telegramDeps,
    processMessage,
    resolveTelegramSessionState,
    commitDispatchDedupeKeys,
    releaseDispatchDedupeKeys,
    buildFailedProcessingResult,
    beginSpooledReplaySettlementHolds,
    settleSpooledReplayParticipants,
  } = deps;

  const { buildPromptContextForMessage, resolveReplyMediaForChain } =
    createTelegramPromptContextBuilder({
      cfg,
      accountId,
      telegramCfg,
      logger,
      bot,
      mediaMaxBytes,
      mediaRuntimeWithAbort,
      messageCache,
      resolveTelegramSessionState,
    });

  const loadStoreAllowFrom = async (msg: Message) => {
    const isGroup = msg.chat.type === "group" || msg.chat.type === "supergroup";
    const { groupConfig, topicConfig } = resolveTelegramGroupConfig(
      msg.chat.id,
      msg.message_thread_id,
    );
    const groupAllowOverride = firstDefined(topicConfig?.allowFrom, groupConfig?.allowFrom);
    const effectiveDmPolicy = resolveTelegramEffectiveDmPolicy({
      isGroup,
      groupConfig,
      dmPolicy: telegramCfg.dmPolicy,
    });
    return loadTelegramPairingStoreIfNeeded({
      cfg,
      allowFrom,
      groupAllowOverride,
      accountId,
      senderId: msg.from?.id != null ? String(msg.from.id) : undefined,
      isGroup,
      effectiveDmPolicy,
      readChannelAllowFromStore: telegramDeps.readChannelAllowFromStore,
    });
  };

  const recordMessageForReplyChain = (msg: Message, threadId?: number) =>
    messageCache.record({
      accountId,
      chatId: msg.chat.id,
      msg,
      ...(threadId != null ? { threadId } : {}),
    });

  const buildReplyChainForMessage = (msg: Message) =>
    buildTelegramReplyChain({
      cache: messageCache,
      accountId,
      chatId: msg.chat.id,
      msg,
    });

  const processMessageWithReplyChain = async (params: {
    ctx: TelegramContext;
    msg: Message;
    allMedia: TelegramMediaRef[];
    promptContextMessageSelection?: PromptContextMessageSelection;
    storeAllowFrom: string[];
    options?: TelegramMessageContextOptions;
    dispatchDedupeKeys?: TelegramMessageDispatchReplayClaim[];
    spooledReplayParticipants?: readonly TelegramSpooledReplayDeferredParticipant[];
    spooledReplayAbortSignal?: AbortSignal;
  }): Promise<TelegramMessageProcessingResult> => {
    let dispatchDedupeCommitted = false;
    let spooledReplayFinalResult: TelegramMessageProcessingResult | undefined;
    let spooledReplayFinalization: Promise<TelegramMessageProcessingResult> | undefined;
    const spooledReplay =
      params.options?.spooledReplay === true ||
      isTelegramSpooledReplayUpdate(params.ctx.update) ||
      Boolean(params.spooledReplayParticipants?.length);
    const explicitParticipants = params.spooledReplayParticipants ?? [];
    const frameParticipant =
      spooledReplay &&
      explicitParticipants.length === 0 &&
      params.options?.isolateSpooledReplaySettlement !== true
        ? (getTelegramSpooledReplayDeferredParticipant() ??
          createTelegramSpooledReplayDeferredParticipant(
            `message:${params.msg.chat.id}:${params.msg.message_id}`,
          ) ??
          undefined)
        : undefined;
    const ingressSpooledReplayParticipants = [
      ...explicitParticipants,
      ...(frameParticipant ? [frameParticipant] : []),
    ];
    const processingParticipant =
      explicitParticipants.length > 0
        ? createTelegramSpooledReplayParticipant(
            `message-processing:${params.msg.chat.id}:${params.msg.message_id}`,
          )
        : frameParticipant;
    if (processingParticipant && explicitParticipants.length > 0) {
      for (const participant of explicitParticipants) {
        void participant.task.then((result) => {
          processingParticipant.settle(result);
        });
      }
    }
    const spooledReplayParticipants = [
      ...new Set([
        ...ingressSpooledReplayParticipants,
        ...(processingParticipant ? [processingParticipant] : []),
      ]),
    ];
    const finalizeSpooledReplayResult = async (
      result: TelegramMessageProcessingResult,
    ): Promise<TelegramMessageProcessingResult> => {
      if (spooledReplayFinalResult) {
        return spooledReplayFinalResult;
      }
      if (spooledReplayFinalization) {
        return await spooledReplayFinalization;
      }
      const finalization = (async () => {
        const finalized = result;
        if (result.kind === "completed") {
          // Do not cache or settle a durable-adoption failure. Deferred queue
          // ownership retries this callback with the same spool participants.
          const releaseSettlementHolds = beginSpooledReplaySettlementHolds(
            ingressSpooledReplayParticipants,
          );
          try {
            await commitDispatchDedupeKeys(params.dispatchDedupeKeys ?? [], {
              requirePersistent: true,
            });
          } catch (error) {
            releaseSettlementHolds("replay-pending");
            throw error;
          }
          releaseSettlementHolds("discard-pending");
          dispatchDedupeCommitted = true;
        } else {
          releaseDispatchDedupeKeys(
            params.dispatchDedupeKeys ?? [],
            result.kind === "failed-retryable" ? result.error : undefined,
          );
        }
        spooledReplayFinalResult = finalized;
        settleSpooledReplayParticipants(spooledReplayParticipants, finalized);
        return finalized;
      })();
      spooledReplayFinalization = finalization;
      try {
        return await finalization;
      } finally {
        if (!spooledReplayFinalResult && spooledReplayFinalization === finalization) {
          spooledReplayFinalization = undefined;
        }
      }
    };
    try {
      const replyChainNodes = await buildReplyChainForMessage(params.msg);
      const isGroupConversation =
        params.msg.chat.type === "group" || params.msg.chat.type === "supergroup";
      const runtimeCfg = telegramDeps.getRuntimeConfig();
      const runtimeTelegramCfg = resolveTelegramAccount({ cfg: runtimeCfg, accountId }).config;
      const isForum =
        params.msg.chat.type === "supergroup" &&
        Boolean(params.msg.chat.is_forum || params.msg.is_topic_message);
      const scopedThreadId = resolveTelegramForumThreadId({
        isForum,
        messageThreadId: params.msg.message_thread_id,
      });
      const { groupConfig, topicConfig } = resolveTelegramScopedGroupConfig(
        runtimeTelegramCfg,
        params.msg.chat.id,
        scopedThreadId,
      );
      const scopedAllowFrom = firstDefined(topicConfig?.allowFrom, groupConfig?.allowFrom);
      const configuredGroupAllowFrom =
        scopedAllowFrom ??
        opts.groupAllowFrom ??
        runtimeTelegramCfg.groupAllowFrom ??
        runtimeTelegramCfg.allowFrom ??
        opts.allowFrom;
      const contextVisibilityMode = resolveChannelContextVisibilityMode({
        cfg: runtimeCfg,
        channel: "telegram",
        accountId,
      });
      const shouldHydrateReplyMedia = async (
        node: TelegramCachedMessageNode,
        index: number,
      ): Promise<boolean> => {
        if (!isGroupConversation) {
          return true;
        }
        const expandedAllowFrom = await expandTelegramAllowFromWithAccessGroups({
          cfg: runtimeCfg,
          allowFrom: configuredGroupAllowFrom,
          accountId,
          senderId: node.senderId,
        });
        const effectiveAllow = normalizeAllowFrom(expandedAllowFrom);
        const senderAllowed = effectiveAllow.hasEntries
          ? isSenderAllowed({
              allow: effectiveAllow,
              senderId: node.senderId,
              senderUsername: node.senderUsername,
            })
          : true;
        return evaluateSupplementalContextVisibility({
          mode: contextVisibilityMode,
          kind: index === 0 ? "quote" : "thread",
          senderAllowed,
        }).include;
      };
      const { replyMedia, replyChain } = await resolveReplyMediaForChain(
        params.ctx,
        replyChainNodes,
        shouldHydrateReplyMedia,
      );
      const promptContextMediaByMessageId = new Map<string, TelegramMediaRef>();
      const currentMessageId =
        typeof params.msg.message_id === "number" ? String(params.msg.message_id) : undefined;
      for (const [index, media] of params.allMedia.entries()) {
        const messageId = media.sourceMessageId ?? (index === 0 ? currentMessageId : undefined);
        const promptMediaPath = media.path ? resolveTelegramPromptMediaPath(media.path) : undefined;
        if (messageId && promptMediaPath) {
          promptContextMediaByMessageId.set(messageId, {
            ...media,
            path: promptMediaPath,
          });
        }
      }
      for (const entry of replyChain) {
        const promptMediaPath = entry.mediaPath
          ? resolveTelegramPromptMediaPath(entry.mediaPath)
          : undefined;
        if (entry.messageId && entry.mediaPath && promptMediaPath && entry.mediaKind) {
          promptContextMediaByMessageId.set(entry.messageId, {
            kind: entry.mediaKind,
            path: promptMediaPath,
            ...(entry.mediaType ? { contentType: entry.mediaType } : {}),
          });
        }
      }
      const promptContext = await buildPromptContextForMessage(
        params.ctx,
        params.msg,
        replyChainNodes,
        params.options,
        promptContextMediaByMessageId,
        params.promptContextMessageSelection,
      );
      const result = await processMessage(
        params.ctx,
        params.allMedia,
        params.storeAllowFrom,
        params.options,
        replyMedia,
        replyChain,
        promptContext,
        {
          onDispatchStart: async () => {
            await commitDispatchDedupeKeys(params.dispatchDedupeKeys ?? []);
            dispatchDedupeCommitted = true;
          },
          spooledReplayAbortSignal: params.spooledReplayAbortSignal,
          spooledReplayParticipant: processingParticipant,
          finalizeSpooledReplayResult: async (processingResult) =>
            await finalizeSpooledReplayResult(processingResult),
          completeSpooledReplayAfterIrrevocableAdoption: async () => {
            const completed = { kind: "completed" } satisfies TelegramMessageProcessingResult;
            return await finalizeSpooledReplayResult(completed);
          },
        },
      );
      if (spooledReplay) {
        return await finalizeSpooledReplayResult(result);
      }
      if (result.kind === "completed" && !dispatchDedupeCommitted) {
        await commitDispatchDedupeKeys(params.dispatchDedupeKeys ?? []);
      } else if (result.kind !== "completed" && !dispatchDedupeCommitted) {
        releaseDispatchDedupeKeys(params.dispatchDedupeKeys ?? []);
      }
      return result;
    } catch (err) {
      if (spooledReplay) {
        return await finalizeSpooledReplayResult(buildFailedProcessingResult(err));
      }
      if (!dispatchDedupeCommitted) {
        releaseDispatchDedupeKeys(params.dispatchDedupeKeys ?? [], err);
      }
      throw err;
    }
  };

  const shouldSkipGroupMessage = (params: {
    isGroup: boolean;
    chatId: string | number;
    chatTitle?: string;
    resolvedThreadId?: number;
    senderId: string;
    senderUsername: string;
    effectiveGroupAllow: NormalizedAllowFrom;
    hasGroupAllowOverride: boolean;
    groupConfig?: TelegramGroupConfig;
    topicConfig?: TelegramTopicConfig;
  }) => {
    const {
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
    } = params;
    const baseAccess = evaluateTelegramGroupBaseAccess({
      isGroup,
      groupConfig,
      topicConfig,
      hasGroupAllowOverride,
      effectiveGroupAllow,
      senderId,
      senderUsername,
      enforceAllowOverride: true,
      requireSenderForAllowOverride: true,
    });
    if (!baseAccess.allowed) {
      if (baseAccess.reason === "group-disabled") {
        logVerbose(`Blocked telegram group ${chatId} (group disabled)`);
        return true;
      }
      if (baseAccess.reason === "topic-disabled") {
        logVerbose(
          `Blocked telegram topic ${chatId} (${resolvedThreadId ?? "unknown"}) (topic disabled)`,
        );
        return true;
      }
      logVerbose(
        `Blocked telegram group sender ${senderId || "unknown"} (group allowFrom override)`,
      );
      return true;
    }
    if (!isGroup) {
      return false;
    }
    const policyAccess = evaluateTelegramGroupPolicyAccess({
      isGroup,
      chatId,
      cfg,
      telegramCfg,
      topicConfig,
      groupConfig,
      effectiveGroupAllow,
      senderId,
      senderUsername,
      resolveGroupPolicy,
      enforcePolicy: true,
      enforceAllowlistAuthorization: true,
      allowEmptyAllowlistEntries: false,
      requireSenderForAllowlistAuthorization: true,
      checkChatAllowlist: true,
    });
    if (!policyAccess.allowed) {
      if (policyAccess.reason === "group-policy-disabled") {
        logVerbose("Blocked telegram group message (groupPolicy: disabled)");
        return true;
      }
      if (policyAccess.reason === "group-policy-allowlist-no-sender") {
        logVerbose("Blocked telegram group message (no sender ID, groupPolicy: allowlist)");
        return true;
      }
      if (policyAccess.reason === "group-policy-allowlist-empty") {
        logVerbose(
          "Blocked telegram group message (groupPolicy: allowlist, no group allowlist entries)",
        );
        return true;
      }
      if (policyAccess.reason === "group-policy-allowlist-unauthorized") {
        logVerbose(`Blocked telegram group message from ${senderId} (groupPolicy: allowlist)`);
        return true;
      }
      logger.info({ chatId, title: chatTitle, reason: "not-allowed" }, "skipping group message");
      return true;
    }
    return false;
  };

  return {
    loadStoreAllowFrom,
    recordMessageForReplyChain,
    buildReplyChainForMessage,
    processMessageWithReplyChain,
    shouldSkipGroupMessage,
  };
}

export type TelegramReplyChainPipeline = ReturnType<typeof createTelegramReplyChainPipeline>;
