// Covers installed plugin index record persistence, caching, and basic
// managed-npm recovery. Edge-case recovery scenarios and record-map helpers
// live in installed-plugin-index-records.recovery.test.ts.
import fs from "node:fs";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { OPENCLAW_STATE_SCHEMA_VERSION } from "../state/openclaw-state-db-contract.js";
import * as stateDbReadOnly from "../state/openclaw-state-db-readonly.js";
import {
  closeOpenClawStateDatabaseForTest,
  runOpenClawStateWriteTransaction,
} from "../state/openclaw-state-db.js";
import { recordPluginCandidateInstallOwner } from "./candidate-install-owner.js";
import type { PluginCandidate } from "./discovery.js";
import { inspectPersistedInstalledPluginIndexInstallRecordsSync } from "./installed-plugin-index-record-state.js";
import {
  clearLoadInstalledPluginIndexInstallRecordsCache,
  loadInstalledPluginIndexInstallRecords,
  loadInstalledPluginIndexInstallRecordsSync,
  readPersistedInstalledPluginIndexInstallRecords,
  readPersistedInstalledPluginIndexInstallRecordsSync,
  resolveInstalledPluginIndexRecordsStorePath,
  writePersistedInstalledPluginIndexInstallRecords,
  writePersistedInstalledPluginIndexInstallRecordsSync,
} from "./installed-plugin-index-records.js";
import { readPersistedInstalledPluginIndex } from "./installed-plugin-index-store.js";
import {
  markRetainedManagedNpmInstall,
  RETAINED_MANAGED_NPM_KEEP_FILES_REASON,
} from "./managed-npm-retention.js";
import { writeManagedNpmPlugin } from "./test-helpers/managed-npm-plugin.js";

const tempDirs = createTempDirTracker();

function createPluginCandidate(stateDir: string, pluginId: string): PluginCandidate {
  const rootDir = path.join(stateDir, "plugins", pluginId);
  fs.mkdirSync(rootDir, { recursive: true });
  const source = path.join(rootDir, "index.ts");
  fs.writeFileSync(source, "export function register() {}\n", "utf8");
  fs.writeFileSync(
    path.join(rootDir, "openclaw.plugin.json"),
    JSON.stringify({
      id: pluginId,
      configSchema: { type: "object" },
    }),
    "utf8",
  );
  return recordPluginCandidateInstallOwner(
    {
      idHint: pluginId,
      source,
      rootDir,
      origin: "global",
    },
    pluginId,
  );
}

function expectRecordFields(record: unknown, expected: Record<string, unknown>) {
  if (!record || typeof record !== "object") {
    throw new Error("Expected record");
  }
  const actual = record as Record<string, unknown>;
  for (const [key, value] of Object.entries(expected)) {
    expect(actual[key]).toEqual(value);
  }
  return actual;
}

function updatePersistedInstallRecordsWithoutClearingCache(
  stateDir: string,
  records: Record<string, PluginInstallRecord>,
) {
  runOpenClawStateWriteTransaction(
    ({ db }) => {
      const now = Date.now();
      db.prepare(
        `
          UPDATE config_machine_state
             SET value_json = json_set(
                   value_json,
                   '$.index.installRecords', json(?),
                   '$.revision', ?
                 ),
                 updated_at_ms = ?
           WHERE state_key = 'plugins.installedIndex'
        `,
      ).run(JSON.stringify(records), now, now);
    },
    { env: { ...process.env, OPENCLAW_STATE_DIR: stateDir } },
  );
}

afterEach(() => {
  closeOpenClawStateDatabaseForTest();
  vi.doUnmock("./installed-plugin-index-store.js");
  clearLoadInstalledPluginIndexInstallRecordsCache();
  tempDirs.cleanup();
});

