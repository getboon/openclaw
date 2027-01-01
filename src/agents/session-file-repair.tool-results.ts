/**
 * Backfills synthetic tool-result entries for assistant turns whose tool
 * calls never got a persisted result — Code Mode responses transport calls
 * and the `message` tool's transcript-only delivery-mirror follow-up — so a
 * replayed transcript never presents a dangling tool call.
 */
import { randomUUID } from "node:crypto";
import type { AgentMessage } from "./runtime/index.js";
import type { SessionMessageEntry } from "./session-file-repair.entries.js";
import { makeMissingToolResult } from "./session-transcript-repair.js";
import { extractToolCallsFromAssistant, extractToolResultId } from "./tool-call-id.js";

function isCodeModeToolCallRepairCandidate(entry: unknown): entry is SessionMessageEntry {
  if (!entry || typeof entry !== "object") {
    return false;
  }
  // SAFETY: narrowing an unvalidated parsed-JSONL entry before testing it for the Code Mode repair-candidate shape this predicate classifies.
  const record = entry as { type?: unknown; message?: unknown };
  if (record.type !== "message" || !record.message || typeof record.message !== "object") {
    return false;
  }
  // SAFETY: narrowing for field inspection only; every field below is re-checked before use.
  const message = record.message as {
    role?: unknown;
    api?: unknown;
    provider?: unknown;
    stopReason?: unknown;
  };
  return (
    message.role === "assistant" &&
    message.api === "openai-chatgpt-responses" &&
    message.provider === "openai" &&
    message.stopReason !== "error" &&
    message.stopReason !== "aborted"
  );
}

function normalizeTrimmedString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function isOpenAIResponsesReplayApi(value: unknown): boolean {
  const api = normalizeTrimmedString(value);
  return (
    api === "openai-responses" ||
    api === "azure-openai-responses" ||
    api === "openai-codex-responses"
  );
}

function isTranscriptOnlyDeliveryMirrorEntry(entry: unknown): boolean {
  if (!entry || typeof entry !== "object") {
    return false;
  }
  // SAFETY: narrowing an unvalidated parsed-JSONL entry before testing it for the transcript-only delivery-mirror shape this predicate classifies.
  const record = entry as { type?: unknown; message?: unknown };
  if (record.type !== "message" || !record.message || typeof record.message !== "object") {
    return false;
  }
  // SAFETY: narrowing for field inspection only; every field below is re-checked before use.
  const message = record.message as { role?: unknown; provider?: unknown; model?: unknown };
  return (
    message.role === "assistant" &&
    normalizeTrimmedString(message.provider) === "openclaw" &&
    (normalizeTrimmedString(message.model) === "delivery-mirror" ||
      normalizeTrimmedString(message.model) === "gateway-injected")
  );
}

function isResponsesMessageToolRepairCandidate(entry: unknown): entry is SessionMessageEntry {
  if (!entry || typeof entry !== "object") {
    return false;
  }
  // SAFETY: narrowing an unvalidated parsed-JSONL entry before testing it for the Responses message-tool repair-candidate shape this predicate classifies.
  const record = entry as { type?: unknown; message?: unknown };
  if (record.type !== "message" || !record.message || typeof record.message !== "object") {
    return false;
  }
  // SAFETY: narrowing for field inspection only; every field below is re-checked before use.
  const message = record.message as {
    role?: unknown;
    api?: unknown;
    stopReason?: unknown;
  };
  return (
    message.role === "assistant" &&
    isOpenAIResponsesReplayApi(message.api) &&
    message.stopReason !== "error" &&
    message.stopReason !== "aborted"
  );
}

function isMessageToolCallName(value: unknown): boolean {
  return normalizeTrimmedString(value).toLowerCase() === "message";
}

function findNextSessionMessageEntry(
  entries: unknown[],
  startIndex: number,
): SessionMessageEntry | undefined {
  for (let i = startIndex + 1; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry || typeof entry !== "object") {
      continue;
    }
    // SAFETY: narrowing an unvalidated parsed-JSONL entry to test its shape before returning it typed below.
    const record = entry as { type?: unknown; message?: unknown };
    if (record.type === "message" && record.message && typeof record.message === "object") {
      // SAFETY: the shape was just confirmed by the condition above; callers only read message/id fields, re-checking them as needed.
      return entry as SessionMessageEntry;
    }
  }
  return undefined;
}

/**
 * Counts persisted results per tool-call ID rather than a presence Set. IDs are
 * normally provider-unique, but corrupted transcripts can repeat one across
 * distinct tool calls; a Set would let one earlier persisted result mask every
 * later occurrence of the same ID as already satisfied.
 */
function collectPersistedToolResultIds(entries: unknown[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") {
      continue;
    }
    // SAFETY: narrowing an unvalidated parsed-JSONL entry before filtering for persisted message envelopes.
    const record = entry as { type?: unknown; message?: unknown };
    if (record.type !== "message" || !record.message || typeof record.message !== "object") {
      continue;
    }
    // SAFETY: the role field is re-checked immediately below before any tool-result-specific field is read.
    const message = record.message as AgentMessage;
    if (message.role !== "toolResult") {
      continue;
    }
    const id = extractToolResultId(message);
    if (id) {
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
  }
  return counts;
}

