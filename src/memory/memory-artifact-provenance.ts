import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { isMissingPathError } from "../infra/errors.js";
import { isPathInside } from "../infra/path-guards.js";
import { createCorePluginStateSyncKeyedStore } from "../plugin-state/plugin-state-store.js";

const MEMORY_ARTIFACT_PROVENANCE_OWNER_ID = "core:memory-artifact-provenance";
const MEMORY_ARTIFACT_PROVENANCE_NAMESPACE = "workspace-files";
const MEMORY_ARTIFACT_PROVENANCE_MAX_ENTRIES = 50_000;

export type MemoryArtifactOriginClass = "agent" | "untrusted";

export type MemoryArtifactProvenance = {
  fileHash: string;
  originClass: MemoryArtifactOriginClass;
  observedAt: number;
  sessionId?: string;
  sessionKey?: string;
};

type StoredMemoryArtifactProvenance = MemoryArtifactProvenance & {
  version: 1;
  workspaceKey: string;
  relativePath: string;
  reservationId: string;
};

type MemoryArtifactAddress = {
  workspaceKey: string;
  relativePath: string;
  storeKey: string;
};

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function normalizeWorkspaceKey(workspaceDir: string): string {
  const resolved = path.resolve(workspaceDir);
  let canonical = resolved;
  try {
    // Provenance follows the physical workspace so symlink or junction aliases
    // cannot split the writer and reader into different trust records.
    canonical = realpathSync.native(resolved);
  } catch (error) {
    if (!isMissingPathError(error)) {
      throw error;
    }
  }
  const normalized = canonical.replaceAll("\\", "/");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function normalizeMemoryArtifactRelativePath(relativePath: string): string | undefined {
  const normalized = relativePath.replaceAll("\\", "/");
  if (
    !normalized ||
    normalized.startsWith("/") ||
    normalized.split("/").some((segment) => segment === "..")
  ) {
    return undefined;
  }
  if (["MEMORY.md", "memory.md", "USER.md"].includes(normalized)) {
    return normalized;
  }
  // Sender-identity-scoped MEMORY.md/USER.md (workspace.ts's
  // `identities/<sanitized senderId>/` partition) are the same artifacts as
  // their workspace-root counterparts, just addressed per sender.
  if (/^identities\/[^/]+\/(?:MEMORY\.md|USER\.md)$/.test(normalized)) {
    return normalized;
  }
  if (normalized.startsWith("memory/") && normalized.endsWith(".md")) {
    if (normalized.startsWith("memory/dreaming/") || normalized.startsWith("memory/.dreams/")) {
      return undefined;
    }
    return normalized;
  }
  // A package/workspace-nested MEMORY.md or USER.md (e.g. a monorepo package's own
  // memory file, surfaced via an agent:bootstrap hook) is the same kind of artifact
  // as the root file, just scoped to its own directory. Outside the identities/
  // namespace only -- that one already has its own single-level convention above,
  // and a deeper identities/<id>/nested/USER.md must stay rejected.
  const segments = normalized.split("/");
  const basename = segments[segments.length - 1];
  if (
    segments[0] !== "identities" &&
    segments[0] !== "memory" &&
    (basename === "MEMORY.md" || basename === "USER.md")
  ) {
    return normalized;
  }
  return undefined;
}

function resolveAddress(params: {
  workspaceDir: string;
  relativePath: string;
}): MemoryArtifactAddress | undefined {
  const relativePath = normalizeMemoryArtifactRelativePath(params.relativePath);
  if (!relativePath) {
    return undefined;
  }
  const workspaceKey = sha256(normalizeWorkspaceKey(params.workspaceDir));
  return {
    workspaceKey,
    relativePath,
    storeKey: `${workspaceKey}:${sha256(relativePath)}`,
  };
}

function openStore() {
  return createCorePluginStateSyncKeyedStore<StoredMemoryArtifactProvenance>({
    ownerId: MEMORY_ARTIFACT_PROVENANCE_OWNER_ID,
    namespace: MEMORY_ARTIFACT_PROVENANCE_NAMESPACE,
    maxEntries: MEMORY_ARTIFACT_PROVENANCE_MAX_ENTRIES,
    overflowPolicy: "reject-new",
  });
}

function normalizeStoredProvenance(
  value: StoredMemoryArtifactProvenance | undefined,
  address: MemoryArtifactAddress,
): StoredMemoryArtifactProvenance | undefined {
  if (
    value?.version !== 1 ||
    value.workspaceKey !== address.workspaceKey ||
    value.relativePath !== address.relativePath ||
    !/^[a-f0-9]{64}$/u.test(value.fileHash) ||
    (value.originClass !== "agent" && value.originClass !== "untrusted") ||
    !Number.isSafeInteger(value.observedAt) ||
    typeof value.reservationId !== "string" ||
    value.reservationId.length === 0
  ) {
    return undefined;
  }
  return value;
}

function toPublicProvenance(stored: StoredMemoryArtifactProvenance): MemoryArtifactProvenance {
  return {
    fileHash: stored.fileHash,
    originClass: stored.originClass,
    observedAt: stored.observedAt,
    ...(stored.sessionId ? { sessionId: stored.sessionId } : {}),
    ...(stored.sessionKey ? { sessionKey: stored.sessionKey } : {}),
  };
}

export async function recordMemoryArtifactWriteProvenance(params: {
  workspaceDir: string;
  relativePath: string;
  contentBefore: string;
  contentAfter: string;
  originClass: MemoryArtifactOriginClass;
  observedAt: number;
  sessionId?: string;
  sessionKey?: string;
}): Promise<(() => Promise<void>) | undefined> {
  const address = resolveAddress(params);
  if (!address) {
    return undefined;
  }
  const store = openStore();
  const reservationId = randomUUID();
  let previous: StoredMemoryArtifactProvenance | undefined;
  store.update(address.storeKey, (current) => {
    previous = normalizeStoredProvenance(current, address);
    const originClass =
      params.originClass === "agent" &&
      (!previous ||
        (previous.originClass === "agent" && previous.fileHash === sha256(params.contentBefore)))
        ? "agent"
        : "untrusted";
    return {
      version: 1,
      workspaceKey: address.workspaceKey,
      relativePath: address.relativePath,
      fileHash: sha256(params.contentAfter),
      originClass,
      observedAt: params.observedAt,
      ...(params.sessionId ? { sessionId: params.sessionId } : {}),
      ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
      reservationId,
    };
  });

  return async () => {
    const rollbackStore = openStore();
    if (previous) {
      rollbackStore.update(address.storeKey, (current) =>
        current?.reservationId === reservationId ? previous : undefined,
      );
      return;
    }
    rollbackStore.deleteIf(address.storeKey, (current) => current.reservationId === reservationId);
  };
}

export async function clearMemoryArtifactProvenance(params: {
  workspaceDir: string;
  relativePath: string;
  contentBefore: string;
}): Promise<void> {
  const address = resolveAddress(params);
  if (!address) {
    return;
  }
  const expectedHash = sha256(params.contentBefore);
  openStore().deleteIf(address.storeKey, (current) => current.fileHash === expectedHash);
}

export async function readMemoryArtifactProvenance(params: {
  workspaceDir: string;
  relativePath: string;
}): Promise<MemoryArtifactProvenance | undefined> {
  const address = resolveAddress(params);
  if (!address) {
    return undefined;
  }
  const stored = normalizeStoredProvenance(openStore().lookup(address.storeKey), address);
  return stored ? toPublicProvenance(stored) : undefined;
}

export async function listMemoryArtifactProvenance(params: {
  workspaceDir: string;
}): Promise<Array<{ relativePath: string; provenance: MemoryArtifactProvenance }>> {
  const workspaceKey = sha256(normalizeWorkspaceKey(params.workspaceDir));
  const prefix = `${workspaceKey}:`;
  return openStore()
    .entries()
    .filter((entry) => entry.key.startsWith(prefix))
    .flatMap((entry) => {
      const address = {
        workspaceKey,
        relativePath: entry.value.relativePath,
        storeKey: entry.key,
      };
      const stored = normalizeStoredProvenance(entry.value, address);
      return stored
        ? [{ relativePath: stored.relativePath, provenance: toPublicProvenance(stored) }]
        : [];
    });
}

/**
 * Automatic context and dreaming must not promote quarantined or unknown session sources.
 * Re-exported through the plugin SDK (`memory-core-host-runtime-core.ts`); keep this a
 * standalone core check rather than folding it into the pluggable memory-runtime classifier.
 */
export async function isMemoryArtifactEligibleForAutomaticContext(params: {
  workspaceDir: string;
  relativePath: string;
  content?: string;
}): Promise<boolean> {
  // Classification follows the source, not a lexical alias supplied by an index
  // or bootstrap hook: resolve the real file first, then classify by its
  // resolved workspace-relative identity. The requested name need not already
  // match a known memory filename -- an alias is only rejected once resolution
  // shows it isn't one. An alias outside the workspace has no promotion authority.
  const workspaceRoot = await fs.realpath(params.workspaceDir);
  const requestedJoin = path.resolve(workspaceRoot, params.relativePath);
  if (!isPathInside(workspaceRoot, requestedJoin)) {
    return false;
  }
  let sourcePath: string;
  try {
    sourcePath = await fs.realpath(requestedJoin);
  } catch (error) {
    if (!isMissingPathError(error)) {
      throw error;
    }
    // A hook/plugin can report a purely synthetic bootstrap file with no backing
    // path on disk (e.g. a virtual nested MEMORY.md it injects in-memory). There
    // is no symlink identity to resolve and no file ever existed to quarantine,
    // so classify it by its lexical (pre-resolution) path instead.
    sourcePath = requestedJoin;
  }
  if (!isPathInside(workspaceRoot, sourcePath)) {
    return false;
  }
  const relativePath = normalizeMemoryArtifactRelativePath(
    path.relative(workspaceRoot, sourcePath).replaceAll(path.sep, "/"),
  );
  if (!relativePath) {
    return false;
  }
  const provenance = await readMemoryArtifactProvenance({ ...params, relativePath });
  // Untracked workspace files remain the operator-owned compatibility boundary.
  if (!provenance) {
    return true;
  }
  if (provenance.originClass === "untrusted") {
    return false;
  }
  const content =
    params.content ?? (await fs.readFile(path.join(params.workspaceDir, relativePath), "utf8"));
  return provenance.fileHash === sha256(content);
}
