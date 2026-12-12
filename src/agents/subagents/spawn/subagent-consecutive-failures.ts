import { truncateUtf16Safe } from "../../../utils.js";
import type { SubagentRunRecord } from "../registry/subagent-registry.types.js";

/**
 * Backstop for repeated sub-agent failures within one requester session.
 * Block further spawns after consecutive terminal failures; a success breaks the streak and
 * in-flight runs are skipped. The streak restarts once per new user turn.
 */

const FAILURE_STATUSES = new Set(["error", "timeout", "unknown"]);
const DEFAULT_MAX_LISTED_ATTEMPTS = 5;

// Trailing failed runs, oldest first. In-flight runs (no outcome yet) are skipped: they neither
// extend nor break the streak, so a still-running child cannot mask earlier failures.
function trailingFailures(runs: readonly SubagentRunRecord[]): SubagentRunRecord[] {
  const failures: SubagentRunRecord[] = [];
  for (let i = runs.length - 1; i >= 0; i--) {
    const run = runs[i];
    const status = run?.execution.outcome?.status;
    if (!run || !status) {
      continue;
    }
    if (!FAILURE_STATUSES.has(status)) {
      break;
    }
    failures.unshift(run);
  }
  return failures;
}

function formatRunEntries(runs: readonly SubagentRunRecord[], max: number): string {
  return runs
    .slice(-max)
    .map((run) => {
      // sessions_spawn records the agent-given name as `label`; fall back to the task text.
      const name =
        [run.taskName, run.label, run.task].map((value) => value?.trim()).find(Boolean) ??
        "(unlabeled)";
      return `'${truncateUtf16Safe(name, 60)}' (${run.execution.outcome?.status ?? "unknown"})`;
    })
    .join(", ");
}

/**
 * Admission decision for a sub-agent spawn. Returns a user-facing error message when the parent
 * session has hit the consecutive-failure cap (the caller refuses the spawn and the agent
 * surfaces the message), or `null` when the spawn may proceed (always, when `cap` is unset or 0).
 *
 * `runs` is the parent session's child runs (any order); `sinceMs` is when the current user
 * turn's streak started — earlier runs belong to a previous request and are ignored.
 */
export function evaluateConsecutiveFailureCap(params: {
  runs: readonly SubagentRunRecord[];
  cap: number | undefined;
  sinceMs?: number;
  max?: number;
}): string | null {
  if (params.cap === undefined || params.cap <= 0) {
    return null;
  }
  const chain = params.runs
    .filter((run) => params.sinceMs === undefined || run.createdAt >= params.sinceMs)
    .toSorted((a, b) => a.createdAt - b.createdAt);
  const failures = trailingFailures(chain);
  const streak = failures.length;
  if (streak < params.cap) {
    return null;
  }
  const attempts = formatRunEntries(failures, params.max ?? DEFAULT_MAX_LISTED_ATTEMPTS);
  return (
    `Sub-agent spawn blocked: ${streak} attempts in a row failed this session ` +
    `(${attempts}). Stop here — tell the user what was attempted and how each ended, then ` +
    `ask the user whether to keep trying or review it together. Do not spawn again automatically.`
  );
}

// Start of the current user turn's streak, per parent session. Recorded once per requester turn
// so several spawns inside one turn keep counting each other's failures. In-process only: after
// a gateway restart the next user turn re-establishes it. Entries older than a day are pruned.
const STREAK_RESET_TTL_MS = 24 * 60 * 60 * 1000;
const streakResetBySession = new Map<string, { atMs: number; turnId?: string }>();

export function markConsecutiveFailureStreakReset(
  requesterSessionKey: string,
  nowMs: number,
  requesterTurnId?: string,
) {
  const current = streakResetBySession.get(requesterSessionKey);
  if (current && requesterTurnId !== undefined && current.turnId === requesterTurnId) {
    return;
  }
  for (const [key, entry] of streakResetBySession) {
    if (nowMs - entry.atMs > STREAK_RESET_TTL_MS) {
      streakResetBySession.delete(key);
    }
  }
  streakResetBySession.set(requesterSessionKey, { atMs: nowMs, turnId: requesterTurnId });
}

export function getConsecutiveFailureStreakResetAt(requesterSessionKey: string) {
  return streakResetBySession.get(requesterSessionKey)?.atMs;
}
