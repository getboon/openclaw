/**
 * Reconstructs a readable branch from raw transcript rows, repairing parent
 * links through rejected (malformed, opaque, or superseded) entries so usable
 * history survives partially written or migrated transcripts.
 */
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { isSessionTranscriptSideAppendEntry } from "../../config/sessions/transcript-tree.js";
import type { FileEntry, SessionEntry } from "../sessions/index.js";
import { isSessionEntry, isString, sessionEntryTypes } from "./transcript-entry-validation.js";

function parseLeafControlEntry(entry: unknown):
  | {
      id: string;
      parentId: string | null;
      targetId: string | null;
      appendParentId?: string | null;
      appendMode?: "side";
    }
  | undefined {
  if (!isRecord(entry) || entry.type !== "leaf") {
    return undefined;
  }
  // SAFETY: entry.type narrowed the discriminant above; every field is validated below before use.
  const candidate = entry as {
    id?: unknown;
    parentId?: unknown;
    targetId?: unknown;
    appendParentId?: unknown;
    appendMode?: unknown;
    timestamp?: unknown;
  };
  if (
    !isString(candidate.id) ||
    (candidate.parentId !== undefined &&
      candidate.parentId !== null &&
      !isString(candidate.parentId)) ||
    (candidate.timestamp !== undefined && !isString(candidate.timestamp)) ||
    (candidate.targetId !== null && typeof candidate.targetId !== "string") ||
    (candidate.appendParentId !== undefined &&
      candidate.appendParentId !== null &&
      typeof candidate.appendParentId !== "string") ||
    (candidate.appendMode !== undefined && candidate.appendMode !== "side")
  ) {
    return undefined;
  }
  return {
    id: candidate.id,
    parentId: candidate.parentId ?? null,
    targetId: candidate.targetId,
    ...(candidate.appendParentId !== undefined ? { appendParentId: candidate.appendParentId } : {}),
    ...(candidate.appendMode === "side" ? { appendMode: candidate.appendMode } : {}),
  };
}

export type ReadableSessionState = {
  entries: SessionEntry[];
  leafId: string | null;
  appendParentId: string | null;
  appendMode?: "side";
  opaqueParentsById: Map<string, string | null>;
  logicalParentsById: Map<string, string | null>;
};

