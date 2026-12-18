// Pure, strictly-typed decision + payload-shaping for each lifecycle hook.
//
// Each builder takes a typed event plus the resolved host tag and returns a
// SentryCapture descriptor, or null when the event is not error-bearing and
// should be ignored. Keeping this logic free of the Sentry SDK makes every
// trigger boundary unit-testable without mocking the network client.

import type {
  PluginHookAfterToolCallEvent,
  PluginHookAgentContext,
  PluginHookAgentEndEvent,
  PluginHookBeforeToolCallFailedEvent,
  PluginHookCronChangedEvent,
  PluginHookDeliveryRecoveryExhaustedEvent,
  PluginHookMessageSentEvent,
  PluginHookModelCallEndedEvent,
  PluginHookSessionEndEvent,
  PluginHookSubagentEndedEvent,
  PluginHookToolContext,
} from "openclaw/plugin-sdk/types";
import {
  describeModelCallError,
  fingerprintOf,
  normalizeFingerprintText,
  pruneTags,
  runContext,
} from "./format.js";

export type SentryLevel = "fatal" | "error" | "warning" | "info" | "debug";

export const PRECHECK_OVERFLOW_ERROR_TEXT =
  "Context overflow: prompt too large for the model (precheck).";

type CaptureFields = {
  tags: Record<string, string>;
  // Explicit grouping key. Required: every capture is thrown from the same
  // fixed call site per hook (dispatch.ts), so leaving this to Sentry's
  // default stack-based grouping merges unrelated failures into one issue.
  fingerprint: string[];
  contexts?: { run?: Record<string, string | undefined> };
  extra?: Record<string, unknown>;
};

/**
 * A backend-agnostic description of one Sentry capture. `exception` maps to
 * captureException(new Error(message)); `message` maps to captureMessage with
 * an explicit level. Discriminated on `kind` so the dispatcher has no branches
 * beyond the two SDK calls.
 */
export type SentryCapture =
  | ({ kind: "exception"; message: string } & CaptureFields)
  | ({ kind: "message"; message: string; level: SentryLevel } & CaptureFields);

export function buildModelCallEndedCapture(
  event: PluginHookModelCallEndedEvent,
  host: string,
): SentryCapture | null {
  if (event.outcome !== "error") {
    return null;
  }
  return {
    kind: "exception",
    message: describeModelCallError(event),
    tags: pruneTags({
      hook: "model_call_ended",
      host,
      provider: event.provider,
      model: event.model,
      api: event.api,
      transport: event.transport,
      failure_kind: event.failureKind,
      error_category: event.errorCategory,
      // ENG-16922: the discriminator the Rohan 5xx alert splits on —
      // upstream_provider_5xx (Bedrock/Anthropic relayed) vs gateway_origin_5xx.
      error_class: event.errorClass,
      // A tag, not just contexts.run below — tags are indexed/searchable,
      // so this is what lets a session's errors be found by session, not
      // just read once you already have the event.
      session_id: event.sessionId,
    }),
    fingerprint: fingerprintOf(
      "model_call_ended",
      event.provider,
      event.model,
      event.errorClass,
      // httpStatus alongside errorClass: same classification, different HTTP
      // cause (e.g. Bedrock 503 vs a gateway 502) must not share an issue.
      event.httpStatus,
      event.failureKind,
      event.errorCategory,
    ),
    contexts: { run: runContext(event.runId, event.sessionId, event.callId) },
    extra: {
      duration_ms: event.durationMs,
      ttfb_ms: event.timeToFirstByteMs,
      request_payload_bytes: event.requestPayloadBytes,
      response_stream_bytes: event.responseStreamBytes,
      http_status: event.httpStatus,
      upstream_request_id_hash: event.upstreamRequestIdHash,
    },
  };
}

