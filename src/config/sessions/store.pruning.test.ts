// Session store pruning tests cover pruning decisions and retention ordering:
// age/durability-based entry pruning, quota-suspension resume/cleanup
// patches, and file-backed maintenance (active-session preservation, archive
// retention, generated artifact cleanup). Model-run pruning, entry-count
// capping, disk-budget enforcement, protected-entry classification, and
// maintenance-config resolution live in
// store.pruning.capping-and-protection.test.ts.
import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { beginSessionWorkAdmission } from "../../sessions/session-lifecycle-admission.js";
import { createFixtureSuite } from "../../test-utils/fixture-suite.js";
import { applyFileBackedSessionStoreMaintenance } from "./store-maintenance-operations.js";
import { registerSessionMaintenancePreserveKeysProvider } from "./store-maintenance-preserve.js";
import { pruneStaleEntries, resolveQuotaSuspensionEntryMaintenance } from "./store-maintenance.js";
import type { SessionEntry } from "./types.js";

const DAY_MS = 24 * 60 * 60 * 1000;

const fixtureSuite = createFixtureSuite("openclaw-pruning-suite-");

beforeAll(async () => {
  await fixtureSuite.setup();
});

afterAll(async () => {
  await fixtureSuite.cleanup();
});

function makeEntry(updatedAt: number): SessionEntry {
  return { sessionId: crypto.randomUUID(), updatedAt };
}

function makeStore(entries: Array<[string, SessionEntry]>): Record<string, SessionEntry> {
  return Object.fromEntries(entries);
}

function createMaintenanceArtifacts() {
  return {
    archiveRemovedSessionTranscripts: async () => new Set<string>(),
    removeRemovedSessionTrajectoryArtifacts: async () => {},
    cleanupArchivedSessionTranscripts: async () => {},
  };
}

// ---------------------------------------------------------------------------
// Unit tests — each function called with explicit override parameters.
// No config loading needed; overrides bypass resolveMaintenanceConfig().
// ---------------------------------------------------------------------------

describe("pruneStaleEntries", () => {
  it("removes entries older than maxAgeDays", () => {
    const now = Date.now();
    const store = makeStore([
      ["old", makeEntry(now - 31 * DAY_MS)],
      ["fresh", makeEntry(now - DAY_MS)],
    ]);

    const pruned = pruneStaleEntries(store, 30 * DAY_MS);

    expect(pruned).toBe(1);
    expect(store.old).toBeUndefined();
    expect(store).toHaveProperty("fresh");
  });

  it("preserves durable external conversation entries", () => {
    const now = Date.now();
    const store = makeStore([
      ["old", makeEntry(now - 31 * DAY_MS)],
      ["agent:main:slack:channel:C123:thread:1710000000.000100", makeEntry(now - DAY_MS)],
      ["agent:main:slack:channel:C123:thread:1710000000.000200", makeEntry(now - 31 * DAY_MS)],
      ["agent:main:telegram:group:-100123:topic:77", makeEntry(now - 31 * DAY_MS)],
      ["agent:main:slack:channel:C999", makeEntry(now - 31 * DAY_MS)],
      ["agent:main:telegram:group:-100123", { ...makeEntry(now - 31 * DAY_MS), chatType: "group" }],
      ["agent:main:discord:channel:ops", { ...makeEntry(now - 31 * DAY_MS), chatType: "channel" }],
    ]);

    const pruned = pruneStaleEntries(store, 30 * DAY_MS);

    expect(pruned).toBe(2);
    expect(store.old).toBeUndefined();
    expect(store["agent:main:slack:channel:C123:thread:1710000000.000200"]).toBeUndefined();
    expect(store).toHaveProperty("agent:main:slack:channel:C123:thread:1710000000.000100");
    expect(store).toHaveProperty("agent:main:telegram:group:-100123:topic:77");
    expect(store).toHaveProperty("agent:main:slack:channel:C999");
    expect(store).toHaveProperty("agent:main:telegram:group:-100123");
    expect(store).toHaveProperty("agent:main:discord:channel:ops");
  });

  it("preserves model-locked harness sessions even when stale", () => {
    const now = Date.now();
    const lockedKey = "agent:main:harness-owned:locked";
    const store = makeStore([
      [lockedKey, { ...makeEntry(now - 31 * DAY_MS), modelSelectionLocked: true }],
      ["old", makeEntry(now - 31 * DAY_MS)],
    ]);

    const pruned = pruneStaleEntries(store, 30 * DAY_MS);

    expect(pruned).toBe(1);
    expect(store).toHaveProperty(lockedKey);
    expect(store.old).toBeUndefined();
  });

  it("preserves archived entries until they are unarchived", () => {
    const now = Date.now();
    const store = makeStore([
      ["archived", { ...makeEntry(now - 31 * DAY_MS), archivedAt: now - DAY_MS }],
    ]);

    expect(pruneStaleEntries(store, 30 * DAY_MS)).toBe(0);
    expect(store).toHaveProperty("archived");

    delete store.archived?.archivedAt;
    expect(pruneStaleEntries(store, 30 * DAY_MS)).toBe(1);
    expect(store.archived).toBeUndefined();
  });

  it("preserves pinned entries until they are unpinned", () => {
    const now = Date.now();
    const store = makeStore([
      ["pinned", { ...makeEntry(now - 31 * DAY_MS), pinnedAt: now - DAY_MS }],
    ]);

    expect(pruneStaleEntries(store, 30 * DAY_MS)).toBe(0);
    expect(store).toHaveProperty("pinned");

    delete store.pinned?.pinnedAt;
    expect(pruneStaleEntries(store, 30 * DAY_MS)).toBe(1);
    expect(store.pinned).toBeUndefined();
  });
});

