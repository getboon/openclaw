/**
 * Per-line JSONL entry repair: detects structurally invalid message entries,
 * error-stopped assistant turns with empty content, corrupted inline image
 * blocks, and blank user turns, producing the rewritten/dropped entry for
 * `session-file-repair.ts`'s line-by-line pass.
 */
import { sanitizeInlineImageBase64 } from "@openclaw/media-core/inline-image-data-url";
import { STREAM_ERROR_FALLBACK_TEXT } from "./stream-message-shared.js";

/**
 * Placeholder for blank user messages.
 * Preserves the user turn so strict providers that require at least one user
 * message do not reject the transcript.
 */
const BLANK_USER_FALLBACK_TEXT = "(continue)";
const CORRUPTED_IMAGE_FALLBACK_TEXT = "[image omitted: corrupted base64 payload]";

export type SessionMessageEntry = {
  type: "message";
  message: { role: string; content?: unknown } & Record<string, unknown>;
} & Record<string, unknown>;

export function isSessionHeader(entry: unknown): entry is { type: string; id: string } {
  if (!entry || typeof entry !== "object") {
    return false;
  }
  // SAFETY: narrowing an unvalidated parsed-JSONL entry before shape inspection; callers only act on the narrowed fields, never trust them structurally.
  const record = entry as { type?: unknown; id?: unknown };
  return record.type === "session" && typeof record.id === "string" && record.id.length > 0;
}

/**
 * Detect a `type: "message"` entry whose `message.role` is missing, `null`, or
 * not a non-empty string. Such entries surface in the wild as "null role"
 * JSONL corruption (e.g. #77228 reported transcripts that contained 935+
 * entries with null roles after an earlier failure). They cannot be replayed
 * to any provider — every provider router branches on `message.role` — and
 * preserving them through repair just relocates the corruption from the
 * original file into the post-repair file. Treat them as malformed lines:
 * drop during repair so the cleaned transcript no longer carries them.
 */
export function isStructurallyInvalidMessageEntry(entry: unknown): boolean {
  if (!entry || typeof entry !== "object") {
    return false;
  }
  // SAFETY: narrowing an unvalidated parsed-JSONL entry before checking for the exact "null role" corruption shape this function exists to detect.
  const record = entry as { type?: unknown; message?: unknown };
  if (record.type !== "message") {
    return false;
  }
  if (!record.message || typeof record.message !== "object") {
    return true;
  }
  // SAFETY: role is read only to test it, never assumed valid — the function's whole job is classifying a missing/invalid role.
  const role = (record.message as { role?: unknown }).role;
  return typeof role !== "string" || role.trim().length === 0;
}

export function isAssistantEntryWithEmptyContent(entry: unknown): entry is SessionMessageEntry {
  if (!entry || typeof entry !== "object") {
    return false;
  }
  // SAFETY: narrowing an unvalidated parsed-JSONL entry before checking for the error-stopped empty-content shape this predicate classifies.
  const record = entry as { type?: unknown; message?: unknown };
  if (record.type !== "message" || !record.message || typeof record.message !== "object") {
    return false;
  }
  // SAFETY: narrowing for field inspection only; every field below is re-checked before use.
  const message = record.message as {
    role?: unknown;
    content?: unknown;
    stopReason?: unknown;
  };
  if (message.role !== "assistant") {
    return false;
  }
  if (!Array.isArray(message.content) || message.content.length !== 0) {
    return false;
  }
  // Only error stops — clean stops with empty content (NO_REPLY path) are
  // valid silent replies that must not be overwritten with synthetic text.
  return message.stopReason === "error";
}

export function rewriteAssistantEntryWithEmptyContent(
  entry: SessionMessageEntry,
): SessionMessageEntry {
  return {
    ...entry,
    message: {
      ...entry.message,
      content: [{ type: "text", text: STREAM_ERROR_FALLBACK_TEXT }],
    },
  };
}

function isImageMimeType(value: unknown): value is string {
  return typeof value === "string" && /^image\//iu.test(value.trim());
}

function containsNonAscii(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) > 0x7f) {
      return true;
    }
  }
  return false;
}

function isCorruptedImageContentBlock(block: unknown): boolean {
  if (!block || typeof block !== "object" || Array.isArray(block)) {
    return false;
  }
  // SAFETY: narrowing an unvalidated content block before testing it for the corrupted-image shape this predicate detects.
  const record = block as {
    type?: unknown;
    data?: unknown;
    mimeType?: unknown;
    mediaType?: unknown;
    media_type?: unknown;
  };
  if (record.type !== "image" || typeof record.data !== "string") {
    return false;
  }
  const mimeType = [record.mimeType, record.mediaType, record.media_type].find(isImageMimeType);
  if (!mimeType) {
    return false;
  }
  return (
    containsNonAscii(record.data) ||
    sanitizeInlineImageBase64({ base64: record.data, mimeType }) === undefined
  );
}

export function repairEntryWithCorruptedImageBlocks(entry: SessionMessageEntry): {
  entry: SessionMessageEntry;
  removedCorruptedImageBlocks: number;
} {
  const content = entry.message.content;
  if (!Array.isArray(content)) {
    return { entry, removedCorruptedImageBlocks: 0 };
  }

  let removedCorruptedImageBlocks = 0;
  const nextContent = content.map((block) => {
    if (!isCorruptedImageContentBlock(block)) {
      return block;
    }
    removedCorruptedImageBlocks += 1;
    return { type: "text", text: CORRUPTED_IMAGE_FALLBACK_TEXT };
  });
  if (removedCorruptedImageBlocks === 0) {
    return { entry, removedCorruptedImageBlocks: 0 };
  }
  return {
    entry: {
      ...entry,
      message: {
        ...entry.message,
        content: nextContent,
      },
    },
    removedCorruptedImageBlocks,
  };
}

type UserEntryRepair =
  | { kind: "drop" }
  | { kind: "rewrite"; entry: SessionMessageEntry }
  | { kind: "keep" };

export function repairUserEntryWithBlankTextContent(entry: SessionMessageEntry): UserEntryRepair {
  const content = entry.message.content;
  if (typeof content === "string") {
    if (content.trim()) {
      return { kind: "keep" };
    }
    return {
      kind: "rewrite",
      entry: {
        ...entry,
        message: {
          ...entry.message,
          content: BLANK_USER_FALLBACK_TEXT,
        },
      },
    };
  }
  if (!Array.isArray(content)) {
    return { kind: "keep" };
  }

  let touched = false;
  const nextContent = content.filter((block) => {
    if (!block || typeof block !== "object") {
      return true;
    }
    // SAFETY: narrowing an unvalidated content block to test its type before filtering blank text blocks.
    if ((block as { type?: unknown }).type !== "text") {
      return true;
    }
    // SAFETY: narrowing the same unvalidated content block to read its text field, re-checked as a string below.
    const text = (block as { text?: unknown }).text;
    if (typeof text !== "string" || text.trim().length > 0) {
      return true;
    }
    touched = true;
    return false;
  });
  if (nextContent.length === 0) {
    return {
      kind: "rewrite",
      entry: {
        ...entry,
        message: {
          ...entry.message,
          content: [{ type: "text", text: BLANK_USER_FALLBACK_TEXT }],
        },
      },
    };
  }
  if (!touched) {
    return { kind: "keep" };
  }
  return {
    kind: "rewrite",
    entry: {
      ...entry,
      message: {
        ...entry.message,
        content: nextContent,
      },
    },
  };
}
