/** Builds compact prompt notes for inbound media attachments. */
import path from "node:path";
import { basenameFromAnyPath } from "@openclaw/media-core/file-name";
import { isAudioFileName } from "@openclaw/media-core/mime";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { normalizeMediaFacts, type MediaFact } from "../media/media-facts.js";
import { getMediaDir } from "../media/store.js";
import type {
  InboundMediaFailure,
  InboundMediaFailureReason,
  RuntimeMsgContext as MsgContext,
} from "./templating.js";

function stripDarwinPrivatePrefix(value: string): string {
  return value.startsWith("/private/var/") ? value.slice("/private".length) : value;
}

function normalizeManagedInboundMediaRef(value: string): string {
  if (!path.isAbsolute(value)) {
    return value;
  }
  const mediaDir = stripDarwinPrivatePrefix(path.resolve(getMediaDir()));
  const candidate = stripDarwinPrivatePrefix(path.resolve(value));
  const inboundDir = path.join(mediaDir, "inbound");
  const relativeToInbound = path.relative(inboundDir, candidate);
  // Keeps the per-turn note compact/deterministic and matches the exact
  // scheme boon-pdf-prep's parsePdfRefs expects. The real directory this
  // resolves to is named once, statically, in buildAttachmentsSection.
  if (
    !relativeToInbound ||
    relativeToInbound.startsWith("..") ||
    path.isAbsolute(relativeToInbound)
  ) {
    return value;
  }
  return `media://inbound/${path.basename(candidate)}`;
}

/**
 * Strips control characters/newlines and closing brackets from a value
 * before it's interpolated into prompt or chat text. Exported so
 * inbound-media-failure-notice.ts's user-facing copy stays consistent with
 * this module's model-facing copy for the same untrusted, user-controlled
 * attachment filename.
 */
