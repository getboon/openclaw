/**
 * Shared transport-stream normalization helpers.
 *
 * Sanitizes provider payloads, merges metadata, and formats streamed assistant events.
 */
import { sanitizeSurrogates } from "@openclaw/ai/internal/shared";
import { createAssistantMessageEventStream } from "../llm/utils/event-stream.js";
import { redactSensitiveText } from "../logging/redact.js";
import { truncateErrorDetail } from "./provider-http-errors.js";
import type { ContextUsage } from "./usage.js";

type TransportUsage = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  contextUsage?: ContextUsage;
  totalTokens: number;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
};

export type WritableTransportStream = {
  push(event: unknown): void;
  end(): void;
};

type TransportOutputShape = {
  stopReason: string;
  errorMessage?: string;
  errorCode?: string;
  errorType?: string;
  errorBody?: string;
  errorStatus?: number;
};

const EMPTY_TOOL_RESULT_TEXT = "(no output)";
/**
 * Encodes an assistant text-block phase signature (v1). Channels and the
 * embedded handler read this to route commentary/narration out of the final
 * reply. Shared so every provider transport tags phases identically.
 */
export function encodeAssistantTextSignatureV1(
  id: string,
  phase?: "commentary" | "final_answer",
): string {
  return JSON.stringify({ v: 1, id, ...(phase ? { phase } : {}) });
}

export function sanitizeTransportPayloadText(text: string): string {
  if (typeof text !== "string") {
    return "";
  }
  return sanitizeSurrogates(text);
}

export function sanitizeNonEmptyTransportPayloadText(
  text: string,
  fallback = EMPTY_TOOL_RESULT_TEXT,
): string {
  const sanitized = sanitizeTransportPayloadText(text);
  return sanitized.trim().length > 0 ? sanitized : fallback;
}

export function coerceTransportToolCallArguments(argumentsValue: unknown): Record<string, unknown> {
  if (argumentsValue && typeof argumentsValue === "object" && !Array.isArray(argumentsValue)) {
    return argumentsValue as Record<string, unknown>;
  }
  if (typeof argumentsValue === "string") {
    try {
      const parsed = JSON.parse(argumentsValue);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Preserve malformed strings in stored history, but send object-shaped payloads to
      // providers that require structured tool-call arguments.
    }
  }
  return {};
}

export function mergeTransportHeaders(
  ...headerSources: Array<Record<string, string> | undefined>
): Record<string, string> | undefined {
  const merged: Record<string, string> = {};
  const headerNamesByLowerKey = new Map<string, string>();
  for (const headers of headerSources) {
    if (headers) {
      for (const [key, value] of Object.entries(headers)) {
        const normalizedKey = key.toLowerCase();
        const previousKey = headerNamesByLowerKey.get(normalizedKey);
        if (previousKey && previousKey !== key) {
          delete merged[previousKey];
        }
        merged[key] = value;
        headerNamesByLowerKey.set(normalizedKey, key);
      }
    }
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

// The Gateway identifies and refunds a provisioning smoke turn from three
// headers that must travel together: X-Boon-Session-ID (a smoke-flavored
// value, not a distinct name), and X-Boon-Provisioning-Smoke-Run-ID /
// X-Boon-Provisioning-Smoke-Capability (distinct names, shared prefix). If
// only the session header were reasserted, a stale/incomplete upstream
// header set (e.g. a model-registry response resolved before this turn's
// smoke capability was attached) could still lose the run-id/capability
// headers, breaking refund attribution while looking like the session
// survived correctly.
export function isProvisioningSmokeHeaderName(key: string): boolean {
  const normalized = key.toLowerCase();
  return normalized === "x-boon-session-id" || normalized.startsWith("x-boon-provisioning-smoke-");
}

export function preserveProvisioningSmokeSessionHeader(
  headers: Record<string, string> | undefined,
  modelHeaders: Record<string, string> | undefined,
): Record<string, string> | undefined {
  const hasSmokeSession = Object.entries(modelHeaders ?? {}).some(
    ([key, value]) =>
      key.toLowerCase() === "x-boon-session-id" && value.startsWith("provisioning-smoke-"),
  );
  if (!hasSmokeSession) {
    return headers;
  }
  const smokeHeaders = Object.fromEntries(
    Object.entries(modelHeaders ?? {}).filter(([key]) => isProvisioningSmokeHeaderName(key)),
  );
  return mergeTransportHeaders(headers, smokeHeaders);
}

export function mergeTransportMetadata<T extends Record<string, unknown>>(
  payload: T,
  metadata?: Record<string, string>,
): T {
  if (!metadata || Object.keys(metadata).length === 0) {
    return payload;
  }
  const existingMetadata =
    payload.metadata && typeof payload.metadata === "object" && !Array.isArray(payload.metadata)
      ? (payload.metadata as Record<string, string>)
      : undefined;
  return {
    ...payload,
    metadata: {
      ...existingMetadata,
      ...metadata,
    },
  };
}

export function createEmptyTransportUsage(): TransportUsage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

export function createWritableTransportEventStream() {
  const eventStream = createAssistantMessageEventStream();
  // AssistantMessageEventStream already implements the push/end contract directly.
  return {
    eventStream,
    stream: eventStream,
  };
}

export function finalizeTransportStream(params: {
  stream: WritableTransportStream;
  output: TransportOutputShape;
  signal?: AbortSignal;
}): void {
  const { stream, output, signal } = params;
  if (signal?.aborted) {
    throw new Error("Request was aborted");
  }
  if (output.stopReason === "aborted" || output.stopReason === "error") {
    throw new Error(output.errorMessage ?? "An unknown error occurred");
  }
  stream.push({ type: "done", reason: output.stopReason as never, message: output as never });
  stream.end();
}

type TransportErrorDetails = {
  errorCode?: string;
  errorType?: string;
  errorBody?: string;
  errorStatus?: number;
};

function readStringLikeProperty(value: unknown, key: string): string | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const raw = (value as Record<string, unknown>)[key];
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed || undefined;
  }
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return String(raw);
  }
  return undefined;
}

