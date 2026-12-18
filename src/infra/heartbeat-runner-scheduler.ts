import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { getRuntimeConfig } from "../config/config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { normalizeAgentId, resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import { defaultRuntime, type RuntimeEnv } from "../runtime.js";
import { isCronSessionKey } from "../sessions/session-key-utils.js";
import { formatErrorMessage } from "./errors.js";
import {
  DEFAULT_FLOOD_THRESHOLD,
  DEFAULT_FLOOD_WINDOW_MS,
  DEFAULT_MIN_WAKE_SPACING_MS,
  recordRunStart,
  shouldDeferWake,
  type DeferDecision,
} from "./heartbeat-cooldown.js";
import { isExecCompletionEvent } from "./heartbeat-events-filter.js";
import {
  heartbeatLog,
  isHeartbeatOwnerUnresolved,
  resolveHeartbeatAgents,
  resolveHeartbeatForWake,
  resolveHeartbeatIntervalMs,
  tryResolveAmbientHeartbeatAgentId,
  type HeartbeatConfig,
} from "./heartbeat-runner-config.js";
import { runHeartbeatOnce } from "./heartbeat-runner-run.js";
import {
  resolveHeartbeatSession,
  resolveIsolatedHeartbeatSessionKey,
} from "./heartbeat-runner-session.js";
import { isConfiguredHeartbeatAgent, isTargetedUnscheduledWake } from "./heartbeat-wake-policy.js";
import {
  areHeartbeatsEnabled,
  HEARTBEAT_SKIP_NO_PENDING_EVENT,
  requestHeartbeat,
  type HeartbeatRunResult,
  type HeartbeatWakeHandler,
  type HeartbeatWakeIntent,
  type HeartbeatWakeRequest,
  isRetryableHeartbeatSkipReason,
  setHeartbeatWakeHandler,
} from "./heartbeat-wake.js";
import { peekSystemEventEntries } from "./system-events.js";

const log = heartbeatLog;

type HeartbeatAgentState = {
  agentId: string;
  heartbeat?: HeartbeatConfig;
  intervalMs: number;
  cooldownUntilMs: number;
  /** Wall-clock start time of the most recent run for this agent. */
  lastRunStartedAtMs?: number;
  /** Bounded ring buffer of recent run-start timestamps for flood detection. */
  recentRunStarts: number[];
  /** Set true after a flood-defer is logged to avoid log spam. Reset when a run actually fires. */
  floodLoggedSinceLastRun: boolean;
};

export type HeartbeatRunner = {
  stop: () => void;
  updateConfig: (cfg: OpenClawConfig) => void;
};

// True when an exec-event wake's session resolves to a chat session distinct
// from the agent's own periodic/isolated heartbeat session. A plain exec-event
// wake against the heartbeat's own session is a cadence check, not a command
// completion notification, however its "not-due" guard result should be
// handled.
function resolvesToDistinctChatSession(params: {
  cfg: OpenClawConfig;
  agentId: string;
  heartbeat?: HeartbeatConfig;
  sessionKey: string;
}): boolean {
  const { cfg, agentId, heartbeat, sessionKey } = params;
  const runSessionKey = resolveHeartbeatSession(cfg, agentId, heartbeat, sessionKey).sessionKey;
  if (isCronSessionKey(runSessionKey)) {
    return false;
  }
  const periodicSession = resolveHeartbeatSession(cfg, agentId, heartbeat);
  if (runSessionKey === periodicSession.sessionKey) {
    return false;
  }
  if (heartbeat?.isolatedSession === true) {
    const { isolatedSessionKey } = resolveIsolatedHeartbeatSessionKey({
      agentId,
      sessionKey: periodicSession.sessionKey,
      configuredSessionKey: periodicSession.sessionKey,
      sessionEntry: periodicSession.entry,
    });
    if (runSessionKey === isolatedSessionKey) {
      return false;
    }
  }
  return true;
}

// A distinct chat session with a pending exec completion queued is a command-
// completion notification, not a scheduled tick.
function hasPendingExecCompletion(params: {
  cfg: OpenClawConfig;
  agentId: string;
  heartbeat?: HeartbeatConfig;
  sessionKey: string;
}): boolean {
  const runSessionKey = resolveHeartbeatSession(
    params.cfg,
    params.agentId,
    params.heartbeat,
    params.sessionKey,
  ).sessionKey;
  return peekSystemEventEntries(runSessionKey).some((event) => isExecCompletionEvent(event.text));
}

