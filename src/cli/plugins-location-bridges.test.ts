// Plugin location bridge tests cover CLI plugin path bridging between install surfaces.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { InstalledPluginStartupInfo } from "../plugins/installed-plugin-index-types.js";
import type { InstalledPluginIndex } from "../plugins/installed-plugin-index.js";
import type { PluginManifestRegistry } from "../plugins/manifest-registry.js";

const readPersistedInstalledPluginIndexMock = vi.fn();
const loadPluginManifestRegistryForInstalledIndexMock = vi.fn();

const startupInfo: InstalledPluginStartupInfo = {
  sidecar: false,
  memory: false,
  agentHarnesses: [],
};

vi.mock("../plugins/installed-plugin-index-store.js", () => ({
  readPersistedInstalledPluginIndex: (...args: unknown[]) =>
    readPersistedInstalledPluginIndexMock(...args),
}));

vi.mock("../plugins/manifest-registry-installed.js", () => ({
  loadPluginManifestRegistryForInstalledIndex: (...args: unknown[]) =>
    loadPluginManifestRegistryForInstalledIndexMock(...args),
}));

const { listPersistedBundledPluginLocationBridges, listPersistedBundledPluginRecoveryLocations } =
  await import("./plugins-location-bridges.js");

function makeIndex(record: InstalledPluginIndex["plugins"][number]): InstalledPluginIndex {
  return {
    version: 1,
    hostContractVersion: "2026.5.2",
    compatRegistryVersion: "test",
    migrationVersion: 1,
    policyHash: "test",
    generatedAtMs: 1,
    refreshReason: "manual",
    installRecords: {},
    plugins: [record],
    diagnostics: [],
  };
}

function makeRegistry(pluginId: string, channels: string[] = [pluginId]): PluginManifestRegistry {
  return {
    plugins: [
      {
        id: pluginId,
        name: pluginId,
        rootDir: `/app/dist/extensions/${pluginId}`,
        source: `/app/dist/extensions/${pluginId}/index.js`,
        origin: "bundled",
        channels,
        providers: [],
        cliBackends: [],
        syntheticAuthRefs: [],
        nonSecretAuthMarkers: [],
        skills: [],
        settingsFiles: [],
        hooks: [],
        configContracts: [],
        activation: {},
        startup: {},
        packageInstall: {
          clawhubSpec: `clawhub:@openclaw/${pluginId}`,
          npmSpec: `@openclaw/${pluginId}`,
          defaultChoice: "clawhub",
        },
      },
    ],
    diagnostics: [],
  } as unknown as PluginManifestRegistry;
}

