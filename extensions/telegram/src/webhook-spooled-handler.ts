// Telegram plugin module implements webhook-mode spooled-update handling: durable
// claim/lease refresh, pre-adoption handler-timeout dead-lettering, and completion.
import { formatDurationPrecise } from "openclaw/plugin-sdk/runtime-env";
import { formatErrorMessage } from "openclaw/plugin-sdk/ssrf-runtime";
import {
  runWithTelegramSpooledReplayUpdate,
  type TelegramMessageProcessingResult,
  type TelegramSpooledReplayDeferredParticipant,
} from "./bot-processing-outcome.js";
import { createTelegramBot } from "./bot.js";
import { getTelegramSequentialKey } from "./sequential-key.js";
import {
  resolveNonRetryableSpooledUpdateFailure,
  resolveSpooledUpdateAttemptNumber,
  shouldDeadLetterRetryableSpooledUpdate,
  TELEGRAM_SPOOLED_RETRY_MAX_ATTEMPTS,
} from "./spooled-update-retry-policy.js";
import {
  completeTelegramSpooledUpdateWithRetry,
  failTelegramSpooledUpdateClaim,
  refreshTelegramSpooledUpdateClaim,
  releaseTelegramSpooledUpdateClaim,
  type ClaimedTelegramSpooledUpdate,
} from "./telegram-ingress-spool.js";
import {
  buildTelegramReplyFenceLaneKey,
  supersedeTelegramReplyFenceLane,
} from "./telegram-reply-fence.js";

const TELEGRAM_WEBHOOK_SPOOLED_CLAIM_REFRESH_INTERVAL_MS = 5 * 60 * 1000;
const TELEGRAM_WEBHOOK_SPOOLED_HANDLER_TIMEOUT_MS = 25 * 60_000;
const TELEGRAM_WEBHOOK_SPOOLED_HANDLER_ABORT_GRACE_MS = 5_000;

export type ActiveWebhookSpooledHandler = {
  laneKey: string;
};

export const activeWebhookSpooledHandlersByLane = new Map<string, ActiveWebhookSpooledHandler>();

export function buildWebhookSpooledHandlerKey(params: {
  laneKey: string;
  spoolDir: string;
}): string {
  return `${params.spoolDir}\0${params.laneKey}`;
}

export function resolveActiveWebhookSpooledLaneKeys(spoolDir: string): Set<string> {
  const laneKeys = new Set<string>();
  const prefix = `${spoolDir}\0`;
  for (const [handlerKey, handler] of activeWebhookSpooledHandlersByLane) {
    if (handlerKey.startsWith(prefix)) {
      laneKeys.add(handler.laneKey);
    }
  }
  return laneKeys;
}

export function resolveWebhookSpooledUpdateLaneKey(update: unknown): string {
  return getTelegramSequentialKey({
    // SAFETY: the spooled webhook update's raw payload is stored untyped; this narrows it back to the Bot API update shape getTelegramSequentialKey expects.
    update: update as Parameters<typeof getTelegramSequentialKey>[0]["update"],
  });
}

async function releaseFailedWebhookSpooledUpdate(params: {
  err: unknown;
  log: (line: string) => void;
  update: ClaimedTelegramSpooledUpdate;
}): Promise<void> {
  const laneKey = resolveWebhookSpooledUpdateLaneKey(params.update.update);
  const nonRetryable = resolveNonRetryableSpooledUpdateFailure(params.err);
  if (nonRetryable) {
    const failed = await failTelegramSpooledUpdateClaim({
      update: params.update,
      reason: nonRetryable.reason,
      message: nonRetryable.message,
    });
    if (failed) {
      params.log(
        `[telegram][diag] webhook spooled update ${params.update.updateId} failed with non-retryable ${nonRetryable.reason}; dead-lettered: ${nonRetryable.message}`,
      );
    }
    return;
  }

  const attempt = resolveSpooledUpdateAttemptNumber(params.update);
  if (shouldDeadLetterRetryableSpooledUpdate(params.update, attempt)) {
    const message = formatErrorMessage(params.err);
    const failed = await failTelegramSpooledUpdateClaim({
      update: params.update,
      reason: "retry-limit-exceeded",
      message,
    });
    if (failed) {
      // Retryable poison updates must eventually become tombstones, but not
      // during ordinary transient provider or state-store outages.
      params.log(
        `[telegram][warn] webhook spooled update ${params.update.updateId} on lane ${laneKey} reached retry limit after ${attempt} attempts; dead-lettered: ${message}`,
      );
    }
    return;
  }

  await releaseTelegramSpooledUpdateClaim(params.update, {
    lastError: formatErrorMessage(params.err),
  });
  params.log(
    `[telegram][diag] webhook spooled update ${params.update.updateId} failed; keeping for retry attempt ${attempt + 1}/${TELEGRAM_SPOOLED_RETRY_MAX_ATTEMPTS}: ${formatErrorMessage(params.err)}`,
  );
}

