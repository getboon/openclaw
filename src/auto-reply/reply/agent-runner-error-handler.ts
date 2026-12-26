import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { sanitizeForLog } from "../../../packages/terminal-core/src/ansi.js";
import {
  classifyOAuthRefreshFailure,
  classifyOAuthRefreshFailureError,
} from "../../agents/auth-profiles/oauth-refresh-failure.js";
import {
  isCompactionFailureError,
  isLikelyContextOverflowError,
  isTransientHttpError,
} from "../../agents/embedded-agent-helpers.js";
import { sanitizeUserFacingText } from "../../agents/embedded-agent-helpers/sanitize-user-facing-text.js";
import { renderUserFacingText } from "../../agents/embedded-agent-helpers/user-facing-text.js";
import { findCliTimeoutError, isFailoverError } from "../../agents/failover-error.js";
import {
  HEARTBEAT_EXTERNAL_RUN_FAILURE_TEXT,
  renderBillingReplyCopy,
  renderControlUiAgentFailureCopy,
  renderFailoverCodeUserCopy,
  renderRateLimitOrOverloadedCopy,
  renderRateLimitReplyCopy,
} from "../../agents/failover/user-copy.js";
import { LiveSessionModelSwitchError } from "../../agents/live-model-switch-error.js";
import { isFallbackSummaryError } from "../../agents/model-fallback-attempt.js";
import { isAgentRunRestartAbortReason } from "../../agents/run-termination.js";
import { messageOriginCodeCopy } from "../../channels/message/message-origin.js";
import { logVerbose } from "../../globals.js";
import { sleepWithAbort } from "../../infra/backoff.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { CommandLaneClearedError, GatewayDrainingError } from "../../process/command-queue.js";
import { defaultRuntime } from "../../runtime.js";
import {
  isCloudflareOrHtmlErrorPage,
  isEdgeWafBlockPage,
} from "../../shared/assistant-error-format.js";
import {
  markReplyPayloadForSourceSuppressionDelivery,
  setReplyPayloadMetadata,
} from "../reply-payload.js";
import { createAgentLifecycleTerminalBackstop } from "./agent-lifecycle-terminal.js";
import { buildContextOverflowRecoveryText } from "./agent-runner-context-recovery.js";
import type { AgentTurnInternalResult, AgentTurnParams } from "./agent-runner-execution.types.js";
import {
  buildAuthProfileFailoverFailureText,
  buildExternalRunFailureReply,
  isNonDirectConversationContext,
  isVerboseFailureDetailEnabled,
  markAgentRunFailureReplyPayload,
  resolveExternalRunFailureTextForConversation,
  resolveReplyFailoverFacts,
} from "./agent-runner-failure-reply.js";
import type { AgentFallbackCycleState } from "./agent-runner-fallback-cycle.js";
import type { AgentTurnTimingTracker } from "./agent-runner-turn-timing.js";
import { resolveGatewayFailureCode } from "./gateway-failure-code.js";
import {
  buildRestartLifecycleReplyText,
  resolveReplyOperationAbortReason,
  resolveReplyOperationTerminationFields,
  resolveRestartLifecycleError,
} from "./reply-operation-abort.js";

const MAX_LIVE_SWITCH_RETRIES = 2;
const TRANSIENT_HTTP_RETRY_DELAY_MS = 2_500;
// Overload recovery stays inside one turn: bounded backoff absorbs short provider incidents,
// while the delayed notice prevents a long silent wait without becoming assistant content.
// This whole-turn bound multiplies the 32..160 per-run budget in
// agents/embedded-agent-runner/run/helpers.ts; keep their product test aligned.
const MAX_OVERLOAD_RETRIES = 10;
const OVERLOAD_RETRY_BASE_DELAY_MS = 2_500;
const OVERLOAD_RETRY_MAX_DELAY_MS = 30_000;
const OVERLOAD_RETRY_NOTICE_AFTER_MS = 30_000;
const OVERLOAD_RETRY_NOTICE_DELIVERY_TIMEOUT_MS = 5_000;
const OVERLOAD_RETRY_NOTICE_TEXT =
  "The AI service is temporarily overloaded. I’m still retrying; this may take a few minutes.";