describe("resolveQuotaSuspensionEntryMaintenance", () => {
  it("returns an entry-scoped patch when a suspended session should resume", () => {
    const now = Date.now();
    const result = resolveQuotaSuspensionEntryMaintenance({
      entry: {
        ...makeEntry(now),
        quotaSuspension: {
          schemaVersion: 1,
          suspendedAt: now - 30_000,
          expectedResumeBy: now - 1,
          state: "suspended",
          reason: "quota_exhausted",
          failedProvider: "anthropic",
          failedModel: "claude-opus-4-6",
        },
      },
      now,
      ttlMs: 30_000,
    });

    expect(result).toEqual({
      patch: {
        quotaSuspension: {
          schemaVersion: 1,
          suspendedAt: now - 30_000,
          expectedResumeBy: now - 1,
          state: "resuming",
          reason: "quota_exhausted",
          failedProvider: "anthropic",
          failedModel: "claude-opus-4-6",
        },
      },
      cleared: false,
    });
  });

  it("returns an entry-scoped cleanup patch after the resume window expires", () => {
    const now = Date.now();
    const result = resolveQuotaSuspensionEntryMaintenance({
      entry: {
        ...makeEntry(now),
        quotaSuspension: {
          schemaVersion: 1,
          suspendedAt: now - 61_000,
          expectedResumeBy: now - 31_000,
          state: "active",
          reason: "circuit_open",
          failedProvider: "anthropic",
          failedModel: "claude-opus-4-6",
        },
      },
      now,
      ttlMs: 30_000,
    });

    expect(result).toEqual({
      patch: { quotaSuspension: undefined },
      cleared: true,
    });
  });
});