describe("listPersistedBundledPluginLocationBridges", () => {
  beforeEach(() => {
    readPersistedInstalledPluginIndexMock.mockReset();
    loadPluginManifestRegistryForInstalledIndexMock.mockReset();
  });

  it("keeps persisted bundled relocations npm-first for launch", async () => {
    readPersistedInstalledPluginIndexMock.mockResolvedValue(
      makeIndex({
        pluginId: "diagnostics-prometheus",
        manifestPath: "/app/dist/extensions/diagnostics-prometheus/openclaw.plugin.json",
        manifestHash: "hash",
        source: "/app/dist/extensions/diagnostics-prometheus/index.js",
        rootDir: "/app/dist/extensions/diagnostics-prometheus",
        origin: "bundled",
        enabled: true,
        startup: startupInfo,
        compat: [],
        packageInstall: {
          defaultChoice: "clawhub",
          clawhub: {
            spec: "clawhub:@openclaw/diagnostics-prometheus",
            packageName: "@openclaw/diagnostics-prometheus",
            exactVersion: false,
          },
          npm: {
            spec: "@openclaw/diagnostics-prometheus",
            packageName: "@openclaw/diagnostics-prometheus",
            selectorKind: "none",
            exactVersion: false,
            pinState: "floating-without-integrity",
          },
          warnings: [],
        },
      }),
    );
    loadPluginManifestRegistryForInstalledIndexMock.mockReturnValue(
      makeRegistry("diagnostics-prometheus"),
    );

    await expect(listPersistedBundledPluginLocationBridges({})).resolves.toEqual([
      {
        bundledPluginId: "diagnostics-prometheus",
        pluginId: "diagnostics-prometheus",
        preferredSource: "npm",
        npmSpec: "@openclaw/diagnostics-prometheus",
        clawhubSpec: "clawhub:@openclaw/diagnostics-prometheus",
        channelIds: ["diagnostics-prometheus"],
      },
    ]);
  });

  it("uses official external catalog metadata when the persisted bundled row lacks npm metadata", async () => {
    readPersistedInstalledPluginIndexMock.mockResolvedValue(
      makeIndex({
        pluginId: "diagnostics-prometheus",
        manifestPath: "/app/dist/extensions/diagnostics-prometheus/openclaw.plugin.json",
        manifestHash: "hash",
        source: "/app/dist/extensions/diagnostics-prometheus/index.js",
        rootDir: "/app/dist/extensions/diagnostics-prometheus",
        origin: "bundled",
        enabled: true,
        startup: startupInfo,
        compat: [],
        packageInstall: {
          defaultChoice: "clawhub",
          clawhub: {
            spec: "clawhub:@openclaw/diagnostics-prometheus",
            packageName: "@openclaw/diagnostics-prometheus",
            exactVersion: false,
          },
          warnings: [],
        },
      }),
    );
    loadPluginManifestRegistryForInstalledIndexMock.mockReturnValue(
      makeRegistry("diagnostics-prometheus"),
    );

    await expect(listPersistedBundledPluginLocationBridges({})).resolves.toEqual([
      {
        bundledPluginId: "diagnostics-prometheus",
        pluginId: "diagnostics-prometheus",
        preferredSource: "npm",
        npmSpec: "@openclaw/diagnostics-prometheus",
        clawhubSpec: "clawhub:@openclaw/diagnostics-prometheus",
        channelIds: ["diagnostics-prometheus"],
      },
    ]);
  });

  it("targets the renamed official plugin id when externalizing a bundled plugin", async () => {
    readPersistedInstalledPluginIndexMock.mockResolvedValue(
      makeIndex({
        pluginId: "wecom",
        manifestPath: "/app/dist/extensions/wecom/openclaw.plugin.json",
        manifestHash: "hash",
        source: "/app/dist/extensions/wecom/index.js",
        rootDir: "/app/dist/extensions/wecom",
        origin: "bundled",
        enabled: true,
        startup: startupInfo,
        compat: [],
        packageInstall: { warnings: [] },
      }),
    );
    loadPluginManifestRegistryForInstalledIndexMock.mockReturnValue(makeRegistry("wecom"));

    await expect(listPersistedBundledPluginLocationBridges({})).resolves.toEqual([
      {
        bundledPluginId: "wecom",
        pluginId: "wecom-openclaw-plugin",
        preferredSource: "npm",
        npmSpec: "@wecom/wecom-openclaw-plugin@2026.7.2",
        expectedIntegrity:
          "sha512-7kqdBIOF3SgDDoBoFtO6jxnxofbYSgbKdxZDNabD0y0jg2xKcVqlXZOOJ9+XQho/QOtIFrnRH2IRnPukFEYwJg==",
        channelIds: ["wecom"],
      },
    ]);
  });

  it.each([
    ["byteplus", "@openclaw/byteplus-provider", true],
    ["duckduckgo", "@openclaw/duckduckgo-plugin", false],
    ["mistral", "@openclaw/mistral-provider", true],
    ["novita", "@openclaw/novita-provider", true],
    ["opencode", "@openclaw/opencode-provider", true],
    ["opencode-go", "@openclaw/opencode-go-provider", true],
    ["synthetic", "@openclaw/synthetic-provider", true],
    ["teams-meetings", "@openclaw/teams-meetings", true],
    ["volcengine", "@openclaw/volcengine-provider", true],
    ["voyage", "@openclaw/voyage-provider", true],
    ["vydra", "@openclaw/vydra-provider", true],
    ["xiaomi", "@openclaw/xiaomi-provider", true],
    ["zoom-meetings", "@openclaw/zoom-meetings", true],
  ] as const)(
    "externalizes the shipped bundled %s plugin using official install metadata",
    async (pluginId, npmSpec, enabledByDefault) => {
      readPersistedInstalledPluginIndexMock.mockResolvedValue(
        makeIndex({
          pluginId,
          manifestPath: `/app/dist/extensions/${pluginId}/openclaw.plugin.json`,
          manifestHash: "hash",
          source: `/app/dist/extensions/${pluginId}/index.js`,
          rootDir: `/app/dist/extensions/${pluginId}`,
          origin: "bundled",
          enabled: true,
          ...(enabledByDefault ? { enabledByDefault: true } : {}),
          startup: startupInfo,
          compat: [],
          packageInstall: {
            warnings: [],
          },
        }),
      );
      loadPluginManifestRegistryForInstalledIndexMock.mockReturnValue(makeRegistry(pluginId, []));

      await expect(listPersistedBundledPluginLocationBridges({})).resolves.toEqual([
        {
          bundledPluginId: pluginId,
          pluginId,
          preferredSource: "npm",
          npmSpec,
          clawhubSpec: `clawhub:${npmSpec}`,
          ...(enabledByDefault ? { enabledByDefault: true } : {}),
        },
      ]);
    },
  );

  it("externalizes the shipped bundled ComfyUI plugin while preserving default enablement", async () => {
    readPersistedInstalledPluginIndexMock.mockResolvedValue(
      makeIndex({
        pluginId: "comfy",
        manifestPath: "/app/dist/extensions/comfy/openclaw.plugin.json",
        manifestHash: "hash",
        source: "/app/dist/extensions/comfy/index.js",
        rootDir: "/app/dist/extensions/comfy",
        origin: "bundled",
        enabled: true,
        enabledByDefault: true,
        startup: startupInfo,
        compat: [],
        packageInstall: {
          warnings: [],
        },
      }),
    );
    loadPluginManifestRegistryForInstalledIndexMock.mockReturnValue(makeRegistry("comfy", []));

    await expect(listPersistedBundledPluginLocationBridges({})).resolves.toEqual([
      {
        bundledPluginId: "comfy",
        pluginId: "comfy",
        preferredSource: "npm",
        npmSpec: "@openclaw/comfy-provider",
        clawhubSpec: "clawhub:@openclaw/comfy-provider",
        enabledByDefault: true,
      },
    ]);
  });

  it("externalizes the shipped bundled iMessage channel while preserving default enablement", async () => {
    readPersistedInstalledPluginIndexMock.mockResolvedValue(
      makeIndex({
        pluginId: "imessage",
        manifestPath: "/app/dist/extensions/imessage/openclaw.plugin.json",
        manifestHash: "hash",
        source: "/app/dist/extensions/imessage/index.js",
        rootDir: "/app/dist/extensions/imessage",
        origin: "bundled",
        enabled: true,
        enabledByDefault: true,
        startup: startupInfo,
        compat: [],
        packageInstall: {
          warnings: [],
        },
      }),
    );
    loadPluginManifestRegistryForInstalledIndexMock.mockReturnValue(makeRegistry("imessage"));

    await expect(listPersistedBundledPluginLocationBridges({})).resolves.toEqual([
      {
        bundledPluginId: "imessage",
        pluginId: "imessage",
        preferredSource: "npm",
        npmSpec: "@openclaw/imessage",
        clawhubSpec: "clawhub:@openclaw/imessage",
        enabledByDefault: true,
        channelIds: ["imessage"],
      },
    ]);
  });

  it("does not create a relocation bridge without persisted or official install metadata", async () => {
    readPersistedInstalledPluginIndexMock.mockResolvedValue(
      makeIndex({
        pluginId: "local-only",
        manifestPath: "/app/dist/extensions/local-only/openclaw.plugin.json",
        manifestHash: "hash",
        source: "/app/dist/extensions/local-only/index.js",
        rootDir: "/app/dist/extensions/local-only",
        origin: "bundled",
        enabled: true,
        startup: startupInfo,
        compat: [],
        packageInstall: {
          warnings: [],
        },
      }),
    );
    loadPluginManifestRegistryForInstalledIndexMock.mockReturnValue(makeRegistry("local-only"));

    await expect(listPersistedBundledPluginLocationBridges({})).resolves.toStrictEqual([]);
  });
});

