/**
 * Persisted session JSONL repair helpers.
 * Drops malformed transcript entries, rewrites unreplayable blank/error turns,
 * and inserts missing code-mode tool results before replay.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { replaceFileAtomic } from "../infra/replace-file.js";
import {
  isSameSessionRepairFile,
  isSameSessionRepairSnapshot,
  readSessionRepairSnapshot,
  readSessionRepairSuffix,
  rememberSessionRepair,
  sessionRepairCache,
  type SessionRepairCacheEntry,
  type SessionRepairFileSnapshot,
} from "./session-file-repair.cache.js";
import {
  isAssistantEntryWithEmptyContent,
  isSessionHeader,
  isStructurallyInvalidMessageEntry,
  repairEntryWithCorruptedImageBlocks,
  repairUserEntryWithBlankTextContent,
  rewriteAssistantEntryWithEmptyContent,
  type SessionMessageEntry,
} from "./session-file-repair.entries.js";
import {
  insertMissingCodeModeToolResults,
  insertMissingMessageToolDeliveryMirrorResults,
} from "./session-file-repair.tool-results.js";

export { invalidateSessionFileRepairCache } from "./session-file-repair.cache.js";

type RepairReport = {
  repaired: boolean;
  droppedLines: number;
  validatedSnapshot?: SessionRepairFileSnapshot;
  rewrittenAssistantMessages?: number;
  droppedBlankUserMessages?: number;
  rewrittenUserMessages?: number;
  removedCorruptedImageBlocks?: number;
  insertedToolResults?: number;
  backupPath?: string;
  reason?: string;
};

function buildRepairSummaryParts(params: {
  droppedLines: number;
  rewrittenAssistantMessages: number;
  droppedBlankUserMessages: number;
  rewrittenUserMessages: number;
  removedCorruptedImageBlocks: number;
  insertedToolResults: number;
}): string {
  const parts: string[] = [];
  if (params.droppedLines > 0) {
    parts.push(`dropped ${params.droppedLines} malformed line(s)`);
  }
  if (params.rewrittenAssistantMessages > 0) {
    parts.push(`rewrote ${params.rewrittenAssistantMessages} assistant message(s)`);
  }
  if (params.droppedBlankUserMessages > 0) {
    parts.push(`dropped ${params.droppedBlankUserMessages} blank user message(s)`);
  }
  if (params.rewrittenUserMessages > 0) {
    parts.push(`rewrote ${params.rewrittenUserMessages} user message(s)`);
  }
  if (params.removedCorruptedImageBlocks > 0) {
    parts.push(`removed ${params.removedCorruptedImageBlocks} corrupted image block(s)`);
  }
  if (params.insertedToolResults > 0) {
    parts.push(`inserted ${params.insertedToolResults} missing tool result(s)`);
  }
  return parts.length > 0 ? parts.join(", ") : "no changes";
}

type RepairEntriesResult = {
  entries: unknown[];
  droppedLines: number;
  rewrittenAssistantMessages: number;
  droppedBlankUserMessages: number;
  rewrittenUserMessages: number;
  removedCorruptedImageBlocks: number;
};

function repairSessionLines(lines: string[]): RepairEntriesResult {
  const entries: unknown[] = [];
  let droppedLines = 0;
  let rewrittenAssistantMessages = 0;
  let droppedBlankUserMessages = 0;
  let rewrittenUserMessages = 0;
  let removedCorruptedImageBlocks = 0;

  for (const line of lines) {
    if (!line.trim()) {
      continue;
    }
    try {
      const entry: unknown = JSON.parse(line);
      if (isStructurallyInvalidMessageEntry(entry)) {
        droppedLines += 1;
        continue;
      }
      if (isAssistantEntryWithEmptyContent(entry)) {
        entries.push(rewriteAssistantEntryWithEmptyContent(entry));
        rewrittenAssistantMessages += 1;
        continue;
      }
      let entryForUserRepair = entry;
      if (
        entry &&
        typeof entry === "object" &&
        (entry as { type?: unknown }).type === "message" &&
        typeof (entry as { message?: unknown }).message === "object"
      ) {
        const imageRepair = repairEntryWithCorruptedImageBlocks(entry as SessionMessageEntry);
        entryForUserRepair = imageRepair.entry;
        removedCorruptedImageBlocks += imageRepair.removedCorruptedImageBlocks;
      }
      if (
        entryForUserRepair &&
        typeof entryForUserRepair === "object" &&
        (entryForUserRepair as { type?: unknown }).type === "message" &&
        typeof (entryForUserRepair as { message?: unknown }).message === "object" &&
        ((entryForUserRepair as { message: { role?: unknown } }).message?.role ?? undefined) ===
          "user"
      ) {
        const repairedUser = repairUserEntryWithBlankTextContent(
          entryForUserRepair as SessionMessageEntry,
        );
        if (repairedUser.kind === "drop") {
          droppedBlankUserMessages += 1;
          continue;
        }
        if (repairedUser.kind === "rewrite") {
          entries.push(repairedUser.entry);
          rewrittenUserMessages += 1;
          continue;
        }
      }
      entries.push(entryForUserRepair);
    } catch {
      droppedLines += 1;
    }
  }

  return {
    entries,
    droppedLines,
    rewrittenAssistantMessages,
    droppedBlankUserMessages,
    rewrittenUserMessages,
    removedCorruptedImageBlocks,
  };
}

function hasEntryRepairs(result: RepairEntriesResult): boolean {
  return (
    result.droppedLines > 0 ||
    result.rewrittenAssistantMessages > 0 ||
    result.droppedBlankUserMessages > 0 ||
    result.rewrittenUserMessages > 0 ||
    result.removedCorruptedImageBlocks > 0
  );
}

async function tryIncrementalSessionRepair(params: {
  sessionFile: string;
  currentSnapshot: SessionRepairFileSnapshot;
  cached: SessionRepairCacheEntry;
  trustedSnapshot: SessionRepairFileSnapshot | undefined;
}): Promise<RepairReport | undefined> {
  if (isSameSessionRepairSnapshot(params.cached.snapshot, params.currentSnapshot)) {
    return {
      repaired: false,
      droppedLines: 0,
      validatedSnapshot: params.currentSnapshot,
    };
  }
  if (
    !params.trustedSnapshot ||
    !isSameSessionRepairSnapshot(params.trustedSnapshot, params.currentSnapshot) ||
    !params.cached.endsWithNewline ||
    !isSameSessionRepairFile(params.cached.snapshot, params.currentSnapshot) ||
    params.currentSnapshot.size <= params.cached.snapshot.size
  ) {
    return undefined;
  }

  const appendedText = await readSessionRepairSuffix(
    params.sessionFile,
    params.cached.snapshot.size,
    params.currentSnapshot.size - params.cached.snapshot.size,
  );
  if (!appendedText?.endsWith("\n")) {
    return undefined;
  }
  const afterReadSnapshot = await readSessionRepairSnapshot(params.sessionFile);
  if (
    !afterReadSnapshot ||
    !isSameSessionRepairSnapshot(params.currentSnapshot, afterReadSnapshot)
  ) {
    return undefined;
  }

  const repairedEntries = repairSessionLines(appendedText.split(/\r?\n/));
  if (hasEntryRepairs(repairedEntries)) {
    return undefined;
  }
  const codeModeToolResultRepair = insertMissingCodeModeToolResults(
    repairedEntries.entries,
    params.cached.toolResultIds,
  );
  if (codeModeToolResultRepair.insertedToolResults > 0) {
    return undefined;
  }
  const messageDeliveryToolResultRepair = insertMissingMessageToolDeliveryMirrorResults(
    codeModeToolResultRepair.entries,
    codeModeToolResultRepair.resultIds,
  );
  if (messageDeliveryToolResultRepair.insertedToolResults > 0) {
    return undefined;
  }

  rememberSessionRepair(params.sessionFile, {
    snapshot: afterReadSnapshot,
    toolResultIds: messageDeliveryToolResultRepair.resultIds,
    endsWithNewline: true,
  });
  return {
    repaired: false,
    droppedLines: 0,
    validatedSnapshot: afterReadSnapshot,
  };
}

/** Repair a persisted session JSONL file in place when replay-breaking corruption is found. */
export async function repairSessionFileIfNeeded(params: {
  sessionFile: string;
  trustedSnapshot?: SessionRepairFileSnapshot;
  debug?: (message: string) => void;
  warn?: (message: string) => void;
}): Promise<RepairReport> {
  const sessionFileInput = params.sessionFile.trim();
  if (!sessionFileInput) {
    return { repaired: false, droppedLines: 0, reason: "missing session file" };
  }
  const sessionFile = path.resolve(sessionFileInput);
  const beforeReadSnapshot = await readSessionRepairSnapshot(sessionFile);
  if (beforeReadSnapshot) {
    const cached = sessionRepairCache.get(sessionFile);
    if (cached) {
      const incremental = await tryIncrementalSessionRepair({
        sessionFile,
        currentSnapshot: beforeReadSnapshot,
        cached,
        trustedSnapshot: params.trustedSnapshot,
      });
      if (incremental) {
        return incremental;
      }
    }
  } else {
    sessionRepairCache.delete(sessionFile);
  }

  let content: string;
  try {
    content = await fs.readFile(sessionFile, "utf-8");
  } catch (err) {
    sessionRepairCache.delete(sessionFile);
    const code = (err as { code?: unknown } | undefined)?.code;
    if (code === "ENOENT") {
      return { repaired: false, droppedLines: 0, reason: "missing session file" };
    }
    const reason = `failed to read session file: ${err instanceof Error ? err.message : "unknown error"}`;
    params.warn?.(`session file repair skipped: ${reason} (${path.basename(sessionFile)})`);
    return { repaired: false, droppedLines: 0, reason };
  }

  const repairedEntries = repairSessionLines(content.split(/\r?\n/));
  const {
    entries,
    droppedLines,
    rewrittenAssistantMessages,
    droppedBlankUserMessages,
    rewrittenUserMessages,
    removedCorruptedImageBlocks,
  } = repairedEntries;

  if (entries.length === 0) {
    sessionRepairCache.delete(sessionFile);
    return { repaired: false, droppedLines, reason: "empty session file" };
  }
  if (!isSessionHeader(entries[0])) {
    sessionRepairCache.delete(sessionFile);
    params.warn?.(
      `session file repair skipped: invalid session header (${path.basename(sessionFile)})`,
    );
    return { repaired: false, droppedLines, reason: "invalid session header" };
  }

  const codeModeToolResultRepair = insertMissingCodeModeToolResults(entries);
  let insertedToolResults = codeModeToolResultRepair.insertedToolResults;
  if (codeModeToolResultRepair.insertedToolResults > 0) {
    entries.splice(0, entries.length, ...codeModeToolResultRepair.entries);
  }

  const messageDeliveryToolResultRepair = insertMissingMessageToolDeliveryMirrorResults(
    entries,
    codeModeToolResultRepair.resultIds,
  );
  insertedToolResults += messageDeliveryToolResultRepair.insertedToolResults;
  if (messageDeliveryToolResultRepair.insertedToolResults > 0) {
    entries.splice(0, entries.length, ...messageDeliveryToolResultRepair.entries);
  }
  const repairedToolResultIds = messageDeliveryToolResultRepair.resultIds;

  if (!hasEntryRepairs(repairedEntries) && insertedToolResults === 0) {
    const afterReadSnapshot = await readSessionRepairSnapshot(sessionFile);
    const validatedSnapshot =
      beforeReadSnapshot &&
      afterReadSnapshot &&
      isSameSessionRepairSnapshot(beforeReadSnapshot, afterReadSnapshot)
        ? afterReadSnapshot
        : undefined;
    if (validatedSnapshot) {
      rememberSessionRepair(sessionFile, {
        snapshot: validatedSnapshot,
        toolResultIds: repairedToolResultIds,
        endsWithNewline: content.endsWith("\n"),
      });
    } else {
      sessionRepairCache.delete(sessionFile);
    }
    return {
      repaired: false,
      droppedLines: 0,
      ...(validatedSnapshot ? { validatedSnapshot } : {}),
    };
  }

  const cleaned = `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
  const backupPath = `${sessionFile}.bak-${process.pid}-${Date.now()}`;
  let retainedBackupPath: string | undefined;
  try {
    const stat = await fs.stat(sessionFile).catch(() => null);
    await fs.writeFile(backupPath, content, "utf-8");
    if (stat) {
      await fs.chmod(backupPath, stat.mode);
    }
    await replaceFileAtomic({
      filePath: sessionFile,
      content: cleaned,
      preserveExistingMode: true,
      tempPrefix: `${path.basename(sessionFile)}.repair`,
    });
    await fs.unlink(backupPath).catch((cleanupErr: unknown) => {
      retainedBackupPath = backupPath;
      params.debug?.(
        `session file repair backup cleanup failed: ${cleanupErr instanceof Error ? cleanupErr.message : "unknown error"} (${path.basename(
          backupPath,
        )})`,
      );
    });
  } catch (err) {
    sessionRepairCache.delete(sessionFile);
    return {
      repaired: false,
      droppedLines,
      rewrittenAssistantMessages,
      droppedBlankUserMessages,
      rewrittenUserMessages,
      removedCorruptedImageBlocks,
      reason: `repair failed: ${err instanceof Error ? err.message : "unknown error"}`,
    };
  }

  let repairedSnapshot: SessionRepairFileSnapshot | undefined;
  try {
    const beforeVerifySnapshot = await readSessionRepairSnapshot(sessionFile);
    const persistedContent = await fs.readFile(sessionFile, "utf8");
    const afterVerifySnapshot = await readSessionRepairSnapshot(sessionFile);
    if (
      beforeVerifySnapshot &&
      afterVerifySnapshot &&
      persistedContent === cleaned &&
      isSameSessionRepairSnapshot(beforeVerifySnapshot, afterVerifySnapshot)
    ) {
      repairedSnapshot = afterVerifySnapshot;
    }
  } catch {
    repairedSnapshot = undefined;
  }
  if (repairedSnapshot) {
    rememberSessionRepair(sessionFile, {
      snapshot: repairedSnapshot,
      toolResultIds: repairedToolResultIds,
      endsWithNewline: true,
    });
  } else {
    sessionRepairCache.delete(sessionFile);
  }
  params.debug?.(
    `session file repaired: ${buildRepairSummaryParts({
      droppedLines,
      rewrittenAssistantMessages,
      droppedBlankUserMessages,
      rewrittenUserMessages,
      removedCorruptedImageBlocks,
      insertedToolResults,
    })} (${path.basename(sessionFile)})`,
  );
  return {
    repaired: true,
    droppedLines,
    ...(repairedSnapshot ? { validatedSnapshot: repairedSnapshot } : {}),
    rewrittenAssistantMessages,
    droppedBlankUserMessages,
    rewrittenUserMessages,
    removedCorruptedImageBlocks,
    insertedToolResults,
    ...(retainedBackupPath ? { backupPath: retainedBackupPath } : {}),
  };
}