function resolveDeferralRetryInMs(
  agent: HeartbeatAgentState,
  now: number,
  reason: "min-spacing" | "flood",
): number {
  // The flood clears once fewer than the threshold starts stay in the window,
  // and the window counts an entry until one ms past `ts + window`.
  const starts = agent.recentRunStarts;
  const retryAtMs =
    reason === "min-spacing"
      ? (agent.lastRunStartedAtMs ?? now) + DEFAULT_MIN_WAKE_SPACING_MS
      : (starts[starts.length - DEFAULT_FLOOD_THRESHOLD] ?? now) + DEFAULT_FLOOD_WINDOW_MS + 1;
  return Math.max(1, retryAtMs - now);
}

export function startHeartbeatRunner(opts: {
  cfg?: OpenClawConfig;
  readCurrentConfig?: () => OpenClawConfig;
  runtime?: RuntimeEnv;
  abortSignal?: AbortSignal;
  runOnce?: typeof runHeartbeatOnce;
}): HeartbeatRunner {
  const runtime = opts.runtime ?? defaultRuntime;
  const runOnce = opts.runOnce ?? runHeartbeatOnce;
  // Cron owns monitor anchors and due slots; local cooldown only limits event
  // follow-ups. Persisted monitor ticks bypass it.
  const state = {
    cfg: opts.cfg ?? getRuntimeConfig(),
    runtime,
    agents: new Map<string, HeartbeatAgentState>(),
    stopped: false,
    // The wake layer reschedules its batch at 0 ms, so a delayed requestHeartbeat
    // from inside the handler would spin; spacing retries need their own timers.
    completionRetryTimers: new Map<string, NodeJS.Timeout>(),
  };
  const readCurrentConfig = opts.readCurrentConfig ?? (() => state.cfg);
  let initialized = false;

  const applyScheduledCadence = (agent: HeartbeatAgentState, intervalMs: number | undefined) => {
    if (intervalMs === undefined) {
      return;
    }
    agent.intervalMs = intervalMs;
    agent.heartbeat = {
      ...agent.heartbeat,
      every: `${intervalMs}ms`,
    };
  };

  const advanceCooldownAfterDeferral = (
    agent: HeartbeatAgentState,
    now: number,
    decision?: DeferDecision,
    options: { authoritativeScheduledTick?: boolean; execEventWake?: boolean } = {},
  ) => {
    if (
      !decision?.defer ||
      decision.reason === "not-due" ||
      agent.cooldownUntilMs > now ||
      (options.execEventWake && !options.authoritativeScheduledTick)
    ) {
      return;
    }
    // A stale exec wake can be retained by the wake layer after a guard
    // deferral, but it never owns cadence unless a scheduled tick joined it.
    // Deferrals without retry ownership still advance the event cooldown.
    agent.cooldownUntilMs = now + agent.intervalMs;
  };

  // Centralized cooldown gate. Both targeted and broadcast dispatch branches
  // call this before invoking `runOnce`. Manual wakes are never deferred.
  // Everything else respects the event cooldown, minimum spacing, and flood
  // guard owned by heartbeat-cooldown.ts.
  const evaluateWakeDeferral = (
    agent: HeartbeatAgentState,
    now: number,
    reason?: string,
    intent: HeartbeatWakeIntent = "event",
    options: {
      authoritativeScheduledTick?: boolean;
      retainedWork?: boolean;
      chatCommandCompletion?: boolean;
    } = {},
  ): DeferDecision => {
    const decision = shouldDeferWake({
      intent,
      reason,
      now,
      nextDueMs: options.authoritativeScheduledTick ? now : agent.cooldownUntilMs,
      lastRunStartedAtMs: agent.lastRunStartedAtMs,
      recentRunStarts: agent.recentRunStarts,
      retainedWork: options.retainedWork,
      chatCommandCompletion: options.chatCommandCompletion,
    });
    if (decision.defer && decision.reason === "flood") {
      if (!agent.floodLoggedSinceLastRun) {
        log.warn("heartbeat: flood guard tripped, deferring wake", {
          agentId: agent.agentId,
          reason: reason ?? "(none)",
          recentRunCount: agent.recentRunStarts.length,
        });
        agent.floodLoggedSinceLastRun = true;
      }
    }
    return decision;
  };

  // Called immediately before `runOnce` actually executes. Updates the
  // bookkeeping that the cooldown gate consults on the next wake. A chat
  // command completion still records run history for spacing/flood
  // detection, but must not advance the periodic schedule: it rides on the
  // agent's own heartbeat session, so advancing here would starve or delay
  // the agent's real periodic cadence.
  const recordRunBookkeeping = (
    agent: HeartbeatAgentState,
    now: number,
    chatCommandCompletion = false,
  ) => {
    agent.lastRunStartedAtMs = now;
    if (!chatCommandCompletion) {
      agent.cooldownUntilMs = now + agent.intervalMs;
    }
    recordRunStart(agent.recentRunStarts, now);
    agent.floodLoggedSinceLastRun = false;
  };

  const armCompletionRetry = (params: {
    agentId: string;
    sessionKey: string;
    reason?: string;
    retryInMs: number;
  }) => {
    const key = `${params.agentId}::${params.sessionKey}`;
    if (state.completionRetryTimers.has(key)) {
      return;
    }
    const timer = setTimeout(() => {
      state.completionRetryTimers.delete(key);
      requestHeartbeat({
        source: "exec-event",
        intent: "event",
        reason: params.reason,
        agentId: params.agentId,
        sessionKey: params.sessionKey,
        coalesceMs: 0,
      });
    }, params.retryInMs);
    timer.unref?.();
    state.completionRetryTimers.set(key, timer);
  };

  const updateConfig = (cfg: OpenClawConfig) => {
    if (state.stopped) {
      return;
    }
    const now = Date.now();
    const prevAgents = state.agents;
    const prevEnabled = prevAgents.size > 0;
    const nextAgents = new Map<string, HeartbeatAgentState>();
    const intervals: number[] = [];
    for (const agent of resolveHeartbeatAgents(cfg)) {
      const intervalMs = resolveHeartbeatIntervalMs(cfg, undefined, agent.heartbeat);
      if (!intervalMs) {
        continue;
      }
      intervals.push(intervalMs);
      const prevState = prevAgents.get(agent.agentId);
      nextAgents.set(agent.agentId, {
        agentId: agent.agentId,
        heartbeat: agent.heartbeat,
        intervalMs,
        cooldownUntilMs:
          prevState?.lastRunStartedAtMs === undefined
            ? now
            : prevState.lastRunStartedAtMs + intervalMs,
        lastRunStartedAtMs: prevState?.lastRunStartedAtMs,
        recentRunStarts: prevState?.recentRunStarts ?? [],
        floodLoggedSinceLastRun: prevState?.floodLoggedSinceLastRun ?? false,
      });
    }

    state.cfg = cfg;
    state.agents = nextAgents;
    const nextEnabled = nextAgents.size > 0;
    if (!initialized || prevEnabled !== nextEnabled) {
      if (nextEnabled) {
        log.info("heartbeat: started", { intervalMs: Math.min(...intervals) });
      } else {
        log.info("heartbeat: disabled", { enabled: false });
        if (isHeartbeatOwnerUnresolved(cfg)) {
          log.warn(
            "heartbeat: multi-agent config has no ambient heartbeat owner; set agents.defaults.heartbeat.agentId or agents.defaults.systemAgent.agentId",
          );
        }
      }
    }
    initialized = true;
  };

  const run: HeartbeatWakeHandler = async (params) => {
    if (state.stopped) {
      return {
        status: "skipped",
        reason: "disabled",
      } satisfies HeartbeatRunResult;
    }
    if (!areHeartbeatsEnabled()) {
      return {
        status: "skipped",
        reason: "disabled",
      } satisfies HeartbeatRunResult;
    }

    const reason = params.reason;
    const intent = params.intent;
    const execEventWake = params.source === "exec-event";
    const requestedAgentId = params.agentId ? normalizeAgentId(params.agentId) : undefined;
    const requestedSessionKey = normalizeOptionalString(params.sessionKey);
    const requestedHeartbeat = params.heartbeat;
    const scheduledEveryMs =
      typeof params.scheduledEveryMs === "number" &&
      Number.isSafeInteger(params.scheduledEveryMs) &&
      params.scheduledEveryMs > 0
        ? params.scheduledEveryMs
        : undefined;
    const authoritativeScheduledTick = scheduledEveryMs !== undefined;
    const requestedTasks = params.tasks ?? [];
    const retainedWork = params.retainedWork === true;
    const wakeConfig = readCurrentConfig();
    const requestedTargetAgentId =
      requestedAgentId ??
      (requestedSessionKey ? resolveAgentIdFromSessionKey(requestedSessionKey) : undefined);
    const allowsUnscheduledTarget =
      requestedTargetAgentId !== undefined &&
      isConfiguredHeartbeatAgent(wakeConfig, requestedTargetAgentId) &&
      isTargetedUnscheduledWake({
        source: params.source,
        intent,
        reason,
        agentId: requestedAgentId,
        sessionKey: requestedSessionKey,
      });
    if (state.agents.size === 0 && !allowsUnscheduledTarget) {
      return {
        status: "skipped",
        reason: "disabled",
      } satisfies HeartbeatRunResult;
    }

    const isInterval = reason === "interval";
    const startedAt = Date.now();
    const now = startedAt;

    type AgentWakeOutcome = {
      ran: boolean;
      retryableSkip?: HeartbeatRunResult;
      result?: HeartbeatRunResult;
    };
    const runOneAgent = async (
      agentId: string,
      agent: HeartbeatAgentState | undefined,
      targeted = false,
    ): Promise<AgentWakeOutcome> => {
      if (agent && authoritativeScheduledTick) {
        applyScheduledCadence(agent, scheduledEveryMs);
      }

      // Persisted monitor ticks use their enrolled config; targeted event and
      // cron wakes merge overrides through the canonical wake-policy owner.
      const useEnrolledHeartbeat =
        !targeted ||
        ((isInterval || authoritativeScheduledTick) && !requestedSessionKey && !requestedHeartbeat);
      const heartbeat = useEnrolledHeartbeat
        ? agent?.heartbeat
        : resolveHeartbeatForWake({
            cfg: wakeConfig,
            agentId,
            configuredHeartbeat: agent?.heartbeat,
            requestedHeartbeat,
            source: params.source,
            mergeRequestedHeartbeat: true,
          });
      // A targeted exec-event wake for a chat session (not the agent's own
      // periodic/isolated heartbeat session) is a command-completion
      // notification, not a scheduled tick: it must not advance cadence.
      const isDistinctChatSessionWake =
        execEventWake &&
        requestedSessionKey !== undefined &&
        resolvesToDistinctChatSession({
          cfg: wakeConfig,
          agentId,
          heartbeat,
          sessionKey: requestedSessionKey,
        });
      const chatCommandCompletion =
        isDistinctChatSessionWake &&
        requestedSessionKey !== undefined &&
        hasPendingExecCompletion({
          cfg: wakeConfig,
          agentId,
          heartbeat,
          sessionKey: requestedSessionKey,
        });

      if (agent) {
        const deferral = evaluateWakeDeferral(agent, now, reason, intent, {
          authoritativeScheduledTick,
          retainedWork,
          chatCommandCompletion,
        });
        if (deferral.defer) {
          const deferralLog = { agentId, sessionKey: requestedSessionKey, reason: deferral.reason };
          if (chatCommandCompletion && requestedSessionKey && deferral.reason !== "not-due") {
            const retryInMs = resolveDeferralRetryInMs(agent, now, deferral.reason);
            armCompletionRetry({ agentId, sessionKey: requestedSessionKey, reason, retryInMs });
            log.info("heartbeat: exec event wake deferred", { ...deferralLog, retryInMs });
            // armCompletionRetry already owns retrying this exact session/reason
            // pair once. A reason in RETRYABLE_GUARD_SKIP_REASONS would make the
            // wake-queue's own generic retry (heartbeat-wake.ts) retain and poll
            // it too, racing armCompletionRetry's precisely computed timer and
            // ratcheting this target's retry floor forward every poll tick.
            return { ran: false, result: { status: "skipped", reason: "chat-completion-retry" } };
          }
          if (execEventWake) {
            log.info("heartbeat: exec event wake deferred", { ...deferralLog, dropped: true });
          }
          advanceCooldownAfterDeferral(agent, now, deferral, {
            authoritativeScheduledTick,
            execEventWake,
          });
          // A distinct-chat-session exec-event wake that drops for "not-due" is
          // terminal: the completion was already consumed (chatCommandCompletion
          // is false here only because of that), and this scheduler already
          // logged the drop above. "not-due" collides with heartbeat-wake.ts's
          // RETRYABLE_GUARD_SKIP_REASONS, so echoing it here would make the wake
          // queue resurrect a notification this scheduler just dropped, with no
          // armCompletionRetry owning it. An exec wake against the heartbeat's
          // own session still wants the generic retry: it is the "stale exec
          // wake" cadence check, not a completion handoff.
          if (execEventWake && deferral.reason === "not-due" && isDistinctChatSessionWake) {
            return { ran: false, result: { status: "skipped", reason: "exec-event-stale" } };
          }
          return {
            ran: false,
            result: {
              status: "skipped",
              reason: deferral.reason,
              retryAtMs: deferral.retryAtMs,
            },
          };
        }
      }

      let res: HeartbeatRunResult;
      try {
        res = await runOnce({
          cfg: wakeConfig,
          agentId,
          heartbeat,
          source: params.source,
          intent,
          reason,
          ...(scheduledEveryMs !== undefined ? { scheduledEveryMs } : {}),
          ...(targeted ? { sessionKey: requestedSessionKey } : {}),
          tasks: requestedTasks,
          deps: { runtime: state.runtime },
        });
      } catch (err) {
        const errMsg = formatErrorMessage(err);
        log.error(`heartbeat runner: runOnce threw unexpectedly: ${errMsg}`, {
          error: errMsg,
          agentId,
        });
        if (agent) {
          recordRunBookkeeping(agent, now, chatCommandCompletion);
        }
        return { ran: false, result: { status: "failed", reason: errMsg } };
      }
      if (res.status === "skipped" && isRetryableHeartbeatSkipReason(res.reason)) {
        // Retryable busy attempts own no cooldown; the wake layer retains them.
        return { ran: false, retryableSkip: res };
      }
      if (
        params.source === "exec-event" &&
        res.status === "skipped" &&
        res.reason === HEARTBEAT_SKIP_NO_PENDING_EVENT
      ) {
        // An acknowledged exec completion owns neither cooldown nor retry.
        return { ran: false, result: res };
      }
      if (agent) {
        recordRunBookkeeping(agent, now, chatCommandCompletion);
      }
      return { ran: res.status === "ran", result: res };
    };

    if (requestedSessionKey || requestedAgentId) {
      const targetAgentId = requestedTargetAgentId ?? tryResolveAmbientHeartbeatAgentId(wakeConfig);
      if (!targetAgentId) {
        return { status: "skipped", reason: "disabled" };
      }
      const targetAgent = state.agents.get(targetAgentId);
      // A user-present targeted event may wake an unscheduled agent once. It
      // must not enroll that agent in the recurring heartbeat scheduler.
      if (!targetAgent && !allowsUnscheduledTarget) {
        return { status: "skipped", reason: "disabled" };
      }
      const outcome = await runOneAgent(targetAgentId, targetAgent, true);
      if (outcome.retryableSkip) {
        return outcome.retryableSkip;
      }
      return outcome.ran
        ? { status: "ran", durationMs: Date.now() - startedAt }
        : (outcome.result ?? { status: "skipped", reason: "not-due" });
    }

    // Agent state is disjoint; concurrent broadcast dispatch prevents a slow
    // session from starving another agent's independent wake.
    const agentOutcomes = await Promise.all(
      Array.from(state.agents.values(), (agent) => runOneAgent(agent.agentId, agent)),
    );
    let ran = false;
    let firstResult: HeartbeatRunResult | undefined;
    let firstGuardSkip: Extract<HeartbeatRunResult, { status: "skipped" }> | undefined;
    for (const outcome of agentOutcomes) {
      if (outcome.retryableSkip) {
        // Busy agents own the retry. Successful siblings already advanced their
        // cooldown, so the retry does not replay their completed work.
        return outcome.retryableSkip;
      }
      ran ||= outcome.ran;
      firstResult ??= outcome.result;
      const result = outcome.result;
      if (
        !ran &&
        result?.status === "skipped" &&
        result.retryAtMs !== undefined &&
        (!firstGuardSkip || result.retryAtMs < (firstGuardSkip.retryAtMs ?? Infinity))
      ) {
        // Keep the original result identity and first agent on equal deadlines;
        // wake-layer retention consumes the exact guard reason and retry time.
        firstGuardSkip = result;
      }
    }
    if (ran) {
      return { status: "ran", durationMs: Date.now() - startedAt };
    }
    return (
      firstGuardSkip ??
      firstResult ?? {
        status: "skipped",
        reason: isInterval ? "not-due" : "disabled",
      }
    );
  };

  const wakeHandler: HeartbeatWakeHandler = async (params: HeartbeatWakeRequest) =>
    run({
      reason: params.reason,
      agentId: params.agentId,
      sessionKey: params.sessionKey,
      heartbeat: params.heartbeat,
      scheduledEveryMs: params.scheduledEveryMs,
      tasks: params.tasks,
      retainedWork: params.retainedWork,
      source: params.source,
      intent: params.intent,
    });
  const disposeWakeHandler = setHeartbeatWakeHandler(wakeHandler);
  updateConfig(state.cfg);

  const cleanup = () => {
    if (state.stopped) {
      return;
    }
    state.stopped = true;
    opts.abortSignal?.removeEventListener("abort", cleanup);
    disposeWakeHandler();
    for (const timer of state.completionRetryTimers.values()) {
      clearTimeout(timer);
    }
    state.completionRetryTimers.clear();
  };

  if (opts.abortSignal?.aborted) {
    cleanup();
  } else {
    opts.abortSignal?.addEventListener("abort", cleanup, { once: true });
  }

  return { stop: cleanup, updateConfig };
}