describe("plugin index install records store", () => {
  it.each([
    { code: "EACCES" },
    { code: "ERR_SQLITE_ERROR", errcode: 5, errstr: "database is locked" },
    { code: "ERR_SQLITE_ERROR", errcode: 6, errstr: "database table is locked" },
  ])("preserves read errors without recovery or cache poisoning: %j", async (details) => {
    const stateDir = tempDirs.make("openclaw-plugin-index-records-");
    const records = { authoritative: { source: "npm", spec: "authoritative@1.0.0" } } as const;
    await writePersistedInstalledPluginIndexInstallRecords(records, { stateDir, candidates: [] });
    writeManagedNpmPlugin({
      stateDir,
      packageName: "recoverable",
      pluginId: "recoverable",
      version: "1.0.0",
    });
    const error = Object.assign(new Error("plugin index read failed"), details);
    const readSpy = vi.spyOn(stateDbReadOnly, "withExistingOpenClawStateDatabaseReadOnly");
    const scanSpy = vi.spyOn(fs, "readdirSync");
    for (const read of [
      inspectPersistedInstalledPluginIndexInstallRecordsSync,
      readPersistedInstalledPluginIndexInstallRecordsSync,
      readPersistedInstalledPluginIndexInstallRecords,
      loadInstalledPluginIndexInstallRecordsSync,
      loadInstalledPluginIndexInstallRecords,
    ]) {
      readSpy.mockImplementationOnce(() => {
        throw error;
      });
      await expect
        .soft(
          Promise.resolve().then(() => read({ stateDir })),
          read.name,
        )
        .rejects.toBe(error);
    }
    expect(scanSpy).not.toHaveBeenCalled();
    readSpy.mockRestore();
    scanSpy.mockRestore();

    const restored = await loadInstalledPluginIndexInstallRecords({ stateDir });
    expect(restored.authoritative).toEqual(records.authoritative);
    expect(restored.recoverable).toMatchObject({ source: "npm", spec: "recoverable@1.0.0" });
    expect(loadInstalledPluginIndexInstallRecordsSync({ stateDir })).toEqual(restored);
  });

  it("writes machine-managed install records outside config", async () => {
    const stateDir = tempDirs.make("openclaw-plugin-index-records-");
    const candidate = createPluginCandidate(stateDir, "twitch");

    await writePersistedInstalledPluginIndexInstallRecords(
      {
        twitch: {
          source: "npm",
          spec: "@openclaw/plugin-twitch@1.0.0",
          installPath: "plugins/npm/@openclaw/plugin-twitch",
        },
      },
      {
        stateDir,
        candidates: [candidate],
        now: () => new Date(1777118400000),
      },
    );

    const indexPath = resolveInstalledPluginIndexRecordsStorePath({ stateDir });
    expect(indexPath).toBe(path.join(stateDir, "state", "openclaw.sqlite"));
    const persisted = await readPersistedInstalledPluginIndex({ stateDir });
    if (!persisted) {
      throw new Error("Expected persisted plugin index");
    }
    expect(persisted.version).toBe(1);
    expect(persisted.generatedAtMs).toBe(1777118400000);
    expectRecordFields(persisted.installRecords?.twitch, {
      source: "npm",
      spec: "@openclaw/plugin-twitch@1.0.0",
      installPath: "plugins/npm/@openclaw/plugin-twitch",
    });
    expect(persisted.plugins).toHaveLength(1);
    expect(persisted.plugins?.[0]?.pluginId).toBe("twitch");
    expect(persisted.plugins?.[0]?.installRecordHash).toMatch(/^[a-f0-9]{64}$/u);
    await expect(readPersistedInstalledPluginIndexInstallRecords({ stateDir })).resolves.toEqual({
      twitch: {
        source: "npm",
        spec: "@openclaw/plugin-twitch@1.0.0",
        installPath: "plugins/npm/@openclaw/plugin-twitch",
      },
    });
  });

  it("preserves install records for plugins without a discovered manifest", async () => {
    const stateDir = tempDirs.make("openclaw-plugin-index-records-");

    await writePersistedInstalledPluginIndexInstallRecords(
      {
        missing: {
          source: "npm",
          spec: "missing-plugin@1.0.0",
          installPath: path.join(stateDir, "plugins", "missing"),
        },
      },
      {
        stateDir,
        candidates: [],
        now: () => new Date(1777118400000),
      },
    );

    const persisted = await readPersistedInstalledPluginIndex({ stateDir });
    if (!persisted) {
      throw new Error("Expected persisted plugin index");
    }
    expectRecordFields(persisted.installRecords?.missing, {
      source: "npm",
      spec: "missing-plugin@1.0.0",
      installPath: path.join(stateDir, "plugins", "missing"),
    });
    expect(persisted.plugins).toEqual([]);
    await expect(loadInstalledPluginIndexInstallRecords({ stateDir })).resolves.toEqual({
      missing: {
        source: "npm",
        spec: "missing-plugin@1.0.0",
        installPath: path.join(stateDir, "plugins", "missing"),
      },
    });
  });

  it("reads persisted records from the plugin index", async () => {
    const stateDir = tempDirs.make("openclaw-plugin-index-records-");
    const candidate = createPluginCandidate(stateDir, "persisted");
    await writePersistedInstalledPluginIndexInstallRecords(
      {
        persisted: {
          source: "npm",
          spec: "persisted@1.0.0",
        },
      },
      { stateDir, candidates: [candidate] },
    );

    await expect(
      loadInstalledPluginIndexInstallRecords({
        stateDir,
      }),
    ).resolves.toEqual({
      persisted: {
        source: "npm",
        spec: "persisted@1.0.0",
      },
    });
  });

  it("preserves newer shared-state schema errors while loading install records", async () => {
    const stateDir = tempDirs.make("openclaw-plugin-index-records-");
    await writePersistedInstalledPluginIndexInstallRecords(
      {
        persisted: {
          source: "npm",
          spec: "persisted@1.0.0",
        },
      },
      { stateDir, candidates: [] },
    );
    closeOpenClawStateDatabaseForTest();
    const databasePath = resolveInstalledPluginIndexRecordsStorePath({ stateDir });
    const { DatabaseSync } = requireNodeSqlite();
    const database = new DatabaseSync(databasePath);
    database.exec(`PRAGMA user_version = ${OPENCLAW_STATE_SCHEMA_VERSION + 1};`);
    database.close();

    expect(() => loadInstalledPluginIndexInstallRecordsSync({ stateDir })).toThrow(
      expect.objectContaining({
        name: "SqliteSchemaVersionError",
        message: expect.stringContaining(
          `uses newer schema version ${OPENCLAW_STATE_SCHEMA_VERSION + 1}`,
        ),
      }),
    );
  });

  it("returns prototype-safe map copies without cloning cached records", async () => {
    const stateDir = tempDirs.make("openclaw-plugin-index-records-");
    const candidate = createPluginCandidate(stateDir, "cached");
    await writePersistedInstalledPluginIndexInstallRecords(
      {
        cached: {
          source: "npm",
          spec: "cached@1.0.0",
        },
      },
      { stateDir, candidates: [candidate] },
    );

    const first = loadInstalledPluginIndexInstallRecordsSync({ stateDir });
    const second = loadInstalledPluginIndexInstallRecordsSync({ stateDir });

    expect(first).not.toBe(second);
    expect(Object.getPrototypeOf(first)).toBeNull();
    expect(Object.getPrototypeOf(second)).toBeNull();
    expect(expectDefined(first.cached, "first.cached test invariant")).toBe(
      expectDefined(second.cached, "second.cached test invariant"),
    );
  });

  it("invalidates cached records when the persisted index is rewritten", () => {
    const stateDir = tempDirs.make("openclaw-plugin-index-records-");
    const first = createPluginCandidate(stateDir, "first");
    writePersistedInstalledPluginIndexInstallRecordsSync(
      {
        first: {
          source: "npm",
          spec: "first@1.0.0",
        },
      },
      { stateDir, candidates: [first] },
    );
    expect(loadInstalledPluginIndexInstallRecordsSync({ stateDir })).toEqual({
      first: {
        source: "npm",
        spec: "first@1.0.0",
      },
    });

    const second = createPluginCandidate(stateDir, "second");
    writePersistedInstalledPluginIndexInstallRecordsSync(
      {
        second: {
          source: "npm",
          spec: "second@1.0.0",
        },
      },
      { stateDir, candidates: [second] },
    );

    expect(loadInstalledPluginIndexInstallRecordsSync({ stateDir })).toEqual({
      second: {
        source: "npm",
        spec: "second@1.0.0",
      },
    });
  });

  it("keeps cached records until cache clear after an external index write", () => {
    const stateDir = tempDirs.make("openclaw-plugin-index-records-");
    const candidate = createPluginCandidate(stateDir, "external");
    writePersistedInstalledPluginIndexInstallRecordsSync(
      {
        external: {
          source: "npm",
          spec: "external@1.0.0",
        },
      },
      { stateDir, candidates: [candidate] },
    );
    expect(loadInstalledPluginIndexInstallRecordsSync({ stateDir })).toEqual({
      external: {
        source: "npm",
        spec: "external@1.0.0",
      },
    });

    updatePersistedInstallRecordsWithoutClearingCache(stateDir, {
      external: {
        source: "npm",
        spec: "external-plugin@2.0.0",
      },
    });

    expect(loadInstalledPluginIndexInstallRecordsSync({ stateDir })).toEqual({
      external: {
        source: "npm",
        spec: "external@1.0.0",
      },
    });

    clearLoadInstalledPluginIndexInstallRecordsCache();

    expect(loadInstalledPluginIndexInstallRecordsSync({ stateDir })).toEqual({
      external: {
        source: "npm",
        spec: "external-plugin@2.0.0",
      },
    });
  });

  it("reads persisted records when the plugin index has no plugin list", async () => {
    const stateDir = tempDirs.make("openclaw-plugin-index-records-");
    await writePersistedInstalledPluginIndexInstallRecords(
      {
        legacy: {
          source: "npm",
          spec: "legacy@1.0.0",
          installPath: path.join(stateDir, "plugins", "legacy"),
        },
      },
      { stateDir, candidates: [] },
    );

    await expect(loadInstalledPluginIndexInstallRecords({ stateDir })).resolves.toEqual({
      legacy: {
        source: "npm",
        spec: "legacy@1.0.0",
        installPath: path.join(stateDir, "plugins", "legacy"),
      },
    });
  });

  it("recovers managed npm plugin records when the persisted ledger is empty", async () => {
    const stateDir = tempDirs.make("openclaw-plugin-index-records-");
    const discordDir = writeManagedNpmPlugin({
      stateDir,
      packageName: "@openclaw/discord",
      pluginId: "discord",
      version: "2026.5.2",
    });
    const codexDir = writeManagedNpmPlugin({
      stateDir,
      packageName: "@openclaw/codex",
      pluginId: "codex",
      version: "2026.5.2",
    });
    const loaded = await loadInstalledPluginIndexInstallRecords({ stateDir });
    expectRecordFields(loaded.codex, {
      source: "npm",
      spec: "@openclaw/codex@2026.5.2",
      installPath: codexDir,
      version: "2026.5.2",
      resolvedName: "@openclaw/codex",
      resolvedVersion: "2026.5.2",
      resolvedSpec: "@openclaw/codex@2026.5.2",
    });
    expectRecordFields(loaded.discord, {
      source: "npm",
      spec: "@openclaw/discord@2026.5.2",
      installPath: discordDir,
      version: "2026.5.2",
      resolvedName: "@openclaw/discord",
      resolvedVersion: "2026.5.2",
      resolvedSpec: "@openclaw/discord@2026.5.2",
    });
    const loadedSync = loadInstalledPluginIndexInstallRecordsSync({ stateDir });
    expectRecordFields(loadedSync.codex, { source: "npm", installPath: codexDir });
    expectRecordFields(loadedSync.discord, { source: "npm", installPath: discordDir });
  });

  it("still recovers legacy flat managed npm plugin records", async () => {
    const stateDir = tempDirs.make("openclaw-plugin-index-records-");
    const discordDir = writeManagedNpmPlugin({
      stateDir,
      packageName: "@openclaw/discord",
      pluginId: "discord",
      version: "2026.5.2",
      layout: "legacy",
    });
    const loaded = await loadInstalledPluginIndexInstallRecords({ stateDir });
    expectRecordFields(loaded.discord, {
      source: "npm",
      spec: "@openclaw/discord@2026.5.2",
      installPath: discordDir,
      version: "2026.5.2",
    });
  });

  it("does not recover a managed npm package retained by an explicit uninstall", async () => {
    const stateDir = tempDirs.make("openclaw-plugin-index-records-");
    const pluginDir = writeManagedNpmPlugin({
      stateDir,
      packageName: "@openclaw/retained-plugin",
      pluginId: "retained-plugin",
      version: "1.0.0",
    });

    expect(
      loadInstalledPluginIndexInstallRecordsSync({ stateDir })["retained-plugin"],
    ).toBeDefined();
    await markRetainedManagedNpmInstall({
      packageDir: pluginDir,
      pluginId: "retained-plugin",
      reason: RETAINED_MANAGED_NPM_KEEP_FILES_REASON,
    });
    clearLoadInstalledPluginIndexInstallRecordsCache();

    expect(
      loadInstalledPluginIndexInstallRecordsSync({ stateDir })["retained-plugin"],
    ).toBeUndefined();
  });

  it("keeps persisted install record metadata over recovered npm records", async () => {
    const stateDir = tempDirs.make("openclaw-plugin-index-records-");
    const customInstallPath = path.join(stateDir, "custom", "node_modules", "@openclaw", "discord");
    writeManagedNpmPlugin({
      stateDir,
      packageName: "@openclaw/discord",
      pluginId: "discord",
      version: "2026.5.2",
    });
    const candidate = createPluginCandidate(stateDir, "discord");
    await writePersistedInstalledPluginIndexInstallRecords(
      {
        discord: {
          source: "npm",
          spec: "@openclaw/discord@beta",
          installPath: customInstallPath,
          integrity: "sha512-persisted",
        },
      },
      { stateDir, candidates: [candidate] },
    );

    const loaded = await loadInstalledPluginIndexInstallRecords({ stateDir });
    expectRecordFields(loaded.discord, {
      source: "npm",
      spec: "@openclaw/discord@beta",
      installPath: customInstallPath,
      integrity: "sha512-persisted",
    });
  });
});
