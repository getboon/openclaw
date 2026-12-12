// Normalizes error objects for codes, names, messages, and redacted logs.
import { formatErrorMessage as formatSharedErrorMessage } from "@openclaw/normalization-core/error-coercion";
import { redactSensitiveText } from "../logging/redact.js";
export { hasErrnoCode, isErrno, isMissingPathError } from "./errno.js";

export function extractErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== "object") {
    return undefined;
  }
  const code = (err as { code?: unknown }).code;
  if (typeof code === "string") {
    return code;
  }
  if (typeof code === "number") {
    return String(code);
  }
  return undefined;
}

export function readErrorName(err: unknown): string {
  if (!err || typeof err !== "object") {
    return "";
  }
  const name = (err as { name?: unknown }).name;
  return typeof name === "string" ? name : "";
}

export function readErrorCause(error: unknown): unknown {
  if (!error || typeof error !== "object") {
    return undefined;
  }
  // SAFETY: The object guard permits direct optional cause access without coercion.
  return (error as { cause?: unknown }).cause;
}

export function collectErrorGraphCandidates(
  err: unknown,
  resolveNested?: (current: Record<string, unknown>) => Iterable<unknown>,
): unknown[] {
  const queue: unknown[] = [err];
  const seen = new Set<unknown>();
  const candidates: unknown[] = [];

  while (queue.length > 0) {
    const current = queue.shift();
    if (current == null || seen.has(current)) {
      continue;
    }
    seen.add(current);
    candidates.push(current);

    if (!current || typeof current !== "object" || !resolveNested) {
      continue;
    }
    for (const nested of resolveNested(current as Record<string, unknown>)) {
      if (nested != null && !seen.has(nested)) {
        queue.push(nested);
      }
    }
  }

  return candidates;
}

export function formatErrorMessage(err: unknown): string {
  return formatSharedErrorMessage(err, { redact: redactSensitiveText });
}

// Matches the CAS-conflict throw at src/auto-reply/reply/session.ts when two
// concurrent flushes race to initialize the same session key. Shared by every
// channel plugin that retries this specific, known-transient race.
const REPLY_SESSION_INIT_CONFLICT_MESSAGE_RE = /reply session initialization conflicted for \S+/u;

/**
 * True when `error` (or any node in its cause/error graph) is the reply-session
 * initialization CAS conflict thrown by `src/auto-reply/reply/session.ts`. Channel
 * plugins use this to classify the error as retryable rather than a hard failure.
 */
export function isReplySessionInitializationConflictError(error: unknown): boolean {
  return collectErrorGraphCandidates(error, (current) => [current.cause, current.error]).some(
    (candidate) => REPLY_SESSION_INIT_CONFLICT_MESSAGE_RE.test(formatErrorMessage(candidate)),
  );
}

export function formatErrorMessageWithCode(err: unknown): string {
  return formatSharedErrorMessage(err, { includeCode: true, redact: redactSensitiveText });
}

export { stringifyNonErrorCause, toErrorObject } from "@openclaw/normalization-core/error-coercion";

export function formatUncaughtError(err: unknown): string {
  if (extractErrorCode(err) === "INVALID_CONFIG") {
    return formatErrorMessage(err);
  }
  if (err instanceof Error) {
    const stack = err.stack ?? err.message ?? err.name;
    return redactSensitiveText(stack);
  }
  return formatErrorMessage(err);
}