// Shown only after the unexplained-edge-block retry loop below gives up.
// Deliberately generic: the underlying cause (provider rate-limit vs. a
// CDN/WAF edge block) must not leak once OpenClaw already tried to recover
// from it silently.
const TRANSIENT_BUSY_RETRY_MESSAGE =
  "⚠️ The AI service is briefly busy — retrying automatically… If it persists, please try again in a few minutes.";

// Maximum automatic retries of the full primary->fallback chain when it
// exhausts on a *pure transient* condition (every attempt was rate_limit or
// overloaded, or a timeout whose preserved HTML body is a known edge-block
// signature) -- e.g. an upstream gateway/edge block that 429s every hop
// because they share one upstream host. We retry up to 5 times with long,
// jittered backoff (~67-135s total) before surfacing the transient-busy
// message.
export const MAX_TRANSIENT_BUSY_RETRIES = 5;

// Backoff tuning for transient busy retries. Base 5s, double each attempt,
// capped at 60s/step. Chosen so the FIRST retry already waits past a typical
// edge rate-limit window (rather than hammering it 2s later), and the total
// window (~67-135s with jitter) outlasts a short WAF/edge block.
const TRANSIENT_RETRY_BASE_MS = 5_000;
const TRANSIENT_RETRY_CAP_MS = 60_000;

// Equal-jitter exponential backoff (AWS "equal jitter": half fixed + half
// random). The fixed half guarantees a retry never fires too soon and
// re-trips the limiter; the random half de-synchronizes concurrent sessions
// hitting the same gateway host, avoiding a thundering herd.
// `rng` is injectable so tests are deterministic; defaults to Math.random.
export function resolveTransientRetryBackoffMs(
  attempt: number,
  rng: () => number = Math.random,
): number {
  const clamped = Math.max(0, Math.trunc(attempt));
  const temp = Math.min(TRANSIENT_RETRY_CAP_MS, TRANSIENT_RETRY_BASE_MS * 2 ** clamped);
  const half = Math.floor(temp / 2);
  const jitterFraction = Math.min(0.999_999, Math.max(0, rng()));
  return half + Math.floor(jitterFraction * half);
}

const CODEX_USAGE_LIMIT_MARKERS = [
  "You've reached your Codex subscription usage limit.",
  "Codex usage limit reached.",
];

function hasCodexUsageLimitMarker(
  attempts: readonly { error?: string }[],
  message: string,
): boolean {
  const texts = attempts.length ? attempts.map((attempt) => attempt.error ?? "") : [message];
  return texts.some((text) => CODEX_USAGE_LIMIT_MARKERS.some((marker) => text.includes(marker)));
}

/**
 * Forwards a Codex subscription-usage-limit message verbatim instead of the
 * generic rate-limit copy below: it already tells the user exactly what
 * happened and how to check their usage, which a blind "rate-limited, try
 * again" would hide.
 */
function extractCodexUsageLimitText(text: string): string | undefined {
  let markerIndex: number | undefined;
  for (const marker of CODEX_USAGE_LIMIT_MARKERS) {
    const index = text.indexOf(marker);
    if (index >= 0 && (markerIndex === undefined || index < markerIndex)) {
      markerIndex = index;
    }
  }
  if (markerIndex === undefined) {
    return undefined;
  }
  const extracted = sanitizeUserFacingText(text.slice(markerIndex), { errorContext: true })
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" ")
    .trim();
  if (!extracted) {
    return undefined;
  }
  return extracted.length > 500 ? `${truncateUtf16Safe(extracted, 497)}...` : extracted;
}

function extractCodexUsageLimitReplyText(err: unknown, message: string): string | undefined {
  if (isFallbackSummaryError(err)) {
    for (const attempt of err.attempts) {
      const found = extractCodexUsageLimitText(attempt.error ?? "");
      if (found) {
        return `⚠️ ${found}`;
      }
    }
    return undefined;
  }
  const found = extractCodexUsageLimitText(message);
  return found ? `⚠️ ${found}` : undefined;
}

