// Msteams plugin module implements inbound turn dispatch behavior.
import {
  hasFinalInboundReplyDispatch,
  resolveInboundReplyDispatchCounts,
  type BuiltChannelInboundEventContext,
} from "openclaw/plugin-sdk/channel-inbound";
import { bindIngressLifecycleToReplyOptions } from "openclaw/plugin-sdk/channel-outbound";
import { redactSensitiveText } from "openclaw/plugin-sdk/logging-core";
import type { HistoryEntry } from "openclaw/plugin-sdk/reply-history";
import type { StoredConversationReference } from "../conversation-store.js";
import { formatUnknownError } from "../errors.js";
import type { MSTeamsMessageHandlerDeps } from "../monitor-handler.types.js";
import type { MSTeamsIngressLifecycle } from "../msteams-ingress.js";
import type { resolveMSTeamsReplyPolicy } from "../policy.js";
import { createMSTeamsReplyDispatcher } from "../reply-dispatcher.js";
import type { getMSTeamsRuntime } from "../runtime.js";
import type { MSTeamsTurnContext } from "../sdk-types.js";
import { recordMSTeamsSentMessage } from "../sent-message-cache.js";

/**
 * Builds the per-turn reply dispatcher, merges the sender's Teams timezone
 * into the agent config when none is configured, then runs the agent turn
 * through the configured dispatcher. Logs delivery counts on completion and,
 * on failure, logs the error and sends a best-effort user-facing message.
 */
export async function dispatchMSTeamsInboundTurn(params: {
  cfg: MSTeamsMessageHandlerDeps["cfg"];
  runtime: MSTeamsMessageHandlerDeps["runtime"];
  log: MSTeamsMessageHandlerDeps["log"];
  app: MSTeamsMessageHandlerDeps["app"];
  appId: string;
  tokenProvider: MSTeamsMessageHandlerDeps["tokenProvider"];
  textLimit: number;
  sharePointSiteId: string | undefined;
  replyStyle: ReturnType<typeof resolveMSTeamsReplyPolicy>["replyStyle"];
  route: { agentId: string; accountId: string; sessionKey: string };
  conversationId: string;
  conversationRef: StoredConversationReference;
  context: MSTeamsTurnContext;
  activity: MSTeamsTurnContext["activity"];
  teamsFrom: string;
  teamsTo: string;
  timestamp: Date | undefined;
  rawBody: string;
  bodyForAgent: string;
  commandBody: string;
  ctxPayload: BuiltChannelInboundEventContext;
  isRoomish: boolean;
  historyKey: string | undefined;
  conversationHistories: Map<string, HistoryEntry[]>;
  historyLimit: number;
  turnAdoptionLifecycle: MSTeamsIngressLifecycle | undefined;
  core: ReturnType<typeof getMSTeamsRuntime>;
  logVerboseMessage: (message: string) => void;
}): Promise<void> {
  const {
    cfg,
    runtime,
    log,
    app,
    appId,
    tokenProvider,
    textLimit,
    sharePointSiteId,
    replyStyle,
    route,
    conversationId,
    conversationRef,
    context,
    activity,
    teamsFrom,
    teamsTo,
    timestamp,
    rawBody,
    bodyForAgent,
    commandBody,
    ctxPayload,
    isRoomish,
    historyKey,
    conversationHistories,
    historyLimit,
    turnAdoptionLifecycle,
    core,
    logVerboseMessage,
  } = params;
  const { dispatcherOptions, delivery, replyOptions } = createMSTeamsReplyDispatcher({
    cfg,
    agentId: route.agentId,
    sessionKey: route.sessionKey,
    accountId: route.accountId,
    runtime,
    log,
    app,
    appId,
    conversationRef,
    context,
    replyStyle,
    textLimit,
    onSentMessageIds: (ids) => {
      for (const id of ids) {
        recordMSTeamsSentMessage(conversationId, id);
      }
    },
    tokenProvider,
    sharePointSiteId,
  });

  // Use Teams clientInfo timezone if no explicit userTimezone is configured.
  // This ensures the agent knows the sender's timezone for time-aware responses
  // and proactive sends within the same session.
  const activityClientInfo = activity.entities?.find((e) => e.type === "clientInfo") as
    | { timezone?: string }
    | undefined;
  const senderTimezone = activityClientInfo?.timezone || conversationRef.timezone;
  const effectiveCfg =
    senderTimezone && !cfg.agents?.defaults?.userTimezone
      ? {
          ...cfg,
          agents: {
            ...cfg.agents,
            defaults: { ...cfg.agents?.defaults, userTimezone: senderTimezone },
          },
        }
      : cfg;

  log.info("dispatching to agent", { sessionKey: route.sessionKey });
  try {
    const turnResult = await core.channel.inbound.run({
      channel: "msteams",
      accountId: route.accountId,
      raw: context,
      adapter: {
        ingest: () => ({
          id: activity.id ?? `${teamsFrom}:${Date.now()}`,
          timestamp: timestamp?.getTime(),
          rawText: rawBody,
          textForAgent: bodyForAgent,
          textForCommands: commandBody,
          raw: activity,
        }),
        resolveTurn: () => ({
          cfg: effectiveCfg,
          channel: "msteams",
          accountId: route.accountId,
          route: { agentId: route.agentId, sessionKey: route.sessionKey },
          ctxPayload,
          record: {
            onRecordError: (err) => {
              logVerboseMessage(
                `msteams: failed updating session meta: ${formatUnknownError(err)}`,
              );
            },
          },
          history: {
            isGroup: isRoomish,
            historyKey,
            historyMap: conversationHistories,
            limit: historyLimit,
          },
          dispatcherOptions,
          delivery,
          replyOptions: {
            ...replyOptions,
            ...(turnAdoptionLifecycle
              ? bindIngressLifecycleToReplyOptions(turnAdoptionLifecycle)
              : {}),
          },
        }),
      },
    });
    const dispatchResult = turnResult.dispatched ? turnResult.dispatchResult : undefined;
    const queuedFinal = dispatchResult?.queuedFinal ?? false;
    const counts = resolveInboundReplyDispatchCounts(dispatchResult);
    const hasFinalResponse = hasFinalInboundReplyDispatch(dispatchResult);

    log.info("dispatch complete", { queuedFinal, counts });

    if (!hasFinalResponse) {
      return;
    }
    const finalCount = counts.final;
    logVerboseMessage(
      `msteams: delivered ${finalCount} repl${finalCount === 1 ? "y" : "ies"} to ${redactSensitiveText(teamsTo)}`,
    );
  } catch (err) {
    log.error("dispatch failed", { error: formatUnknownError(err) });
    runtime.error(`msteams dispatch failed: ${formatUnknownError(err)}`);
    try {
      await context.sendActivity("⚠️ Something went wrong. Please try again.");
    } catch {
      // Best effort.
    }
  }
}