function hasUnclaimedPersistedResult(remaining: Map<string, number>, id: string): boolean {
  const count = remaining.get(id) ?? 0;
  if (count <= 0) {
    return false;
  }
  remaining.set(id, count - 1);
  return true;
}

function makeSyntheticToolResultEntry(params: {
  parent: SessionMessageEntry;
  toolCallId: string;
  toolName?: string;
}): SessionMessageEntry {
  const message = makeMissingToolResult({
    toolCallId: params.toolCallId,
    toolName: params.toolName,
    text: "aborted",
  });
  return {
    type: "message",
    id: `repair-${randomUUID()}`,
    parentId: typeof params.parent.id === "string" ? params.parent.id : undefined,
    timestamp: new Date().toISOString(),
    // SAFETY: makeMissingToolResult's AgentMessage return and SessionMessageEntry's serialized message field describe the same wire shape under different nominal types.
    message: message as unknown as SessionMessageEntry["message"],
  };
}

export function insertMissingCodeModeToolResults(
  entries: unknown[],
  existingResultIds: ReadonlySet<string> = new Set(),
): {
  entries: unknown[];
  insertedToolResults: number;
  resultIds: Set<string>;
} {
  const persistedResultCounts = collectPersistedToolResultIds(entries);
  const resultIds = new Set(existingResultIds);
  for (const id of persistedResultCounts.keys()) {
    resultIds.add(id);
  }
  let insertedToolResults = 0;
  const out: unknown[] = [];

  for (const entry of entries) {
    out.push(entry);
    if (!isCodeModeToolCallRepairCandidate(entry)) {
      continue;
    }
    const toolCalls = extractToolCallsFromAssistant(
      // SAFETY: isCodeModeToolCallRepairCandidate already confirmed message.role === "assistant" above; extractToolCallsFromAssistant's stricter param type has no shared ancestor with the loose entry type.
      entry.message as unknown as Extract<AgentMessage, { role: "assistant" }>,
    );
    for (const toolCall of toolCalls) {
      if (
        existingResultIds.has(toolCall.id) ||
        hasUnclaimedPersistedResult(persistedResultCounts, toolCall.id)
      ) {
        continue;
      }
      out.push(
        makeSyntheticToolResultEntry({
          parent: entry,
          toolCallId: toolCall.id,
          toolName: toolCall.name,
        }),
      );
      resultIds.add(toolCall.id);
      insertedToolResults += 1;
    }
  }

  return {
    entries: insertedToolResults > 0 ? out : entries,
    insertedToolResults,
    resultIds,
  };
}

export function insertMissingMessageToolDeliveryMirrorResults(
  entries: unknown[],
  existingResultIds: ReadonlySet<string> = new Set(),
): {
  entries: unknown[];
  insertedToolResults: number;
  resultIds: Set<string>;
} {
  const persistedResultCounts = collectPersistedToolResultIds(entries);
  const resultIds = new Set(existingResultIds);
  for (const id of persistedResultCounts.keys()) {
    resultIds.add(id);
  }
  let insertedToolResults = 0;
  const out: unknown[] = [];

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    out.push(entry);
    if (!isResponsesMessageToolRepairCandidate(entry)) {
      continue;
    }
    const mirror = findNextSessionMessageEntry(entries, i);
    // SAFETY: narrowing the candidate's own id for the mirror-parent linkage check below.
    const entryId = (entry as { id?: unknown }).id;
    // SAFETY: narrowing the mirror candidate's parentId before comparing against entryId.
    const mirrorParentId = mirror ? (mirror as { parentId?: unknown }).parentId : undefined;
    if (
      !isTranscriptOnlyDeliveryMirrorEntry(mirror) ||
      typeof entryId !== "string" ||
      mirrorParentId !== entryId
    ) {
      continue;
    }
    const toolCalls = extractToolCallsFromAssistant(
      // SAFETY: isResponsesMessageToolRepairCandidate already confirmed message.role === "assistant" above; extractToolCallsFromAssistant's stricter param type has no shared ancestor with the loose entry type.
      entry.message as unknown as Extract<AgentMessage, { role: "assistant" }>,
    );
    for (const toolCall of toolCalls) {
      if (
        !isMessageToolCallName(toolCall.name) ||
        existingResultIds.has(toolCall.id) ||
        hasUnclaimedPersistedResult(persistedResultCounts, toolCall.id)
      ) {
        continue;
      }
      out.push(
        makeSyntheticToolResultEntry({
          parent: entry,
          toolCallId: toolCall.id,
          toolName: toolCall.name,
        }),
      );
      resultIds.add(toolCall.id);
      insertedToolResults += 1;
    }
  }

  return {
    entries: insertedToolResults > 0 ? out : entries,
    insertedToolResults,
    resultIds,
  };
}