function readObjectProperty(value: unknown, key: string): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const raw = (value as Record<string, unknown>)[key];
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : undefined;
}

function stringifyErrorBody(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value;
  }
  if (value === undefined || value === null) {
    return undefined;
  }
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

function stringifyTransportErrorMessage(value: unknown): string | undefined {
  if (value instanceof Error) {
    return value.message;
  }
  const encoded = stringifyErrorBody(value);
  if (encoded !== undefined) {
    return encoded;
  }
  try {
    return String(value);
  } catch {
    return undefined;
  }
}

function normalizeTransportErrorBody(value: unknown): string | undefined {
  const text = stringifyErrorBody(value);
  if (!text?.trim()) {
    return undefined;
  }
  return truncateErrorDetail(redactSensitiveText(text), 500);
}

function readNumericErrorStatus(value: unknown): number | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const source = value as {
    status?: unknown;
    statusCode?: unknown;
    errorStatus?: unknown;
  };
  for (const candidate of [source.status, source.statusCode, source.errorStatus]) {
    if (typeof candidate === "number" && Number.isFinite(candidate)) {
      return candidate;
    }
    if (typeof candidate === "string") {
      const parsed = Number.parseInt(candidate, 10);
      if (Number.isFinite(parsed) && String(parsed) === candidate.trim()) {
        return parsed;
      }
    }
  }
  return undefined;
}

function extractTransportErrorDetails(error: unknown): TransportErrorDetails {
  const errorObject = error && typeof error === "object" ? error : undefined;
  const nestedError = readObjectProperty(errorObject, "error");
  const errorCode =
    readStringLikeProperty(errorObject, "errorCode") ??
    readStringLikeProperty(errorObject, "code") ??
    readStringLikeProperty(nestedError, "code");
  const errorType =
    readStringLikeProperty(errorObject, "errorType") ??
    readStringLikeProperty(errorObject, "type") ??
    readStringLikeProperty(nestedError, "type");
  const errorBody =
    normalizeTransportErrorBody(readStringLikeProperty(errorObject, "errorBody")) ??
    normalizeTransportErrorBody(readStringLikeProperty(errorObject, "body")) ??
    normalizeTransportErrorBody(readObjectProperty(errorObject, "body")) ??
    normalizeTransportErrorBody(nestedError);
  const errorStatus = readNumericErrorStatus(errorObject);

  return {
    ...(errorCode ? { errorCode } : {}),
    ...(errorType ? { errorType } : {}),
    ...(errorBody ? { errorBody } : {}),
    ...(errorStatus !== undefined ? { errorStatus } : {}),
  };
}

export function assignTransportErrorDetails(
  output: TransportOutputShape,
  error: unknown,
  signal?: AbortSignal,
): void {
  output.stopReason = signal?.aborted ? "aborted" : "error";
  output.errorMessage = stringifyTransportErrorMessage(error);
  Object.assign(output, extractTransportErrorDetails(error));
}

export function failTransportStream(params: {
  stream: WritableTransportStream;
  output: TransportOutputShape;
  signal?: AbortSignal;
  error: unknown;
  cleanup?: () => void;
}): void {
  const { stream, output, signal, error, cleanup } = params;
  cleanup?.();
  assignTransportErrorDetails(output, error, signal);
  stream.push({ type: "error", reason: output.stopReason as never, error: output as never });
  stream.end();
}
