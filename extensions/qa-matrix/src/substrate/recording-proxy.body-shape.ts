// Qa Matrix plugin module parses redacted Matrix protocol request/response bodies.
import type { IncomingHttpHeaders } from "node:http";

export type MatrixQaBodyShape =
  | { kind: "binary" }
  | { kind: "empty" }
  | { kind: "json"; fields: string[] }
  | { kind: "text" };

function normalizeHeaderValue(value: string | string[] | undefined) {
  return Array.isArray(value) ? value.join(", ") : value;
}

function hasJsonContentType(headers: Headers | IncomingHttpHeaders) {
  const raw = headers instanceof Headers ? headers.get("content-type") : headers["content-type"];
  return (
    normalizeHeaderValue(raw ?? undefined)
      ?.toLowerCase()
      .includes("json") === true
  );
}

function normalizeJsonMapKey(key: string, prefix: string, route: string) {
  if (route.endsWith("/sync") && prefix === "rooms") {
    return key;
  }
  if (key.startsWith("!")) {
    return "{roomId}";
  }
  if (key.startsWith("@")) {
    return "{userId}";
  }
  if (key.startsWith("$")) {
    return "{eventId}";
  }
  if (route.endsWith("/keys/signatures/upload") && prefix === "") {
    return "{userId}";
  }
  if (route.endsWith("/keys/signatures/upload") && prefix === "{userId}") {
    return "{deviceOrKeyId}";
  }
  if (route.endsWith("/keys/upload") && prefix === "one_time_keys") {
    return "{keyId}";
  }
  if (/(?:^|\.)encrypted$/u.test(prefix)) {
    return "{keyId}";
  }
  if (prefix === "failures" && /\/keys\/(?:claim|query)$/u.test(route)) {
    return "{serverName}";
  }
  if (
    !route.endsWith("/keys/upload") &&
    /^(?:device_keys|master_keys|self_signing_keys|user_signing_keys)$/u.test(prefix)
  ) {
    return "{userId}";
  }
  if (/^(?:device_keys|devices|messages|one_time_keys)\.\{userId\}$/u.test(prefix)) {
    return "{deviceId}";
  }
  if (!route.endsWith("/keys/upload") && prefix === "one_time_keys") {
    return "{userId}";
  }
  if (
    /^(?:device_keys\.)?\{userId\}\.\{deviceId\}\.(?:fallback_keys|keys|one_time_keys)$/u.test(
      prefix,
    ) ||
    /^one_time_keys\.\{userId\}\.\{deviceId\}$/u.test(prefix) ||
    /^(?:ed25519|curve25519|signed_curve25519):/u.test(key)
  ) {
    return "{keyId}";
  }
  if (/(?:^|\.)rooms$/u.test(prefix)) {
    return "{roomId}";
  }
  if (/(?:^|\.)rooms\.\{roomId\}\.sessions$/u.test(prefix)) {
    return "{sessionId}";
  }
  return key;
}

function collectJsonFields(value: unknown, route: string, prefix = "", depth = 0): string[] {
  if (depth >= 8 || value === null || typeof value !== "object") {
    return [];
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return prefix ? [`${prefix}[]`] : [];
    }
    const arrayPrefix = prefix ? `${prefix}[]` : "[]";
    return [
      ...new Set(value.flatMap((entry) => collectJsonFields(entry, route, arrayPrefix, depth + 1))),
    ].toSorted();
  }
  const fixedDeviceKeysObject =
    prefix === "device_keys" &&
    ["algorithms", "device_id", "keys", "signatures", "user_id"].some((key) => key in value);
  return Object.entries(value)
    .flatMap(([key, child]) => {
      const safeKey = fixedDeviceKeysObject ? key : normalizeJsonMapKey(key, prefix, route);
      const field = prefix ? `${prefix}.${safeKey}` : safeKey;
      if (
        /^(?:access_token|auth|body|ciphertext|content|file|formatted_body|password|recovery_key|session_data|token|unsigned)$/iu.test(
          key,
        )
      ) {
        return [field];
      }
      const nested = collectJsonFields(child, route, field, depth + 1);
      return nested.length > 0 ? nested : [field];
    })
    .toSorted();
}

function parseJsonBody(body: Buffer, headers: Headers | IncomingHttpHeaders): unknown {
  if (body.byteLength === 0) {
    return undefined;
  }
  const text = body.toString("utf8");
  const firstNonWhitespace = text.trimStart()[0];
  if (!hasJsonContentType(headers) && firstNonWhitespace !== "[" && firstNonWhitespace !== "{") {
    return undefined;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

const MATRIX_QA_STATE_FIELD_MARKERS = new Set([
  "backup",
  "content_uri",
  "device_id",
  "device_keys",
  "device_lists",
  "device_one_time_keys_count",
  "device_unused_fallback_key_types",
  "mimetype",
  "one_time_key",
  "session_data",
]);

function collectStateFieldMarkers(value: unknown, depth = 0): string[] {
  if (depth >= 8 || value === null || typeof value !== "object") {
    return [];
  }
  if (Array.isArray(value)) {
    return [...new Set(value.flatMap((entry) => collectStateFieldMarkers(entry, depth + 1)))];
  }
  const markers = new Set<string>();
  for (const [key, child] of Object.entries(value)) {
    const normalizedKey = key.toLowerCase();
    if (MATRIX_QA_STATE_FIELD_MARKERS.has(normalizedKey)) {
      markers.add(normalizedKey);
    }
    for (const marker of collectStateFieldMarkers(child, depth + 1)) {
      markers.add(marker);
    }
  }
  return [...markers];
}

export function extractStateFieldMarkers(body: Buffer, headers: Headers | IncomingHttpHeaders) {
  const parsed = parseJsonBody(body, headers);
  return parsed === undefined ? [] : collectStateFieldMarkers(parsed);
}

export function buildBodyShape(
  body: Buffer,
  headers: Headers | IncomingHttpHeaders,
  route: string,
): MatrixQaBodyShape {
  if (body.byteLength === 0) {
    return { kind: "empty" };
  }
  const parsed = parseJsonBody(body, headers);
  if (parsed !== undefined) {
    return { kind: "json", fields: collectJsonFields(parsed, route) };
  }
  const contentType =
    headers instanceof Headers
      ? headers.get("content-type")
      : normalizeHeaderValue(headers["content-type"]);
  return contentType?.toLowerCase().startsWith("text/") ? { kind: "text" } : { kind: "binary" };
}

export function extractErrcode(body: Buffer, headers: Headers) {
  const parsed = parseJsonBody(body, headers);
  if (typeof parsed !== "object" || parsed === null) {
    return undefined;
  }
  const errcode = (parsed as { errcode?: unknown }).errcode; // SAFETY: the typeof/non-null check above just confirmed parsed is an object; errcode stays unknown and is narrowed below.
  return typeof errcode === "string" ? errcode : undefined;
}

export function extractNextBatch(body: Buffer, headers: Headers) {
  const parsed = parseJsonBody(body, headers);
  if (typeof parsed !== "object" || parsed === null) {
    return undefined;
  }
  const nextBatch = (parsed as { next_batch?: unknown }).next_batch; // SAFETY: the typeof/non-null check above just confirmed parsed is an object; next_batch stays unknown and is narrowed below.
  return typeof nextBatch === "string" ? nextBatch : undefined;
}
