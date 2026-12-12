// Session store pruning integration tests cover filesystem-backed pruning.
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createSuiteTempRootTracker } from "../../test-helpers/temp-dir.js";
import {
  resolveTrajectoryFilePath,
  resolveTrajectoryPointerFilePath,
} from "../../trajectory/paths.js";
import type { SessionEntry } from "./types.js";

// Keep integration tests deterministic: never read a real openclaw.json.
vi.mock("../config.js", async () => ({
  ...(await vi.importActual<typeof import("../config.js")>("../config.js")),
  getRuntimeConfig: vi.fn().mockReturnValue({}),
}));

import { saveLegacySessionStore } from "../../infra/state-migrations.legacy-session-store.js";
import { closeOpenClawAgentDatabasesForTest } from "../../state/openclaw-agent-db.js";
import { getRuntimeConfig } from "../config.js";
import { runSessionsCleanup } from "./cleanup-service.js";
import {
  appendTranscriptEventSync,
  appendTranscriptMessageSync,
  inspectTranscriptEventsSync,
  listSessionEntriesCore,
  loadSessionEntry,
  replaceSessionEntrySync,
} from "./session-accessor.js";
import { clearSessionStoreCaches } from "./store-cache.js";
import { loadSessionStoreFromDisk } from "./store-load.js";
import { clearSessionStoreCacheForTest as clearSessionStoreWriterStateForTest } from "./store-writer-state.js";

// store-writer-state's "for test" clear only drains writer queues and the
// skill-prompt-ref cache; the object/serialized/snapshot caches these tests
// exercise live in store-cache.ts and need their own reset, or state leaks
// across tests.
function clearSessionStoreCacheForTest(): void {
  clearSessionStoreCaches();
  clearSessionStoreWriterStateForTest();
}

// These tests exercise real maintenance/pruning behavior (archive, prune,
// cap), which only runs inside the real write path, so fixture writes route
// through the doctor-only legacy writer rather than a plain fs write.
const saveSessionStore = saveLegacySessionStore;

let mockLoadConfig: ReturnType<typeof vi.fn>;

const DAY_MS = 24 * 60 * 60 * 1000;
const ENFORCED_MAINTENANCE_OVERRIDE = {
  mode: "enforce" as const,
  pruneAfterMs: 7 * DAY_MS,
  maxEntries: 500,
  modelRunPruneAfterMs: DAY_MS,
  resetArchiveRetentionMs: 7 * DAY_MS,
  maxDiskBytes: null,
  highWaterBytes: null,
};

const archiveTimestamp = (ms: number) => new Date(ms).toISOString().replaceAll(":", "-");

const suiteRootTracker = createSuiteTempRootTracker({ prefix: "openclaw-pruning-integ-" });

function makeEntry(updatedAt: number): SessionEntry {
  return { sessionId: crypto.randomUUID(), updatedAt };
}

function applyEnforcedMaintenanceConfig(mockLoadConfigValue: ReturnType<typeof vi.fn>) {
  mockLoadConfigValue.mockReturnValue({
    session: {
      maintenance: {
        mode: "enforce",
        pruneAfter: "7d",
        maxEntries: 500,
      },
    },
  });
}

async function createCaseDir(prefix: string): Promise<string> {
  return await suiteRootTracker.make(prefix);
}

async function expectPathExists(targetPath: string): Promise<void> {
  await expect(fs.access(targetPath)).resolves.toBeUndefined();
}

async function expectPathMissing(targetPath: string): Promise<void> {
  try {
    await fs.stat(targetPath);
  } catch (error) {
    expect((error as { code?: unknown }).code).toBe("ENOENT");
    return;
  }
  throw new Error(`expected missing path: ${targetPath}`);
}

function createStaleAndFreshStore(now = Date.now()): Record<string, SessionEntry> {
  return {
    stale: makeEntry(now - 30 * DAY_MS),
    fresh: makeEntry(now),
  };
}