describe("applyFileBackedSessionStoreMaintenance", () => {
  it("preserves the active session and cleans artifacts using the final referenced session set", async () => {
    const now = Date.now();
    const store = makeStore([
      ["stale", { sessionId: "stale-session", updatedAt: now - 30 * DAY_MS }],
      [
        "stale-shared",
        {
          sessionId: "shared-session",
          updatedAt: now - 30 * DAY_MS,
        },
      ],
      ["fresh-shared", { sessionId: "shared-session", updatedAt: now }],
      ["active", { sessionId: "active-session", updatedAt: now - 30 * DAY_MS }],
    ]);
    const archiveCalls: Array<{
      removedSessionFiles: Array<[string, string | undefined]>;
      referencedSessionIds: Set<string>;
    }> = [];
    let trajectoryCleanupReferencedIds: Set<string> | undefined;

    const result = await applyFileBackedSessionStoreMaintenance({
      storePath: "/tmp/openclaw-sessions/sessions.json",
      store,
      activeSessionKey: "active",
      maintenanceConfig: {
        mode: "enforce",
        pruneAfterMs: 7 * DAY_MS,
        maxEntries: 500,
        modelRunPruneAfterMs: DAY_MS,
        resetArchiveRetentionMs: null,
        maxDiskBytes: null,
        highWaterBytes: null,
      },
      log: { warn: () => {}, info: () => {} },
      artifacts: {
        archiveRemovedSessionTranscripts: async (params) => {
          archiveCalls.push({
            removedSessionFiles: [...params.removedSessionFiles],
            referencedSessionIds: new Set(params.referencedSessionIds),
          });
          return new Set();
        },
        removeRemovedSessionTrajectoryArtifacts: async (params) => {
          trajectoryCleanupReferencedIds = new Set(params.referencedSessionIds);
        },
        cleanupArchivedSessionTranscripts: async () => {},
      },
    });

    expect(result.changedStore).toBe(true);
    expect(store.stale).toBeUndefined();
    expect(store["stale-shared"]).toBeUndefined();
    expect(store).toHaveProperty("fresh-shared");
    expect(store).toHaveProperty("active");
    expect(archiveCalls).toEqual([
      {
        removedSessionFiles: [
          ["stale-session", undefined],
          ["shared-session", undefined],
        ],
        referencedSessionIds: new Set(["shared-session", "active-session"]),
      },
    ]);
    expect(trajectoryCleanupReferencedIds).toEqual(new Set(["shared-session", "active-session"]));
  });

  it("reports archive retention failure without aborting file-backed maintenance", async () => {
    const now = Date.now();
    const store = makeStore([
      ["stale", { sessionId: "stale-session", updatedAt: now - 30 * DAY_MS }],
      ["fresh", { sessionId: "fresh-session", updatedAt: now }],
    ]);
    const cleanupError = new Error("archive cleanup denied");
    const warn = vi.fn();
    const onMaintenanceApplied = vi.fn();

    const result = await applyFileBackedSessionStoreMaintenance({
      storePath: "/tmp/openclaw-sessions/sessions.json",
      store,
      maintenanceConfig: {
        mode: "enforce",
        pruneAfterMs: 7 * DAY_MS,
        maxEntries: 500,
        modelRunPruneAfterMs: DAY_MS,
        resetArchiveRetentionMs: 0,
        maxDiskBytes: null,
        highWaterBytes: null,
      },
      onMaintenanceApplied,
      log: { warn, info: () => {} },
      artifacts: {
        archiveRemovedSessionTranscripts: async () => new Set(),
        removeRemovedSessionTrajectoryArtifacts: async () => {},
        cleanupArchivedSessionTranscripts: async () => {
          throw cleanupError;
        },
      },
    });

    expect(result.changedStore).toBe(true);
    expect(store.stale).toBeUndefined();
    expect(store).toHaveProperty("fresh");
    expect(onMaintenanceApplied).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith("session transcript archive retention cleanup failed", {
      error: String(cleanupError),
    });
  });

  it.each([
    { modelRunPruneAfterMs: DAY_MS, modelRunPruned: 1, capped: 0, probePresent: false },
    { modelRunPruneAfterMs: 0, modelRunPruned: 0, capped: 1, probePresent: true },
    { modelRunPruneAfterMs: -DAY_MS, modelRunPruned: 0, capped: 1, probePresent: true },
  ])(
    "applies model-run retention $modelRunPruneAfterMs before forced capping",
    async ({ modelRunPruneAfterMs, modelRunPruned, capped, probePresent }) => {
      const now = Date.now();
      const staleProbe = "agent:main:explicit:model-run-123e4567-e89b-12d3-a456-426614174099";
      const store: Record<string, SessionEntry> = {
        [staleProbe]: makeEntry(now - 2 * DAY_MS),
      };
      for (let i = 0; i < 50; i++) {
        store[`agent:main:explicit:real-${i}`] = makeEntry(now - 3 * DAY_MS);
      }
      let report: { modelRunPruned: number; pruned: number; capped: number } | undefined;

      const result = await applyFileBackedSessionStoreMaintenance({
        storePath: "/tmp/openclaw-sessions/sessions.json",
        store,
        maintenanceConfig: {
          mode: "enforce",
          pruneAfterMs: 7 * DAY_MS,
          maxEntries: 50,
          modelRunPruneAfterMs,
          resetArchiveRetentionMs: null,
          maxDiskBytes: null,
          highWaterBytes: null,
        },
        maintenanceOverride: { mode: "enforce" },
        onMaintenanceApplied: (applied) => {
          report = {
            modelRunPruned: applied.modelRunPruned,
            pruned: applied.pruned,
            capped: applied.capped,
          };
        },
        log: { warn: () => {}, info: () => {} },
        artifacts: {
          archiveRemovedSessionTranscripts: async () => new Set(),
          removeRemovedSessionTrajectoryArtifacts: async () => {},
          cleanupArchivedSessionTranscripts: async () => {},
        },
      });

      expect(result.changedStore).toBe(true);
      expect(report?.modelRunPruned).toBe(modelRunPruned);
      expect(report?.capped).toBe(capped);
      expect(store[staleProbe] != null).toBe(probePresent);
      expect(Object.keys(store)).toHaveLength(50);
      expect(Object.keys(store).filter((key) => key.includes(":real-"))).toHaveLength(50 - capped);
    },
  );

  it("counts protected sessions when triggering capping but never evicts them", async () => {
    const now = Date.now();
    const store = makeStore([
      ["archived-1", { ...makeEntry(now - 5), archivedAt: now }],
      ["archived-2", { ...makeEntry(now - 4), archivedAt: now }],
      ["archived-3", { ...makeEntry(now - 3), archivedAt: now }],
      ["dashboard-1", makeEntry(now - 2)],
      ["dashboard-2", makeEntry(now - 1)],
    ]);
    let capped: number | undefined;

    await applyFileBackedSessionStoreMaintenance({
      storePath: "/tmp/openclaw-sessions/protected-quota.json",
      store,
      maintenanceConfig: {
        mode: "enforce",
        pruneAfterMs: 30 * DAY_MS,
        maxEntries: 2,
        modelRunPruneAfterMs: DAY_MS,
        resetArchiveRetentionMs: null,
        maxDiskBytes: null,
        highWaterBytes: null,
      },
      onMaintenanceApplied: (report) => {
        capped = report.capped;
      },
      log: { warn: () => {}, info: () => {} },
      artifacts: createMaintenanceArtifacts(),
    });

    expect(capped).toBe(2);
    expect(Object.keys(store)).toHaveLength(3);
    expect(store).toHaveProperty("archived-1");
    expect(store).toHaveProperty("archived-2");
    expect(store).toHaveProperty("archived-3");
    expect(store["dashboard-1"]).toBeUndefined();
    expect(store["dashboard-2"]).toBeUndefined();
  });

  it.each([
    {
      name: "preserves every active admission instead of only the writer session",
      storeName: "active-admissions",
      preserved: [
        ["agent:main:cron:job:run:active", "active-session"],
        ["writer", "writer-session"],
      ],
      identities: ["agent:main:cron:job:run:active", "active-session"],
      activeSessionKey: "writer",
    },
    {
      name: "preserves every store alias backed by an active session id",
      storeName: "active-aliases",
      preserved: [
        ["agent:main:cron:job:run:active", "active-alias-session"],
        ["agent:main:cron:job:run:active:thread:reply", "active-alias-session"],
      ],
      identities: ["active-alias-session"],
      activeSessionKey: undefined,
    },
    {
      name: "preserves a raw legacy store key matched by a canonical admission identity",
      storeName: "active-legacy-key",
      preserved: [["Agent:Main:Subagent:CHILD", "active-legacy-session"]],
      identities: ["agent:main:subagent:child"],
      activeSessionKey: undefined,
    },
    {
      name: "preserves a cloud-owned session independently of the active writer",
      storeName: "active-cloud-placement",
      preserved: [["agent:main:explicit:cloud-owned", "cloud-placement-session"]],
      identities: ["unrelated-writer-session"],
      activeSessionKey: undefined,
      providerKeys: ["agent:main:explicit:cloud-owned"],
    },
  ] as const)("$name", async (scenario) => {
    const { storeName, preserved, identities, activeSessionKey } = scenario;
    const now = Date.now();
    const storePath = `/tmp/openclaw-sessions/${storeName}.json`;
    const store = makeStore([
      ...preserved.map(([key, sessionId], index): [string, SessionEntry] => [
        key,
        { sessionId, updatedAt: now - preserved.length - 1 + index },
      ]),
      ["removable-old", { sessionId: "removable-old-session", updatedAt: now - 2 }],
      ["removable-recent", { sessionId: "removable-recent-session", updatedAt: now - 1 }],
    ]);
    const admission = await beginSessionWorkAdmission({
      scope: storePath,
      identities: [...identities],
      assertAllowed: () => {},
    });
    const unregisterProvider =
      "providerKeys" in scenario
        ? registerSessionMaintenancePreserveKeysProvider(() => scenario.providerKeys)
        : undefined;

    try {
      await applyFileBackedSessionStoreMaintenance({
        storePath,
        store,
        activeSessionKey,
        maintenanceConfig: {
          mode: "enforce",
          pruneAfterMs: 30 * DAY_MS,
          maxEntries: 1,
          modelRunPruneAfterMs: DAY_MS,
          resetArchiveRetentionMs: null,
          maxDiskBytes: null,
          highWaterBytes: null,
        },
        log: { warn: () => {}, info: () => {} },
        artifacts: createMaintenanceArtifacts(),
      });
      for (const [key] of preserved) {
        expect(store).toHaveProperty(key);
      }
      expect(store["removable-old"]).toBeUndefined();
      expect(store["removable-recent"]).toBeUndefined();
    } finally {
      admission.release();
      unregisterProvider?.();
    }
  });

  it("scopes active preservation by store and releases rows back to maintenance", async () => {
    const now = Date.now();
    const activeStorePath = "/tmp/openclaw-sessions/active-store.json";
    const maintainedStorePath = "/tmp/openclaw-sessions/maintained-store.json";
    const activeSessionId = "shared-session-id";
    const admission = await beginSessionWorkAdmission({
      scope: activeStorePath,
      identities: [activeSessionId],
      assertAllowed: () => {},
    });
    const maintenanceConfig = {
      mode: "enforce" as const,
      pruneAfterMs: 30 * DAY_MS,
      maxEntries: 1,
      modelRunPruneAfterMs: DAY_MS,
      resetArchiveRetentionMs: null,
      maxDiskBytes: null,
      highWaterBytes: null,
    };

    try {
      const otherStore = makeStore([
        ["old", { sessionId: activeSessionId, updatedAt: now - 31 * DAY_MS }],
        ["new", { sessionId: "new-session", updatedAt: now - 1 }],
      ]);
      await applyFileBackedSessionStoreMaintenance({
        storePath: maintainedStorePath,
        store: otherStore,
        maintenanceConfig,
        log: { warn: () => {}, info: () => {} },
        artifacts: createMaintenanceArtifacts(),
      });
      expect(otherStore.old).toBeUndefined();

      const activeStore = makeStore([
        ["old", { sessionId: activeSessionId, updatedAt: now - 31 * DAY_MS }],
        ["new", { sessionId: "new-session", updatedAt: now - 1 }],
      ]);
      await applyFileBackedSessionStoreMaintenance({
        storePath: activeStorePath,
        store: activeStore,
        maintenanceConfig,
        log: { warn: () => {}, info: () => {} },
        artifacts: createMaintenanceArtifacts(),
      });
      expect(activeStore).toHaveProperty("old");

      admission.release();
      await applyFileBackedSessionStoreMaintenance({
        storePath: activeStorePath,
        store: activeStore,
        maintenanceConfig,
        log: { warn: () => {}, info: () => {} },
        artifacts: createMaintenanceArtifacts(),
      });
      expect(activeStore.old).toBeUndefined();
    } finally {
      admission.release();
    }
  });
});
