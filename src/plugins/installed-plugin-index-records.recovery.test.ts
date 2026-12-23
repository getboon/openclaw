// Covers edge-case managed-npm generation recovery, metadata preservation,
// and plugin install record map helpers. Basic persistence and caching
// behavior lives in installed-plugin-index-records.persistence.test.ts.
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  createPluginInstallRecordMap,
  getPluginInstallRecordMapEntry,
  setPluginInstallRecordMapEntry,
} from "../config/plugin-install-record-map.js";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import { closeOpenClawStateDatabaseForTest } from "../state/openclaw-state-db.js";
import { withMockedWindowsPlatform } from "../test-utils/vitest-spies.js";
import { recordPluginCandidateInstallOwner } from "./candidate-install-owner.js";
import type { PluginCandidate } from "./discovery.js";
import {
  resolvePluginNpmGenerationProjectDir,
  resolvePluginNpmProjectDir,
} from "./install-paths.js";
import {
  clearLoadInstalledPluginIndexInstallRecordsCache,
  loadInstalledPluginIndexInstallRecords,
  loadInstalledPluginIndexInstallRecordsSync,
  readPersistedInstalledPluginIndexInstallRecords,
  recordPluginInstallInRecords,
  removePluginInstallRecordFromRecords,
  withoutPluginInstallRecords,
  writePersistedInstalledPluginIndexInstallRecords,
  writePersistedInstalledPluginIndexInstallRecordsSync,
} from "./installed-plugin-index-records.js";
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

afterEach(() => {
  closeOpenClawStateDatabaseForTest();
  vi.doUnmock("./installed-plugin-index-store.js");
  clearLoadInstalledPluginIndexInstallRecordsCache();
  tempDirs.cleanup();
});