describe("Integration: saveSessionStore with pruning", () => {
  let testDir: string;
  let storePath: string;
  let savedCacheTtl: string | undefined;

  beforeAll(async () => {
    await suiteRootTracker.setup();
  });

  afterAll(async () => {
    await suiteRootTracker.cleanup();
  });

  beforeEach(async () => {
    mockLoadConfig = vi.mocked(getRuntimeConfig) as ReturnType<typeof vi.fn>;
    mockLoadConfig.mockReset();
    testDir = await createCaseDir("pruning-integ");
    storePath = path.join(testDir, "sessions.json");
    savedCacheTtl = process.env.OPENCLAW_SESSION_CACHE_TTL_MS;
    process.env.OPENCLAW_SESSION_CACHE_TTL_MS = "0";
    clearSessionStoreCacheForTest();
  });

  afterEach(() => {
    mockLoadConfig.mockReset();
    clearSessionStoreCacheForTest();
    closeOpenClawAgentDatabasesForTest();
    if (savedCacheTtl === undefined) {
      delete process.env.OPENCLAW_SESSION_CACHE_TTL_MS;
    } else {
      process.env.OPENCLAW_SESSION_CACHE_TTL_MS = savedCacheTtl;
    }
  });

  it("saveSessionStore prunes stale model-run probes before capping real sessions", async () => {
    const now = Date.now();
    const staleModelRun = "agent:main:explicit:model-run-123e4567-e89b-12d3-a456-426614174000";
    const recentModelRun = "agent:main:explicit:model-run-123e4567-e89b-12d3-a456-426614174001";
    const normalRecent = "agent:main:explicit:normal-recent";
    const store: Record<string, SessionEntry> = {
      [staleModelRun]: makeEntry(now - 2 * DAY_MS),
      [recentModelRun]: makeEntry(now),
      [normalRecent]: makeEntry(now - 2 * DAY_MS),
    };

    await saveSessionStore(storePath, store, {
      maintenanceOverride: {
        ...ENFORCED_MAINTENANCE_OVERRIDE,
        pruneAfterMs: 30 * DAY_MS,
        maxEntries: 2,
      },
    });

    const loaded = loadSessionStoreFromDisk(storePath, { skipCache: true });
    expect(loaded[staleModelRun]).toBeUndefined();
    expect(loaded).toHaveProperty(recentModelRun);
    expect(loaded).toHaveProperty(normalRecent);
  });

  it("sessions cleanup dry-run and apply report stale model-run probe pruning", async () => {
    const now = Date.now();
    const staleModelRun = "agent:main:explicit:model-run-123e4567-e89b-12d3-a456-426614174010";
    const recentModelRun = "agent:main:explicit:model-run-123e4567-e89b-12d3-a456-426614174011";
    replaceSessionEntrySync({ sessionKey: staleModelRun, storePath }, makeEntry(now - 2 * DAY_MS));
    replaceSessionEntrySync({ sessionKey: recentModelRun, storePath }, makeEntry(now));

    const cfg = { session: { store: storePath } };
    mockLoadConfig.mockReturnValue({
      session: {
        maintenance: {
          mode: "enforce",
          pruneAfter: "30d",
          maxEntries: 500,
        },
      },
    });
    const defaultDryRun = await runSessionsCleanup({
      cfg,
      opts: { dryRun: true, enforce: true },
      targets: [{ agentId: "main", storePath }],
    });

    expect(defaultDryRun.previewResults[0]?.summary.modelRunPruned).toBe(0);
    expect(loadSessionEntry({ sessionKey: staleModelRun, storePath })).toBeDefined();

    mockLoadConfig.mockReturnValue({
      session: {
        maintenance: {
          mode: "enforce",
          pruneAfter: "30d",
          maxEntries: 1,
        },
      },
    });
    const dryRun = await runSessionsCleanup({
      cfg,
      opts: { dryRun: true, enforce: true },
      targets: [{ agentId: "main", storePath }],
    });

    expect(dryRun.previewResults[0]?.summary.modelRunPruned).toBe(1);
    expect(loadSessionEntry({ sessionKey: staleModelRun, storePath })).toBeDefined();

    const applied = await runSessionsCleanup({
      cfg,
      opts: { dryRun: false, enforce: true },
      targets: [{ agentId: "main", storePath }],
    });

    expect(applied.appliedSummaries[0]?.modelRunPruned).toBe(1);
    expect(loadSessionEntry({ sessionKey: staleModelRun, storePath })).toBeUndefined();
    expect(loadSessionEntry({ sessionKey: recentModelRun, storePath })).toBeDefined();
  });

  it("saveSessionStore pressure-gates unset default model-run pruning", async () => {
    const now = Date.now();
    const staleModelRun = "agent:main:explicit:model-run-123e4567-e89b-12d3-a456-426614174020";
    const recentModelRun = "agent:main:explicit:model-run-123e4567-e89b-12d3-a456-426614174021";

    mockLoadConfig.mockReturnValue({
      session: {
        maintenance: {
          mode: "enforce",
          pruneAfter: "30d",
          maxEntries: 500,
        },
      },
    });
    await saveSessionStore(storePath, {
      [staleModelRun]: makeEntry(now - 2 * DAY_MS),
      [recentModelRun]: makeEntry(now),
    });
    expect(loadSessionStoreFromDisk(storePath, { skipCache: true })).toHaveProperty(staleModelRun);

    mockLoadConfig.mockReturnValue({
      session: {
        maintenance: {
          mode: "enforce",
          pruneAfter: "30d",
          maxEntries: 1,
        },
      },
    });
    await saveSessionStore(storePath, loadSessionStoreFromDisk(storePath, { skipCache: true }));

    const loaded = loadSessionStoreFromDisk(storePath, { skipCache: true });
    expect(loaded[staleModelRun]).toBeUndefined();
    expect(loaded).toHaveProperty(recentModelRun);
  });

  it("saveSessionStore prunes stale entries on write", async () => {
    applyEnforcedMaintenanceConfig(mockLoadConfig);

    const store = createStaleAndFreshStore();

    await saveSessionStore(storePath, store, {
      maintenanceOverride: ENFORCED_MAINTENANCE_OVERRIDE,
    });

    const loaded = loadSessionStoreFromDisk(storePath, { skipCache: true });
    expect(loaded.stale).toBeUndefined();
    expect(loaded).toHaveProperty("fresh");
  });

  it("archives transcript files for stale sessions pruned on write", async () => {
    applyEnforcedMaintenanceConfig(mockLoadConfig);

    const now = Date.now();
    const staleSessionId = "stale-session";
    const freshSessionId = "fresh-session";
    const store: Record<string, SessionEntry> = {
      stale: { sessionId: staleSessionId, updatedAt: now - 30 * DAY_MS },
      fresh: { sessionId: freshSessionId, updatedAt: now },
    };
    const staleTranscript = path.join(testDir, `${staleSessionId}.jsonl`);
    const freshTranscript = path.join(testDir, `${freshSessionId}.jsonl`);
    await fs.writeFile(staleTranscript, '{"type":"session"}\n', "utf-8");
    await fs.writeFile(freshTranscript, '{"type":"session"}\n', "utf-8");

    await saveSessionStore(storePath, store);

    const loaded = loadSessionStoreFromDisk(storePath);
    expect(loaded.stale).toBeUndefined();
    expect(loaded).toHaveProperty("fresh");
    await expectPathMissing(staleTranscript);
    await expectPathExists(freshTranscript);
    const dirEntries = await fs.readdir(testDir);
    const archived = dirEntries.filter((entry) =>
      entry.startsWith(`${staleSessionId}.jsonl.deleted.`),
    );
    expect(archived).toHaveLength(1);
  });

  it("removes trajectory sidecars for stale sessions pruned on write", async () => {
    applyEnforcedMaintenanceConfig(mockLoadConfig);

    const now = Date.now();
    const staleSessionId = "stale-trajectory-session";
    const freshSessionId = "fresh-trajectory-session";
    const store: Record<string, SessionEntry> = {
      stale: { sessionId: staleSessionId, updatedAt: now - 30 * DAY_MS },
      fresh: { sessionId: freshSessionId, updatedAt: now },
    };
    const staleTranscript = path.join(testDir, `${staleSessionId}.jsonl`);
    const freshTranscript = path.join(testDir, `${freshSessionId}.jsonl`);
    const staleRuntime = resolveTrajectoryFilePath({
      env: {},
      sessionFile: staleTranscript,
      sessionId: staleSessionId,
    });
    const freshRuntime = resolveTrajectoryFilePath({
      env: {},
      sessionFile: freshTranscript,
      sessionId: freshSessionId,
    });
    const stalePointer = resolveTrajectoryPointerFilePath(staleTranscript);
    const freshPointer = resolveTrajectoryPointerFilePath(freshTranscript);
    await fs.writeFile(staleTranscript, '{"type":"session"}\n', "utf-8");
    await fs.writeFile(freshTranscript, '{"type":"session"}\n', "utf-8");
    await fs.writeFile(staleRuntime, '{"traceSchema":"openclaw-trajectory"}\n', "utf-8");
    await fs.writeFile(freshRuntime, '{"traceSchema":"openclaw-trajectory"}\n', "utf-8");
    await fs.writeFile(
      stalePointer,
      JSON.stringify({
        traceSchema: "openclaw-trajectory-pointer",
        schemaVersion: 1,
        sessionId: staleSessionId,
        runtimeFile: staleRuntime,
      }),
      "utf-8",
    );
    await fs.writeFile(
      freshPointer,
      JSON.stringify({
        traceSchema: "openclaw-trajectory-pointer",
        schemaVersion: 1,
        sessionId: freshSessionId,
        runtimeFile: freshRuntime,
      }),
      "utf-8",
    );

    await saveSessionStore(storePath, store);

    await expectPathMissing(staleRuntime);
    await expectPathMissing(stalePointer);
    await expectPathExists(freshRuntime);
    await expectPathExists(freshPointer);
  });

  it("sessions cleanup prunes old unreferenced session artifacts without touching referenced files", async () => {
    applyEnforcedMaintenanceConfig(mockLoadConfig);

    const now = Date.now();
    const oldDate = new Date(now - 10 * DAY_MS);
    const freshDate = new Date(now);
    const referencedCheckpointPath = path.join(
      testDir,
      "fresh-session.checkpoint.22222222-2222-4222-8222-222222222222.jsonl",
    );
    const referencedPostCompactionPath = path.join(testDir, "fresh-session-compacted.jsonl");
    const freshKey = "agent:main:explicit:fresh";
    const freshEntry: SessionEntry = {
      sessionId: "fresh-session",
      updatedAt: now,
      compactionCheckpoints: [
        {
          checkpointId: "referenced",
          sessionKey: freshKey,
          sessionId: "fresh-session",
          createdAt: now,
          reason: "manual",
          preCompaction: {
            sessionId: "fresh-session",
            sessionFile: referencedCheckpointPath,
            leafId: "leaf",
          },
          postCompaction: {
            sessionId: "fresh-session",
            sessionFile: referencedPostCompactionPath,
          },
        },
      ],
    };
    const referencedTranscript = path.join(testDir, "fresh-session.jsonl");
    const oldOrphanTranscript = path.join(testDir, "orphan-session.jsonl");
    const freshOrphanTranscript = path.join(testDir, "fresh-orphan.jsonl");
    const orphanRuntime = path.join(testDir, "orphan-session.trajectory.jsonl");
    const orphanPointer = path.join(testDir, "orphan-session.trajectory-path.json");
    const orphanCheckpoint = path.join(
      testDir,
      "orphan-session.checkpoint.11111111-1111-4111-8111-111111111111.jsonl",
    );
    replaceSessionEntrySync({ sessionKey: freshKey, storePath }, freshEntry);
    await fs.writeFile(referencedTranscript, "referenced", "utf-8");
    await fs.writeFile(referencedCheckpointPath, "referenced checkpoint", "utf-8");
    await fs.writeFile(referencedPostCompactionPath, "referenced post-compaction", "utf-8");
    await fs.writeFile(oldOrphanTranscript, "orphan transcript", "utf-8");
    await fs.writeFile(freshOrphanTranscript, "fresh orphan", "utf-8");
    await fs.writeFile(orphanRuntime, "orphan runtime", "utf-8");
    await fs.writeFile(orphanPointer, "orphan pointer", "utf-8");
    await fs.writeFile(orphanCheckpoint, "orphan checkpoint", "utf-8");
    for (const file of [
      referencedTranscript,
      referencedCheckpointPath,
      referencedPostCompactionPath,
      oldOrphanTranscript,
      orphanRuntime,
      orphanPointer,
      orphanCheckpoint,
    ]) {
      await fs.utimes(file, oldDate, oldDate);
    }
    await fs.utimes(freshOrphanTranscript, freshDate, freshDate);

    const dryRun = await runSessionsCleanup({
      cfg: {},
      opts: { store: storePath, dryRun: true, enforce: true },
      targets: [{ agentId: "main", storePath }],
    });
    expect(dryRun.previewResults[0]?.summary.unreferencedArtifacts.removedFiles).toBe(4);
    await expectPathExists(oldOrphanTranscript);
    await expectPathExists(orphanRuntime);
    await expectPathExists(orphanPointer);
    await expectPathExists(orphanCheckpoint);

    const applied = await runSessionsCleanup({
      cfg: {},
      opts: { store: storePath, enforce: true },
      targets: [{ agentId: "main", storePath }],
    });

    expect(applied.appliedSummaries[0]?.unreferencedArtifacts.removedFiles).toBe(4);
    await expectPathMissing(oldOrphanTranscript);
    await expectPathMissing(orphanRuntime);
    await expectPathMissing(orphanPointer);
    await expectPathMissing(orphanCheckpoint);
    await expectPathExists(referencedTranscript);
    await expectPathExists(referencedCheckpointPath);
    await expectPathExists(referencedPostCompactionPath);
    await expectPathExists(freshOrphanTranscript);
  });

  it("sessions cleanup fix-missing prunes malformed stored session rows", async () => {
    applyEnforcedMaintenanceConfig(mockLoadConfig);

    const now = Date.now();
    // SQLite transcripts are looked up by exact sessionId (no sessionFile path or directory
    // scan), so the legacy "bad relative path"/"missing relative file" distinctions collapse
    // into one mechanism: an entry whose sessionId has no transcript_events rows is missing.
    const missingKeys = [
      "agent:main:invalid-no-file",
      "agent:main:invalid-bad-file",
      "agent:main:invalid-missing-relative-file",
      "agent:main:empty-present",
      "agent:main:header-only-present",
    ];
    for (const key of missingKeys) {
      replaceSessionEntrySync(
        { sessionKey: key, storePath },
        { sessionId: `s-${key}`, updatedAt: now },
      );
    }
    // A non-message transcript row (a bare header, no message content) is still message-free.
    appendTranscriptEventSync(
      {
        sessionKey: "agent:main:header-only-present",
        sessionId: "s-agent:main:header-only-present",
        storePath,
      },
      { type: "proof", id: "header" },
    );
    // A self-referential sessionId (equal to its own key) with no legacy sessionFile marks a
    // pending agent-scoped routing entry; fix-missing must preserve it without a transcript check.
    replaceSessionEntrySync(
      { sessionKey: "agent:main:metadata", storePath },
      { sessionId: "agent:main:metadata", updatedAt: now, groupActivation: "always" },
    );
    const presentKeys = [
      "agent:main:legacy-present-invalid-id",
      "agent:main:valid-present",
      "agent:main:user-only-present",
      "agent:main:legacy-role-present",
      "agent:main:legacy-nested-role-present",
    ];
    for (const key of presentKeys) {
      const sessionId = `s-${key}`;
      replaceSessionEntrySync({ sessionKey: key, storePath }, { sessionId, updatedAt: now });
      appendTranscriptMessageSync(
        { sessionKey: key, sessionId, storePath },
        {
          eventId: `${sessionId}-message`,
          message: { role: "user", content: [{ type: "text", text: "hello" }] },
        },
      );
    }

    const dryRun = await runSessionsCleanup({
      cfg: {},
      opts: { store: storePath, dryRun: true, enforce: true, fixMissing: true },
      targets: [{ agentId: "main", storePath }],
    });
    const preview = dryRun.previewResults[0];
    expect(preview?.summary.missing).toBe(5);
    expect(preview?.summary.beforeCount).toBe(11);
    expect(preview?.summary.afterCount).toBe(6);
    for (const key of missingKeys) {
      expect(preview?.missingKeys.has(key)).toBe(true);
    }
    expect(preview?.missingKeys.has("agent:main:metadata")).toBe(false);
    for (const key of presentKeys) {
      expect(preview?.missingKeys.has(key)).toBe(false);
    }
    // Dry-run must not mutate the store: the first missing entry is still readable.
    expect(loadSessionEntry({ sessionKey: missingKeys[0]!, storePath })).toBeDefined();

    const applied = await runSessionsCleanup({
      cfg: {},
      opts: { store: storePath, enforce: true, fixMissing: true },
      targets: [{ agentId: "main", storePath }],
    });

    expect(applied.appliedSummaries[0]?.missing).toBe(5);
    expect(applied.appliedSummaries[0]?.afterCount).toBe(6);
    const persistedKeys = listSessionEntriesCore({ agentId: "main", storePath })
      .map(({ sessionKey }) => sessionKey)
      .toSorted();
    expect(persistedKeys).toEqual(["agent:main:metadata", ...presentKeys].toSorted());
    const metadataEntry = loadSessionEntry({ sessionKey: "agent:main:metadata", storePath });
    expect(metadataEntry).toMatchObject({
      groupActivation: "always",
      sessionId: "agent:main:metadata",
    });
    for (const key of presentKeys) {
      const sessionId = `s-${key}`;
      expect(loadSessionEntry({ sessionKey: key, storePath })).toMatchObject({ sessionId });
      const events = inspectTranscriptEventsSync({ sessionKey: key, sessionId, storePath }).events;
      expect(events.some((event) => (event as { type?: unknown }).type === "message")).toBe(true);
    }
  });

  it("sessions cleanup previews stale direct DM rows after dmScope returns to main", async () => {
    applyEnforcedMaintenanceConfig(mockLoadConfig);

    const now = Date.now();
    const directTranscript = path.join(testDir, "direct-session.jsonl");
    replaceSessionEntrySync(
      { sessionKey: "agent:main:main", storePath },
      { sessionId: "main-session", updatedAt: now },
    );
    replaceSessionEntrySync(
      { sessionKey: "agent:main:telegram:direct:6101296751", storePath },
      {
        sessionId: "direct-session",
        updatedAt: now,
        lastChannel: "telegram",
        lastTo: "6101296751",
      },
    );
    replaceSessionEntrySync(
      { sessionKey: "agent:main:telegram::direct:malformed", storePath },
      { sessionId: "malformed-session", updatedAt: now },
    );
    // Unrelated on-disk artifact: proves a preview-only dry-run never deletes files.
    await fs.writeFile(directTranscript, "direct", "utf-8");

    const dryRun = await runSessionsCleanup({
      cfg: { session: { dmScope: "main" } },
      opts: { store: storePath, dryRun: true, enforce: true, fixDmScope: true },
      targets: [{ agentId: "main", storePath }],
    });

    const preview = dryRun.previewResults[0];
    expect(preview?.summary.dmScopeRetired).toBe(1);
    expect(preview?.summary.afterCount).toBe(2);
    expect(preview?.dmScopeRetiredKeys.has("agent:main:telegram:direct:6101296751")).toBe(true);
    expect(preview?.dmScopeRetiredKeys.has("agent:main:telegram::direct:malformed")).toBe(false);
    expect(preview?.summary.unreferencedArtifacts.removedFiles).toBe(0);
    await expectPathExists(directTranscript);
  });

  it("sessions cleanup retires stale direct DM rows and archives their transcripts", async () => {
    applyEnforcedMaintenanceConfig(mockLoadConfig);

    const now = Date.now();
    const directSessionId = "direct-session";
    const nestedSessionId = "nested-agent-session";
    replaceSessionEntrySync(
      { sessionKey: "agent:main:main", storePath },
      { sessionId: "main-session", updatedAt: now },
    );
    replaceSessionEntrySync(
      { sessionKey: "agent:main:telegram:direct:6101296751", storePath },
      {
        sessionId: directSessionId,
        updatedAt: now,
        lastChannel: "telegram",
        lastTo: "6101296751",
      },
    );
    replaceSessionEntrySync(
      { sessionKey: "agent:main:agent:direct:customer", storePath },
      { sessionId: nestedSessionId, updatedAt: now },
    );
    appendTranscriptEventSync(
      {
        sessionKey: "agent:main:telegram:direct:6101296751",
        sessionId: directSessionId,
        storePath,
      },
      { type: "proof", content: "direct" },
    );

    const applied = await runSessionsCleanup({
      cfg: { session: { dmScope: "main" } },
      opts: { store: storePath, enforce: true, fixDmScope: true },
      targets: [{ agentId: "main", storePath }],
    });

    expect(applied.appliedSummaries[0]?.dmScopeRetired).toBe(1);
    expect(loadSessionEntry({ sessionKey: "agent:main:main", storePath })).toBeDefined();
    expect(
      loadSessionEntry({ sessionKey: "agent:main:agent:direct:customer", storePath }),
    ).toBeDefined();
    expect(
      loadSessionEntry({ sessionKey: "agent:main:telegram:direct:6101296751", storePath }),
    ).toBeUndefined();
    const files = await fs.readdir(path.dirname(storePath));
    const archivedDirectTranscripts = files.filter((name) =>
      name.startsWith(`${directSessionId}.jsonl.deleted.`),
    );
    expect(archivedDirectTranscripts.length).toBeGreaterThan(0);
    const archivedNestedTranscripts = files.filter((name) =>
      name.startsWith(`${nestedSessionId}.jsonl.deleted.`),
    );
    expect(archivedNestedTranscripts).toHaveLength(0);
  });

  it("sessions cleanup dry-run excludes stale and capped entry transcripts from orphan counts", async () => {
    mockLoadConfig.mockReturnValue({
      session: {
        maintenance: {
          mode: "enforce",
          pruneAfter: "7d",
          maxEntries: 1,
        },
      },
    });

    const now = Date.now();
    replaceSessionEntrySync(
      { sessionKey: "agent:main:explicit:stale", storePath },
      { sessionId: "stale-session", updatedAt: now - 30 * DAY_MS },
    );
    replaceSessionEntrySync(
      { sessionKey: "agent:main:explicit:capped", storePath },
      { sessionId: "capped-session", updatedAt: now - DAY_MS },
    );
    replaceSessionEntrySync(
      { sessionKey: "agent:main:explicit:fresh", storePath },
      { sessionId: "fresh-session", updatedAt: now },
    );
    const staleTranscript = path.join(testDir, "stale-session.jsonl");
    const cappedTranscript = path.join(testDir, "capped-session.jsonl");
    const freshTranscript = path.join(testDir, "fresh-session.jsonl");
    await fs.writeFile(staleTranscript, "stale", "utf-8");
    await fs.writeFile(cappedTranscript, "capped", "utf-8");
    await fs.writeFile(freshTranscript, "fresh", "utf-8");
    const oldDate = new Date(now - 10 * DAY_MS);
    await fs.utimes(staleTranscript, oldDate, oldDate);
    await fs.utimes(cappedTranscript, oldDate, oldDate);

    const dryRun = await runSessionsCleanup({
      cfg: {},
      opts: { store: storePath, dryRun: true, enforce: true },
      targets: [{ agentId: "main", storePath }],
    });

    expect(dryRun.previewResults[0]?.summary.pruned).toBe(1);
    expect(dryRun.previewResults[0]?.summary.capped).toBe(1);
    expect(dryRun.previewResults[0]?.summary.unreferencedArtifacts.removedFiles).toBe(0);
    await expectPathExists(staleTranscript);
    await expectPathExists(cappedTranscript);
    await expectPathExists(freshTranscript);
  });

  it("cleans up reset archives using resetArchiveRetention", async () => {
    mockLoadConfig.mockReturnValue({
      session: {
        maintenance: {
          mode: "enforce",
          pruneAfter: "30d",
          resetArchiveRetention: "3d",
          maxEntries: 500,
        },
      },
    });

    const now = Date.now();
    const store: Record<string, SessionEntry> = {
      fresh: { sessionId: "fresh-session", updatedAt: now },
    };
    const oldReset = path.join(
      testDir,
      `old-reset.jsonl.reset.${archiveTimestamp(now - 10 * DAY_MS)}`,
    );
    const freshReset = path.join(
      testDir,
      `fresh-reset.jsonl.reset.${archiveTimestamp(now - DAY_MS)}`,
    );
    await fs.writeFile(oldReset, "old", "utf-8");
    await fs.writeFile(freshReset, "fresh", "utf-8");

    await saveSessionStore(storePath, store);

    await expectPathMissing(oldReset);
    await expectPathExists(freshReset);
  });

  it("saveSessionStore skips enforcement when maintenance mode is warn", async () => {
    mockLoadConfig.mockReturnValue({
      session: {
        maintenance: {
          mode: "warn",
          pruneAfter: "7d",
          maxEntries: 1,
        },
      },
    });

    const store = createStaleAndFreshStore();

    await saveSessionStore(storePath, store);

    const loaded = loadSessionStoreFromDisk(storePath);
    expect(loaded).toHaveProperty("stale");
    expect(loaded).toHaveProperty("fresh");
    expect(Object.keys(loaded)).toHaveLength(2);
  });
});
