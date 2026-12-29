// Telegram plugin module implements the isolated-ingress (worker-sourced) polling cycle:
// runs a detached getUpdates worker process, spools raw updates durably, and drives the
// spooled-update drain coordinator until a restart condition is requested.
import type { TelegramNetworkConfig } from "openclaw/plugin-sdk/config-contracts";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { formatDurationPrecise } from "openclaw/plugin-sdk/runtime-env";
import { createTelegramBot } from "./bot.js";
import { isRecoverableTelegramNetworkError } from "./network-errors.js";
import { TelegramPollingLivenessTracker } from "./polling-liveness.js";
import {
  activeSpooledUpdateHandlersByLane,
  getSpooledUpdateDrainHealth,
  TELEGRAM_SPOOLED_CLAIM_REFRESH_INTERVAL_MS,
  type TelegramSpooledUpdateCoordinator,
} from "./polling-session-spooled-coordinator.js";
import { POLL_STOP_GRACE_MS, waitForGracefulStop } from "./polling-session-stop-helpers.js";
import type { createTelegramPollingStatusPublisher } from "./polling-status.js";
import {
  resolveTelegramIngressSpoolDir,
  writeTelegramSpooledUpdate,
} from "./telegram-ingress-spool.js";
import {
  createTelegramIngressWorker,
  type TelegramIngressWorkerFactory,
  type TelegramIngressWorkerMessage,
} from "./telegram-ingress-worker.js";

type TelegramBot = ReturnType<typeof createTelegramBot>;

export type TelegramIsolatedIngressOpts = {
  enabled: boolean;
  apiRoot?: string;
  timeoutSeconds?: number;
  proxy?: string;
  network?: TelegramNetworkConfig;
  spoolDir?: string;
  createWorker?: TelegramIngressWorkerFactory;
  drainIntervalMs?: number;
  spooledUpdateHandlerTimeoutMs?: number;
  spooledUpdateHandlerAbortGraceMs?: number;
};

const POLL_WATCHDOG_INTERVAL_MS = 30_000;
const TELEGRAM_SPOOLED_CLAIM_HEALTH_GRACE_MS = 2 * TELEGRAM_SPOOLED_CLAIM_REFRESH_INTERVAL_MS;

// Surfaced in logs and channel status when getUpdates returns 409; the only
// user-fixable causes are a second poller on the same token or a stale webhook.
const TELEGRAM_GET_UPDATES_CONFLICT_HINT =
  " Another OpenClaw gateway, script, or Telegram poller may be using this bot token; stop the duplicate poller or switch this account to webhook mode.";

