import type {
  HeartbeatScheduledTask,
  HeartbeatWakeIntent,
  HeartbeatWakeOverride,
  HeartbeatWakeSource,
} from "./heartbeat-wake-contracts.js";
import {
  activeHeartbeatWakeSettlements,
  type HeartbeatWakeSettlement,
} from "./heartbeat-wake-settlement.js";

export type PendingWakeReason = {
  source: HeartbeatWakeSource;
  intent: HeartbeatWakeIntent;
  reason: string;
  priority: number;
  requestedAt: number;
  /** Stable enqueue order retained across coalescing, deferral, and lifecycle handoff. */
  enqueueSequence: number;
  /** First immediate-global request represented by this coalesced wake. */
  immediateBarrierSequence?: number;
  /** Earliest dispatch instant requested by the wake's coalescing window. */
  readyAtMs?: number;
  agentId?: string;
  sessionKey?: string;
  heartbeat?: HeartbeatWakeOverride;
  scheduledEveryMs?: number;
  tasks?: HeartbeatScheduledTask[];
  /** Earliest instant at which this retained wake class may be dispatched. */
  notBeforeMs?: number;
  /** The wake was deferred with real work that must survive later retries. */
  retainedWork?: boolean;
  /** Cron callers waiting for this wake's terminal result. */
  settlements?: HeartbeatWakeSettlement[];
};

const REASON_PRIORITY = {
  RETRY: 0,
  INTERVAL: 1,
  DEFAULT: 2,
  ACTION: 3,
} as const;

export function resolveWakePriority(params: {
  source: HeartbeatWakeSource;
  intent: HeartbeatWakeIntent;
  reason: string;
}): number {
  if (params.intent === "manual" || params.intent === "immediate") {
    return REASON_PRIORITY.ACTION;
  }
  if (params.source === "retry" || params.reason === "retry") {
    return REASON_PRIORITY.RETRY;
  }
  if (
    params.intent === "scheduled" ||
    params.source === "interval" ||
    params.reason === "interval"
  ) {
    return REASON_PRIORITY.INTERVAL;
  }
  return REASON_PRIORITY.DEFAULT;
}

export function mergePendingWakeReasons(
  previous: PendingWakeReason,
  next: PendingWakeReason,
): PendingWakeReason {
  const tasksByJobId = new Map<string, HeartbeatScheduledTask>();
  for (const task of previous.tasks ?? []) {
    tasksByJobId.set(task.jobId, task);
  }
  for (const task of next.tasks ?? []) {
    tasksByJobId.set(task.jobId, task);
  }
  // Concurrent cron ticks can arrive in either order; stable job order keeps the model prompt cacheable.
  const mergedTasks = Array.from(tasksByJobId.values()).toSorted((left, right) =>
    left.jobId.localeCompare(right.jobId),
  );
  const settlements = activeHeartbeatWakeSettlements(previous.settlements, next.settlements);
  const mixedTaskPair = (previous.intent === "task") !== (next.intent === "task");
  const preferred = mixedTaskPair
    ? previous.intent === "task"
      ? previous
      : next
    : next.priority > previous.priority ||
        (next.priority === previous.priority && next.requestedAt >= previous.requestedAt)
      ? next
      : previous;
  const other = preferred === previous ? next : previous;
  // Explicit wakes bypass deferred background work, but busy backoff remains
  // target-owned in PendingWakeGroup.blockedUntilMs.
  const bypassRetainedWork =
    (preferred.intent === "manual" || preferred.intent === "immediate") &&
    preferred.retainedWork !== true &&
    (previous.retainedWork === true || next.retainedWork === true);
  const scheduledEveryMs = preferred.scheduledEveryMs ?? other.scheduledEveryMs;
  const immediateBarrierSequences = [
    previous.immediateBarrierSequence,
    next.immediateBarrierSequence,
  ].filter((value): value is number => value !== undefined);
  const readyAtMs = Math.min(
    previous.readyAtMs ?? previous.requestedAt,
    next.readyAtMs ?? next.requestedAt,
  );
  const merged: PendingWakeReason = {
    ...preferred,
    enqueueSequence: Math.min(previous.enqueueSequence, next.enqueueSequence),
    readyAtMs,
    ...(!bypassRetainedWork &&
    (previous.notBeforeMs !== undefined || next.notBeforeMs !== undefined)
      ? {
          requestedAt: Math.min(previous.requestedAt, next.requestedAt),
          notBeforeMs: Math.max(previous.notBeforeMs ?? 0, next.notBeforeMs ?? 0),
        }
      : {}),
    ...((preferred.heartbeat ?? other.heartbeat)
      ? { heartbeat: preferred.heartbeat ?? other.heartbeat }
      : {}),
    ...(scheduledEveryMs !== undefined ? { scheduledEveryMs } : {}),
    ...(mergedTasks.length ? { tasks: mergedTasks } : {}),
    ...(settlements.length ? { settlements } : {}),
  };
  if (!bypassRetainedWork && (previous.retainedWork || next.retainedWork)) {
    merged.retainedWork = true;
  } else {
    delete merged.retainedWork;
  }
  if (immediateBarrierSequences.length > 0) {
    merged.immediateBarrierSequence = Math.min(...immediateBarrierSequences);
  } else {
    delete merged.immediateBarrierSequence;
  }
  return merged;
}
