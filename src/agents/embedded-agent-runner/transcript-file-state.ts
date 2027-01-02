/**
 * Reads, mutates, and atomically writes embedded session transcript files.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { isSessionTranscriptSideAppendEntry } from "../../config/sessions/transcript-tree.js";
import { CURRENT_SESSION_VERSION } from "../../config/sessions/version.js";
import { appendRegularFile } from "../../infra/fs-safe.js";
import { privateFileStore } from "../../infra/private-file-store.js";
import {
  buildSessionContext,
  migrateSessionEntries,
  parseSessionEntries,
  type FileEntry,
  type SessionContext,
  type SessionEntry,
  type SessionHeader,
} from "../sessions/index.js";
import { readableSessionState } from "./transcript-link-repair.js";

// Mutable view over a session JSONL transcript. The runner uses this layer to
// tolerate old or partially malformed rows before appending new canonical rows.
type BranchSummaryEntry = Extract<SessionEntry, { type: "branch_summary" }>;
type CompactionEntry = Extract<SessionEntry, { type: "compaction" }>;
type CustomEntry = Extract<SessionEntry, { type: "custom" }>;
type CustomMessageEntry = Extract<SessionEntry, { type: "custom_message" }>;
type LabelEntry = Extract<SessionEntry, { type: "label" }>;
type ModelChangeEntry = Extract<SessionEntry, { type: "model_change" }>;
type SessionInfoEntry = Extract<SessionEntry, { type: "session_info" }>;
type SessionMessageEntry = Extract<SessionEntry, { type: "message" }>;
type ThinkingLevelChangeEntry = Extract<SessionEntry, { type: "thinking_level_change" }>;

type TranscriptLeafControlEntry = {
  type: "leaf";
  id: string;
  parentId: string | null;
  timestamp: string;
  targetId: string | null;
  appendParentId?: string | null;
  appendMode?: "side";
};

export type TranscriptPersistedEntry = SessionEntry | TranscriptLeafControlEntry;

const invalidJsonlSlotType = "__openclaw_invalid_jsonl_slot";

function sessionHeaderVersion(header: SessionHeader | null): number {
  return typeof header?.version === "number" ? header.version : 1;
}

function generateEntryId(byId: { has(id: string): boolean }): string {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const id = randomUUID().slice(0, 8);
    if (!byId.has(id)) {
      return id;
    }
  }
  return randomUUID();
}

function serializeTranscriptFileEntries(entries: readonly unknown[]): string {
  return `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
}

function fileEntryOrMigrationSlot(value: unknown, index: number): FileEntry {
  if (isRecord(value)) {
    // SAFETY: raw disk JSONL may carry legacy/control entries (e.g. "leaf")
    // outside the current FileEntry union; migration below normalizes them.
    return value as unknown as FileEntry;
  }
  return {
    type: invalidJsonlSlotType,
    id: `__openclaw_invalid_jsonl_slot_${index}`,
    parentId: null,
    timestamp: "1970-01-01T00:00:00.000Z",
    // SAFETY: this synthetic sentinel is never read as a real SessionEntry; it
    // only occupies the row's slot so later entries keep their original index.
  } as unknown as FileEntry;
}

/** In-memory transcript state with branch, label, and append helpers. */
export class TranscriptFileState {
  readonly header: SessionHeader | null;
  readonly entries: SessionEntry[];
  readonly migrated: boolean;
  private readonly byId = new Map<string, SessionEntry>();
  private readonly labelsById = new Map<string, string>();
  private readonly labelTimestampsById = new Map<string, string>();
  private readonly opaqueParentsById = new Map<string, string | null>();
  private readonly logicalParentsById = new Map<string, string | null>();
  private leafId: string | null = null;
  private appendParentId: string | null = null;
  private appendMode: "side" | undefined;