export function buildAgentEndCapture(
  event: PluginHookAgentEndEvent,
  host: string,
  // Optional so every existing call site (and test) keeps working; the
  // ids come from PluginHookAgentContext, which already carries sessionId/agentId —
  // no change to `src/plugins/hook-types.ts`, which is upstream-owned and would add
  // merge-conflict surface against the (far behind) upstream fork.
  ctx?: Pick<PluginHookAgentContext, "sessionId" | "agentId">,
): SentryCapture | null {
  if (event.success) {
    return null;
  }
  // run_id is a TAG, not just a context field. `contexts` is payload you can only
  // read once you have already found the event; tags are indexed, so this is what
  // makes an event findable BY the correlation id. run_id is boon-core's
  // `dispatch_ref` — minted per turn, sent here as run_id / X-Request-Id, printed
  // in the Slack stall alert, and tagged on boon-core's own Sentry events. Without
  // it you could not SEARCH the fleet project for the box's side of a turn whose
  // id you already had.
  //
  // pruneTags drops undefined/empty, so a run without these ids emits no empty
  // facets. Tags do not affect grouping — `fingerprint` below is unchanged, so
  // this cannot fragment existing issues.
  const tags = pruneTags({
    hook: "agent_end",
    host,
    run_id: event.runId,
    session_id: ctx?.sessionId,
    agent_id: ctx?.agentId,
  });
  // runContext has always taken a sessionId; every caller passed only runId, so
  // the field was permanently undefined. It resolves the box's session file.
  const contexts = { run: runContext(event.runId, ctx?.sessionId) };
  const extra = {
    duration_ms: event.durationMs,
    message_count: Array.isArray(event.messages) ? event.messages.length : undefined,
  };
  if (!event.error) {
    // The runner clears `error` only for a caller-timeout abort, but other
    // causes may produce this same no-error shape — keep it visible as a
    // warning for triage instead of dropping it to info.
    return {
      kind: "message",
      message: "agent_end aborted (no error)",
      level: "warning",
      tags,
      fingerprint: fingerprintOf("agent_end", "aborted-no-error"),
      contexts,
      extra,
    };
  }
  if (event.error === PRECHECK_OVERFLOW_ERROR_TEXT) {
    // The runner compacts and retries after this precheck, so it ends one attempt, not the turn.
    return {
      kind: "message",
      message: event.error,
      level: "warning",
      tags,
      fingerprint: fingerprintOf("agent_end", normalizeFingerprintText(event.error)),
      contexts,
      extra,
    };
  }
  return {
    kind: "exception",
    message: event.error,
    tags,
    fingerprint: fingerprintOf("agent_end", normalizeFingerprintText(event.error)),
    contexts,
    extra,
  };
}

// ENG-21225: a web_fetch target returning one of these is a routine external
// outcome (blocked/missing/rate-limited), not a host defect — scoped to
// exactly these three codes (the ticket's reproduction), not the whole
// "upstream" bucket, which also covers web_fetch's own network/DNS/extraction
// failures and every other tool's real dependency failures.
const WEB_FETCH_ROUTINE_HTTP_ERROR_CODES = new Set(["http_403", "http_404", "http_429"]);

// Exec treats these two exit codes as shell command lookup/exec failures —
// the host draws the same line at `isShellFailure` in
// bash-tools.exec-runtime.ts's buildExecExitOutcome — so they stay exceptions
// while every other non-zero exit downgrades to a warning below.
const SHELL_LOOKUP_FAILURE_EXIT_CODES = new Set([126, 127]);

// Shell lookup failures report the exact token the user invoked, which may be
// an absolute path (e.g. "/opt/tools/unzip"). normalizeFingerprintText's
// generic path scrub would erase that down to "<path>", collapsing two
// different missing binaries into one fingerprint — so for this one case,
// extract just the basename instead.
const SHELL_LOOKUP_FAILURE_COMMAND_RE =
  /:\s*([^\s:]+):\s*(?:command not found|Permission denied)\s*$/;

function shellLookupFailureBinaryName(error: string): string | undefined {
  const match = SHELL_LOOKUP_FAILURE_COMMAND_RE.exec(error);
  const token = match?.[1];
  if (!token) {
    return undefined;
  }
  const segments = token.split("/");
  return segments[segments.length - 1];
}