// Keep every readable entry while repairing links through rejected rows. This
// preserves usable branches from partially written or migrated transcripts.
export function readableSessionState(fileEntries: FileEntry[]): ReadableSessionState {
  const entries: SessionEntry[] = [];
  const acceptedIds = new Set<string>();
  const acceptedEntryById = new Map<string, SessionEntry>();
  const rejectedIds = new Set<string>();
  const rejectedParentById = new Map<string, string | null>();
  const logicalParentsById = new Map<string, string | null>();
  const invalidLeafIds = new Set<string>();
  const firstReadableDescendantByRejectedId = new Map<string, string>();
  const rejectedAncestorsByAcceptedId = new Map<string, string[]>();
  let effectiveLeafId: string | null = null;
  let effectiveAppendParentId: string | null = null;
  let effectiveAppendMode: "side" | undefined;
  const acceptedPath = (leafId: string | null | undefined): SessionEntry[] => {
    const pathLocal: SessionEntry[] = [];
    let id = leafId ?? null;
    const seen = new Set<string>();
    while (id !== null) {
      if (seen.has(id)) {
        break;
      }
      seen.add(id);
      const entry = acceptedEntryById.get(id);
      if (!entry) {
        break;
      }
      pathLocal.unshift(entry);
      id = entry.parentId;
    }
    return pathLocal;
  };
  const firstReadableDescendantOnBranch = (
    rejectedId: string,
    leafId: string | null | undefined,
  ): string | undefined => {
    for (const entry of acceptedPath(leafId)) {
      if (rejectedAncestorsByAcceptedId.get(entry.id)?.includes(rejectedId)) {
        return entry.id;
      }
    }
    return undefined;
  };
  const rejectedParentChain = (parentId: string | null | undefined): string[] => {
    const chain: string[] = [];
    let resolved = parentId ?? null;
    const seen = new Set<string>();
    while (resolved !== null && rejectedParentById.has(resolved)) {
      if (seen.has(resolved)) {
        break;
      }
      seen.add(resolved);
      chain.push(resolved);
      resolved = rejectedParentById.get(resolved) ?? null;
    }
    return chain;
  };
  const resolveRejectedParent = (parentId: string | null | undefined): string | null => {
    let resolved = parentId ?? null;
    const seen = new Set<string>();
    while (resolved !== null && rejectedParentById.has(resolved)) {
      if (seen.has(resolved)) {
        return null;
      }
      seen.add(resolved);
      resolved = rejectedParentById.get(resolved) ?? null;
    }
    return resolved;
  };
  const repairEntryLinks = (entry: SessionEntry): SessionEntry => {
    const rejectedAncestors = rejectedParentChain(entry.parentId);
    const resolvedRejectedParent =
      rejectedAncestors.length > 0 ? resolveRejectedParent(entry.parentId) : undefined;
    const parentId =
      resolvedRejectedParent !== undefined
        ? resolvedRejectedParent !== null && acceptedIds.has(resolvedRejectedParent)
          ? resolvedRejectedParent
          : null
        : (entry.parentId ?? null);
    // SAFETY: parentId is re-derived from entry.parentId's own type; spreading keeps every other field untouched.
    let repaired = parentId === entry.parentId ? entry : ({ ...entry, parentId } as SessionEntry);
    if (repaired.type === "compaction" && rejectedIds.has(repaired.firstKeptEntryId)) {
      // A rejected first-kept row would make compaction summaries unusable.
      // Prefer the closest readable parent, then a readable descendant on the
      // same branch, before falling back to the repaired parent.
      const resolvedFirstKeptParent = resolveRejectedParent(repaired.firstKeptEntryId);
      const firstKeptEntryId =
        (resolvedFirstKeptParent !== null && acceptedIds.has(resolvedFirstKeptParent)
          ? resolvedFirstKeptParent
          : undefined) ??
        firstReadableDescendantOnBranch(repaired.firstKeptEntryId, parentId) ??
        firstReadableDescendantByRejectedId.get(repaired.firstKeptEntryId) ??
        parentId;
      if (firstKeptEntryId !== null && firstKeptEntryId !== repaired.firstKeptEntryId) {
        // SAFETY: repaired is already a CompactionEntry; only firstKeptEntryId changes here.
        repaired = { ...repaired, firstKeptEntryId } as SessionEntry;
      }
    }
    if (repaired.type !== "compaction") {
      for (const rejectedId of rejectedAncestors) {
        if (!firstReadableDescendantByRejectedId.has(rejectedId)) {
          firstReadableDescendantByRejectedId.set(rejectedId, repaired.id);
        }
      }
      if (rejectedAncestors.length > 0) {
        rejectedAncestorsByAcceptedId.set(repaired.id, rejectedAncestors);
      }
    }
    return repaired;
  };
  for (const rawEntry of fileEntries) {
    if (!isRecord(rawEntry)) {
      continue;
    }
    // SAFETY: raw disk JSONL may carry legacy/control entries (e.g. "leaf") outside the FileEntry union.
    const rawRecord = rawEntry as unknown as Record<string, unknown>;
    // SAFETY: erased view above stays the source of truth; this typed view is only read after validation below.
    const entry = rawEntry as FileEntry;
    const id = rawRecord.id;
    const rawType = rawRecord.type;
    const rawParentId = rawRecord.parentId;
    const leafEntry = parseLeafControlEntry(rawRecord);
    if (leafEntry) {
      rejectedIds.add(leafEntry.id);
      const targetIsKnown =
        leafEntry.targetId === null ||
        acceptedIds.has(leafEntry.targetId) ||
        (rejectedParentById.has(leafEntry.targetId) && !invalidLeafIds.has(leafEntry.targetId));
      const appendParentIsKnown =
        leafEntry.appendParentId === undefined ||
        leafEntry.appendParentId === null ||
        acceptedIds.has(leafEntry.appendParentId) ||
        (rejectedParentById.has(leafEntry.appendParentId) &&
          !invalidLeafIds.has(leafEntry.appendParentId));
      if (!targetIsKnown || !appendParentIsKnown) {
        // Ignore corrupt navigation state, but keep the marker transparent so
        // descendants can still repair through the serialized raw branch.
        invalidLeafIds.add(leafEntry.id);
        rejectedParentById.set(leafEntry.id, leafEntry.parentId);
        continue;
      }
      rejectedParentById.set(leafEntry.id, leafEntry.targetId);
      const resolvedTargetId = resolveRejectedParent(leafEntry.targetId);
      effectiveLeafId =
        resolvedTargetId !== null && acceptedIds.has(resolvedTargetId) ? resolvedTargetId : null;
      effectiveAppendParentId =
        leafEntry.appendParentId === undefined ? effectiveLeafId : leafEntry.appendParentId;
      effectiveAppendMode = leafEntry.appendMode;
      continue;
    }
    if (rawType === "leaf") {
      if (isString(id)) {
        rejectedIds.add(id);
        invalidLeafIds.add(id);
        rejectedParentById.set(id, isString(rawParentId) ? rawParentId : null);
      }
      continue;
    }
    if (!isSessionEntry(entry)) {
      if (isString(id)) {
        rejectedIds.add(id);
        rejectedParentById.set(id, isString(rawParentId) ? rawParentId : null);
        const isParentLinkedOpaque =
          typeof rawType === "string" &&
          rawType !== "session" &&
          !id.startsWith("__openclaw_invalid_jsonl_slot_") &&
          !sessionEntryTypes.has(rawType) &&
          Object.hasOwn(rawRecord, "parentId") &&
          (rawParentId === null || isString(rawParentId));
        if (isParentLinkedOpaque) {
          effectiveAppendParentId = id;
        }
      }
      continue;
    }
    if (entry.type === "label" && !acceptedIds.has(entry.targetId)) {
      rejectedIds.add(entry.id);
      rejectedParentById.set(entry.id, entry.parentId);
      continue;
    }
    if (acceptedIds.has(entry.id)) {
      continue;
    }
    const hasSerializedParent = Object.hasOwn(rawRecord, "parentId");
    if (
      !hasSerializedParent ||
      (!isSessionTranscriptSideAppendEntry(rawRecord) &&
        entry.parentId === effectiveAppendParentId &&
        effectiveLeafId !== effectiveAppendParentId)
    ) {
      logicalParentsById.set(entry.id, effectiveLeafId);
    }
    const repaired = repairEntryLinks(entry);
    entries.push(repaired);
    acceptedIds.add(repaired.id);
    acceptedEntryById.set(repaired.id, repaired);
    // A later valid row can reuse an id an earlier row had rejected. Drop that stale
    // bookkeeping now, or a subsequent child's parentId lookup keeps walking past this
    // now-accepted entry to its old rejected parent, detaching it from the valid row.
    rejectedParentById.delete(repaired.id);
    effectiveAppendParentId = repaired.id;
    if (isSessionTranscriptSideAppendEntry(rawRecord)) {
      effectiveAppendMode = "side";
    } else {
      effectiveLeafId = repaired.id;
      effectiveAppendMode = undefined;
    }
  }
  return {
    entries,
    leafId: effectiveLeafId,
    appendParentId: effectiveAppendParentId,
    ...(effectiveAppendMode ? { appendMode: effectiveAppendMode } : {}),
    opaqueParentsById: rejectedParentById,
    logicalParentsById,
  };
}