describe("listPersistedBundledPluginRecoveryLocations", () => {
  beforeEach(() => {
    readPersistedInstalledPluginIndexMock.mockReset();
    loadPluginManifestRegistryForInstalledIndexMock.mockReset();
  });

  it("includes exact packaged and legacy paths for disabled bundled records", async () => {
    readPersistedInstalledPluginIndexMock.mockResolvedValue(
      makeIndex({
        pluginId: "diagnostics-prometheus",
        manifestPath: "/app/dist/extensions/diagnostics-prometheus/openclaw.plugin.json",
        manifestHash: "hash",
        source: "/app/dist/extensions/diagnostics-prometheus/index.js",
        rootDir: "/app/dist/extensions/diagnostics-prometheus",
        origin: "bundled",
        enabled: false,
        startup: startupInfo,
        compat: [],
      }),
    );

    await expect(listPersistedBundledPluginRecoveryLocations({})).resolves.toEqual([
      {
        pluginId: "diagnostics-prometheus",
        loadPaths: [
          "/app/dist/extensions/diagnostics-prometheus",
          "/app/extensions/diagnostics-prometheus",
        ],
      },
    ]);
  });

  it("does not use a relative persisted bundled root as ownership proof", async () => {
    readPersistedInstalledPluginIndexMock.mockResolvedValue(
      makeIndex({
        pluginId: "diagnostics-prometheus",
        manifestPath: "extensions/diagnostics-prometheus/openclaw.plugin.json",
        manifestHash: "hash",
        source: "extensions/diagnostics-prometheus/index.js",
        rootDir: "extensions/diagnostics-prometheus",
        origin: "bundled",
        enabled: true,
        startup: startupInfo,
        compat: [],
      }),
    );
    await expect(listPersistedBundledPluginRecoveryLocations({})).resolves.toStrictEqual([]);
  });
});
