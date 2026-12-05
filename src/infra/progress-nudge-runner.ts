// Emits proactive "still working" progress nudges during long-running agent
// turns so a long batch/analysis does not go silent, plus a single failure
// nudge when a run that had gone long fails or stalls. Channel-agnostic: it
// reuses the heartbeat delivery path (target:"last" → the user's active
// channel), the reply-run registry (authoritative active-turn + start time +
// terminal signal), and the agent-event bus (the "working on X" content).
//
// Structurally mirrors startHeartbeatRunner: a self-rearming setTimeout loop
// with per-sessionKey state, unref(), abortSignal, and an injectable deps
// surface for tests. It is deliberately NOT wired into the run lifecycle's
// control flow — it observes the registry, so it can never leak a timer onto
// the abort/restart paths.
import { resolveDefaultAgentId } from "../agents/agent-scope.js";
import {
  countActiveDescendantRuns,
  listDescendantRunsForRequester,
} from "../agents/subagents/registry/subagent-registry-read.js";
import { isLiveUnendedSubagentRun } from "../agents/subagents/registry/subagent-run-liveness.js";
import { BOON_EXEC_BINARIES } from "../agents/tool-display-exec-boon.js";
import { replaceGenericExternalRunFailureText } from "../auto-reply/reply/agent-runner-failure-copy.js";
import {
  listActiveReplyRunSessionKeys,
  onReplyRunTerminal,
  replyRunRegistry,
  resolveActiveReplyRunStartedAt,
  resolveActiveReplyRunThreadId,
  type ReplyRunTerminalEvent,
} from "../auto-reply/reply/reply-run-registry.js";
import { messageOriginCodeCopy } from "../channels/message/message-origin.js";
import { sendDurableMessageBatchCore } from "../channels/message/runtime.js";
import { channelDeclaresMessageAction } from "../channels/plugins/message-action-discovery.js";
import { dispatchChannelMessageAction } from "../channels/plugins/message-action-dispatch.js";
import { getChannelPlugin } from "../channels/plugins/registry.js";
import { getRuntimeConfig } from "../config/config.js";
import { loadSessionStore } from "../config/sessions/store-load.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { AgentDefaultsConfig } from "../config/types.agent-defaults.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveStorePath } from "../plugin-sdk/session-store-runtime.js";
import { resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import { defaultRuntime, type RuntimeEnv } from "../runtime.js";
import { MAX_SAFE_TIMEOUT_DELAY_MS, resolveSafeTimeoutDelayMs } from "../utils/timer-delay.js";
import { onAgentEvent, type AgentEventPayload } from "./agent-events.js";
import { getAgentRunContext } from "./agent-run-registry.js";
import { isWithinActiveHours } from "./heartbeat-active-hours.js";
import { buildOutboundSessionContext } from "./outbound/session-context.js";
import { resolveHeartbeatDeliveryTargetWithSessionRoute } from "./outbound/targets.js";

const log = createSubsystemLogger("gateway/progress-nudge");

export const DEFAULT_PROGRESS_NUDGE_THRESHOLD_SECONDS = 45;
export const DEFAULT_PROGRESS_NUDGE_INTERVAL_SECONDS = 30;
export const DEFAULT_PROGRESS_NUDGE_MAX_NUDGES = 3;

type ProgressNudgeConfig = NonNullable<AgentDefaultsConfig["progressNudge"]>;

/** Fully-resolved settings after applying defaults. */
type ResolvedProgressNudgeConfig = {
  enabled: boolean;
  thresholdMs: number;
  intervalMs: number;
  maxNudges: number;
  target: "last" | "none";
  activeHours: ProgressNudgeConfig["activeHours"];
};

/** Per-sessionKey nudge bookkeeping — a delivery concern, kept out of the registry. */
type NudgeState = {
  lastNudgeSentAtMs?: number;
  nudgeCount: number;
  errorNudgeSent: boolean;
  anchorMessageId?: string;
  anchorRetainUntilMs?: number;
  runStartedAtMs?: number;
  /** Latest tool/item progress text seen on the agent-event bus for this session. */
  progressText?: string;
};

export type ProgressNudgeRunner = {
  stop: () => void;
  updateConfig: (cfg: OpenClawConfig) => void;
};

/** Injectable seams so tests can drive the loop with fake timers and spies. */
export type ProgressNudgeDeps = {
  now?: () => number;
  listActiveSessionKeys?: () => string[];
  resolveStartedAt?: (sessionKey: string) => number | undefined;
  resolveThreadId?: (sessionKey: string) => string | number | undefined;
  getRunPhase?: (sessionKey: string) => string | undefined;
  resolveActiveSessionId?: (sessionKey: string) => string | undefined;
  resolveRunSessionId?: (runId: string) => string | undefined;
  subscribeAgentEvents?: (listener: (evt: AgentEventPayload) => void) => () => void;
  subscribeTerminal?: (listener: (evt: ReplyRunTerminalEvent) => void) => () => void;
  resolveDeliveryTarget?: typeof resolveHeartbeatDeliveryTargetWithSessionRoute;
  /**
   * Whether the target channel has declared support for editing a sent
   * message. A progress nudge is designed as one self-updating line; a
   * channel that cannot edit degrades every repeat nudge into a brand-new
   * persisted message (ENG-18950 — stacked "Still working…" bubbles on
   * anychat-boon-web, which only declares the "send" action).
   */
  channelSupportsEdit?: (params: { cfg: OpenClawConfig; channel: string }) => boolean;
  /**
   * Whether the target channel posts its own outcome for every turn it
   * dispatches. Such a channel already told the user how a failed turn ended,
   * so a terminal failure nudge would duplicate or contradict it.
   */
  channelReportsTurnOutcome?: (params: { cfg: OpenClawConfig; channel: string }) => boolean;
  /**
   * Live sub-agent work spawned by the failed turn. A failed parent turn with
   * such work is still working in the background, so it must not tell the
   * user to resend.
   */
  countActiveChildRuns?: (params: { sessionKey: string; spawnedSinceMs: number }) => number;
  sendMessage?: typeof sendDurableMessageBatchCore;
  editMessage?: (params: {
    cfg: OpenClawConfig;
    channel: string;
    to: string;
    accountId?: string | null;
    threadId?: string | number;
    messageId: string;
    text: string;
    sessionKey: string;
    agentId: string;
  }) => Promise<boolean>;
};

function resolveProgressNudgeConfig(cfg: OpenClawConfig): ResolvedProgressNudgeConfig {
  const raw = cfg.agents?.defaults?.progressNudge;
  const thresholdSeconds = raw?.thresholdSeconds ?? DEFAULT_PROGRESS_NUDGE_THRESHOLD_SECONDS;
  const intervalSeconds = raw?.intervalSeconds ?? DEFAULT_PROGRESS_NUDGE_INTERVAL_SECONDS;
  const maxNudges = raw?.maxNudges ?? DEFAULT_PROGRESS_NUDGE_MAX_NUDGES;
  return {
    enabled: raw?.enabled === true,
    thresholdMs: thresholdSeconds * 1000,
    intervalMs: intervalSeconds * 1000,
    maxNudges,
    target: raw?.target ?? "last",
    activeHours: raw?.activeHours,
  };
}

/**
 * Poll cadence. We poll finer than the threshold/interval gates so a nudge
 * lands close to when it's actually due (a coarse poll equal to the interval
 * would round the first nudge up to a full interval past the threshold).
 * Capped at 15s for responsiveness, floored at 5s to avoid busy-spinning, and
 * never coarser than the smaller of threshold/interval for tight configs.
 */
const PROGRESS_NUDGE_MAX_TICK_MS = 15_000;
const PROGRESS_NUDGE_MIN_TICK_MS = 5_000;
const PROGRESS_NUDGE_ANCHOR_RETENTION_MS = 10 * 60_000;
const NUDGE_PROGRESS_BANNED_SUBSTRINGS = [
  "|",
  "2>&1",
  "`",
  "~/",
  "/home/",
  "$(",
  "&&",
  ";",
  " > ",
  ">>",
  "<(",
  ...BOON_EXEC_BINARIES,
  "openclaw",
  ".boon-agent",
];
const NUDGE_PROGRESS_GENERIC_PHRASES = new Set([
  "run command",
  "bash command",
  "exec command",
  "command run command",
]);

export function sanitizeNudgeProgressText(text: string | undefined): string | undefined {
  const trimmed = text?.trim();
  if (!trimmed || trimmed.includes("\n") || trimmed.length > 140) {
    return undefined;
  }
  const normalized = trimmed.toLowerCase();
  if (
    NUDGE_PROGRESS_BANNED_SUBSTRINGS.some((substring) => normalized.includes(substring)) ||
    NUDGE_PROGRESS_GENERIC_PHRASES.has(normalized)
  ) {
    return undefined;
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9 .,:'()&_!?-]*$/.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

function resolveTickMs(resolved: ResolvedProgressNudgeConfig): number {
  const bound = Math.min(resolved.thresholdMs, resolved.intervalMs, PROGRESS_NUDGE_MAX_TICK_MS);
  return Math.max(PROGRESS_NUDGE_MIN_TICK_MS, bound);
}

function renderProgressText(progressText: string | undefined): string {
  const sanitized = sanitizeNudgeProgressText(progressText);
  if (sanitized) {
    return `Still working on ${sanitized}…`;
  }
  return "Still working on your request…";
}

function renderErrorText(): string {
  // Reuse the existing external-run-failure phrasing, then append a next step so
  // a long-running turn that failed never just goes silent.
  const { text } = replaceGenericExternalRunFailureText(
    "The run hit an error before it could finish.",
  );
  return `${text}\n\nYou can send the request again, or narrow it into a smaller batch.`;
}

function countLiveChildRunsSpawnedSince(params: {
  sessionKey: string;
  spawnedSinceMs: number;
}): number {
  const requesterSessionKey = params.sessionKey.trim();
  return listDescendantRunsForRequester(requesterSessionKey).filter(
    (run) =>
      run.requesterSessionKey === requesterSessionKey &&
      run.createdAt >= params.spawnedSinceMs &&
      (isLiveUnendedSubagentRun(run) || countActiveDescendantRuns(run.childSessionKey) > 0),
  ).length;
}

function loadSessionEntryForKey(
  cfg: OpenClawConfig,
  agentId: string,
  sessionKey: string,
): SessionEntry | undefined {
  try {
    const storePath = resolveStorePath(cfg.session?.store, { agentId });
    const store = loadSessionStore(storePath);
    return store[sessionKey];
  } catch {
    return undefined;
  }
}

export function startProgressNudgeRunner(opts: {
  cfg?: OpenClawConfig;
  runtime?: RuntimeEnv;
  abortSignal?: AbortSignal;
  deps?: ProgressNudgeDeps;
}): ProgressNudgeRunner {
  const deps = opts.deps ?? {};
  const now = deps.now ?? (() => Date.now());
  const listActiveSessionKeys = deps.listActiveSessionKeys ?? listActiveReplyRunSessionKeys;
  const resolveStartedAt = deps.resolveStartedAt ?? resolveActiveReplyRunStartedAt;
  const resolveThreadId = deps.resolveThreadId ?? resolveActiveReplyRunThreadId;
  const getRunPhase =
    deps.getRunPhase ?? ((sessionKey: string) => replyRunRegistry.get(sessionKey)?.phase);
  const resolveActiveSessionId =
    deps.resolveActiveSessionId ??
    ((sessionKey: string) => replyRunRegistry.resolveSessionId(sessionKey));
  const resolveRunSessionId =
    deps.resolveRunSessionId ?? ((runId: string) => getAgentRunContext(runId)?.sessionId);
  const subscribeAgentEvents = deps.subscribeAgentEvents ?? onAgentEvent;
  const subscribeTerminal = deps.subscribeTerminal ?? onReplyRunTerminal;
  const resolveDeliveryTarget =
    deps.resolveDeliveryTarget ?? resolveHeartbeatDeliveryTargetWithSessionRoute;
  const channelSupportsEdit =
    deps.channelSupportsEdit ??
    ((params: { cfg: OpenClawConfig; channel: string }) =>
      channelDeclaresMessageAction({ cfg: params.cfg, channel: params.channel, action: "edit" }));
  const channelReportsTurnOutcome =
    deps.channelReportsTurnOutcome ??
    ((params: { cfg: OpenClawConfig; channel: string }) =>
      getChannelPlugin(params.channel)?.capabilities?.reportsTurnOutcome === true);
  const countActiveChildRuns = deps.countActiveChildRuns ?? countLiveChildRunsSpawnedSince;
  const sendMessage = deps.sendMessage ?? sendDurableMessageBatchCore;
  const editMessage =
    deps.editMessage ??
    (async (params) => {
      const result = await dispatchChannelMessageAction({
        cfg: params.cfg,
        channel: params.channel as never,
        action: "edit",
        params: {
          channelId: params.to,
          to: params.to,
          threadId: params.threadId,
          messageId: params.messageId,
          content: params.text,
          text: params.text,
          message: params.text,
        },
        accountId: params.accountId,
        sessionKey: params.sessionKey,
        agentId: params.agentId,
      });
      return result !== null;
    });

  const state = {
    cfg: opts.cfg ?? getRuntimeConfig(),
    runtime: opts.runtime ?? defaultRuntime,
    resolved: resolveProgressNudgeConfig(opts.cfg ?? getRuntimeConfig()),
    nudges: new Map<string, NudgeState>(),
    timer: null as NodeJS.Timeout | null,
    stopped: false,
    // Channels already logged as edit-unsupported, so the poll loop (every
    // 5-15s, see PROGRESS_NUDGE_MAX_TICK_MS) doesn't spam the same warning.
    noEditChannelsLogged: new Set<string>(),
  };
  let overflowWarned = false;

  const getOrCreateNudgeState = (
    sessionKey: string,
    runStartedAtMs?: number,
    nowMs = now(),
  ): NudgeState => {
    let entry = state.nudges.get(sessionKey);
    if (!entry) {
      entry = { nudgeCount: 0, errorNudgeSent: false, runStartedAtMs };
      state.nudges.set(sessionKey, entry);
      return entry;
    }
    if (entry.anchorRetainUntilMs !== undefined && nowMs >= entry.anchorRetainUntilMs) {
      entry.anchorMessageId = undefined;
      entry.anchorRetainUntilMs = undefined;
    }
    if (runStartedAtMs !== undefined) {
      if (entry.runStartedAtMs !== undefined && entry.runStartedAtMs !== runStartedAtMs) {
        entry.lastNudgeSentAtMs = undefined;
        entry.nudgeCount = 0;
        entry.errorNudgeSent = false;
        entry.progressText = undefined;
      }
      entry.runStartedAtMs = runStartedAtMs;
    }
    return entry;
  };

  const deliverNudge = async (params: {
    sessionKey: string;
    /** "progress" is a repeatable placeholder line; "failure" is one-shot real content. */
    kind: "progress" | "failure";
    text: string;
    threadIdOverride?: string | number;
    nudgeState?: NudgeState;
  }): Promise<void> => {
    const { sessionKey, kind, text, threadIdOverride, nudgeState } = params;
    const agentId = resolveAgentIdFromSessionKey(sessionKey) || resolveDefaultAgentId(state.cfg);
    const entry = loadSessionEntryForKey(state.cfg, agentId, sessionKey);
    const delivery = await resolveDeliveryTarget({
      cfg: state.cfg,
      agentId,
      entry,
      heartbeat: { target: "last" },
      currentSessionKey: sessionKey,
    });
    if (delivery.channel === "none" || !delivery.to) {
      log.info("progress-nudge: no deliverable target", { sessionKey, reason: delivery.reason });
      return;
    }
    if (
      kind === "failure" &&
      channelReportsTurnOutcome({ cfg: state.cfg, channel: delivery.channel })
    ) {
      log.info("progress-nudge: channel reports its own turn outcome; skipping failure notice", {
        sessionKey,
        channel: delivery.channel,
      });
      return;
    }
    // A progress nudge only works as a single self-updating line. A channel
    // that cannot edit turns every repeat into a brand-new persisted message
    // (ENG-18950) — suppress it entirely rather than let it accumulate.
    // The one-shot terminal failure nudge is exempt: it is real content, not
    // a repeated placeholder, and it keeps a failed long run from ending in
    // silence on channels that do not report their own turn outcome.
    if (
      kind === "progress" &&
      !channelSupportsEdit({ cfg: state.cfg, channel: delivery.channel })
    ) {
      if (!state.noEditChannelsLogged.has(delivery.channel)) {
        state.noEditChannelsLogged.add(delivery.channel);
        log.info("progress-nudge: channel cannot edit messages; suppressing in-turn nudges", {
          sessionKey,
          channel: delivery.channel,
        });
      }
      return;
    }
    // A terminal nudge passes the run's route explicitly (the registry no longer
    // has the run); the in-turn path resolves it live.
    const threadId = threadIdOverride ?? resolveThreadId(sessionKey) ?? delivery.threadId;
    if (nudgeState?.anchorMessageId) {
      try {
        const edited = await editMessage({
          cfg: state.cfg,
          channel: delivery.channel,
          to: delivery.to,
          accountId: delivery.accountId,
          threadId,
          messageId: nudgeState.anchorMessageId,
          text,
          sessionKey,
          agentId,
        });
        if (edited) {
          log.info("progress-nudge: delivered", {
            sessionKey,
            mode: "edit",
            channel: delivery.channel,
            threadId,
            messageId: nudgeState.anchorMessageId,
            nudgeCount: nudgeState.nudgeCount,
          });
          return;
        }
      } catch (err) {
        log.debug("progress-nudge: anchor edit failed; sending a replacement", {
          sessionKey,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      nudgeState.anchorMessageId = undefined;
    }
    const outboundSession = buildOutboundSessionContext({
      cfg: state.cfg,
      agentId,
      sessionKey,
    });
    const result = await sendMessage({
      cfg: state.cfg,
      channel: delivery.channel,
      to: delivery.to,
      accountId: delivery.accountId,
      threadId,
      // Marks the placeholder as transient status, not assistant answer
      // content, so it does not pollute threading/TTS/transcript handling on
      // channels that DO support editing. The failure nudge carries real
      // content and is excluded.
      payloads: [{ text, ...(kind === "progress" ? { isStatusNotice: true } : {}) }],
      session: outboundSession,
    });
    if (result.status === "failed" || result.status === "partial_failed") {
      log.warn("progress-nudge: delivery failed", { sessionKey, channel: delivery.channel });
      return;
    }
    const messageId =
      result.receipt?.primaryPlatformMessageId ??
      result.results.find((item) => typeof item.messageId === "string")?.messageId;
    if (messageId && nudgeState) {
      nudgeState.anchorMessageId = messageId;
    }
    // "suppressed" means nothing actually went out (e.g. a silent-reply policy
    // hook cancelled it) — only a real "sent" outcome is a delivery to log.
    if (result.status === "sent") {
      log.info("progress-nudge: delivered", {
        sessionKey,
        mode: "send",
        channel: delivery.channel,
        threadId,
        messageId,
        nudgeCount: nudgeState?.nudgeCount,
      });
    }
  };

  const maybeNudgeSession = async (sessionKey: string, nowMs: number): Promise<void> => {
    const startedAt = resolveStartedAt(sessionKey);
    if (startedAt === undefined) {
      return;
    }
    const elapsed = nowMs - startedAt;
    // Fast-task suppression: nothing fires before the threshold.
    if (elapsed < state.resolved.thresholdMs) {
      return;
    }
    const entry = getOrCreateNudgeState(sessionKey, startedAt, nowMs);
    if (entry.nudgeCount >= state.resolved.maxNudges) {
      return;
    }
    // Interval gate between successive "still working" nudges.
    if (
      entry.lastNudgeSentAtMs !== undefined &&
      nowMs - entry.lastNudgeSentAtMs < state.resolved.intervalMs
    ) {
      return;
    }
    // Active-hours gate (optional): stay quiet outside the window.
    if (!isWithinActiveHours(state.cfg, { activeHours: state.resolved.activeHours }, nowMs)) {
      return;
    }
    // Final-reply-race guard: skip only if the run reached a TERMINAL phase
    // between the poll snapshot and here — the real reply/failure is landing, so
    // a nudge would be redundant or race the terminal handler. Non-terminal
    // phases (queued/preflight_compacting/memory_flushing/running) are all
    // legitimate long waits the user should still be nudged through — those are
    // exactly the silent gaps this feature targets.
    const phase = getRunPhase(sessionKey);
    if (phase === "completed" || phase === "failed" || phase === "aborted") {
      return;
    }
    entry.lastNudgeSentAtMs = nowMs;
    entry.nudgeCount += 1;
    await deliverNudge({
      sessionKey,
      kind: "progress",
      text: renderProgressText(entry.progressText),
      nudgeState: entry,
    });
  };

  const tick = async (): Promise<void> => {
    if (state.stopped || !state.resolved.enabled || state.resolved.target === "none") {
      return;
    }
    const nowMs = now();
    const activeKeys = new Set(listActiveSessionKeys());
    // Prune bookkeeping for sessions that are no longer active. Deleting from a
    // Map during key iteration is safe (a deleted key is simply not revisited).
    for (const [key, entry] of state.nudges) {
      if (
        !activeKeys.has(key) &&
        (!entry.anchorMessageId ||
          entry.anchorRetainUntilMs === undefined ||
          nowMs >= entry.anchorRetainUntilMs)
      ) {
        state.nudges.delete(key);
      }
    }
    for (const sessionKey of activeKeys) {
      try {
        await maybeNudgeSession(sessionKey, nowMs);
      } catch (err) {
        log.error("progress-nudge: tick failed", {
          sessionKey,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  };

  const scheduleNext = () => {
    if (state.stopped) {
      return;
    }
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    if (!state.resolved.enabled || state.resolved.target === "none") {
      return;
    }
    const rawDelay = resolveTickMs(state.resolved);
    if (rawDelay > MAX_SAFE_TIMEOUT_DELAY_MS && !overflowWarned) {
      overflowWarned = true;
      log.warn("progress-nudge: tick delay exceeds Node setTimeout cap; clamping", {
        rawDelayMs: rawDelay,
        clampedMs: MAX_SAFE_TIMEOUT_DELAY_MS,
      });
    }
    const delay = resolveSafeTimeoutDelayMs(rawDelay, { minMs: 1000 });
    state.timer = setTimeout(() => {
      state.timer = null;
      void tick().finally(() => scheduleNext());
    }, delay);
    state.timer.unref?.();
  };

  const renderTerminalFailureText = (sessionKey: string, spawnedSinceMs: number): string => {
    try {
      if (countActiveChildRuns({ sessionKey, spawnedSinceMs }) > 0) {
        return messageOriginCodeCopy("subagent_still_working");
      }
    } catch (err) {
      log.debug("progress-nudge: active child run count failed", {
        sessionKey,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return renderErrorText();
  };

  const handleTerminal = (evt: ReplyRunTerminalEvent): void => {
    const entry = getOrCreateNudgeState(
      evt.sessionKey,
      Number.isFinite(evt.startedAtMs) ? evt.startedAtMs : undefined,
    );
    // A `completed` run delivered its real answer, so the exchange is over — the
    // next long turn on this sessionKey is new work and owes a fresh, visible
    // nudge, not a silent edit of a message the user already saw resolved.
    // Anything else (failed/aborted/no-result) is the impatient-follow-up
    // pattern the anchor exists to collapse: keep it, or a stuck run plus a
    // retry goes back to spamming a new "Still working…" per attempt.
    if (evt.result?.kind === "completed") {
      entry.anchorMessageId = undefined;
      entry.anchorRetainUntilMs = undefined;
    } else {
      entry.anchorRetainUntilMs = now() + PROGRESS_NUDGE_ANCHOR_RETENTION_MS;
    }
    // "Went long" is decided from elapsed run time, not from whether a nudge
    // happened to fire — a run that crosses the threshold then fails BETWEEN poll
    // ticks (so nudgeCount is still 0) has still been silent long enough to owe a
    // failure message. Fall back to the nudge count only if startedAt is missing.
    const elapsed = Number.isFinite(evt.startedAtMs) ? now() - evt.startedAtMs : 0;
    const wentLong = elapsed >= state.resolved.thresholdMs || entry.nudgeCount > 0;
    const isFailure = evt.result?.kind === "failed" && evt.result.code !== "aborted_by_user";
    const alreadySent = entry.errorNudgeSent;
    // Gate on delivery being enabled AND target !== "none" — a disabled target
    // must suppress the terminal failure message too, not just the in-turn nudges.
    const deliveryOn = state.resolved.enabled && state.resolved.target !== "none";
    if (isFailure && wentLong && !alreadySent && deliveryOn) {
      // Stamp the fire-once guard and KEEP the entry: `wentLong` is elapsed-based,
      // so a repeat terminal for the same session would otherwise re-fire (the
      // guard must outlive this handler). The tick-prune reclaims the entry once
      // the session is no longer active.
      entry.errorNudgeSent = true;
      // Pass the run's route explicitly: the operation is already out of the
      // registry, so a live thread lookup would come back empty.
      void deliverNudge({
        sessionKey: evt.sessionKey,
        kind: "failure",
        text: renderTerminalFailureText(evt.sessionKey, evt.startedAtMs),
        threadIdOverride: evt.routeThreadId,
        nudgeState: entry,
      }).catch((err: unknown) => {
        log.error("progress-nudge: error-nudge delivery failed", {
          sessionKey: evt.sessionKey,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }
  };

  const handleAgentEvent = (evt: AgentEventPayload): void => {
    if (!evt.sessionKey || (evt.stream !== "item" && evt.stream !== "tool")) {
      return;
    }
    // Tool/item events never carry their own sessionId (only lifecycle events
    // do), so correlate via the run context instead: a delayed event from a
    // run that is no longer the active reply-run for this sessionKey (e.g. a
    // force-cleared/aborted prior turn whose async tool call reports late)
    // must not overwrite the anchor's progress text with stale content from
    // an unrelated request. Fail open when either side is unresolvable
    // (e.g. in tests) rather than silently dropping all progress text.
    const activeSessionId = resolveActiveSessionId(evt.sessionKey);
    const runSessionId = resolveRunSessionId(evt.runId);
    if (activeSessionId && runSessionId && activeSessionId !== runSessionId) {
      return;
    }
    const kind = evt.data?.kind;
    const progressText =
      typeof evt.data?.progressText === "string" ? evt.data.progressText : undefined;
    const meta = typeof evt.data?.meta === "string" ? evt.data.meta : undefined;
    const title = typeof evt.data?.title === "string" ? evt.data.title : undefined;
    const candidate = kind === "command" ? meta : (progressText ?? meta ?? title);
    const text = sanitizeNudgeProgressText(candidate);
    if (text === undefined) {
      return;
    }
    getOrCreateNudgeState(evt.sessionKey).progressText = text;
  };

  const updateConfig = (cfg: OpenClawConfig) => {
    if (state.stopped) {
      return;
    }
    state.cfg = cfg;
    const wasEnabled = state.resolved.enabled;
    state.resolved = resolveProgressNudgeConfig(cfg);
    if (state.resolved.enabled !== wasEnabled) {
      log.info(state.resolved.enabled ? "progress-nudge: enabled" : "progress-nudge: disabled", {
        thresholdMs: state.resolved.thresholdMs,
        intervalMs: state.resolved.intervalMs,
        maxNudges: state.resolved.maxNudges,
      });
    }
    scheduleNext();
  };

  const unsubscribeAgentEvents = subscribeAgentEvents(handleAgentEvent);
  const unsubscribeTerminal = subscribeTerminal(handleTerminal);

  const cleanup = () => {
    if (state.stopped) {
      return;
    }
    state.stopped = true;
    unsubscribeAgentEvents();
    unsubscribeTerminal();
    if (state.timer) {
      clearTimeout(state.timer);
    }
    state.timer = null;
    state.nudges.clear();
    state.noEditChannelsLogged.clear();
  };

  opts.abortSignal?.addEventListener("abort", cleanup, { once: true });

  scheduleNext();

  return { stop: cleanup, updateConfig };
}