  constructor(params: {
    header: SessionHeader | null;
    entries: SessionEntry[];
    leafId?: string | null;
    appendParentId?: string | null;
    appendMode?: "side";
    opaqueParentsById?: ReadonlyMap<string, string | null>;
    logicalParentsById?: ReadonlyMap<string, string | null>;
    migrated?: boolean;
  }) {
    this.header = params.header;
    this.entries = [...params.entries];
    this.migrated = params.migrated === true;
    for (const [id, parentId] of params.opaqueParentsById ?? []) {
      this.opaqueParentsById.set(id, parentId);
    }
    for (const [id, parentId] of params.logicalParentsById ?? []) {
      this.logicalParentsById.set(id, parentId);
    }
    this.rebuildIndex(params.leafId, params.appendParentId);
    this.appendMode = params.appendMode;
  }

  private resolveCanonicalParentId(parentId: string | null): string | null {
    const seen = new Set<string>();
    let currentId = parentId;
    while (currentId !== null && this.opaqueParentsById.has(currentId)) {
      if (seen.has(currentId)) {
        return null;
      }
      seen.add(currentId);
      currentId = this.opaqueParentsById.get(currentId) ?? null;
    }
    return currentId;
  }

  private rebuildIndex(leafId?: string | null, appendParentId?: string | null): void {
    this.byId.clear();
    this.labelsById.clear();
    this.labelTimestampsById.clear();
    this.leafId = null;
    this.appendParentId = null;
    for (const entry of this.entries) {
      this.byId.set(entry.id, entry);
      this.leafId = entry.id;
      this.appendParentId = entry.id;
      if (entry.type === "label") {
        if (entry.label) {
          this.labelsById.set(entry.targetId, entry.label);
          this.labelTimestampsById.set(entry.targetId, entry.timestamp);
        } else {
          this.labelsById.delete(entry.targetId);
          this.labelTimestampsById.delete(entry.targetId);
        }
      }
    }
    if (leafId !== undefined) {
      this.leafId = leafId;
    }
    if (appendParentId !== undefined) {
      this.appendParentId = appendParentId;
    } else if (leafId !== undefined) {
      this.appendParentId = leafId;
    }
  }

  getCwd(): string {
    return this.header?.cwd ?? process.cwd();
  }

  getHeader(): SessionHeader | null {
    return this.header;
  }

  getEntries(): SessionEntry[] {
    return [...this.entries];
  }

  getLeafId(): string | null {
    return this.leafId;
  }

  getAppendParentId(): string | null {
    return this.appendParentId;
  }

  getAppendMode(): "side" | undefined {
    return this.appendMode;
  }

  getLeafEntry(): SessionEntry | undefined {
    return this.leafId ? this.byId.get(this.leafId) : undefined;
  }

  getLabel(id: string): string | undefined {
    return this.labelsById.get(id);
  }

  getBranch(fromId?: string): SessionEntry[] {
    const branch: SessionEntry[] = [];
    const seen = new Set<string>();
    let currentId = fromId ?? this.leafId;
    while (currentId && !seen.has(currentId)) {
      const current = this.byId.get(currentId);
      if (!current) {
        break;
      }
      seen.add(current.id);
      const resolvedParentId = this.logicalParentsById.has(current.id)
        ? (this.logicalParentsById.get(current.id) ?? null)
        : this.resolveCanonicalParentId(current.parentId);
      const parentId =
        resolvedParentId === current.id || (resolvedParentId && seen.has(resolvedParentId))
          ? null
          : resolvedParentId;
      branch.push(
        // SAFETY: parentId is re-derived from current.parentId's own type;
        // spreading preserves every other discriminant-specific field untouched.
        parentId === current.parentId ? current : ({ ...current, parentId } as SessionEntry),
      );
      currentId = parentId;
    }
    branch.reverse();
    return branch;
  }

  buildSessionContext(): SessionContext {
    const entries = this.getBranch();
    const leafId = entries.at(-1)?.id ?? null;
    return buildSessionContext(entries, leafId, new Map(entries.map((entry) => [entry.id, entry])));
  }

  /** Move the active leaf to an existing entry without appending a row. */
  branch(branchFromId: string): void {
    if (!this.byId.has(branchFromId)) {
      throw new Error(`Entry ${branchFromId} not found`);
    }
    this.leafId = branchFromId;
    this.appendParentId = branchFromId;
    this.appendMode = undefined;
  }

