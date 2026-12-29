import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { formatDurationPrecise } from "openclaw/plugin-sdk/runtime-env";
import {
  runWithTelegramSpooledReplayUpdate,
  type TelegramMessageProcessingResult,
  type TelegramSpooledReplayDeferredParticipant,
} from "./bot-processing-outcome.js";
// Telegram plugin module implements the isolated-ingress spooled-update drain coordinator:
// claim/lease management, per-lane handler bookkeeping, deferred (buffered) replay
// completion, and pre-adoption handler-timeout dead-lettering.
import { createTelegramBot } from "./bot.js";
import {
  activeSpooledUpdateHandlersByLane,
  buildDeferredSpooledUpdateClaimKey,
  buildSpooledUpdateHandlerKey,
  type DeferredSpooledUpdateClaimState,
  deferredSpooledUpdateClaimsByKey,
  ISOLATED_INGRESS_BACKLOG_STALL_MS,
  isSpooledUpdateHandlerKeyForSpool,
  type SpooledUpdateDrainResult,
  type SpooledUpdateHandlerState,
  TELEGRAM_SPOOLED_CLAIM_REFRESH_INTERVAL_MS,
  TELEGRAM_SPOOLED_DRAIN_SCAN_LIMIT,
  TELEGRAM_SPOOLED_DRAIN_START_LIMIT,
  waitForSpooledHandlerTaskSettlement,
} from "./polling-session-spooled-shared.js";
import type { createTelegramPollingStatusPublisher } from "./polling-status.js";
import { getTelegramSequentialKey } from "./sequential-key.js";
import {
  resolveNonRetryableSpooledUpdateFailure,
  resolveSpooledUpdateAttemptNumber,
  resolveSpooledUpdateRetryDelayMs,
  shouldDeadLetterRetryableSpooledUpdate,
  TELEGRAM_SPOOLED_RETRY_MAX_ATTEMPTS,
} from "./spooled-update-retry-policy.js";
import {
  claimNextTelegramSpooledUpdate,
  completeTelegramSpooledUpdateWithRetry,
  failTelegramSpooledUpdateClaim,
  isTelegramSpooledCorruptClaimOwnedByOtherLiveProcess,
  isTelegramSpooledUpdateClaimOwnedByOtherLiveProcess,
  listTelegramSpooledUpdateClaims,
  listTelegramSpooledUpdates,
  recoverStaleTelegramSpooledUpdateClaims,
  refreshTelegramSpooledUpdateClaim,
  releaseTelegramSpooledUpdateClaim,
  TELEGRAM_SPOOLED_UPDATE_CLAIM_LEASE_MS,
  type ClaimedTelegramSpooledUpdate,
  type TelegramSpooledUpdate,
} from "./telegram-ingress-spool.js";
import {
  buildTelegramReplyFenceLaneKey,
  supersedeTelegramReplyFenceLane,
} from "./telegram-reply-fence.js";

export {
  activeSpooledUpdateHandlersByLane,
  getSpooledUpdateDrainHealth,
  ISOLATED_INGRESS_ADOPTION_STALL_MS,
  ISOLATED_INGRESS_BACKLOG_STALL_MS,
  resolveSpooledUpdateHandlerTimeoutMs,
  spooledUpdateDrainHealthBySpool,
  TELEGRAM_SPOOLED_CLAIM_REFRESH_INTERVAL_MS,
  type SpooledUpdateDrainResult,
} from "./polling-session-spooled-shared.js";

type TelegramBot = ReturnType<typeof createTelegramBot>;

export class TelegramSpooledUpdateCoordinator {
  #accountId: string;
  #botInfo: Parameters<typeof createTelegramBot>[0]["botInfo"];
  #abortSignal: AbortSignal | undefined;
  #log: (line: string) => void;
  #status: ReturnType<typeof createTelegramPollingStatusPublisher>;
  #spooledUpdateHandlerTimeoutMs: number;
  #spooledUpdateHandlerAbortGraceMs: number;
  #spooledUpdateHandlerKeys = new Set<string>();
  #deferredSpooledUpdateClaimKeys = new Set<string>();