export function buildAfterToolCallCapture(
  event: PluginHookAfterToolCallEvent,
  host: string,
  // The event carries no session field; PluginHookToolContext (the hook's
  // second handler arg) does. Optional, same reasoning as agent_end's ctx.
  ctx?: Pick<PluginHookToolContext, "sessionId">,
): SentryCapture | null {
  if (!event.error) {
    return null;
  }
  // A policy/permission/visibility denial is the system working as intended,
  // not a defect: reporting it as an exception buries real regressions
  // behind expected, unactionable noise.
  if (event.errorKind === "denied") {
    return null;
  }
  const tags = pruneTags({
    hook: "after_tool_call",
    host,
    tool: event.toolName,
    error_kind: event.errorKind,
    error_code: event.errorCode,
    exit_code: typeof event.exitCode === "number" ? String(event.exitCode) : undefined,
    session_id: ctx?.sessionId,
  });
  // A shell lookup failure (126/127) is one exit code shared by every missing
  // or non-executable binary on the host — without the normalized message
  // appended, "unzip: command not found" and "convert: command not found"
  // would collapse into one issue, hiding that they're different missing
  // packages. Every other exit code stays coarse (see below): the message
  // text for an ordinary `exit 1` is the command's own incidental output,
  // not a stable identity, so folding it in would shatter one real bucket
  // into one issue per occurrence instead of disambiguating anything.
  const isShellLookupFailure =
    event.errorKind === "exit-error" &&
    typeof event.exitCode === "number" &&
    SHELL_LOOKUP_FAILURE_EXIT_CODES.has(event.exitCode);
  // tool + errorKind/errorCode/exitCode (falling back to normalized message)
  // so a recurring failure with a different path/id/timestamp lands in one
  // issue, different tools/causes never share a bucket (see file header),
  // and distinct exit codes never collapse into one just because the
  // generic number-scrub in normalizeFingerprintText would otherwise erase
  // the only thing that told them apart.
  const fingerprint = fingerprintOf(
    "after_tool_call",
    event.toolName,
    event.errorKind,
    event.errorCode ?? event.exitCode ?? normalizeFingerprintText(event.error),
    isShellLookupFailure
      ? (shellLookupFailureBinaryName(event.error) ?? normalizeFingerprintText(event.error))
      : undefined,
  );
  const contexts = { run: runContext(event.runId, ctx?.sessionId) };
  const extra = { tool_call_id: event.toolCallId, duration_ms: event.durationMs };
  // A web_fetch target returning 403/404/429 is the external site's call, not
  // a host defect — downgrade instead of dropping, so "is a site blocking us
  // a lot" stays visible without paging on it. Scoped narrowly (tool, kind,
  // AND errorCode) so web_fetch's own network/SSRF/extraction failures, and
  // every other tool's "upstream" failures, still report as full exceptions.
  if (
    event.toolName === "web_fetch" &&
    event.errorKind === "upstream" &&
    event.errorCode &&
    WEB_FETCH_ROUTINE_HTTP_ERROR_CODES.has(event.errorCode)
  ) {
    return {
      kind: "message",
      level: "warning",
      message: event.error,
      tags,
      fingerprint,
      contexts,
      extra,
    };
  }
  // The image tool's vision-model request exhausting its configured
  // timeout is a routine external latency outcome, not a host defect —
  // downgrade instead of paging. Scoped to the image tool only: other
  // producers of a "timeout" errorKind (e.g. sessions_send) are a different
  // failure mode and still report as a full exception.
  if (event.toolName === "image" && event.errorKind === "timeout") {
    return {
      kind: "message",
      level: "warning",
      message: event.error,
      tags,
      fingerprint,
      contexts,
      extra,
    };
  }
  // A validation/argument-preparation rejection is a model-input problem, not
  // a host exception, but it can still signal a real schema mismatch — so
  // downgrade to a non-paging warning instead of dropping it outright.
  if (event.errorKind === "invalid-input") {
    return {
      kind: "message",
      level: "warning",
      message: event.error,
      tags,
      fingerprint,
      contexts,
      extra,
    };
  }
  // An exec-family process that ran and exited non-zero for its own reasons
  // (a failing test, `grep` finding nothing, a script's own `exit 1`) is
  // ordinary shell semantics, not a host defect — downgrade instead of
  // paging, but keep it visible since a real regression can still show up as
  // a new, persistent exit-code pattern. A shell lookup failure (126/127 —
  // see SHELL_LOOKUP_FAILURE_EXIT_CODES) is excluded: that is a
  // missing/non-executable binary, an actual host provisioning defect, and
  // stays a full exception.
  if (event.errorKind === "exit-error" && !isShellLookupFailure) {
    return {
      kind: "message",
      level: "warning",
      message: event.error,
      tags,
      fingerprint,
      contexts,
      extra,
    };
  }
  return {
    kind: "exception",
    message: event.error,
    tags,
    fingerprint,
    contexts,
    extra,
  };
}

/**
 * A `before_tool_call` hook threw. Unlike `after_tool_call`, this hook is fired
 * by the host ONLY on the `kind: "failure"` path — never for a deliberate policy
 * veto — so there is deliberately no `denied`-style suppression branch here:
 * every event that reaches this builder is a real, actionable defect. Never
 * returns null.
 */
export function buildBeforeToolCallHookFailedCapture(
  event: PluginHookBeforeToolCallFailedEvent,
  host: string,
): SentryCapture {
  return {
    kind: "exception",
    message: event.error,
    tags: pruneTags({
      hook: "before_tool_call_hook_failed",
      host,
      tool: event.toolName,
      session_id: event.sessionId,
    }),
    // Fingerprint by tool + normalized error so repeats of the same failure
    // bucket into one issue, and different tools/errors never share a bucket.
    fingerprint: fingerprintOf(
      "before_tool_call_hook_failed",
      event.toolName,
      normalizeFingerprintText(event.error),
    ),
    // Correlate by the actual session id; keep the routing key under its own
    // field rather than mislabeling it as `session_id`.
    contexts: { run: runContext(event.runId, event.sessionId) },
    extra: { tool_call_id: event.toolCallId, session_key: event.sessionKey },
  };
}