  /** Clear the active leaf so the next append starts a root branch. */
  resetLeaf(): void {
    this.leafId = null;
    this.appendParentId = null;
    this.appendMode = undefined;
  }

  appendMessage(message: SessionMessageEntry["message"]): SessionMessageEntry {
    return this.appendEntry({
      type: "message",
      id: generateEntryId(this.byId),
      parentId: this.appendParentId,
      timestamp: new Date().toISOString(),
      message,
    });
  }

  appendThinkingLevelChange(thinkingLevel: string): ThinkingLevelChangeEntry {
    return this.appendEntry({
      type: "thinking_level_change",
      id: generateEntryId(this.byId),
      parentId: this.appendParentId,
      timestamp: new Date().toISOString(),
      thinkingLevel,
    });
  }

  appendModelChange(provider: string, modelId: string): ModelChangeEntry {
    return this.appendEntry({
      type: "model_change",
      id: generateEntryId(this.byId),
      parentId: this.appendParentId,
      timestamp: new Date().toISOString(),
      provider,
      modelId,
    });
  }

  appendCompaction(
    summary: string,
    firstKeptEntryId: string,
    tokensBefore: number,
    details?: unknown,
    fromHook?: boolean,
  ): CompactionEntry {
    return this.appendEntry({
      type: "compaction",
      id: generateEntryId(this.byId),
      parentId: this.appendParentId,
      timestamp: new Date().toISOString(),
      summary,
      firstKeptEntryId,
      tokensBefore,
      details,
      fromHook,
    });
  }

  appendCustomEntry(customType: string, data?: unknown): CustomEntry {
    return this.appendEntry({
      type: "custom",
      customType,
      data,
      id: generateEntryId(this.byId),
      parentId: this.appendParentId,
      timestamp: new Date().toISOString(),
    });
  }

  appendSessionInfo(name: string): SessionInfoEntry {
    return this.appendEntry({
      type: "session_info",
      id: generateEntryId(this.byId),
      parentId: this.appendParentId,
      timestamp: new Date().toISOString(),
      name: name.trim(),
    });
  }

  appendCustomMessageEntry(
    customType: string,
    content: CustomMessageEntry["content"],
    display: boolean,
    details?: unknown,
  ): CustomMessageEntry {
    return this.appendEntry({
      type: "custom_message",
      customType,
      content,
      display,
      details,
      id: generateEntryId(this.byId),
      parentId: this.appendParentId,
      timestamp: new Date().toISOString(),
    });
  }

  appendLabelChange(targetId: string, label: string | undefined): LabelEntry {
    if (!this.byId.has(targetId)) {
      throw new Error(`Entry ${targetId} not found`);
    }
    return this.appendEntry({
      type: "label",
      id: generateEntryId(this.byId),
      parentId: this.appendParentId,
      timestamp: new Date().toISOString(),
      targetId,
      label,
    });
  }

  branchWithSummary(
    branchFromId: string | null,
    summary: string,
    details?: unknown,
    fromHook?: boolean,
  ): BranchSummaryEntry {
    if (branchFromId !== null && !this.byId.has(branchFromId)) {
      throw new Error(`Entry ${branchFromId} not found`);
    }
    this.leafId = branchFromId;
    this.appendParentId = branchFromId;
    return this.appendEntry({
      type: "branch_summary",
      id: generateEntryId(this.byId),
      parentId: branchFromId,
      timestamp: new Date().toISOString(),
      fromId: branchFromId ?? "root",
      summary,
      details,
      fromHook,
    });
  }

  appendLeafControl(params: {
    targetId: string | null;
    appendParentId: string | null;
    appendMode?: "side";
  }): TranscriptLeafControlEntry {
    if (params.targetId !== null && !this.byId.has(params.targetId)) {
      throw new Error(`Entry ${params.targetId} not found`);
    }
    if (
      params.appendParentId !== null &&
      !this.byId.has(params.appendParentId) &&
      !this.opaqueParentsById.has(params.appendParentId)
    ) {
      throw new Error(`Entry ${params.appendParentId} not found`);
    }
    const entry: TranscriptLeafControlEntry = {
      type: "leaf",
      id: generateEntryId({
        has: (id) => this.byId.has(id) || this.opaqueParentsById.has(id),
      }),
      parentId: this.appendParentId,
      timestamp: new Date().toISOString(),
      targetId: params.targetId,
      ...(params.appendParentId !== params.targetId
        ? { appendParentId: params.appendParentId }
        : {}),
      ...(params.appendMode ? { appendMode: params.appendMode } : {}),
    };
    this.opaqueParentsById.set(entry.id, params.targetId);
    this.leafId = params.targetId;
    this.appendParentId = params.appendParentId;
    this.appendMode = params.appendMode;
    return entry;
  }