export function startWebhookSpooledUpdateClaimRefresh(params: {
  log: (line: string) => void;
  update: ClaimedTelegramSpooledUpdate;
}): () => void {
  let stopped = false;
  let refreshing = false;
  const refresh = async (): Promise<void> => {
    if (stopped || refreshing) {
      return;
    }
    refreshing = true;
    try {
      const refreshed = await refreshTelegramSpooledUpdateClaim(params.update);
      if (!refreshed && !stopped) {
        params.log(
          `[telegram][diag] webhook spooled update ${params.update.updateId} claim refresh lost ownership`,
        );
      }
    } catch (err) {
      params.log(
        `[telegram][diag] webhook spooled update ${params.update.updateId} claim refresh failed: ${formatErrorMessage(err)}`,
      );
    } finally {
      refreshing = false;
    }
  };
  const timer = setInterval(() => {
    void refresh();
  }, TELEGRAM_WEBHOOK_SPOOLED_CLAIM_REFRESH_INTERVAL_MS);
  timer.unref?.();
  return () => {
    if (stopped) {
      return;
    }
    stopped = true;
    clearInterval(timer);
  };
}

type WebhookSpooledDeferredWorkResult = TelegramMessageProcessingResult & {
  timedOut?: boolean;
};

class WebhookSpooledHandlerTimeoutError extends Error {
  constructor(
    message: string,
    readonly replayTask: Promise<{ deferredWork?: TelegramSpooledReplayDeferredParticipant }>,
  ) {
    super(message);
    this.name = "WebhookSpooledHandlerTimeoutError";
  }
}

function formatWebhookSpooledHandlerTimeoutMessage(params: {
  laneKey: string;
  updateId: number;
}): string {
  const age = formatDurationPrecise(TELEGRAM_WEBHOOK_SPOOLED_HANDLER_TIMEOUT_MS);
  return `Telegram webhook spool processing timed out behind update ${params.updateId} on lane ${params.laneKey} after ${age}; marking the update failed.`;
}

async function failTimedOutWebhookSpooledUpdate(params: {
  log: (line: string) => void;
  message: string;
  update: ClaimedTelegramSpooledUpdate;
}): Promise<void> {
  const failed = await failTelegramSpooledUpdateClaim({
    update: params.update,
    reason: "handler-timeout",
    message: params.message,
  });
  if (!failed) {
    params.log(
      `[telegram][diag] timed out webhook spooled update ${params.update.updateId} no longer had a processing marker to fail.`,
    );
  }
}

async function waitForTimedOutWebhookReplayGrace(params: {
  log: (line: string) => void;
  replayTask: Promise<{ deferredWork?: TelegramSpooledReplayDeferredParticipant }>;
  updateId: number;
}): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      params.replayTask.then(
        () => true,
        (replayErr: unknown) => {
          params.log(
            `[telegram][diag] timed out webhook spooled update ${params.updateId} replay later failed: ${formatErrorMessage(replayErr)}`,
          );
          return true;
        },
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), TELEGRAM_WEBHOOK_SPOOLED_HANDLER_ABORT_GRACE_MS);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

type WebhookSpooledUpdateHandlerResult = {
  retainLaneGuardTask?: Promise<unknown>;
};