/**
 * A CDN/WAF edge block (Cloudflare, Render) relayed by the gateway 429s/408s
 * every fallback hop identically because they share one upstream host, so
 * model-level fallback cannot help. Detected from a fallback-chain summary
 * whose every attempt is rate_limit, a timeout attempt whose preserved HTML
 * body matches a known edge-block signature, or an overloaded attempt in a
 * mixed chain (at least one rate_limit/evidenced hop already proves
 * shared-host throttling). A chain where *every* attempt is a plain
 * "overloaded" with no edge-block body is a real provider overload, not an
 * edge block — it belongs to the overload-retry loop below, which owns the
 * delayed status notice this loop does not send. A known cooldown expiry or
 * a Codex usage-limit detail is excluded so its actionable copy surfaces
 * immediately instead of being retried away.
 */
function isUnexplainedTransientEdgeBlock(err: unknown, message: string): boolean {
  if (!isFallbackSummaryError(err) || err.attempts.length === 0) {
    return false;
  }
  const isPureOverloadChain = err.attempts.every((attempt) => attempt.reason === "overloaded");
  const allAttemptsLookTransient = err.attempts.every(
    (attempt) =>
      attempt.reason === "rate_limit" ||
      (attempt.reason === "timeout" &&
        Boolean(attempt.error) &&
        (isCloudflareOrHtmlErrorPage(attempt.error ?? "") ||
          isEdgeWafBlockPage(attempt.error ?? ""))) ||
      (attempt.reason === "overloaded" &&
        (!isPureOverloadChain ||
          (Boolean(attempt.error) &&
            (isCloudflareOrHtmlErrorPage(attempt.error ?? "") ||
              isEdgeWafBlockPage(attempt.error ?? ""))))),
  );
  if (!allAttemptsLookTransient) {
    return false;
  }
  if (typeof err.soonestCooldownExpiry === "number" && err.soonestCooldownExpiry > Date.now()) {
    return false;
  }
  return !hasCodexUsageLimitMarker(err.attempts, message);
}

export type OverloadRetryState = {
  retryCount: number;
  transientBusyRetries: number;
  turnStartedAtMs: number;
  unsafeToReplay: boolean;
  noticeSent: boolean;
  noticeTimer?: ReturnType<typeof setTimeout>;
  noticeDelivery?: Promise<void>;
  noticeAbortController?: AbortController;
  noticeAbortCleanup?: () => void;
  completed: boolean;
};

function stopOverloadRetryNotice(state: OverloadRetryState, reason: Error) {
  if (state.noticeTimer) {
    clearTimeout(state.noticeTimer);
    state.noticeTimer = undefined;
  }
  state.noticeAbortCleanup?.();
  state.noticeAbortCleanup = undefined;
  state.noticeAbortController?.abort(reason);
}

/** Prevents a full-turn replay or stale retry notice after observable work begins. */
export function markOverloadRetryUnsafeToReplay(state: OverloadRetryState): void {
  state.unsafeToReplay = true;
  stopOverloadRetryNotice(state, new Error("overload retry became unsafe to replay"));
}

/** Stops the turn-owned overload notice once no retry can still be running. */
export async function cancelOverloadRetryNotice(state: OverloadRetryState): Promise<void> {
  state.completed = true;
  stopOverloadRetryNotice(state, new Error("overload retry finished"));
  await state.noticeDelivery;
}

type ErrorAction =
  | { kind: "retry"; liveModelSwitchError?: LiveSessionModelSwitchError }
  | Extract<AgentTurnInternalResult, { kind: "final" | "aborted" }>;

