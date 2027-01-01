/**
 * Shape guards for raw JSONL rows: does this row look like a real, current
 * SessionEntry (as opposed to a legacy/opaque/malformed row readable-state
 * repair must tolerate)?
 */
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { FileEntry, SessionEntry } from "../sessions/index.js";
import type { ResetReason } from "../sessions/session-manager-types.js";

const RESET_REASONS: ReadonlySet<string> = new Set<ResetReason>([
  "new",
  "reset",
  "idle",
  "daily",
  "cron-stale",
]);

export const sessionEntryTypes = new Set<string>([
  "branch_summary",
  "compaction",
  "custom",
  "custom_message",
  "label",
  "message",
  "model_change",
  "reset",
  "session_info",
  "thinking_level_change",
] satisfies SessionEntry["type"][]);

const repairableToolCallContentTypes = new Set([
  "functionCall",
  "function_call",
  "toolCall",
  "toolUse",
  "tool_call",
  "tool_use",
]);

export function isString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

function isTextContent(value: unknown): boolean {
  return (
    isRecord(value) &&
    value.type === "text" &&
    typeof value.text === "string" &&
    isOptionalString(value.textSignature)
  );
}

function isThinkingContent(value: unknown): boolean {
  return (
    isRecord(value) &&
    value.type === "thinking" &&
    typeof value.thinking === "string" &&
    isOptionalString(value.thinkingSignature) &&
    (value.redacted === undefined || typeof value.redacted === "boolean")
  );
}

function isImageContent(value: unknown): boolean {
  return (
    isRecord(value) &&
    value.type === "image" &&
    typeof value.data === "string" &&
    typeof value.mimeType === "string"
  );
}

function hasToolCallId(value: Record<string, unknown>): boolean {
  return (
    isString(value.id) ||
    isString(value.call_id) ||
    isString(value.toolCallId) ||
    isString(value.toolUseId) ||
    isString(value.tool_call_id) ||
    isString(value.tool_use_id)
  );
}

function isToolCallPayload(value: unknown): boolean {
  return value === null || isRecord(value) || typeof value === "string";
}

function isToolCallContent(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.type === "string" &&
    repairableToolCallContentTypes.has(value.type) &&
    hasToolCallId(value) &&
    isString(value.name) &&
    (value.arguments === undefined || isToolCallPayload(value.arguments)) &&
    (value.input === undefined || isToolCallPayload(value.input)) &&
    isOptionalString(value.thoughtSignature)
  );
}

function isPersistedContentBlock(value: unknown): boolean {
  if (!isRecord(value) || !isString(value.type)) {
    return false;
  }
  switch (value.type) {
    case "text":
      return isTextContent(value);
    case "thinking":
      return isThinkingContent(value);
    case "image":
      return isImageContent(value);
    default:
      if (repairableToolCallContentTypes.has(value.type)) {
        return isToolCallContent(value);
      }
      return true;
  }
}

function isUserContent(value: unknown): boolean {
  return (
    typeof value === "string" ||
    (Array.isArray(value) && value.every((item) => isPersistedContentBlock(item)))
  );
}

function isAssistantContent(value: unknown): boolean {
  return (
    typeof value === "string" ||
    (Array.isArray(value) && value.every((item) => isPersistedContentBlock(item)))
  );
}

function isToolResultContent(value: unknown): boolean {
  return Array.isArray(value) && value.every((item) => isPersistedContentBlock(item));
}

function isOptionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === "boolean";
}

function isBashExecutionMessage(value: Record<string, unknown>): boolean {
  return (
    isString(value.command) &&
    typeof value.output === "string" &&
    (value.exitCode === undefined || typeof value.exitCode === "number") &&
    typeof value.cancelled === "boolean" &&
    typeof value.truncated === "boolean" &&
    isOptionalString(value.fullOutputPath) &&
    isOptionalBoolean(value.excludeFromContext)
  );
}