async function runWebhookSpooledReplayWithTimeout(params: {
  bot: ReturnType<typeof createTelegramBot>;
  laneKey: string;
  rawUpdate: object;
  update: Parameters<ReturnType<typeof createTelegramBot>["handleUpdate"]>[0];
  updateId: number;
}): Promise<{ deferredWork?: TelegramSpooledReplayDeferredParticipant }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const replayTask = runWithTelegramSpooledReplayUpdate(params.rawUpdate, async () => {
    await params.bot.handleUpdate(params.update);
  });
  replayTask.catch(() => undefined);
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(
        new WebhookSpooledHandlerTimeoutError(
          formatWebhookSpooledHandlerTimeoutMessage({
            laneKey: params.laneKey,
            updateId: params.updateId,
          }),
          replayTask,
        ),
      );
    }, TELEGRAM_WEBHOOK_SPOOLED_HANDLER_TIMEOUT_MS);
    timer.unref?.();
  });
  try {
    return await Promise.race([replayTask, timeout]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

async function waitForWebhookSpooledDeferredWork(params: {
  deferredWork: TelegramSpooledReplayDeferredParticipant;
  laneKey: string;
  log: (line: string) => void;
  update: ClaimedTelegramSpooledUpdate;
}): Promise<WebhookSpooledDeferredWorkResult> {
  let timeoutError: Error | undefined;
  const timer = setTimeout(() => {
    const age = formatDurationPrecise(TELEGRAM_WEBHOOK_SPOOLED_HANDLER_TIMEOUT_MS);
    const message = `Telegram webhook spool buffered processing timed out behind update ${params.update.updateId} on lane ${params.laneKey} after ${age}; marking the update failed.`;
    params.log(`[telegram] ${message}`);
    timeoutError = new Error(message);
    params.deferredWork.settle({
      kind: "failed-retryable",
      error: timeoutError,
    });
  }, TELEGRAM_WEBHOOK_SPOOLED_HANDLER_TIMEOUT_MS);
  timer.unref?.();
  try {
    const result = await params.deferredWork.task.catch(
      (err: unknown): TelegramMessageProcessingResult => ({
        kind: "failed-retryable",
        error: err,
      }),
    );
    // A durable-adoption hold can discard the timeout and settle completed.
    // Only the exact timeout result owns the handler-timeout failure path.
    return timeoutError !== undefined &&
      result.kind === "failed-retryable" &&
      result.error === timeoutError
      ? { ...result, timedOut: true }
      : result;
  } finally {
    clearTimeout(timer);
  }
}

export async function handleWebhookSpooledUpdate(params: {
  accountId: string;
  abortSignal?: AbortSignal;
  bot: ReturnType<typeof createTelegramBot>;
  log: (line: string) => void;
  update: ClaimedTelegramSpooledUpdate;
}): Promise<WebhookSpooledUpdateHandlerResult> {
  let replay: { deferredWork?: TelegramSpooledReplayDeferredParticipant };
  try {
    const rawUpdate = params.update.update;
    if (!rawUpdate || typeof rawUpdate !== "object") {
      throw new Error("Telegram spooled webhook update payload was invalid.");
    }
    const laneKey = resolveWebhookSpooledUpdateLaneKey(rawUpdate);
    // SAFETY: the spool stores the raw Bot API update payload untyped; this narrows it back to grammY's handleUpdate parameter shape before replay.
    const update = rawUpdate as Parameters<typeof params.bot.handleUpdate>[0];
    replay = await runWebhookSpooledReplayWithTimeout({
      bot: params.bot,
      laneKey,
      rawUpdate,
      update,
      updateId: params.update.updateId,
    });
  } catch (err) {
    if (err instanceof WebhookSpooledHandlerTimeoutError) {
      params.log(`[telegram] ${err.message}`);
      const scopedReplyFenceLaneKey = buildTelegramReplyFenceLaneKey({
        accountId: params.accountId,
        sequentialKey: resolveWebhookSpooledUpdateLaneKey(params.update.update),
      });
      const abortedReplyWork = supersedeTelegramReplyFenceLane(scopedReplyFenceLaneKey);
      if (!abortedReplyWork) {
        params.log(
          `[telegram][diag] timed out webhook spooled update ${params.update.updateId} had no active reply fence on lane ${scopedReplyFenceLaneKey}.`,
        );
      }
      await failTimedOutWebhookSpooledUpdate({
        log: params.log,
        message: err.message,
        update: params.update,
      });
      const replaySettled = await waitForTimedOutWebhookReplayGrace({
        log: params.log,
        replayTask: err.replayTask,
        updateId: params.update.updateId,
      });
      if (replaySettled) {
        return {};
      }
      return {
        retainLaneGuardTask: err.replayTask.catch((replayErr: unknown) => {
          params.log(
            `[telegram][diag] timed out webhook spooled update ${params.update.updateId} replay later failed: ${formatErrorMessage(replayErr)}`,
          );
        }),
      };
    }
    await releaseFailedWebhookSpooledUpdate({
      err,
      log: params.log,
      update: params.update,
    });
    return {};
  }
  if (replay.deferredWork) {
    const result = await waitForWebhookSpooledDeferredWork({
      deferredWork: replay.deferredWork,
      laneKey: resolveWebhookSpooledUpdateLaneKey(params.update.update),
      log: params.log,
      update: params.update,
    });
    if (result.kind === "failed-retryable") {
      if (result.timedOut) {
        await failTimedOutWebhookSpooledUpdate({
          log: params.log,
          message: formatErrorMessage(result.error),
          update: params.update,
        });
        return {};
      }
      await releaseFailedWebhookSpooledUpdate({
        err: result.error,
        log: params.log,
        update: params.update,
      });
      return {};
    }
  }
  await completeTelegramSpooledUpdateWithRetry({
    update: params.update,
    abortSignal: params.abortSignal,
    onRetry: ({ attempt, delayMs, error }) => {
      params.log(
        `[telegram][diag] webhook spooled update ${params.update.updateId} completion retry ${attempt} scheduled in ${formatDurationPrecise(delayMs)}: ${formatErrorMessage(error)}`,
      );
    },
  });
  return {};
}
