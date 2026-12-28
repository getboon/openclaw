// Telegram plugin module implements shared types, module-level state, and small pure
// helpers for the isolated-ingress spooled-update subsystem. Shared module-level state
// (active handlers, deferred claims, drain health) is intentionally process-wide: an
// account health restart creates a new TelegramPollingSession in the same process while
// an old spooled handler may still be running after shutdown grace.
import { clampPositiveTimerTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import type { ClaimedTelegramSpooledUpdate } from "./telegram-ingress-spool.js";

export const TELEGRAM_SPOOLED_CLAIM_REFRESH_INTERVAL_MS = 5 * 60 * 1000;
export const TELEGRAM_SPOOLED_DRAIN_START_LIMIT = 100;
export const TELEGRAM_SPOOLED_DRAIN_SCAN_LIMIT = TELEGRAM_SPOOLED_DRAIN_START_LIMIT * 10;
const TELEGRAM_SPOOLED_HANDLER_TIMEOUT_ENV = "OPENCLAW_TELEGRAM_SPOOLED_HANDLER_TIMEOUT_MS";
// Status-only backlog note threshold (unrelated to adoption timeout).
export const ISOLATED_INGRESS_BACKLOG_STALL_MS = 25 * 60_000;
// claim→adoption only; once adopted, run lifecycle owns the turn.
export const ISOLATED_INGRESS_ADOPTION_STALL_MS = 5 * 60_000;

export function resolveSpooledUpdateHandlerTimeoutMs(params: {
  configured?: number;
  env?: NodeJS.ProcessEnv;
}): number {
  const candidates = [
    params.configured,
    Number(params.env?.[TELEGRAM_SPOOLED_HANDLER_TIMEOUT_ENV]),
  ];
  for (const candidate of candidates) {
    const timeoutMs = clampPositiveTimerTimeoutMs(candidate);
    if (timeoutMs !== undefined) {
      return timeoutMs;
    }
  }
  return ISOLATED_INGRESS_ADOPTION_STALL_MS;
}

export function buildSpooledUpdateHandlerKey(params: {
  spoolDir: string;
  laneKey: string;
}): string {
  return `${params.spoolDir}\0${params.laneKey}`;
}

export function isSpooledUpdateHandlerKeyForSpool(handlerKey: string, spoolDir: string): boolean {
  return handlerKey.startsWith(`${spoolDir}\0`);
}

export const waitForSpooledHandlerTaskSettlement = async (params: {
  task: Promise<unknown>;
  timeoutMs: number;
  abortSignal?: AbortSignal;
}): Promise<boolean> => {
  if (params.abortSignal?.aborted) {
    return false;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let removeAbortListener: (() => void) | undefined;
  try {
    return await Promise.race([
      params.task.then(
        () => true,
        () => true,
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), params.timeoutMs);
        timer.unref?.();
        const abort = () => resolve(false);
        params.abortSignal?.addEventListener("abort", abort, { once: true });
        removeAbortListener = () => params.abortSignal?.removeEventListener("abort", abort);
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
    removeAbortListener?.();
  }
};

export type SpooledUpdateHandlerState = {
  handlerKey: string;
  laneKey: string;
  task: Promise<boolean>;
  update: ClaimedTelegramSpooledUpdate;
  updateId: number;
  startedAt: number;
  stopClaimRefresh: () => void;
  backlogStatusMessage?: string;
  timedOutAt?: number;
  timeoutMessage?: string;
};

export type DeferredSpooledUpdateClaimState = {
  claimKey: string;
  laneKey: string;
  task: Promise<void>;
  timer?: ReturnType<typeof setTimeout>;
  timedOutMessage?: string;
  update: ClaimedTelegramSpooledUpdate;
  updateId: number;
  stopClaimRefresh: () => void;
};

export const deferredSpooledUpdateClaimsByKey = new Map<string, DeferredSpooledUpdateClaimState>();

export function buildDeferredSpooledUpdateClaimKey(update: ClaimedTelegramSpooledUpdate): string {
  return `${update.pendingPath}:${update.claim?.claimToken ?? update.claim?.processId ?? "claimed"}`;
}

export type SpooledUpdateDrainResult = {
  blockedByLane: Set<string>;
  started: number;
};

export const activeSpooledUpdateHandlersByLane = new Map<string, SpooledUpdateHandlerState>();

export type SpooledUpdateDrainHealth = {
  lastCompletedAt: number;
};

export const spooledUpdateDrainHealthBySpool = new Map<string, SpooledUpdateDrainHealth>();

export function getSpooledUpdateDrainHealth(spoolDir: string): SpooledUpdateDrainHealth {
  const existing = spooledUpdateDrainHealthBySpool.get(spoolDir);
  if (existing) {
    return existing;
  }
  const created = { lastCompletedAt: Date.now() };
  spooledUpdateDrainHealthBySpool.set(spoolDir, created);
  return created;
}