describe("plugin index install records store", () => {
  it.each([
    {
      expectedSpec: "@openclaw/discord",
      label: "bare",
      persistedVersion: "2026.7.1",
      recoveredVersion: "2026.7.1",
      spec: "@openclaw/discord",
    },
    {
      expectedSpec: "@openclaw/discord@latest",
      label: "latest",
      persistedVersion: "2026.7.1",
      recoveredVersion: "2026.7.1",
      spec: "@openclaw/discord@latest",
    },
    {
      expectedSpec: "@openclaw/discord@beta",
      label: "dist-tag",
      persistedVersion: "2026.7.1",
      recoveredVersion: "2026.7.1",
      spec: "@openclaw/discord@beta",
    },
    {
      expectedSpec: "@openclaw/discord@2026.7.1",
      label: "obsolete exact-version",
      persistedVersion: "2026.6.4",
      recoveredVersion: "2026.7.1",
      spec: "@openclaw/discord@2026.6.4",
    },
    {
      expectedSpec: "@openclaw/discord@2027.1.0",
      label: "unsupported legacy range",
      persistedVersion: "2026.6.4",
      recoveredVersion: "2027.1.0",
      spec: "@openclaw/discord@^2026.6.0",
    },
    {
      expectedSpec: "@openclaw/discord@2026.7.2-beta.1",
      label: "bare prerelease",
      persistedVersion: "2026.7.1",
      recoveredVersion: "2026.7.2-beta.1",
      spec: "@openclaw/discord",
    },
    {
      expectedSpec: "@openclaw/discord@2026.7.2-beta.1",
      label: "latest prerelease",
      persistedVersion: "2026.7.1",
      recoveredVersion: "2026.7.2-beta.1",
      spec: "@openclaw/discord@latest",
    },
    {
      expectedSpec: "@openclaw/discord@beta",
      label: "opted-in prerelease",
      persistedVersion: "2026.7.1",
      recoveredVersion: "2026.7.2-beta.1",
      spec: "@openclaw/discord@beta",
    },
  ])(
    "recovers a valid managed generation with a compatible $label selector",
    async ({ expectedSpec, persistedVersion, recoveredVersion, spec }) => {
      const stateDir = tempDirs.make("openclaw-plugin-index-records-");
      const packageName = "@openclaw/discord";
      const fixtureProjectRoot = resolvePluginNpmProjectDir({
        npmDir: path.join(stateDir, "npm"),
        packageName,
      });
      writeManagedNpmPlugin({
        stateDir,
        packageName,
        pluginId: "discord",
        version: recoveredVersion,
      });
      const staleProjectRoot = resolvePluginNpmGenerationProjectDir({
        npmDir: path.join(stateDir, "npm"),
        packageName,
        generationKey: "discord-2026.6.4",
      });
      const activeProjectRoot = resolvePluginNpmGenerationProjectDir({
        npmDir: path.join(stateDir, "npm"),
        packageName,
        generationKey: `discord-${recoveredVersion}`,
      });
      fs.renameSync(fixtureProjectRoot, activeProjectRoot);
      const stalePackageDir = path.join(
        staleProjectRoot,
        "node_modules",
        ...packageName.split("/"),
      );
      const activePackageDir = path.join(
        activeProjectRoot,
        "node_modules",
        ...packageName.split("/"),
      );

      await writePersistedInstalledPluginIndexInstallRecords(
        {
          discord: {
            source: "npm",
            spec,
            installPath: stalePackageDir,
            version: persistedVersion,
            resolvedName: packageName,
            resolvedVersion: persistedVersion,
            resolvedSpec: `${packageName}@${persistedVersion}`,
            integrity: "sha512-stale",
          },
        },
        { stateDir, candidates: [] },
      );

      const loaded = await loadInstalledPluginIndexInstallRecords({ stateDir });
      const record = expectRecordFields(loaded.discord, {
        source: "npm",
        spec: expectedSpec,
        installPath: activePackageDir,
        version: recoveredVersion,
        resolvedName: packageName,
        resolvedVersion: recoveredVersion,
        resolvedSpec: `${packageName}@${recoveredVersion}`,
      });
      expect(record.integrity).toBeUndefined();

      clearLoadInstalledPluginIndexInstallRecordsCache();
      expectRecordFields(loadInstalledPluginIndexInstallRecordsSync({ stateDir }).discord, {
        installPath: activePackageDir,
        resolvedVersion: recoveredVersion,
      });
    },
  );

  it("recovers when an ENOTDIR ancestor blocks the stale managed generation", async () => {
    const stateDir = tempDirs.make("openclaw-plugin-index-records-");
    const packageName = "@openclaw/discord";
    const npmDir = path.join(stateDir, "npm");
    const fixtureProjectRoot = resolvePluginNpmProjectDir({ npmDir, packageName });
    writeManagedNpmPlugin({
      stateDir,
      packageName,
      pluginId: "discord",
      version: "2026.7.1",
    });
    const activeProjectRoot = resolvePluginNpmGenerationProjectDir({
      npmDir,
      packageName,
      generationKey: "discord-2026.7.1",
    });
    fs.renameSync(fixtureProjectRoot, activeProjectRoot);
    const staleProjectRoot = resolvePluginNpmGenerationProjectDir({
      npmDir,
      packageName,
      generationKey: "discord-2026.6.4",
    });
    fs.writeFileSync(staleProjectRoot, "not a directory", "utf8");
    const stalePackageDir = path.join(staleProjectRoot, "node_modules", ...packageName.split("/"));
    const activePackageDir = path.join(
      activeProjectRoot,
      "node_modules",
      ...packageName.split("/"),
    );

    await writePersistedInstalledPluginIndexInstallRecords(
      {
        discord: {
          source: "npm",
          spec: "@openclaw/discord@latest",
          installPath: stalePackageDir,
          resolvedName: packageName,
          resolvedVersion: "2026.6.4",
          integrity: "sha512-stale",
        },
      },
      { stateDir, candidates: [] },
    );

    const loaded = await loadInstalledPluginIndexInstallRecords({ stateDir });
    const record = expectRecordFields(loaded.discord, {
      spec: "@openclaw/discord@latest",
      installPath: activePackageDir,
      resolvedVersion: "2026.7.1",
    });
    expect(record.integrity).toBeUndefined();
  });

  it("recovers a Windows managed generation when the persisted root casing differs", async () => {
    const stateDir = tempDirs.make("openclaw-plugin-index-records-");
    const packageName = "@openclaw/discord";
    const npmDir = path.join(stateDir, "npm");
    const fixtureProjectRoot = resolvePluginNpmProjectDir({ npmDir, packageName });
    writeManagedNpmPlugin({
      stateDir,
      packageName,
      pluginId: "discord",
      version: "2026.7.1",
    });
    const activeProjectRoot = resolvePluginNpmGenerationProjectDir({
      npmDir,
      packageName,
      generationKey: "discord-2026.7.1",
    });
    fs.renameSync(fixtureProjectRoot, activeProjectRoot);
    const activePackageDir = path.join(
      activeProjectRoot,
      "node_modules",
      ...packageName.split("/"),
    );
    const staleProjectRoot = resolvePluginNpmGenerationProjectDir({
      npmDir,
      packageName,
      generationKey: "discord-2026.6.4",
    });
    const stalePackageDir = path
      .join(staleProjectRoot, "node_modules", ...packageName.split("/"))
      .replace(stateDir, stateDir.toUpperCase());

    await writePersistedInstalledPluginIndexInstallRecords(
      {
        discord: {
          source: "npm",
          spec: "@openclaw/discord@latest",
          installPath: stalePackageDir,
          resolvedName: packageName,
          resolvedVersion: "2026.6.4",
        },
      },
      { stateDir, candidates: [] },
    );

    const loaded = await withMockedWindowsPlatform(() =>
      loadInstalledPluginIndexInstallRecords({ stateDir }),
    );
    expectRecordFields(loaded.discord, {
      installPath: activePackageDir,
      resolvedVersion: "2026.7.1",
    });
  });

  it("recovers managed npm metadata when the persisted record points at an older package version", async () => {
    const stateDir = tempDirs.make("openclaw-plugin-index-records-");
    const codexDir = writeManagedNpmPlugin({
      stateDir,
      packageName: "@openclaw/codex",
      pluginId: "codex",
      version: "2026.5.18-beta.1",
    });
    const candidate = createPluginCandidate(stateDir, "codex");
    await writePersistedInstalledPluginIndexInstallRecords(
      {
        codex: {
          source: "npm",
          spec: "@openclaw/codex@2026.5.16-beta.1",
          installPath: codexDir,
          version: "2026.5.16-beta.1",
          resolvedName: "@openclaw/codex",
          resolvedVersion: "2026.5.16-beta.1",
          resolvedSpec: "@openclaw/codex@2026.5.16-beta.1",
          integrity: "sha512-stale",
          shasum: "stale",
          installedAt: "2026-05-16T01:42:54.609Z",
          resolvedAt: "2026-05-16T01:42:52.981Z",
        },
      },
      { stateDir, candidates: [candidate] },
    );

    const loaded = await loadInstalledPluginIndexInstallRecords({ stateDir });
    const record = expectRecordFields(loaded.codex, {
      source: "npm",
      spec: "@openclaw/codex@2026.5.18-beta.1",
      installPath: codexDir,
      version: "2026.5.18-beta.1",
      resolvedName: "@openclaw/codex",
      resolvedVersion: "2026.5.18-beta.1",
      resolvedSpec: "@openclaw/codex@2026.5.18-beta.1",
    });
    expect(record.integrity).toBeUndefined();
    expect(record.shasum).toBeUndefined();
    expect(record.installedAt).toBeUndefined();
    expect(record.resolvedAt).toBeUndefined();

    const loadedSync = loadInstalledPluginIndexInstallRecordsSync({ stateDir });
    expectRecordFields(loadedSync.codex, {
      version: "2026.5.18-beta.1",
      resolvedVersion: "2026.5.18-beta.1",
    });
  });

  it("keeps recovered managed npm records cached until cache clear after package changes", () => {
    const stateDir = tempDirs.make("openclaw-plugin-index-records-");
    const codexDir = writeManagedNpmPlugin({
      stateDir,
      packageName: "@openclaw/codex",
      pluginId: "codex",
      version: "2026.5.18-beta.1",
    });
    expectRecordFields(loadInstalledPluginIndexInstallRecordsSync({ stateDir }).codex, {
      source: "npm",
      spec: "@openclaw/codex@2026.5.18-beta.1",
      installPath: codexDir,
      version: "2026.5.18-beta.1",
    });

    const packagePath = path.join(codexDir, "package.json");
    const packageManifest = JSON.parse(fs.readFileSync(packagePath, "utf8")) as Record<
      string,
      unknown
    >;
    fs.writeFileSync(
      packagePath,
      JSON.stringify({
        ...packageManifest,
        version: "2026.5.19-beta.1",
      }),
      "utf8",
    );

    expectRecordFields(loadInstalledPluginIndexInstallRecordsSync({ stateDir }).codex, {
      source: "npm",
      spec: "@openclaw/codex@2026.5.18-beta.1",
      installPath: codexDir,
      version: "2026.5.18-beta.1",
      resolvedVersion: "2026.5.18-beta.1",
      resolvedSpec: "@openclaw/codex@2026.5.18-beta.1",
    });

    clearLoadInstalledPluginIndexInstallRecordsCache();

    expectRecordFields(loadInstalledPluginIndexInstallRecordsSync({ stateDir }).codex, {
      source: "npm",
      spec: "@openclaw/codex@2026.5.18-beta.1",
      installPath: codexDir,
      version: "2026.5.19-beta.1",
      resolvedVersion: "2026.5.19-beta.1",
      resolvedSpec: "@openclaw/codex@2026.5.19-beta.1",
    });
  });

  it("does not probe install record files again on hot cache hits", () => {
    const stateDir = tempDirs.make("openclaw-plugin-index-records-");
    const candidate = createPluginCandidate(stateDir, "hot-cache");
    writePersistedInstalledPluginIndexInstallRecordsSync(
      {
        "hot-cache": {
          source: "npm",
          spec: "hot-cache@1.0.0",
        },
      },
      { stateDir, candidates: [candidate] },
    );
    expect(loadInstalledPluginIndexInstallRecordsSync({ stateDir })).toEqual({
      "hot-cache": {
        source: "npm",
        spec: "hot-cache@1.0.0",
      },
    });
    const statSpy = vi.spyOn(fs, "statSync");
    const readSpy = vi.spyOn(fs, "readFileSync");

    expect(loadInstalledPluginIndexInstallRecordsSync({ stateDir })).toEqual({
      "hot-cache": {
        source: "npm",
        spec: "hot-cache@1.0.0",
      },
    });

    expect(statSpy).not.toHaveBeenCalled();
    expect(readSpy).not.toHaveBeenCalled();
  });

  it("preserves git install resolution fields in persisted records", async () => {
    const stateDir = tempDirs.make("openclaw-plugin-index-records-");
    const candidate = createPluginCandidate(stateDir, "git-demo");
    await writePersistedInstalledPluginIndexInstallRecords(
      {
        "git-demo": {
          source: "git",
          spec: "git:file:///tmp/git-demo@abc123",
          installPath: path.join(stateDir, "plugins", "git-demo"),
          gitUrl: "file:///tmp/git-demo",
          gitRef: "abc123",
          gitCommit: "abc123",
        },
      },
      { stateDir, candidates: [candidate] },
    );

    const loaded = await loadInstalledPluginIndexInstallRecords({ stateDir });
    expectRecordFields(loaded["git-demo"], {
      source: "git",
      spec: "git:file:///tmp/git-demo@abc123",
      gitUrl: "file:///tmp/git-demo",
      gitRef: "abc123",
      gitCommit: "abc123",
    });
  });

  it("preserves ClawHub ClawPack install metadata in persisted records", async () => {
    const stateDir = tempDirs.make("openclaw-plugin-index-records-");
    const candidate = createPluginCandidate(stateDir, "clawpack-demo");
    await writePersistedInstalledPluginIndexInstallRecords(
      {
        "clawpack-demo": {
          source: "clawhub",
          spec: "clawhub:clawpack-demo",
          installPath: path.join(stateDir, "plugins", "clawpack-demo"),
          clawhubUrl: "https://clawhub.ai",
          clawhubPackage: "clawpack-demo",
          clawhubFamily: "code-plugin",
          clawhubChannel: "official",
          artifactKind: "npm-pack",
          artifactFormat: "tgz",
          npmIntegrity: "sha512-clawpack",
          npmShasum: "1".repeat(40),
          npmTarballName: "clawpack-demo-2026.5.1-beta.2.tgz",
          clawpackSha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          clawpackSpecVersion: 1,
          clawpackManifestSha256:
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          clawpackSize: 4096,
          clawhubTrustDisposition: "review-required",
          clawhubTrustScanStatus: "suspicious",
          clawhubTrustReasons: ["payload_strings"],
          clawhubTrustPending: true,
          clawhubTrustCheckedAt: "2026-05-14T18:00:00.000Z",
          clawhubTrustAcknowledgedAt: "2026-05-14T18:00:03.000Z",
        },
      },
      { stateDir, candidates: [candidate] },
    );

    const loaded = await loadInstalledPluginIndexInstallRecords({ stateDir });
    expectRecordFields(loaded["clawpack-demo"], {
      source: "clawhub",
      spec: "clawhub:clawpack-demo",
      artifactKind: "npm-pack",
      artifactFormat: "tgz",
      npmIntegrity: "sha512-clawpack",
      npmShasum: "1".repeat(40),
      npmTarballName: "clawpack-demo-2026.5.1-beta.2.tgz",
      clawpackSha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      clawpackSpecVersion: 1,
      clawpackManifestSha256: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      clawpackSize: 4096,
      clawhubTrustDisposition: "review-required",
      clawhubTrustScanStatus: "suspicious",
      clawhubTrustReasons: ["payload_strings"],
      clawhubTrustPending: true,
      clawhubTrustCheckedAt: "2026-05-14T18:00:00.000Z",
      clawhubTrustAcknowledgedAt: "2026-05-14T18:00:03.000Z",
    });
  });

  it("returns an empty record map when no plugin index exists", () => {
    const stateDir = tempDirs.make("openclaw-plugin-index-records-");

    const records = loadInstalledPluginIndexInstallRecordsSync({ stateDir });
    expect(Object.keys(records)).toEqual([]);
    expect(Object.getPrototypeOf(records)).toBeNull();
  });

  it("updates and removes records without mutating caller state", () => {
    const records = createPluginInstallRecordMap<PluginInstallRecord>();
    const keep = { source: "npm" as const, spec: "keep@1.0.0" };
    const constructorRecord = { source: "path" as const };
    const toStringRecord = { source: "git" as const };
    const protoRecord = { source: "archive" as const };
    setPluginInstallRecordMapEntry(records, "keep", keep);
    setPluginInstallRecordMapEntry(records, "constructor", constructorRecord);
    setPluginInstallRecordMapEntry(records, "toString", toStringRecord);
    setPluginInstallRecordMapEntry(records, "__proto__", protoRecord);
    const withInstall = recordPluginInstallInRecords(records, {
      pluginId: "demo",
      source: "npm",
      spec: "demo@latest",
      installedAt: "2026-04-25T00:00:00.000Z",
    });

    expect(Object.getPrototypeOf(withInstall)).toBeNull();
    expect(Object.keys(records)).toEqual(["keep", "constructor", "toString", "__proto__"]);
    expectRecordFields(withInstall.demo, {
      source: "npm",
      spec: "demo@latest",
      installedAt: "2026-04-25T00:00:00.000Z",
    });
    expect(withInstall.keep).toBe(keep);
    expect(getPluginInstallRecordMapEntry(withInstall, "constructor")).toBe(constructorRecord);
    expect(getPluginInstallRecordMapEntry(withInstall, "toString")).toBe(toStringRecord);
    expect(getPluginInstallRecordMapEntry(withInstall, "__proto__")).toBe(protoRecord);
    const removed = removePluginInstallRecordFromRecords(withInstall, "demo");
    expect(removed).toEqual(records);
    expect(Object.getPrototypeOf(removed)).toBeNull();
    expect(removed.keep).toBe(keep);
    expect(getPluginInstallRecordMapEntry(removed, "constructor")).toBe(constructorRecord);
    expect(getPluginInstallRecordMapEntry(removed, "toString")).toBe(toStringRecord);
    expect(getPluginInstallRecordMapEntry(removed, "__proto__")).toBe(protoRecord);
    const withoutProto = removePluginInstallRecordFromRecords(removed, "__proto__");
    expect(Object.hasOwn(withoutProto, "__proto__")).toBe(false);
    expect(getPluginInstallRecordMapEntry(withoutProto, "constructor")).toBe(constructorRecord);
    expect(getPluginInstallRecordMapEntry(withoutProto, "toString")).toBe(toStringRecord);
  });

  it("strips transient install records from config writes", () => {
    expect(
      withoutPluginInstallRecords({
        plugins: {
          entries: {
            twitch: { enabled: true },
          },
          installs: {
            twitch: { source: "npm", spec: "twitch@1.0.0" },
          },
        },
      }),
    ).toEqual({
      plugins: {
        entries: {
          twitch: { enabled: true },
        },
      },
    });
  });

  it("preserves an authored empty plugins section while stripping transient install records", () => {
    expect(
      withoutPluginInstallRecords(
        {
          plugins: {
            installs: {
              twitch: { source: "npm", spec: "twitch@1.0.0" },
            },
          },
        },
        { preserveEmptyPlugins: true },
      ),
    ).toEqual({ plugins: {} });
  });

  it("returns empty records when the persisted plugin index is missing", async () => {
    const stateDir = tempDirs.make("openclaw-plugin-index-records-");

    await expect(readPersistedInstalledPluginIndexInstallRecords({ stateDir })).resolves.toBeNull();
    const records = await loadInstalledPluginIndexInstallRecords({ stateDir });
    expect(Object.keys(records)).toEqual([]);
    expect(Object.getPrototypeOf(records)).toBeNull();
  });
});