export function buildMessageSentCapture(
  event: PluginHookMessageSentEvent,
  host: string,
): SentryCapture | null {
  if (event.success) {
    return null;
  }
  return {
    kind: "exception",
    message: event.error ?? "message_sent success=false",
    // No separate sessionId exists for this hook; sessionKey is already the
    // value contexts.run reports under its session_id slot below, so the tag
    // mirrors that rather than inventing a second identity.
    tags: pruneTags({ hook: "message_sent", host, session_id: event.sessionKey }),
    fingerprint: fingerprintOf(
      "message_sent",
      event.error ? normalizeFingerprintText(event.error) : "success=false",
    ),
    contexts: { run: runContext(event.runId, event.sessionKey) },
    extra: { message_id: event.messageId, trace_id: event.traceId, span_id: event.spanId },
  };
}

export function buildSubagentEndedCapture(
  event: PluginHookSubagentEndedEvent,
  host: string,
): SentryCapture | null {
  // ok is the only success outcome; an undefined outcome is treated as normal.
  if (event.outcome === "ok" || event.outcome === undefined) {
    return null;
  }
  return {
    kind: "exception",
    message: event.error ?? `subagent_ended outcome=${event.outcome}`,
    tags: pruneTags({
      hook: "subagent_ended",
      host,
      outcome: event.outcome,
      target_kind: event.targetKind,
    }),
    fingerprint: fingerprintOf(
      "subagent_ended",
      event.outcome,
      event.targetKind,
      event.error ? normalizeFingerprintText(event.error) : `outcome=${event.outcome}`,
    ),
    contexts: { run: runContext(event.runId) },
    extra: {
      target_session_key: event.targetSessionKey,
      reason: event.reason,
      ended_at: event.endedAt,
    },
  };
}

export function buildCronChangedCapture(
  event: PluginHookCronChangedEvent,
  host: string,
): SentryCapture | null {
  // A failed run is a failure whether or not an error string is attached; the
  // message fallback below covers the no-text case (no blank Error("")).
  const hasRunError = event.status === "error";
  // A run can also succeed yet have its output silently dropped; "not-delivered"
  // is a failure even when no deliveryError string is attached.
  const hasDeliveryFailure =
    event.deliveryStatus === "not-delivered" || Boolean(event.deliveryError);
  if (!hasRunError && !hasDeliveryFailure) {
    return null;
  }
  // `||` so an empty error string falls through to the delivery error / a
  // descriptive fallback rather than producing a blank Error("").
  const message =
    event.error ||
    event.deliveryError ||
    `cron_changed status=${event.status ?? "unknown"} delivery=${event.deliveryStatus ?? "unknown"}`;
  return {
    kind: "exception",
    message,
    tags: pruneTags({
      hook: "cron_changed",
      host,
      action: event.action,
      status: event.status,
      delivery_status: event.deliveryStatus,
      session_id: event.sessionId,
    }),
    fingerprint: fingerprintOf(
      "cron_changed",
      event.action,
      event.status,
      event.deliveryStatus,
      normalizeFingerprintText(message),
    ),
    contexts: { run: runContext(event.runId, event.sessionId) },
    // `summary` is intentionally omitted: it is free-form cron run output
    // (content), and this plugin ships structured metadata only.
    extra: {
      job_id: event.jobId,
      agent_id: event.agentId,
      duration_ms: event.durationMs,
      delivery_error: event.deliveryError,
      model: event.model,
      provider: event.provider,
    },
  };
}

export function buildDeliveryRecoveryExhaustedCapture(
  event: PluginHookDeliveryRecoveryExhaustedEvent,
  host: string,
): SentryCapture | null {
  return {
    kind: "exception",
    message: event.error,
    tags: pruneTags({
      hook: "delivery_recovery_exhausted",
      host,
      queue: event.queueName,
      channel: event.channel,
      recovery_state: event.recoveryState,
    }),
    fingerprint: fingerprintOf(
      "delivery_recovery_exhausted",
      event.queueName,
      event.channel,
      event.recoveryState,
    ),
    extra: {
      delivery_id: event.deliveryId,
      to: event.to,
      account_id: event.accountId,
      session_key: event.sessionKey,
      retry_count: event.retryCount,
    },
  };
}

export function buildSessionEndCapture(
  event: PluginHookSessionEndEvent,
  host: string,
): SentryCapture | null {
  // Every reason except `unknown` (or a missing reason) is a normal lifecycle
  // transition (idle/new/daily/compaction/deleted/shutdown/restart/reset).
  const reason = event.reason ?? "unknown";
  if (reason !== "unknown") {
    return null;
  }
  return {
    kind: "message",
    message: "session_end reason=unknown",
    level: "warning",
    tags: pruneTags({ hook: "session_end", host, reason, session_id: event.sessionId }),
    fingerprint: fingerprintOf("session_end", reason),
    extra: {
      session_id: event.sessionId,
      message_count: event.messageCount,
      duration_ms: event.durationMs,
      transcript_archived: event.transcriptArchived,
    },
  };
}
