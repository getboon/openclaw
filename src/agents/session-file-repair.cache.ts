/**
 * Mtime/inode-keyed cache for session JSONL repair state, plus the
 * incremental-append detection primitives (stat snapshot comparison and
 * byte-range suffix reads) `session-file-repair.ts` builds its fast path on.
 */
import fs from "node:fs/promises";
import path from "node:path";

export type SessionRepairFileSnapshot = {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
};

export type SessionRepairCacheEntry = {
  snapshot: SessionRepairFileSnapshot;
  toolResultIds: Set<string>;
  endsWithNewline: boolean;
};

const MAX_CACHED_SESSION_REPAIRS = 8;
const MAX_INCREMENTAL_REPAIR_BYTES = 8n * 1024n * 1024n;
const MAX_CACHED_REPAIR_TOOL_RESULT_IDS = 4_096;
const MAX_CACHED_REPAIR_TOOL_RESULT_ID_BYTES = 512 * 1024;

export const sessionRepairCache = new Map<string, SessionRepairCacheEntry>();

export function invalidateSessionFileRepairCache(sessionFile: string): void {
  const trimmed = sessionFile.trim();
  if (trimmed) {
    sessionRepairCache.delete(path.resolve(trimmed));
  }
}

export async function readSessionRepairSnapshot(
  sessionFile: string,
): Promise<SessionRepairFileSnapshot | undefined> {
  try {
    const stat = await fs.stat(sessionFile, { bigint: true });
    return {
      dev: stat.dev,
      ino: stat.ino,
      size: stat.size,
      mtimeNs: stat.mtimeNs,
      ctimeNs: stat.ctimeNs,
    };
  } catch {
    return undefined;
  }
}

export function isSameSessionRepairSnapshot(
  left: SessionRepairFileSnapshot,
  right: SessionRepairFileSnapshot,
): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

export function isSameSessionRepairFile(
  left: SessionRepairFileSnapshot,
  right: SessionRepairFileSnapshot,
): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function countToolResultIdBytes(ids: ReadonlySet<string>): number {
  let bytes = 0;
  for (const id of ids) {
    bytes += Buffer.byteLength(id, "utf8");
    if (bytes > MAX_CACHED_REPAIR_TOOL_RESULT_ID_BYTES) {
      break;
    }
  }
  return bytes;
}

export function rememberSessionRepair(sessionFile: string, state: SessionRepairCacheEntry): void {
  if (
    state.toolResultIds.size > MAX_CACHED_REPAIR_TOOL_RESULT_IDS ||
    countToolResultIdBytes(state.toolResultIds) > MAX_CACHED_REPAIR_TOOL_RESULT_ID_BYTES
  ) {
    sessionRepairCache.delete(sessionFile);
    return;
  }
  sessionRepairCache.delete(sessionFile);
  sessionRepairCache.set(sessionFile, state);
  while (sessionRepairCache.size > MAX_CACHED_SESSION_REPAIRS) {
    const oldestKey = sessionRepairCache.keys().next().value;
    if (!oldestKey) {
      break;
    }
    sessionRepairCache.delete(oldestKey);
  }
}

export async function readSessionRepairSuffix(
  sessionFile: string,
  offset: bigint,
  length: bigint,
): Promise<string | undefined> {
  if (
    offset > BigInt(Number.MAX_SAFE_INTEGER) ||
    length > MAX_INCREMENTAL_REPAIR_BYTES ||
    length > BigInt(Number.MAX_SAFE_INTEGER)
  ) {
    return undefined;
  }
  const buffer = Buffer.alloc(Number(length));
  const file = await fs.open(sessionFile, "r");
  try {
    const { bytesRead } = await file.read(buffer, 0, buffer.length, Number(offset));
    return bytesRead === buffer.length ? buffer.toString("utf8") : undefined;
  } finally {
    await file.close();
  }
}