export class TelegramIsolatedIngressCycleRunner {
  #accountId: string;
  #token: string;
  #log: (line: string) => void;
  #abortSignal: AbortSignal | undefined;
  #getCommittedUpdateId: () => number | null;
  #status: ReturnType<typeof createTelegramPollingStatusPublisher>;
  #spooledCoordinator: TelegramSpooledUpdateCoordinator;
  #stallThresholdMs: number;
  #markTransportDirty: () => void;
  #markWebhookNotCleared: () => void;
  #waitBeforeRetryOnRecoverableSetupError: (err: unknown, logPrefix: string) => Promise<boolean>;
  #noteHealthyPollingCycle: () => void;
  #maybeDrainPendingDeliveries: (finishedAt: number) => void;
  #rearmPendingDeliveryDrain: () => void;
  #waitBeforeRestart: (
    buildLine: (delay: string) => string,
    opts?: { stopTimedOut?: boolean },
  ) => Promise<boolean>;

  constructor(params: {
    accountId: string;
    token: string;
    log: (line: string) => void;
    abortSignal: AbortSignal | undefined;
    getCommittedUpdateId: () => number | null;
    status: ReturnType<typeof createTelegramPollingStatusPublisher>;
    spooledCoordinator: TelegramSpooledUpdateCoordinator;
    stallThresholdMs: number;
    markTransportDirty: () => void;
    markWebhookNotCleared: () => void;
    waitBeforeRetryOnRecoverableSetupError: (err: unknown, logPrefix: string) => Promise<boolean>;
    noteHealthyPollingCycle: () => void;
    maybeDrainPendingDeliveries: (finishedAt: number) => void;
    rearmPendingDeliveryDrain: () => void;
    waitBeforeRestart: (
      buildLine: (delay: string) => string,
      opts?: { stopTimedOut?: boolean },
    ) => Promise<boolean>;
  }) {
    this.#accountId = params.accountId;
    this.#token = params.token;
    this.#log = params.log;
    this.#abortSignal = params.abortSignal;
    this.#getCommittedUpdateId = params.getCommittedUpdateId;
    this.#status = params.status;
    this.#spooledCoordinator = params.spooledCoordinator;
    this.#stallThresholdMs = params.stallThresholdMs;
    this.#markTransportDirty = params.markTransportDirty;
    this.#markWebhookNotCleared = params.markWebhookNotCleared;
    this.#waitBeforeRetryOnRecoverableSetupError = params.waitBeforeRetryOnRecoverableSetupError;
    this.#noteHealthyPollingCycle = params.noteHealthyPollingCycle;
    this.#maybeDrainPendingDeliveries = params.maybeDrainPendingDeliveries;
    this.#rearmPendingDeliveryDrain = params.rearmPendingDeliveryDrain;
    this.#waitBeforeRestart = params.waitBeforeRestart;
  }

  async run(bot: TelegramBot, ingress: TelegramIsolatedIngressOpts): Promise<"continue" | "exit"> {
    try {
      await bot.init();
    } catch (err) {
      const shouldRetry = await this.#waitBeforeRetryOnRecoverableSetupError(
        err,
        "Telegram bot init failed",
      );
      return shouldRetry ? "continue" : "exit";
    }
    const spoolDir =
      ingress.spoolDir ?? resolveTelegramIngressSpoolDir({ accountId: this.#accountId });
    const workerFactory = ingress.createWorker ?? createTelegramIngressWorker;
    const worker = workerFactory({
      token: this.#token,
      accountId: this.#accountId,
      initialUpdateId: this.#getCommittedUpdateId(),
      spoolDir,
      apiRoot: ingress.apiRoot,
      timeoutSeconds: ingress.timeoutSeconds,
      network: ingress.network,
      proxy: ingress.proxy,
    });
    let stopWorkerPromise: Promise<void> | undefined;
    const stopWorker = () => {
      stopWorkerPromise ??= Promise.resolve(worker.stop())
        .then(() => undefined)
        .catch(() => undefined);
      return stopWorkerPromise;
    };
    this.#log(`[telegram][diag] isolated polling ingress started spool=${spoolDir}`);
    const pollState: {
      startedAt: number | null;
      offset: number | null;
      outcome: string;
      error?: string;
      errorCode: number | null;
    } = {
      startedAt: null,
      offset: null,
      outcome: "not-started",
      errorCode: null,
    };
    const liveness = new TelegramPollingLivenessTracker();
    let consecutiveDrainFailures = 0;
    let restartRequested = false;
    let stalledRestart = false;
    let stopTimedOut = false;
    let forceCycleTimer: ReturnType<typeof setTimeout> | undefined;
    let forceCycleResolve: (() => void) | undefined;
    const forceCyclePromise = new Promise<void>((resolve) => {
      forceCycleResolve = resolve;
    });
    const stalledBacklogKeys = new Set<string>();
    let requestImmediateDrain: () => void = () => undefined;
    let drainRequested = false;
    const unsubscribe = worker.onMessage((message: TelegramIngressWorkerMessage) => {
      const ackSpooledUpdate = (
        requestId: string,
        result:
          | { ok: true; updateId: number }
          | {
              ok: false;
              message: string;
            },
      ): void => {
        try {
          worker.ackSpooledUpdate?.(requestId, result);
        } catch (err) {
          this.#log(
            `[telegram][diag] isolated polling worker ack failed: ${formatErrorMessage(err)}`,
          );
        }
      };
      if (message.type === "poll-start") {
        liveness.noteGetUpdatesStarted({ offset: message.offset }, message.startedAt);
        pollState.startedAt = message.startedAt;
        pollState.offset = message.offset;
        pollState.outcome = "started";
        delete pollState.error;
        pollState.errorCode = null;
        return;
      }
      if (message.type === "poll-success") {
        liveness.noteGetUpdatesSuccessCount(message.count, message.finishedAt);
        liveness.noteGetUpdatesFinished();
        this.#noteHealthyPollingCycle();
        if (!restartRequested && stalledBacklogKeys.size === 0) {
          this.#status.notePollSuccess(message.finishedAt);
        }
        this.#maybeDrainPendingDeliveries(message.finishedAt);
        pollState.outcome = `ok:${message.count}`;
        return;
      }
      if (message.type === "poll-error") {
        this.#rearmPendingDeliveryDrain();
        liveness.noteGetUpdatesError(
          new Error(message.message),
          message.finishedAt,
          message.retryAfterMs,
        );
        liveness.noteGetUpdatesFinished();
        pollState.outcome = "error";
        pollState.error = message.message;
        pollState.errorCode = message.errorCode ?? null;
        return;
      }
      if (message.type === "update") {
        void writeTelegramSpooledUpdate({
          spoolDir,
          update: message.update,
          laneKey: this.#spooledCoordinator.rawSpooledUpdateLaneKey(message.update),
        }).then(
          (updateId) => {
            ackSpooledUpdate(message.requestId, { ok: true, updateId });
            requestImmediateDrain();
          },
          (err: unknown) => {
            ackSpooledUpdate(message.requestId, {
              ok: false,
              message: formatErrorMessage(err),
            });
          },
        );
        return;
      }
      if (message.type === "spooled") {
        liveness.noteGetUpdatesActivity();
        requestImmediateDrain();
      }
    });
    const stopOnAbort = () => {
      void stopWorker();
    };
    this.#abortSignal?.addEventListener("abort", stopOnAbort, { once: true });
    const drainIntervalMs = Math.max(100, Math.floor(ingress.drainIntervalMs ?? 500));
    let drainActive = false;
    const drainHealth = getSpooledUpdateDrainHealth(spoolDir);
    // Fail closed when the spool stops making progress: keeping any claim live would
    // prevent a healthy process from recovering a wedged drain.
    const isDrainHealthy = () =>
      Date.now() - drainHealth.lastCompletedAt <= TELEGRAM_SPOOLED_CLAIM_HEALTH_GRACE_MS;
    const stopBot = () => {
      return Promise.resolve(bot.stop())
        .then(() => undefined)
        .catch(() => undefined);
    };
    const clearForceCycleTimer = () => {
      if (!forceCycleTimer) {
        return;
      }
      clearTimeout(forceCycleTimer);
      forceCycleTimer = undefined;
    };
    const requestStopForRestart = () => {
      if (restartRequested) {
        return;
      }
      restartRequested = true;
      void stopWorker();
      if (!forceCycleTimer) {
        forceCycleTimer = setTimeout(() => {
          if (this.#abortSignal?.aborted) {
            return;
          }
          this.#log(
            `[telegram] Isolated polling ingress stop timed out after ${formatDurationPrecise(POLL_STOP_GRACE_MS)}; forcing restart cycle.`,
          );
          stopTimedOut = true;
          forceCycleResolve?.();
        }, POLL_STOP_GRACE_MS);
      }
    };
    const drainOnce = async () => {
      if (restartRequested || this.#abortSignal?.aborted) {
        return;
      }
      if (drainActive) {
        drainRequested = true;
        return;
      }
      drainActive = true;
      drainRequested = false;
      let drainCompleted = false;
      try {
        const drain = await this.#spooledCoordinator.drainSpooledUpdates({
          bot,
          isDrainHealthy,
          spoolDir,
        });
        consecutiveDrainFailures = 0;
        for (const handlerKey of stalledBacklogKeys) {
          if (
            !activeSpooledUpdateHandlersByLane.has(handlerKey) ||
            !drain.blockedByLane.has(handlerKey)
          ) {
            stalledBacklogKeys.delete(handlerKey);
          }
        }
        for (const handlerKey of drain.blockedByLane) {
          const handler = activeSpooledUpdateHandlersByLane.get(handlerKey);
          if (handler?.timedOutAt === undefined) {
            continue;
          }
          stalledBacklogKeys.add(handlerKey);
          if (handler.timeoutMessage) {
            this.#status.notePollingError(handler.timeoutMessage);
          }
        }
        for (const handlerKey of this.#spooledCoordinator.noteSpooledBacklogStalls(
          drain.blockedByLane,
        )) {
          stalledBacklogKeys.add(handlerKey);
        }
        // Active handlers can outlive their owning session after shutdown grace.
        // Recover every handler for this spool, including lone handlers with no backlog.
        const timeoutCandidateHandlerKeys =
          this.#spooledCoordinator.activeSpooledUpdateHandlerKeysForSpool(spoolDir);
        for (const handlerKey of drain.blockedByLane) {
          timeoutCandidateHandlerKeys.add(handlerKey);
        }
        const timedOutRecovery = await this.#spooledCoordinator.recoverTimedOutSpooledHandler(
          timeoutCandidateHandlerKeys,
        );
        if (timedOutRecovery?.restart) {
          requestStopForRestart();
        } else if (timedOutRecovery) {
          stalledBacklogKeys.add(timedOutRecovery.handlerKey);
        }
        drainCompleted = true;
      } catch (err) {
        consecutiveDrainFailures += 1;
        this.#log(
          `[telegram][diag] isolated polling spool drain failed (${consecutiveDrainFailures}): ${formatErrorMessage(err)}`,
        );
      } finally {
        if (drainCompleted) {
          drainHealth.lastCompletedAt = Date.now();
        }
        drainActive = false;
        if (drainRequested && !restartRequested && !this.#abortSignal?.aborted) {
          drainRequested = false;
          // Handler finalizers clear active lane guards in microtasks; redrain
          // after them so newly unblocked same-lane rows can claim immediately.
          void Promise.resolve().then(drainOnce);
        }
      }
    };
    requestImmediateDrain = () => {
      void drainOnce();
    };
    await drainOnce();
    const drainTimer = setInterval(() => {
      void drainOnce();
    }, drainIntervalMs);
    drainTimer.unref?.();
    const watchdog = setInterval(() => {
      if (this.#abortSignal?.aborted || restartRequested) {
        return;
      }
      const stall = liveness.detectStall({
        thresholdMs: this.#stallThresholdMs,
      });
      if (!stall) {
        return;
      }
      this.#markTransportDirty();
      stalledRestart = true;
      this.#log(`[telegram] ${stall.message}`);
      this.#status.notePollingError(stall.message);
      requestStopForRestart();
    }, POLL_WATCHDOG_INTERVAL_MS);
    watchdog.unref?.();
    try {
      try {
        await Promise.race([worker.task(), forceCyclePromise]);
        clearForceCycleTimer();
      } catch (err) {
        if (this.#abortSignal?.aborted) {
          return "exit";
        }
        // The worker only issues getUpdates, so a 409 is always a duplicate
        // poller (or stale webhook) conflict. Mirror the classic polling
        // cycle: re-clear the webhook, rotate the transport (#69787), and
        // restart with backoff instead of crashing the whole account.
        const isConflict = pollState.errorCode === 409;
        if (isConflict) {
          this.#markWebhookNotCleared();
          this.#markTransportDirty();
        } else if (
          pollState.error &&
          !isRecoverableTelegramNetworkError(new Error(pollState.error), { context: "polling" })
        ) {
          this.#status.notePollingError(pollState.error);
          throw new Error(pollState.error, { cause: err });
        }
        const message = isConflict
          ? `Telegram getUpdates conflict: ${pollState.error}.${TELEGRAM_GET_UPDATES_CONFLICT_HINT}`
          : formatErrorMessage(err);
        this.#log(`[telegram][diag] isolated polling ingress failed: ${message}`);
        this.#status.notePollingError(message);
        clearForceCycleTimer();
        const shouldRestart = await this.#waitBeforeRestart(
          (delay) => `Telegram isolated polling ingress failed; restarting in ${delay}.`,
        );
        return shouldRestart ? "continue" : "exit";
      }
      if (this.#abortSignal?.aborted) {
        return "exit";
      }
      if (restartRequested) {
        if (stalledRestart) {
          this.#log(
            `[telegram][diag] isolated polling ingress finished reason=polling stall detected ${liveness.formatDiagnosticFields("error")}`,
          );
        }
        const shouldRestart = await this.#waitBeforeRestart(
          (delay) => `Telegram isolated polling ingress restart requested; restarting in ${delay}.`,
          { stopTimedOut },
        );
        return shouldRestart ? "continue" : "exit";
      }
      const errorText = pollState.error ? ` error=${pollState.error}` : "";
      this.#log(
        `[telegram][diag] isolated polling ingress stopped outcome=${pollState.outcome} startedAt=${pollState.startedAt ?? "n/a"} offset=${pollState.offset ?? "n/a"}${errorText}`,
      );
      const shouldRestart = await this.#waitBeforeRestart(
        (delay) => `Telegram isolated polling ingress stopped; restarting in ${delay}.`,
      );
      return shouldRestart ? "continue" : "exit";
    } finally {
      clearInterval(watchdog);
      clearInterval(drainTimer);
      clearForceCycleTimer();
      unsubscribe();
      this.#abortSignal?.removeEventListener("abort", stopOnAbort);
      await stopWorker();
      if (!restartRequested) {
        await drainOnce();
        await waitForGracefulStop(() => this.#spooledCoordinator.waitForSpooledUpdateHandlers());
      }
      await waitForGracefulStop(stopBot);
    }
  }
}
