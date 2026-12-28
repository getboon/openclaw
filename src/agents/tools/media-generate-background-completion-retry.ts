/**
 * Retry/backoff loop for delivering a detached media generation completion.
 *
 * A cron-owned continuation can report "pending" while the original run still
 * owns it; this backs off until delivery, unavailability, or the deadline.
 */
export type MediaGenerationCompletionWakeOutcome =
  | { status: "delivered" }
  | { status: "pending" }
  | { status: "permanent_failure" };

const MEDIA_GENERATION_COMPLETION_HANDOFF_RETRY_DELAYS_MS = [250, 500, 1_000, 2_000] as const;
const MEDIA_GENERATION_COMPLETION_HANDOFF_TIMEOUT_MS = 120_000;

function waitForMediaGenerationCompletionHandoffRetry(delayMs: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, delayMs);
    timer.unref?.();
  });
}

export async function wakeMediaGenerationTaskCompletionWithRetry(params: {
  wake: () => Promise<MediaGenerationCompletionWakeOutcome>;
  beforeRetry?: () => void;
}): Promise<MediaGenerationCompletionWakeOutcome> {
  const deadline = Date.now() + MEDIA_GENERATION_COMPLETION_HANDOFF_TIMEOUT_MS;
  let outcome = await params.wake();
  let retryIndex = 0;
  while (outcome.status === "pending") {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new Error("cron continuation did not become ready before the handoff deadline");
    }
    // Pending means the original cron run still owns the continuation. Keep the
    // task live and cap backoff until delivery, unavailability, or the deadline.
    const delayMs =
      MEDIA_GENERATION_COMPLETION_HANDOFF_RETRY_DELAYS_MS[
        Math.min(retryIndex, MEDIA_GENERATION_COMPLETION_HANDOFF_RETRY_DELAYS_MS.length - 1)
      ] ?? 2_000;
    await waitForMediaGenerationCompletionHandoffRetry(Math.min(delayMs, remainingMs));
    params.beforeRetry?.();
    outcome = await params.wake();
    retryIndex += 1;
  }
  return outcome;
}