function isAgentMessage(value: unknown): boolean {
  if (!isRecord(value)) {
    return false;
  }
  switch (value.role) {
    case "assistant":
      return isAssistantContent(value.content);
    case "bashExecution":
      return isBashExecutionMessage(value);
    case "custom":
      return isString(value.customType) && isUserContent(value.content);
    case "toolResult":
      return (
        isString(value.toolCallId) &&
        isString(value.toolName) &&
        typeof value.isError === "boolean" &&
        isToolResultContent(value.content)
      );
    case "user":
      return isUserContent(value.content);
    default:
      return false;
  }
}

function hasSessionEntryBase(entry: FileEntry): boolean {
  // SAFETY: narrowing a raw JSONL row to probe optional base fields; every read below is type-guarded.
  const candidate = entry as {
    id?: unknown;
    parentId?: unknown;
    timestamp?: unknown;
  };
  return (
    isString(candidate.id) &&
    (candidate.parentId === undefined ||
      candidate.parentId === null ||
      isString(candidate.parentId)) &&
    (candidate.timestamp === undefined || isString(candidate.timestamp))
  );
}

export function isSessionEntry(entry: FileEntry): entry is SessionEntry {
  if (
    entry.type === "session" ||
    !sessionEntryTypes.has(entry.type) ||
    !hasSessionEntryBase(entry)
  ) {
    return false;
  }
  switch (entry.type) {
    case "branch_summary": {
      // SAFETY: entry.type narrowed the discriminant above; reads only the branch_summary-specific fields.
      const candidate = entry as { fromId?: unknown; summary?: unknown };
      return isString(candidate.fromId) && typeof candidate.summary === "string";
    }
    case "compaction": {
      // SAFETY: entry.type narrowed the discriminant above; reads only the compaction-specific fields.
      const candidate = entry as {
        firstKeptEntryId?: unknown;
        summary?: unknown;
        tokensBefore?: unknown;
      };
      return (
        isString(candidate.firstKeptEntryId) &&
        typeof candidate.summary === "string" &&
        typeof candidate.tokensBefore === "number"
      );
    }
    case "custom":
      // SAFETY: entry.type narrowed the discriminant above; customType is the only custom-specific field.
      return isString((entry as { customType?: unknown }).customType);
    case "custom_message": {
      // SAFETY: entry.type narrowed the discriminant above; reads only the custom_message-specific fields.
      const candidate = entry as {
        content?: unknown;
        customType?: unknown;
        display?: unknown;
      };
      return (
        isString(candidate.customType) &&
        isUserContent(candidate.content) &&
        typeof candidate.display === "boolean"
      );
    }
    case "label": {
      // SAFETY: entry.type narrowed the discriminant above; reads only the label-specific fields.
      const candidate = entry as { label?: unknown; targetId?: unknown };
      return (
        isString(candidate.targetId) &&
        (candidate.label === undefined || typeof candidate.label === "string")
      );
    }
    case "message": {
      // SAFETY: entry.type narrowed the discriminant above; message is validated by isAgentMessage below.
      return isAgentMessage((entry as { message?: unknown }).message);
    }
    case "model_change": {
      // SAFETY: entry.type narrowed the discriminant above; reads only the model_change-specific fields.
      const candidate = entry as { modelId?: unknown; provider?: unknown };
      return isString(candidate.provider) && isString(candidate.modelId);
    }
    case "reset": {
      // SAFETY: both fields are validated below; reason is checked against the closed ResetReason set.
      const candidate = entry as { firstKeptEntryId?: unknown; reason?: unknown };
      return (
        isString(candidate.reason) &&
        RESET_REASONS.has(candidate.reason) &&
        (candidate.firstKeptEntryId === undefined || isString(candidate.firstKeptEntryId))
      );
    }
    case "session_info": {
      // SAFETY: entry.type narrowed the discriminant above; name is the only session_info-specific field.
      const candidate = entry as { name?: unknown };
      return candidate.name === undefined || typeof candidate.name === "string";
    }
    case "thinking_level_change":
      // SAFETY: entry.type narrowed the discriminant above; thinkingLevel is the only specific field.
      return isString((entry as { thinkingLevel?: unknown }).thinkingLevel);
  }
  return false;
}
