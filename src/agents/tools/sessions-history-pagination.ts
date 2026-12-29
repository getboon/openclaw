/**
 * Message-anchoring and pagination-metadata helpers for sessions_history.
 */
import { asPositiveSafeInteger } from "@openclaw/normalization-core/number-coercion";
import { capArrayByJsonBytes } from "../../gateway/session-transcript-readers.js";
import { jsonUtf8Bytes } from "../../infra/json-utf8-bytes.js";

export type ChatHistoryPaginationMetadata = {
  offset?: number;
  nextOffset?: number;
  hasMore?: boolean;
  totalMessages?: number;
};

export function readHistoryMessageSeq(message: unknown): number | undefined {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return undefined;
  }
  // SAFETY: typeof+Array.isArray narrows `unknown` to a non-null, non-array object, not to a keyable record; this reads the optional __openclaw annotation field.
  const meta = (message as Record<string, unknown>)["__openclaw"];
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
    return undefined;
  }
  // SAFETY: typeof+Array.isArray narrows `meta` to a non-null, non-array object, not to a keyable record; this reads the optional seq field off the annotation.
  const seq = (meta as Record<string, unknown>).seq;
  return asPositiveSafeInteger(seq);
}

export function readHistoryMessageId(message: unknown): string | undefined {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return undefined;
  }
  // SAFETY: typeof+Array.isArray narrows `unknown` to a non-null, non-array object, not to a keyable record; this reads the optional __openclaw annotation field.
  const meta = (message as Record<string, unknown>)["__openclaw"];
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
    return undefined;
  }
  // SAFETY: typeof+Array.isArray narrows `meta` to a non-null, non-array object, not to a keyable record; this reads the optional id field off the annotation.
  const id = (meta as Record<string, unknown>).id;
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

export function capSessionsHistoryAroundMessage(
  items: unknown[],
  messageId: string,
  maxBytes: number,
): { items: unknown[]; bytes: number } {
  const anchorIndex = items.findIndex((item) => readHistoryMessageId(item) === messageId);
  if (anchorIndex === -1) {
    return capArrayByJsonBytes(items, maxBytes);
  }

  let start = anchorIndex;
  let end = anchorIndex + 1;
  let cappedItems = items.slice(start, end);
  let bytes = jsonUtf8Bytes(cappedItems);
  let canGrowOlder = start > 0;
  let canGrowNewer = end < items.length;
  while (canGrowOlder || canGrowNewer) {
    if (canGrowOlder) {
      const candidate = items.slice(start - 1, end);
      const candidateBytes = jsonUtf8Bytes(candidate);
      if (candidateBytes <= maxBytes) {
        start -= 1;
        cappedItems = candidate;
        bytes = candidateBytes;
      } else {
        canGrowOlder = false;
      }
    }
    canGrowOlder &&= start > 0;

    if (canGrowNewer) {
      const candidate = items.slice(start, end + 1);
      const candidateBytes = jsonUtf8Bytes(candidate);
      if (candidateBytes <= maxBytes) {
        end += 1;
        cappedItems = candidate;
        bytes = candidateBytes;
      } else {
        canGrowNewer = false;
      }
    }
    canGrowNewer &&= end < items.length;
  }
  return { items: cappedItems, bytes };
}

export function buildSessionsHistoryOmittedPlaceholder(source: unknown): Record<string, unknown> {
  const seq = readHistoryMessageSeq(source);
  const id = readHistoryMessageId(source);
  return {
    role: "assistant",
    content: "[sessions_history omitted: message too large]",
    ...(seq !== undefined || id !== undefined
      ? {
          __openclaw: {
            ...(seq !== undefined ? { seq } : {}),
            ...(id !== undefined ? { id } : {}),
          },
        }
      : {}),
  };
}

export function resolveSessionsHistoryPaginationMetadata(params: {
  messages: unknown[];
  result: ChatHistoryPaginationMetadata | undefined;
  requestedOffset: number | undefined;
  requestedMessageId: string | undefined;
}): ChatHistoryPaginationMetadata {
  const result = params.result;
  if (params.requestedMessageId) {
    return typeof result?.totalMessages === "number" ? { totalMessages: result.totalMessages } : {};
  }
  const offset =
    typeof result?.offset === "number"
      ? result.offset
      : params.requestedOffset !== undefined
        ? params.requestedOffset
        : undefined;
  if (offset === undefined) {
    return {};
  }

  const totalMessages =
    typeof result?.totalMessages === "number" ? result.totalMessages : undefined;
  if (totalMessages === undefined) {
    return {
      offset,
      ...(typeof result?.nextOffset === "number" ? { nextOffset: result.nextOffset } : {}),
      ...(typeof result?.hasMore === "boolean" ? { hasMore: result.hasMore } : {}),
    };
  }

  // Respect Gateway replay cursors and this tool's own byte cap while always advancing.
  const seq = params.messages
    .map((message) => readHistoryMessageSeq(message))
    .find((value): value is number => typeof value === "number");
  const gatewayOffset = result?.nextOffset;
  const nextOffset =
    seq === undefined
      ? gatewayOffset
      : Math.max(offset + 1, Math.min(gatewayOffset ?? totalMessages, totalMessages - seq + 1));
  const hasMore =
    nextOffset !== undefined
      ? nextOffset < totalMessages
      : typeof result?.hasMore === "boolean"
        ? result.hasMore
        : undefined;
  return {
    offset,
    ...(hasMore === true && nextOffset !== undefined ? { nextOffset } : {}),
    ...(hasMore !== undefined ? { hasMore } : {}),
    totalMessages,
  };
}