  constructor(params: {
    accountId: string;
    botInfo: Parameters<typeof createTelegramBot>[0]["botInfo"];
    abortSignal: AbortSignal | undefined;
    log: (line: string) => void;
    status: ReturnType<typeof createTelegramPollingStatusPublisher>;
    spooledUpdateHandlerTimeoutMs: number;
    spooledUpdateHandlerAbortGraceMs: number;
  }) {
    this.#accountId = params.accountId;
    this.#botInfo = params.botInfo;
    this.#abortSignal = params.abortSignal;
    this.#log = params.log;
    this.#status = params.status;
    this.#spooledUpdateHandlerTimeoutMs = params.spooledUpdateHandlerTimeoutMs;
    this.#spooledUpdateHandlerAbortGraceMs = params.spooledUpdateHandlerAbortGraceMs;
  }

  async #claimNextSpooledUpdate(params: {
    blockedLaneKeys: Set<string>;
    candidateUpdateIds: readonly number[];
    spoolDir: string;
  }): Promise<ClaimedTelegramSpooledUpdate | null> {
    try {
      return await claimNextTelegramSpooledUpdate({
        spoolDir: params.spoolDir,
        blockedLaneKeys: params.blockedLaneKeys,
        botInfo: this.#botInfo,
        candidateUpdateIds: params.candidateUpdateIds,
        scanLimit: TELEGRAM_SPOOLED_DRAIN_SCAN_LIMIT,
      });
    } catch (err) {
      this.#log(
        `[telegram][diag] spooled update claim failed; keeping pending updates for retry: ${formatErrorMessage(err)}`,
      );
      return null;
    }
  }

  #startSpooledUpdateClaimRefresh(
    update: ClaimedTelegramSpooledUpdate,
    isDrainHealthy: () => boolean,
    onDrainUnhealthy: () => void,
  ): () => void {
    // Refresh only while this process owns useful work and its drain loop is making progress.
    // Stopping the lease on a stalled drain lets another process recover the lane.
    let stopped = false;
    let refreshing = false;
    const refresh = async (): Promise<void> => {
      if (stopped || refreshing) {
        return;
      }
      if (!isDrainHealthy()) {
        onDrainUnhealthy();
        stopped = true;
        clearInterval(timer);
        return;
      }
      refreshing = true;
      try {
        const refreshed = await refreshTelegramSpooledUpdateClaim(update);
        if (!refreshed && !stopped) {
          onDrainUnhealthy();
          stopped = true;
          clearInterval(timer);
        }
      } catch (err) {
        this.#log(
          `[telegram][diag] spooled update ${update.updateId} claim refresh failed: ${formatErrorMessage(err)}`,
        );
        if (!stopped) {
          onDrainUnhealthy();
          stopped = true;
          clearInterval(timer);
        }
      } finally {
        refreshing = false;
      }
    };
    const timer = setInterval(() => {
      void refresh();
    }, TELEGRAM_SPOOLED_CLAIM_REFRESH_INTERVAL_MS);
    timer.unref?.();
    return () => {
      if (stopped) {
        return;
      }
      stopped = true;
      clearInterval(timer);
    };
  }

  async #handleClaimedSpooledUpdate(params: {
    bot: TelegramBot;
    onTurnAdopted: () => void;
    stopClaimRefresh: () => void;
    update: ClaimedTelegramSpooledUpdate;
  }): Promise<boolean> {
    let replay: { deferredWork?: TelegramSpooledReplayDeferredParticipant };
    try {
      // SAFETY: the spool stores the raw Bot API update payload untyped; this narrows it back to grammY's handleUpdate parameter shape before replay.
      const update = params.update.update as Parameters<typeof params.bot.handleUpdate>[0];
      replay = await runWithTelegramSpooledReplayUpdate(update, async () => {
        await params.bot.handleUpdate(update);
      });
    } catch (err) {
      params.stopClaimRefresh();
      await this.#releaseFailedSpooledUpdate({
        err,
        update: params.update,
      });
      return false;
    }
    if (replay.deferredWork) {
      this.#registerDeferredSpooledUpdate({
        deferredWork: replay.deferredWork,
        laneKey: this.#spooledUpdateLaneKey(params.update),
        onTurnAdopted: params.onTurnAdopted,
        stopClaimRefresh: params.stopClaimRefresh,
        update: params.update,
      });
      return true;
    }
    try {
      await completeTelegramSpooledUpdateWithRetry({
        update: params.update,
        abortSignal: this.#abortSignal,
        onRetry: ({ attempt, delayMs, error }) => {
          this.#log(
            `[telegram][diag] spooled update ${params.update.updateId} completion retry ${attempt} scheduled in ${formatDurationPrecise(delayMs)}: ${formatErrorMessage(error)}`,
          );
        },
      });
      return true;
    } catch (err) {
      this.#log(
        `[telegram][diag] spooled update ${params.update.updateId} completed but could not tombstone its claimed spool row: ${formatErrorMessage(err)}`,
      );
      return false;
    }
  }

  #registerDeferredSpooledUpdate(params: {
    deferredWork: TelegramSpooledReplayDeferredParticipant;
    laneKey: string;
    onTurnAdopted: () => void;
    stopClaimRefresh: () => void;
    update: ClaimedTelegramSpooledUpdate;
  }): void {
    const claimKey = buildDeferredSpooledUpdateClaimKey(params.update);
    const previous = deferredSpooledUpdateClaimsByKey.get(claimKey);
    if (previous) {
      if (previous.timer) {
        clearTimeout(previous.timer);
      }
      previous.stopClaimRefresh();
      deferredSpooledUpdateClaimsByKey.delete(claimKey);
    }
    let settled = false;
    const releaseState = (): void => {
      state.stopClaimRefresh();
      if (deferredSpooledUpdateClaimsByKey.get(claimKey) === state) {
        deferredSpooledUpdateClaimsByKey.delete(claimKey);
      }
      this.#deferredSpooledUpdateClaimKeys.delete(claimKey);
    };
    const finish = async (result: TelegramMessageProcessingResult): Promise<void> => {
      if (settled) {
        return;
      }
      settled = true;
      if (state.timer) {
        clearTimeout(state.timer);
      }
      if (result.kind === "completed") {
        // Claim refresh must continue through tombstone retry, but durable
        // adoption transfers cancellation ownership away from ingress.
        params.onTurnAdopted();
      }
      if (result.kind === "failed-retryable") {
        releaseState();
        if (state.timedOutMessage) {
          await this.#failTimedOutDeferredSpooledUpdate(state);
          return;
        }
        await this.#releaseFailedSpooledUpdate({
          err: result.error,
          update: params.update,
        });
        return;
      }
      try {
        await completeTelegramSpooledUpdateWithRetry({
          update: params.update,
          abortSignal: this.#abortSignal,
          onRetry: ({ attempt, delayMs, error }) => {
            this.#log(
              `[telegram][diag] spooled update ${params.update.updateId} buffered completion retry ${attempt} scheduled in ${formatDurationPrecise(delayMs)}: ${formatErrorMessage(error)}`,
            );
          },
        });
      } catch (err) {
        this.#log(
          `[telegram][diag] spooled update ${params.update.updateId} completed after buffered processing but could not tombstone its claimed spool row: ${formatErrorMessage(err)}`,
        );
      } finally {
        releaseState();
      }
    };
    const state: DeferredSpooledUpdateClaimState = {
      claimKey,
      laneKey: params.laneKey,
      task: params.deferredWork.task.then(finish, async (err: unknown) => {
        await finish({ kind: "failed-retryable", error: err });
      }),
      update: params.update,
      updateId: params.update.updateId,
      stopClaimRefresh: params.stopClaimRefresh,
    };
    state.timer = setTimeout(() => {
      const age = formatDurationPrecise(this.#spooledUpdateHandlerTimeoutMs);
      // Pre-adoption only: once the deferred participant settles at adoption,
      // this timer is cleared. A fire means ingress never adopted the turn.
      state.timedOutMessage = `Telegram isolated polling spool pre-adoption timed out behind update ${params.update.updateId} on lane ${params.laneKey} after ${age}; marking the update failed (handler-timeout) and keeping the claim out of retry.`;
      params.deferredWork.settle({
        kind: "failed-retryable",
        error: new Error(state.timedOutMessage),
      });
    }, this.#spooledUpdateHandlerTimeoutMs);
    state.timer.unref?.();
    deferredSpooledUpdateClaimsByKey.set(claimKey, state);
    this.#deferredSpooledUpdateClaimKeys.add(claimKey);
  }

  #isDeferredSpooledUpdateClaim(update: ClaimedTelegramSpooledUpdate): boolean {
    return deferredSpooledUpdateClaimsByKey.has(buildDeferredSpooledUpdateClaimKey(update));
  }

  async #failTimedOutDeferredSpooledUpdate(state: DeferredSpooledUpdateClaimState): Promise<void> {
    const message =
      state.timedOutMessage ??
      `Telegram isolated polling spool pre-adoption timed out behind update ${state.updateId} on lane ${state.laneKey}; marking the update failed.`;
    try {
      const failed = await failTelegramSpooledUpdateClaim({
        update: state.update,
        reason: "handler-timeout",
        message,
      });
      if (!failed) {
        this.#log(
          `[telegram][diag] timed out pre-adoption spooled update ${state.updateId} no longer had a processing marker to fail.`,
        );
        this.#status.notePollingError(message);
        return;
      }
    } catch (err) {
      this.#log(
        `[telegram][diag] timed out pre-adoption spooled update ${state.updateId} could not be marked failed: ${formatErrorMessage(err)}`,
      );
      this.#status.notePollingError(message);
      return;
    }
    // Pre-adoption only: if a reply fence opened before adoption, release it.
    const scopedReplyFenceLaneKey = buildTelegramReplyFenceLaneKey({
      accountId: this.#accountId,
      sequentialKey: state.laneKey,
    });
    const abortedReplyWork = supersedeTelegramReplyFenceLane(scopedReplyFenceLaneKey);
    if (!abortedReplyWork) {
      this.#log(
        `[telegram][diag] timed out pre-adoption spooled update ${state.updateId} had no active reply fence on lane ${state.laneKey}.`,
      );
    }
    this.#log(`[telegram] ${message}`);
    this.#status.notePollingError(message);
  }

  async #releaseFailedSpooledUpdate(params: {
    err: unknown;
    update: ClaimedTelegramSpooledUpdate;
  }): Promise<void> {
    const laneKey = this.#spooledUpdateLaneKey(params.update);
    const nonRetryable = resolveNonRetryableSpooledUpdateFailure(params.err);
    if (nonRetryable) {
      try {
        const failed = await failTelegramSpooledUpdateClaim({
          update: params.update,
          reason: nonRetryable.reason,
          message: nonRetryable.message,
        });
        if (!failed) {
          this.#log(
            `[telegram][diag] spooled update ${params.update.updateId} failed with non-retryable ${nonRetryable.reason}, but no processing marker remained to dead-letter.`,
          );
          return;
        }
        this.#log(
          `[telegram][diag] spooled update ${params.update.updateId} failed with non-retryable ${nonRetryable.reason}; dead-lettered: ${nonRetryable.message}`,
        );
        return;
      } catch (failErr) {
        this.#log(
          `[telegram][diag] spooled update ${params.update.updateId} failed with non-retryable ${nonRetryable.reason}, but could not be dead-lettered: ${formatErrorMessage(failErr)}`,
        );
      }
    }
    const attempt = resolveSpooledUpdateAttemptNumber(params.update);
    if (shouldDeadLetterRetryableSpooledUpdate(params.update, attempt)) {
      const message = formatErrorMessage(params.err);
      try {
        const failed = await failTelegramSpooledUpdateClaim({
          update: params.update,
          reason: "retry-limit-exceeded",
          message,
        });
        if (!failed) {
          this.#log(
            `[telegram][diag] spooled update ${params.update.updateId} on lane ${laneKey} reached retry limit, but no processing marker remained to dead-letter.`,
          );
          return;
        }
        // Retryable poison updates must eventually become tombstones, but not
        // during ordinary transient provider or state-store outages.
        this.#log(
          `[telegram][warn] spooled update ${params.update.updateId} on lane ${laneKey} reached retry limit after ${attempt} attempts; dead-lettered: ${message}`,
        );
        return;
      } catch (failErr) {
        this.#log(
          `[telegram][diag] spooled update ${params.update.updateId} on lane ${laneKey} reached retry limit, but could not be dead-lettered: ${formatErrorMessage(failErr)}`,
        );
      }
    }
    try {
      await releaseTelegramSpooledUpdateClaim(params.update, {
        lastError: formatErrorMessage(params.err),
      });
    } catch (releaseErr) {
      this.#log(
        `[telegram][diag] spooled update ${params.update.updateId} failed and could not be requeued: ${formatErrorMessage(releaseErr)}`,
      );
      return;
    }
    this.#log(
      `[telegram][diag] spooled update ${params.update.updateId} failed; keeping for retry attempt ${attempt + 1}/${TELEGRAM_SPOOLED_RETRY_MAX_ATTEMPTS}: ${formatErrorMessage(params.err)}`,
    );
  }

  async waitForSpooledUpdateHandlers(): Promise<void> {
    await Promise.allSettled([
      ...[...this.#spooledUpdateHandlerKeys]
        .map((handlerKey) => activeSpooledUpdateHandlersByLane.get(handlerKey)?.task)
        .filter((task): task is Promise<boolean> => Boolean(task)),
      ...[...this.#deferredSpooledUpdateClaimKeys]
        .map((claimKey) => deferredSpooledUpdateClaimsByKey.get(claimKey)?.task)
        .filter((task): task is Promise<void> => Boolean(task)),
    ]);
  }

  #spooledUpdateLaneKey(update: TelegramSpooledUpdate): string {
    return this.rawSpooledUpdateLaneKey(update.update);
  }

  rawSpooledUpdateLaneKey(update: unknown): string {
    return getTelegramSequentialKey({
      // SAFETY: the spooled update's raw payload is stored untyped; this narrows it back to the Bot API update shape getTelegramSequentialKey expects.
      update: update as Parameters<typeof getTelegramSequentialKey>[0]["update"],
      ...(this.#botInfo ? { me: this.#botInfo } : {}),
    });
  }

  activeSpooledUpdateHandlerKeysForSpool(spoolDir: string): Set<string> {
    const handlerKeys = new Set<string>();
    for (const handlerKey of activeSpooledUpdateHandlersByLane.keys()) {
      if (isSpooledUpdateHandlerKeyForSpool(handlerKey, spoolDir)) {
        handlerKeys.add(handlerKey);
      }
    }
    return handlerKeys;
  }

  #activeSpooledUpdateLaneKeysForSpool(spoolDir: string): Set<string> {
    const laneKeys = new Set<string>();
    for (const handlerKey of this.activeSpooledUpdateHandlerKeysForSpool(spoolDir)) {
      const handler = activeSpooledUpdateHandlersByLane.get(handlerKey);
      if (handler) {
        laneKeys.add(handler.laneKey);
      }
    }
    return laneKeys;
  }

  async drainSpooledUpdates(params: {
    bot: TelegramBot;
    isDrainHealthy: () => boolean;
    spoolDir: string;
  }): Promise<SpooledUpdateDrainResult> {
    const activeLaneKeys = this.#activeSpooledUpdateLaneKeysForSpool(params.spoolDir);
    await recoverStaleTelegramSpooledUpdateClaims({
      spoolDir: params.spoolDir,
      staleMs: 0,
      shouldRecover: (claim) =>
        !this.#isDeferredSpooledUpdateClaim(claim) &&
        !activeLaneKeys.has(this.#spooledUpdateLaneKey(claim)) &&
        !isTelegramSpooledUpdateClaimOwnedByOtherLiveProcess(claim, {
          maxAgeMs: TELEGRAM_SPOOLED_UPDATE_CLAIM_LEASE_MS,
        }),
      shouldRecoverCorrupt: (claim) =>
        !(claim.laneKey && activeLaneKeys.has(claim.laneKey)) &&
        !isTelegramSpooledCorruptClaimOwnedByOtherLiveProcess(claim, {
          maxAgeMs: TELEGRAM_SPOOLED_UPDATE_CLAIM_LEASE_MS,
        }),
    });
    const claimedLaneKeys = new Set(
      (
        await listTelegramSpooledUpdateClaims({
          spoolDir: params.spoolDir,
        })
      )
        .filter((claim) => !this.#isDeferredSpooledUpdateClaim(claim))
        .map((claim) => this.#spooledUpdateLaneKey(claim)),
    );
    const updates = await listTelegramSpooledUpdates({
      spoolDir: params.spoolDir,
      limit: TELEGRAM_SPOOLED_DRAIN_SCAN_LIMIT,
    });
    const candidateUpdateIds = updates.map((update) => update.updateId);
    const blockedByLane = new Set<string>();
    const retryDelayedLaneKeys = new Set<string>();
    for (const update of updates) {
      const laneKey = this.#spooledUpdateLaneKey(update);
      const handlerKey = buildSpooledUpdateHandlerKey({ spoolDir: params.spoolDir, laneKey });
      if (activeSpooledUpdateHandlersByLane.has(handlerKey)) {
        blockedByLane.add(handlerKey);
      }
      // Release increments attempts and stamps lastAttemptAt. The drain blocks
      // that lane until the retry window expires so poison rows cannot hot-loop.
      if (resolveSpooledUpdateRetryDelayMs(update) > 0) {
        retryDelayedLaneKeys.add(laneKey);
      }
    }
    const blockedLaneKeys = new Set([
      ...activeLaneKeys,
      ...claimedLaneKeys,
      ...retryDelayedLaneKeys,
    ]);
    let started = 0;
    while (started < TELEGRAM_SPOOLED_DRAIN_START_LIMIT) {
      if (this.#abortSignal?.aborted) {
        break;
      }
      const claimedUpdate = await this.#claimNextSpooledUpdate({
        blockedLaneKeys,
        candidateUpdateIds,
        spoolDir: params.spoolDir,
      });
      if (!claimedUpdate) {
        break;
      }
      const laneKey = this.#spooledUpdateLaneKey(claimedUpdate);
      const handlerKey = buildSpooledUpdateHandlerKey({ spoolDir: params.spoolDir, laneKey });
      if (activeSpooledUpdateHandlersByLane.has(handlerKey)) {
        blockedByLane.add(handlerKey);
        await releaseTelegramSpooledUpdateClaim(claimedUpdate, {
          lastError: "active Telegram spool handler already owns this lane",
        });
        blockedLaneKeys.add(laneKey);
        continue;
      }
      let abortReplyWorkOnClaimRefreshFailure = true;
      const stopClaimRefresh = this.#startSpooledUpdateClaimRefresh(
        claimedUpdate,
        params.isDrainHealthy,
        () => {
          if (!abortReplyWorkOnClaimRefreshFailure) {
            return;
          }
          const scopedReplyFenceLaneKey = buildTelegramReplyFenceLaneKey({
            accountId: this.#accountId,
            sequentialKey: laneKey,
          });
          const abortedReplyWork = supersedeTelegramReplyFenceLane(scopedReplyFenceLaneKey);
          if (!abortedReplyWork) {
            this.#log(
              `[telegram][diag] spooled update ${claimedUpdate.updateId} drain heartbeat expired without an active reply fence on lane ${laneKey}; stopping claim refresh.`,
            );
          }
        },
      );
      const handler = this.#handleClaimedSpooledUpdate({
        bot: params.bot,
        onTurnAdopted: () => {
          abortReplyWorkOnClaimRefreshFailure = false;
        },
        stopClaimRefresh,
        update: claimedUpdate,
      });
      const state: SpooledUpdateHandlerState = {
        handlerKey,
        laneKey,
        task: handler,
        update: claimedUpdate,
        updateId: claimedUpdate.updateId,
        startedAt: Date.now(),
        stopClaimRefresh,
      };
      activeSpooledUpdateHandlersByLane.set(handlerKey, state);
      this.#spooledUpdateHandlerKeys.add(handlerKey);
      blockedLaneKeys.add(laneKey);
      void handler.finally(() => {
        if (
          !deferredSpooledUpdateClaimsByKey.has(buildDeferredSpooledUpdateClaimKey(claimedUpdate))
        ) {
          state.stopClaimRefresh();
        }
        if (activeSpooledUpdateHandlersByLane.get(handlerKey) === state) {
          activeSpooledUpdateHandlersByLane.delete(handlerKey);
        }
        this.#spooledUpdateHandlerKeys.delete(handlerKey);
      });
      started += 1;
    }
    return { blockedByLane, started };
  }

  #detectTimedOutSpooledHandler(
    blockedHandlerKeys: Set<string>,
  ): { handler: SpooledUpdateHandlerState; ageMs: number } | null {
    const now = Date.now();
    let timedOut: { handler: SpooledUpdateHandlerState; ageMs: number } | null = null;
    for (const handlerKey of blockedHandlerKeys) {
      const handler = activeSpooledUpdateHandlersByLane.get(handlerKey);
      if (!handler || handler.timedOutAt !== undefined) {
        continue;
      }
      const ageMs = now - handler.startedAt;
      if (ageMs < this.#spooledUpdateHandlerTimeoutMs) {
        continue;
      }
      if (!timedOut || ageMs > timedOut.ageMs) {
        timedOut = { handler, ageMs };
      }
    }
    return timedOut;
  }

  async recoverTimedOutSpooledHandler(
    blockedHandlerKeys: Set<string>,
  ): Promise<{ handlerKey: string; restart: boolean } | null> {
    const timedOutHandler = this.#detectTimedOutSpooledHandler(blockedHandlerKeys);
    if (!timedOutHandler) {
      return null;
    }
    const handler = timedOutHandler.handler;
    const activeHandler = activeSpooledUpdateHandlersByLane.get(handler.handlerKey);
    if (!activeHandler || activeHandler !== handler) {
      return null;
    }
    const age = formatDurationPrecise(timedOutHandler.ageMs);
    activeHandler.timedOutAt = Date.now();
    activeHandler.stopClaimRefresh();
    // Pre-adoption stall: the active handler should return once deferred work
    // is registered. A timeout here means ingress never reached adoption.
    const message = `Telegram isolated polling spool handler timed out behind update ${handler.updateId} on lane ${handler.laneKey} after ${age}; marking the update failed (handler-timeout / pre-adoption) and restarting isolated ingress so later updates can drain.`;
    activeHandler.timeoutMessage = message;
    try {
      const failed = await failTelegramSpooledUpdateClaim({
        update: handler.update,
        reason: "handler-timeout",
        message,
      });
      if (!failed) {
        this.#log(
          `[telegram][diag] timed out spooled update ${handler.updateId} no longer had a processing marker to fail.`,
        );
        this.#status.notePollingError(message);
        return { handlerKey: handler.handlerKey, restart: false };
      }
    } catch (err) {
      this.#log(
        `[telegram][diag] timed out spooled update ${handler.updateId} could not be marked failed: ${formatErrorMessage(err)}`,
      );
      this.#status.notePollingError(message);
      return { handlerKey: handler.handlerKey, restart: false };
    }
    // Best-effort: supersede any reply fence already opened during pre-adoption
    // setup so a wedged handleUpdate can return. After adoption the spool no
    // longer owns the turn, so this path should not see a settled agent run.
    const scopedReplyFenceLaneKey = buildTelegramReplyFenceLaneKey({
      accountId: this.#accountId,
      sequentialKey: handler.laneKey,
    });
    const abortedReplyWork = supersedeTelegramReplyFenceLane(scopedReplyFenceLaneKey);
    if (!abortedReplyWork) {
      this.#log(
        `[telegram][diag] timed out spooled update ${handler.updateId} had no active reply fence on lane ${handler.laneKey}; keeping the lane guarded until the handler stops.`,
      );
    }
    const handlerStopped = await waitForSpooledHandlerTaskSettlement({
      task: handler.task,
      timeoutMs: this.#spooledUpdateHandlerAbortGraceMs,
      abortSignal: this.#abortSignal,
    });
    if (
      !handlerStopped &&
      activeSpooledUpdateHandlersByLane.get(handler.handlerKey) === activeHandler
    ) {
      this.#log(
        `[telegram][diag] timed out spooled update ${handler.updateId} did not stop within ${formatDurationPrecise(this.#spooledUpdateHandlerAbortGraceMs)} after reply abort; keeping lane ${handler.laneKey} guarded.`,
      );
      this.#status.notePollingError(message);
      return { handlerKey: handler.handlerKey, restart: false };
    }
    if (activeSpooledUpdateHandlersByLane.get(handler.handlerKey) === activeHandler) {
      activeSpooledUpdateHandlersByLane.delete(handler.handlerKey);
    }
    this.#spooledUpdateHandlerKeys.delete(handler.handlerKey);
    this.#log(`[telegram] ${message}`);
    this.#status.notePollingError(message);
    return { handlerKey: handler.handlerKey, restart: true };
  }

  noteSpooledBacklogStalls(blockedHandlerKeys: Set<string>): Set<string> {
    const stalled = new Set<string>();
    const now = Date.now();
    for (const handlerKey of blockedHandlerKeys) {
      const handler = activeSpooledUpdateHandlersByLane.get(handlerKey);
      if (!handler || handler.timedOutAt !== undefined) {
        continue;
      }
      const ageMs = now - handler.startedAt;
      if (ageMs < ISOLATED_INGRESS_BACKLOG_STALL_MS) {
        continue;
      }
      stalled.add(handlerKey);
      if (!handler.backlogStatusMessage) {
        handler.backlogStatusMessage = `Telegram isolated polling spool backlog stalled behind update ${handler.updateId} on lane ${handler.laneKey} for ${formatDurationPrecise(ageMs)}; marking polling unhealthy until the backlog drains.`;
        this.#status.notePollingError(handler.backlogStatusMessage);
      }
    }
    return stalled;
  }
}