export async function handleAgentExecutionError(params: {
  turn: AgentTurnParams;
  error: unknown;
  runtimeConfig: AgentTurnParams["followupRun"]["run"]["config"];
  runId: string;
  state: AgentFallbackCycleState;
  liveModelSwitchRetries: number;
  shouldSurfaceToControlUi: boolean;
  timing: AgentTurnTimingTracker;
  overloadRetryState: OverloadRetryState;
  consumeTransientHttpRetry: () => boolean;
  modelPatch: { fail: (error: unknown) => Promise<void> };
}): Promise<ErrorAction> {
  const turn = params.turn;
  const err = params.error;
  // A failed candidate leaves its backstop pending; settlement takes it before later work.
  // This keeps session-override failures from being mislabeled as model failures.
  const postCompactionModelFailure =
    params.state.postCompactionModelAttempted && params.state.pendingLifecycleTerminal
      ? true
      : undefined;
  const takePendingLifecycleTerminal = () => {
    const terminal =
      params.state.pendingLifecycleTerminal?.backstop ??
      createAgentLifecycleTerminalBackstop({
        runId: params.runId,
        sessionKey: turn.sessionKey,
        startedAt: params.overloadRetryState.turnStartedAtMs,
        getLifecycleGeneration: () => params.state.lifecycleGeneration,
        resolveTerminationFields: (error) =>
          resolveReplyOperationTerminationFields(
            error,
            turn.replyOperation?.abortSignal ?? turn.opts?.abortSignal,
            turn.replyOperation,
          ),
      });
    params.state.pendingLifecycleTerminal = undefined;
    return terminal;
  };
  const resolveReplyOperationAbortAction = (abortError: unknown): ErrorAction | undefined => {
    const reason = isAgentRunRestartAbortReason(abortError)
      ? "restart"
      : resolveReplyOperationAbortReason(turn.replyOperation);
    if (!reason) {
      return undefined;
    }
    // Preserve signal-owned timeout attribution; only normalized restart/supersession need metadata.
    const terminalMetadata = reason === "user" ? undefined : { aborted: true, stopReason: reason };
    takePendingLifecycleTerminal().emit(
      reason === "restart" ? "end" : "error",
      abortError,
      terminalMetadata,
    );
    return { kind: "aborted", reason };
  };
  const waitForRetryBackoff = async (delayMs: number, abortSignal?: AbortSignal) => {
    try {
      await sleepWithAbort(delayMs, abortSignal);
    } catch (error) {
      const abortAction = resolveReplyOperationAbortAction(error);
      if (!abortAction) {
        throw error;
      }
      return abortAction;
    }
    return undefined;
  };
  const replyOperationAbortAction = resolveReplyOperationAbortAction(err);
  if (replyOperationAbortAction) {
    return replyOperationAbortAction;
  }
  if (err instanceof LiveSessionModelSwitchError) {
    if (params.liveModelSwitchRetries <= MAX_LIVE_SWITCH_RETRIES) {
      params.state.pendingLifecycleTerminal = undefined;
      return { kind: "retry", liveModelSwitchError: err };
    }
    const visibleReplyDelivered = await turn.resolveVisibleReplyDelivery?.();
    defaultRuntime.error(
      `Live model switch failed after ${MAX_LIVE_SWITCH_RETRIES} retries ` +
        `(${sanitizeForLog(err.provider)}/${sanitizeForLog(err.model)}). The requested model may be unavailable.`,
    );
    takePendingLifecycleTerminal().emit("error", err);
    const switchErrorText = params.shouldSurfaceToControlUi
      ? renderControlUiAgentFailureCopy(
          "model switch could not be completed. The requested model may be temporarily unavailable.",
        )
      : isVerboseFailureDetailEnabled(turn.resolvedVerboseLevel)
        ? "⚠️ Agent failed before reply: model switch could not be completed. " +
          "The requested model may be temporarily unavailable. Please try again shortly."
        : "⚠️ Model switch could not be completed. The requested model may be temporarily unavailable. Please try again shortly.";
    turn.replyOperation?.fail("run_failed", err);
    await params.modelPatch.fail(err);
    return {
      kind: "final",
      payload: markAgentRunFailureReplyPayload({
        text: resolveExternalRunFailureTextForConversation({
          text: switchErrorText,
          visibleReplyDelivered,
          sessionCtx: turn.sessionCtx,
          isGenericRunnerFailure: !params.shouldSurfaceToControlUi,
          cfg: turn.followupRun.run.config,
        }),
      }),
    };
  }
  const message = formatErrorMessage(err);
  params.timing.logIfSlow({
    runId: params.runId,
    sessionId: turn.followupRun.run.sessionId,
    sessionKey: turn.sessionKey,
    outcome: "error",
    error: message,
  });
  const failoverFacts = resolveReplyFailoverFacts(err, message);
  const fallbackAttempts = isFallbackSummaryError(err) ? err.attempts : undefined;
  const hasFallbackAttempts = Boolean(fallbackAttempts?.length);
  const isPureOverloadSummary =
    hasFallbackAttempts && fallbackAttempts?.every((attempt) => attempt.reason === "overloaded");
  const failoverReason = failoverFacts.reason;
  const isOverloaded = hasFallbackAttempts
    ? isPureOverloadSummary
    : failoverReason === "overloaded";
  const isBilling = hasFallbackAttempts
    ? fallbackAttempts?.some((attempt) => attempt.reason === "billing")
    : failoverReason === "billing";
  const isContextOverflow =
    !isBilling && (failoverReason === "context_overflow" || isLikelyContextOverflowError(message));
  const isCompactionFailure = !isBilling && isCompactionFailureError(message);
  const oauthRefreshFailure =
    classifyOAuthRefreshFailureError(err) ?? classifyOAuthRefreshFailure(message);
  const hasAuthProfileFailoverFailure = buildAuthProfileFailoverFailureText(err) !== null;
  const providerRequestError =
    !isBilling &&
    !oauthRefreshFailure &&
    !hasAuthProfileFailoverFailure &&
    !params.shouldSurfaceToControlUi
      ? failoverFacts.providerRequestError
      : undefined;
  const isTransientHttp =
    isTransientHttpError(message) ||
    (isFailoverError(err) && (err.reason === "timeout" || err.reason === "server_error"));

  const restartLifecycleError = resolveRestartLifecycleError(err);
  if (
    restartLifecycleError instanceof GatewayDrainingError ||
    restartLifecycleError instanceof CommandLaneClearedError
  ) {
    takePendingLifecycleTerminal().emit("error", restartLifecycleError);
    turn.replyOperation?.fail(
      restartLifecycleError instanceof GatewayDrainingError
        ? "gateway_draining"
        : "command_lane_cleared",
      restartLifecycleError,
    );
    return {
      kind: "final",
      payload: markAgentRunFailureReplyPayload({ text: buildRestartLifecycleReplyText() }),
    };
  }
  if (isCompactionFailure) {
    takePendingLifecycleTerminal().emit("error", err);
    defaultRuntime.error(
      `Auto-compaction failed (${message}). Preserving existing session mapping for ${turn.sessionKey ?? turn.followupRun.run.sessionId}.`,
    );
    turn.replyOperation?.fail("run_failed", err);
    return {
      kind: "final",
      payload: markAgentRunFailureReplyPayload({
        text: buildContextOverflowRecoveryText({
          duringCompaction: true,
          preserveSessionMapping: true,
          cfg: params.runtimeConfig,
          agentId: turn.followupRun.run.agentId,
          primaryProvider: turn.followupRun.run.provider,
          primaryModel: turn.followupRun.run.model,
          runtimeProvider: params.state.attemptedRuntimeProvider,
          runtimeModel: params.state.attemptedRuntimeModel,
          activeSessionEntry: turn.getActiveSessionEntry(),
        }),
      }),
    };
  }
  // The CLI boundary records this fact even when phase callbacks do not arrive.
  // Replaying an observed turn may duplicate already-started side effects.
  if (findCliTimeoutError(err)?.cliTimeout.observedActivity === true) {
    markOverloadRetryUnsafeToReplay(params.overloadRetryState);
  }
  // Unexplained pure-transient chain exhaustion: every fallback hop failed
  // with rate_limit/overloaded (or a timeout carrying a known edge-block HTML
  // body) and we have no cooldown expiry or usage-limit detail to show. The
  // common cause is an upstream gateway/edge block that 429s every hop
  // because they share one upstream host, so model-level fallback can't help.
  // Retry the whole chain with long, jittered backoff to outlast a typical
  // edge/WAF rate-limit window before falling through to the broader,
  // single-signal overload retry below.
  if (
    !params.overloadRetryState.unsafeToReplay &&
    params.overloadRetryState.transientBusyRetries < MAX_TRANSIENT_BUSY_RETRIES &&
    isUnexplainedTransientEdgeBlock(err, message)
  ) {
    const retryIndex = params.overloadRetryState.transientBusyRetries;
    params.overloadRetryState.transientBusyRetries += 1;
    const backoffMs = resolveTransientRetryBackoffMs(retryIndex);
    defaultRuntime.error(
      `Pure-transient chain exhaustion before reply (${message}). ` +
        `Retry ${params.overloadRetryState.transientBusyRetries}/${MAX_TRANSIENT_BUSY_RETRIES} in ${backoffMs}ms.`,
    );
    const abortAction = await waitForRetryBackoff(
      backoffMs,
      turn.replyOperation?.abortSignal ?? turn.opts?.abortSignal,
    );
    if (abortAction) {
      return abortAction;
    }
    params.state.pendingLifecycleTerminal = undefined;
    turn.replyOperation?.recordActivity();
    return { kind: "retry" };
  }
  if (
    // A typed FailoverError (single or an aggregate FallbackSummaryError) is
    // concrete evidence the provider itself reported overloaded, unlike a bare
    // message-pattern-matched Error. hasFallbackAttempts alone would exclude a
    // single typed FailoverError with no .attempts aggregate, leaving it with
    // no way to retry even though it carries real structured evidence.
    isOverloaded &&
    (hasFallbackAttempts || isFailoverError(err)) &&
    !params.overloadRetryState.unsafeToReplay &&
    params.overloadRetryState.retryCount < MAX_OVERLOAD_RETRIES
  ) {
    params.overloadRetryState.retryCount += 1;
    const retryCount = params.overloadRetryState.retryCount;
    const retryDelayMs = Math.min(
      OVERLOAD_RETRY_BASE_DELAY_MS * 2 ** (retryCount - 1),
      OVERLOAD_RETRY_MAX_DELAY_MS,
    );
    const retryAbortSignal = turn.replyOperation?.abortSignal ?? turn.opts?.abortSignal;
    const scheduleRetryNotice = () => {
      if (
        params.overloadRetryState.noticeSent ||
        params.overloadRetryState.noticeTimer ||
        params.overloadRetryState.completed ||
        retryAbortSignal?.aborted ||
        turn.isHeartbeat ||
        !turn.opts?.onBlockReply
      ) {
        return;
      }
      const deliver = turn.opts.onBlockReply;
      if (!deliver) {
        return;
      }
      const sendRetryNotice = () => {
        params.overloadRetryState.noticeTimer = undefined;
        if (
          params.overloadRetryState.noticeSent ||
          params.overloadRetryState.completed ||
          params.overloadRetryState.unsafeToReplay ||
          retryAbortSignal?.aborted
        ) {
          return;
        }
        params.overloadRetryState.noticeSent = true;
        turn.replyOperation?.recordActivity();
        const currentMessageId = turn.sessionCtx.MessageSidFull ?? turn.sessionCtx.MessageSid;
        const noticePayload = markReplyPayloadForSourceSuppressionDelivery(
          turn.applyReplyToMode({
            text: OVERLOAD_RETRY_NOTICE_TEXT,
            ...(currentMessageId ? { replyToId: currentMessageId } : {}),
            replyToCurrent: true,
            isStatusNotice: true,
          }),
        );
        const deliveryAbortController = new AbortController();
        params.overloadRetryState.noticeAbortController = deliveryAbortController;
        let deliveryTimeout: ReturnType<typeof setTimeout> | undefined;
        const deliveryAborted = new Promise<void>((resolve) => {
          deliveryAbortController.signal.addEventListener("abort", () => resolve(), { once: true });
        });
        const deliveryTimedOut = new Promise<void>((resolve) => {
          deliveryTimeout = setTimeout(() => {
            deliveryAbortController.abort(new Error("overload retry notice delivery timed out"));
            resolve();
          }, OVERLOAD_RETRY_NOTICE_DELIVERY_TIMEOUT_MS);
        });
        const deliveryAttempt = Promise.resolve()
          .then(async () => {
            if (params.overloadRetryState.completed || deliveryAbortController.signal.aborted) {
              return;
            }
            await deliver(noticePayload, {
              abortSignal: deliveryAbortController.signal,
              timeoutMs: OVERLOAD_RETRY_NOTICE_DELIVERY_TIMEOUT_MS,
            });
          })
          .catch((noticeError: unknown) => {
            logVerbose(`overload retry notice delivery failed (non-fatal): ${String(noticeError)}`);
          });
        params.overloadRetryState.noticeDelivery = Promise.race([
          deliveryAttempt,
          deliveryAborted,
          deliveryTimedOut,
        ]).finally(() => {
          if (deliveryTimeout) {
            clearTimeout(deliveryTimeout);
          }
          if (params.overloadRetryState.noticeAbortController === deliveryAbortController) {
            params.overloadRetryState.noticeAbortController = undefined;
          }
        });
      };
      const noticeDelayMs = Math.max(
        0,
        OVERLOAD_RETRY_NOTICE_AFTER_MS - (Date.now() - params.overloadRetryState.turnStartedAtMs),
      );
      if (retryAbortSignal) {
        const abortNotice = () => {
          if (params.overloadRetryState.noticeTimer) {
            clearTimeout(params.overloadRetryState.noticeTimer);
            params.overloadRetryState.noticeTimer = undefined;
          }
          params.overloadRetryState.noticeAbortController?.abort(
            retryAbortSignal.reason ?? new Error("overload retry aborted"),
          );
        };
        retryAbortSignal.addEventListener("abort", abortNotice, { once: true });
        params.overloadRetryState.noticeAbortCleanup = () => {
          retryAbortSignal.removeEventListener("abort", abortNotice);
        };
      }
      if (noticeDelayMs === 0) {
        sendRetryNotice();
        return;
      }
      params.overloadRetryState.noticeTimer = setTimeout(() => {
        sendRetryNotice();
      }, noticeDelayMs);
    };
    scheduleRetryNotice();
    turn.replyOperation?.recordActivity();
    defaultRuntime.error(
      `Overloaded provider before reply (${sanitizeForLog(message)}). ` +
        `Retrying ${retryCount}/${MAX_OVERLOAD_RETRIES} in ${retryDelayMs}ms.`,
    );
    const abortAction = await waitForRetryBackoff(retryDelayMs, retryAbortSignal);
    if (abortAction) {
      return abortAction;
    }
    params.state.pendingLifecycleTerminal = undefined;
    turn.replyOperation?.recordActivity();
    return { kind: "retry" };
  }
  if (
    isTransientHttp &&
    (!providerRequestError || providerRequestError.allowTransientHttpRetry) &&
    !params.overloadRetryState.unsafeToReplay &&
    params.consumeTransientHttpRetry()
  ) {
    params.state.pendingLifecycleTerminal = undefined;
    defaultRuntime.error(
      `Transient HTTP provider error before reply (${message}). Retrying once in ${TRANSIENT_HTTP_RETRY_DELAY_MS}ms.`,
    );
    const retryAbortSignal = turn.replyOperation?.abortSignal ?? turn.opts?.abortSignal;
    const abortAction = await waitForRetryBackoff(TRANSIENT_HTTP_RETRY_DELAY_MS, retryAbortSignal);
    if (abortAction) {
      return abortAction;
    }
    return { kind: "retry" };
  }
  if (providerRequestError) {
    takePendingLifecycleTerminal().emit("error", err);
    turn.replyOperation?.fail("run_failed", err);
    await params.modelPatch.fail(err);
    return {
      kind: "final",
      payload: markAgentRunFailureReplyPayload({ text: providerRequestError.userMessage }),
      postCompactionModelFailure,
    };
  }
  defaultRuntime.error(`Embedded agent failed before reply: ${message}`);
  const isPureTransientSummary = Boolean(
    hasFallbackAttempts &&
    fallbackAttempts?.every(
      (attempt) => attempt.reason === "rate_limit" || attempt.reason === "overloaded",
    ),
  );
  const isRateLimit = hasFallbackAttempts
    ? isPureTransientSummary
    : failoverReason === "rate_limit" || failoverReason === "overloaded";
  const rateLimitOrOverloadedCopy =
    (!hasFallbackAttempts &&
      (failoverReason === "rate_limit" || failoverReason === "overloaded")) ||
    isPureTransientSummary
      ? renderRateLimitOrOverloadedCopy({
          reason: isOverloaded ? "overloaded" : "rate_limit",
          raw: message,
        })
      : undefined;
  const userFacingMessage = isTransientHttp
    ? renderUserFacingText(message, { errorContext: true })
    : message;
  const externalRunFailureCandidate =
    !isBilling &&
    !(isRateLimit && !isOverloaded) &&
    !rateLimitOrOverloadedCopy &&
    !isContextOverflow
      ? buildExternalRunFailureReply(
          { message, error: err },
          {
            includeAuthProfileId: !isNonDirectConversationContext(turn.sessionCtx),
            includeDetails: isVerboseFailureDetailEnabled(turn.resolvedVerboseLevel),
            isHeartbeat: turn.isHeartbeat,
            replayPrevented: params.overloadRetryState.unsafeToReplay,
            failoverFacts,
          },
        )
      : undefined;
  const externalRunFailureReply =
    !params.shouldSurfaceToControlUi ||
    externalRunFailureCandidate?.presentation ||
    renderFailoverCodeUserCopy(failoverFacts.code)
      ? externalRunFailureCandidate
      : undefined;
  const isExhaustedUnexplainedEdgeBlock =
    !isBilling && isUnexplainedTransientEdgeBlock(err, message);
  // Deterministic class for this failure (gateway-failure-code.ts), reused both
  // for the generic-fallthrough copy below and as payload metadata so a
  // channel can render its own stop state without matching copy text. Once the
  // transient-edge-block retry loop above has given up, "will_auto_retry"
  // classes (rate_limit/overloaded/upstream_5xx) would be a stale lie — we are
  // not retrying anymore — so downgrade to the terminal transient class.
  const gatewayFailureCode = isExhaustedUnexplainedEdgeBlock
    ? "agent_failed_transient_after_retries"
    : resolveGatewayFailureCode(err);
  const fallbackText = isBilling
    ? renderBillingReplyCopy({
        attempts: fallbackAttempts,
        ...(isFailoverError(err)
          ? { provider: err.provider, model: err.model, authMode: err.authMode }
          : {}),
      })
    : isExhaustedUnexplainedEdgeBlock
      ? TRANSIENT_BUSY_RETRY_MESSAGE
      : isRateLimit && !isOverloaded
        ? (extractCodexUsageLimitReplyText(err, message) ??
          // A bare Error classified only via message-pattern matching (not a
          // typed FailoverError) carries no concrete per-hop evidence to back
          // "rate-limited" — show the honest "briefly busy" copy instead of a
          // claim we cannot substantiate. A typed FailoverError (single or an
          // aggregate FallbackSummaryError) does carry real evidence and falls
          // through to renderRateLimitReplyCopy, which owns extracting any
          // periodic-limit/cooldown detail from it.
          (!hasFallbackAttempts && !isFailoverError(err)
            ? TRANSIENT_BUSY_RETRY_MESSAGE
            : undefined) ??
          renderRateLimitReplyCopy({
            message,
            reason: failoverReason,
            attempts: fallbackAttempts,
            provider: isFailoverError(err) ? err.provider : undefined,
            cooldownExpiry: isFallbackSummaryError(err) ? err.soonestCooldownExpiry : undefined,
            sanitizeText: (text) => sanitizeUserFacingText(text, { errorContext: true }),
          }))
        : rateLimitOrOverloadedCopy
          ? rateLimitOrOverloadedCopy
          : isContextOverflow
            ? "⚠️ Context overflow — prompt too large for this model. Try a shorter message or a larger-context model."
            : (externalRunFailureReply?.text ??
              (params.shouldSurfaceToControlUi
                ? renderControlUiAgentFailureCopy(userFacingMessage)
                : turn.isHeartbeat
                  ? HEARTBEAT_EXTERNAL_RUN_FAILURE_TEXT
                  : messageOriginCodeCopy(gatewayFailureCode)));
  const userVisibleFallbackText = resolveExternalRunFailureTextForConversation({
    text: fallbackText,
    visibleReplyDelivered: await turn.resolveVisibleReplyDelivery?.(),
    sessionCtx: turn.sessionCtx,
    isGenericRunnerFailure: externalRunFailureReply?.isGenericRunnerFailure ?? false,
    cfg: turn.followupRun.run.config,
  });
  takePendingLifecycleTerminal().emit("error", err, { fallbackExhaustedFailure: true });
  turn.replyOperation?.fail("run_failed", err);
  await params.modelPatch.fail(err);
  return {
    kind: "final",
    payload: setReplyPayloadMetadata(
      markAgentRunFailureReplyPayload({
        text: userVisibleFallbackText,
        ...(externalRunFailureReply?.presentation
          ? { presentation: externalRunFailureReply.presentation }
          : {}),
      }),
      { gatewayFailureCode },
    ),
    postCompactionModelFailure,
  };
}