export function sanitizeInlineMediaNoteValue(value: string | undefined): string {
  const trimmed = value?.trim();
  if (!trimmed) {
    return "";
  }
  return normalizeManagedInboundMediaRef(trimmed)
    .replace(/[\p{Cc}\]]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function formatMediaAttachedLine(params: {
  fact: MediaFact;
  index?: number;
  total?: number;
}): string {
  const prefix =
    typeof params.index === "number" && typeof params.total === "number"
      ? `[media attached ${params.index}/${params.total}: `
      : "[media attached: ";
  const pathValue = sanitizeInlineMediaNoteValue(params.fact.path);
  const typeRaw = sanitizeInlineMediaNoteValue(params.fact.contentType ?? params.fact.kind);
  const typePart = typeRaw ? ` (${typeRaw})` : "";
  const urlRaw = sanitizeInlineMediaNoteValue(params.fact.url);
  // When the channel mirrors the local path into the fact URL (Telegram album
  // media is the canonical case), rendering ` | ${url}` adds no information
  // and clutters the prompt with `path | path` duplication (issue #47587).
  const urlPart = urlRaw && urlRaw !== pathValue ? ` | ${urlRaw}` : "";
  const fileName = truncateUtf16Safe(
    sanitizeInlineMediaNoteValue(basenameFromAnyPath(params.fact.fileName ?? "")),
    256,
  );
  const fileNamePart = fileName ? ` ${JSON.stringify(fileName)}` : "";
  return `${prefix}${pathValue}${typePart}${urlPart}${fileNamePart}]`;
}

// WebM is ambiguous, while WMA and ALAC do not have canonical extension mappings.
const AUDIO_EXTENSIONS_WITHOUT_CANONICAL_MIME = [".webm", ".wma", ".alac"] as const;

function isAudioPath(pathLocal: string | undefined): boolean {
  if (!pathLocal) {
    return false;
  }
  if (isAudioFileName(pathLocal)) {
    return true;
  }
  const lower = normalizeLowercaseStringOrEmpty(pathLocal);
  return AUDIO_EXTENSIONS_WITHOUT_CANONICAL_MIME.some((extension) => lower.endsWith(extension));
}

// Model-facing phrase per closed failure reason. Keyed as a Record so adding
// a reason to InboundMediaFailureReason is a compile error here until this
// map handles it too — the same discipline applies to the user-facing copy
// table in inbound-media-failure-notice.ts.
const MEDIA_FAILURE_REASON_TEXT: Record<InboundMediaFailureReason, string> = {
  too_large: "file too large",
  expired_link: "download link expired",
  fetch_failed: "download failed",
  over_file_limit: "too many files attached",
  unavailable: "temporarily unavailable",
  timed_out: "download timed out",
};

function formatMediaFailureLine(failure: InboundMediaFailure): string {
  const name = sanitizeInlineMediaNoteValue(failure.name) || "file";
  const reasonText = MEDIA_FAILURE_REASON_TEXT[failure.reason];
  return `[attachment not delivered: "${name}" (${reasonText})]`;
}

function isValidAttachmentIndex(index: number, attachmentCount: number): boolean {
  return Number.isSafeInteger(index) && index >= 0 && index < attachmentCount;
}

function collectTranscribedAudioAttachmentIndices(
  ctx: MsgContext,
  attachmentCount: number,
): Set<number> {
  // Only audio transcription should suppress the raw attachment in prompt notes.
  // Image/video descriptions are lossy derived context, so the original attachment
  // must stay available to multimodal models and downstream tools.
  const transcribedAudioIndices = new Set<number>();
  if (Array.isArray(ctx.MediaUnderstanding)) {
    for (const output of ctx.MediaUnderstanding) {
      if (
        output.kind === "audio.transcription" &&
        isValidAttachmentIndex(output.attachmentIndex, attachmentCount)
      ) {
        transcribedAudioIndices.add(output.attachmentIndex);
      }
    }
  }
  if (Array.isArray(ctx.MediaUnderstandingDecisions)) {
    for (const decision of ctx.MediaUnderstandingDecisions) {
      if (decision.capability !== "audio" || decision.outcome !== "success") {
        continue;
      }
      for (const attachment of decision.attachments) {
        if (
          attachment.chosen?.outcome === "success" &&
          isValidAttachmentIndex(attachment.attachmentIndex, attachmentCount)
        ) {
          transcribedAudioIndices.add(attachment.attachmentIndex);
        }
      }
    }
  }
  return transcribedAudioIndices;
}

function collectDescribedImageAttachmentIndices(ctx: MsgContext): Set<number> {
  return new Set(
    ctx.MediaUnderstanding?.flatMap((output) =>
      output.kind === "image.description" ? [output.attachmentIndex] : [],
    ) ?? [],
  );
}

type InboundMediaNoteProjection = {
  text?: string;
  media: MediaFact[];
  /** Original ctx.media fact positions aligned with `media`, for index-based identity. */
  mediaIndexes?: number[];
};

/** Formats prompt-visible attachment text and retains facts that still need native hydration. */
export function buildInboundMediaNoteProjection(ctx: MsgContext): InboundMediaNoteProjection {
  const facts = normalizeMediaFacts(ctx.media);
  const entries = facts.flatMap((fact, index) => {
    const mediaPath = fact.path?.trim() ?? "";
    return mediaPath || fact.url?.trim()
      ? [
          {
            fact,
            path: mediaPath,
            index,
          },
        ]
      : [];
  });
  // Failures are unaligned with media facts (see InboundMediaFailure) — render them
  // even when entries is empty (a total failure), so the model is never left
  // with zero signal that an attachment was expected.
  const failureLines = (ctx.MediaFailures ?? []).map(formatMediaFailureLine);
  if (entries.length === 0) {
    return failureLines.length > 0
      ? { text: failureLines.join("\n"), media: [], mediaIndexes: [] }
      : { media: [], mediaIndexes: [] };
  }

  const transcribedAudioIndices = collectTranscribedAudioAttachmentIndices(ctx, facts.length);
  const hasTranscript = Boolean(ctx.Transcript?.trim());
  // Transcript alone does not identify an attachment index; only use it as a fallback
  // when there is a single attachment to avoid stripping unrelated audio files.
  const canStripSingleAttachmentByTranscript = hasTranscript && facts.length === 1;

  const visibleEntries = entries.filter((entry) => {
    // Strip audio attachments when transcription succeeded - the transcript is already
    // available in the context, raw audio binary would only waste tokens (issue #4197)
    const normalizedType = normalizeLowercaseStringOrEmpty(
      entry.fact.contentType ?? entry.fact.kind,
    );
    const isAudioByMime = normalizedType === "audio" || normalizedType.startsWith("audio/");
    const isAudioEntry = entry.fact.kind === "audio" || isAudioPath(entry.path) || isAudioByMime;
    if (!isAudioEntry) {
      return true;
    }
    if (
      entry.fact.transcribed === true ||
      transcribedAudioIndices.has(entry.index) ||
      (canStripSingleAttachmentByTranscript && entry.index === 0)
    ) {
      return false;
    }
    return true;
  });
  if (visibleEntries.length === 0) {
    return failureLines.length > 0
      ? { text: failureLines.join("\n"), media: [], mediaIndexes: [] }
      : { media: [], mediaIndexes: [] };
  }
  const describedImageIndices = collectDescribedImageAttachmentIndices(ctx);
  const media = visibleEntries.map((entry) => ({
    ...entry.fact,
    ...(describedImageIndices.has(entry.index) ? { hydrationSuppressed: true } : {}),
  }));
  const mediaIndexes = visibleEntries.map((entry) => entry.index);
  const firstVisibleEntry = visibleEntries[0];
  if (visibleEntries.length === 1 && firstVisibleEntry) {
    return {
      text: [formatMediaAttachedLine({ fact: firstVisibleEntry.fact }), ...failureLines].join(
        "\n",
      ),
      media,
      mediaIndexes,
    };
  }

  const count = visibleEntries.length;
  const lines: string[] = [`[media attached: ${count} files]`];
  for (const [idx, entry] of visibleEntries.entries()) {
    lines.push(
      formatMediaAttachedLine({
        fact: entry.fact,
        index: idx + 1,
        total: count,
      }),
    );
  }
  lines.push(...failureLines);
  return { text: lines.join("\n"), media, mediaIndexes };
}