  private appendEntry<T extends SessionEntry>(entry: T): T {
    if (
      !isSessionTranscriptSideAppendEntry(entry) &&
      entry.parentId === this.appendParentId &&
      this.leafId !== this.appendParentId
    ) {
      this.logicalParentsById.set(entry.id, this.leafId);
    }
    this.entries.push(entry);
    this.byId.set(entry.id, entry);
    this.appendParentId = entry.id;
    if (isSessionTranscriptSideAppendEntry(entry)) {
      this.appendMode = "side";
    } else {
      this.leafId = entry.id;
      this.appendMode = undefined;
    }
    if (entry.type === "label") {
      if (entry.label) {
        this.labelsById.set(entry.targetId, entry.label);
        this.labelTimestampsById.set(entry.targetId, entry.timestamp);
      } else {
        this.labelsById.delete(entry.targetId);
        this.labelTimestampsById.delete(entry.targetId);
      }
    }
    return entry;
  }
}

/** Read a transcript file, migrate old rows, and drop only unrecoverable entries. */
export async function readTranscriptFileState(sessionFile: string): Promise<TranscriptFileState> {
  const raw = await fs.readFile(sessionFile, "utf-8");
  const fileEntries = (parseSessionEntries(raw) as unknown[]).map(fileEntryOrMigrationSlot);
  const headerBeforeMigration =
    fileEntries.find((entry): entry is SessionHeader => entry.type === "session") ?? null;
  const headerVersionBeforeMigration = sessionHeaderVersion(headerBeforeMigration);
  const migrated = headerVersionBeforeMigration < CURRENT_SESSION_VERSION;
  migrateSessionEntries(fileEntries);
  const header =
    fileEntries.find((entry): entry is SessionHeader => entry.type === "session") ?? null;
  const readable = readableSessionState(fileEntries);
  return new TranscriptFileState({
    header,
    entries: readable.entries,
    leafId: readable.leafId,
    appendParentId: migrated ? readable.leafId : readable.appendParentId,
    ...(!migrated && readable.appendMode ? { appendMode: readable.appendMode } : {}),
    opaqueParentsById: readable.opaqueParentsById,
    logicalParentsById: readable.logicalParentsById,
    migrated,
  });
}

/** Rewrite the full transcript through the private-file store. */
export async function writeTranscriptFileAtomic(
  filePath: string,
  entries: Array<SessionHeader | TranscriptPersistedEntry>,
): Promise<void> {
  await privateFileStore(path.dirname(filePath)).writeText(
    path.basename(filePath),
    serializeTranscriptFileEntries(entries),
  );
}

/** Persist a state mutation using append-only writes unless migration forced a rewrite. */
export async function persistTranscriptStateMutation(params: {
  sessionFile: string;
  state: TranscriptFileState;
  appendedEntries: TranscriptPersistedEntry[];
}): Promise<void> {
  if (params.appendedEntries.length === 0 && !params.state.migrated) {
    return;
  }
  if (params.state.migrated) {
    const appendedLeafControls = params.appendedEntries.filter(
      (entry): entry is TranscriptLeafControlEntry => entry.type === "leaf",
    );
    await writeTranscriptFileAtomic(params.sessionFile, [
      ...(params.state.header ? [params.state.header] : []),
      ...params.state.entries,
      ...appendedLeafControls,
    ]);
    return;
  }
  await appendRegularFile({
    filePath: params.sessionFile,
    content: `${params.appendedEntries.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
    rejectSymlinkParents: true,
  });
}
