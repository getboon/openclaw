// Package manager config tests validate workspace package manager settings.
import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  mergeOverrides,
  parsePnpmPackageKey,
  readNpmLockOverrides,
} from "../scripts/generate-npm-package-lock.mts";
import { collectPnpmLockViolations } from "../scripts/generate-npm-shrinkwrap.mjs";
import { pnpmLockfileDocuments } from "../scripts/lib/pnpm-lockfile-documents.mjs";

type PnpmBuildConfig = {
  allowBuilds?: Record<string, boolean>;
  blockExoticSubdeps?: boolean;
  ignoredBuiltDependencies?: string[];
  onlyBuiltDependencies?: string[];
};

type RootPackageJson = {
  files?: string[];
  pnpm?: PnpmBuildConfig;
};

type WorkspaceConfig = PnpmBuildConfig & {
  minimumReleaseAge?: number;
  minimumReleaseAgeStrict?: boolean;
  verifyDepsBeforeRun?: boolean;
};
type NpmShrinkwrap = {
  name?: string;
  version?: string;
  packages?: Record<
    string,
    {
      name?: string;
      version?: string;
      dev?: boolean;
      dependencies?: Record<string, string>;
    }
  >;
};

function readJson(filePath: string): unknown {
  return JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
}

function collectPnpmLockPackages(): Set<string> {
  const lockfile = parse(
    pnpmLockfileDocuments(fs.readFileSync("pnpm-lock.yaml", "utf8")).dependencies,
  ) as {
    packages?: Record<string, { version?: unknown }>;
  };
  const packages = new Set<string>();
  for (const [packageKey, metadata] of Object.entries(lockfile.packages ?? {})) {
    const parsed = parsePnpmPackageKey(packageKey);
    if (!parsed) {
      continue;
    }
    packages.add(`${parsed.name}@${parsed.version}`);
    if (typeof metadata.version === "string") {
      packages.add(`${parsed.name}@${metadata.version}`);
    }
  }
  // Published workspace links do not appear in pnpm's registry package table,
  // but the root npm shrinkwrap intentionally pins the separately published AI runtime.
  const aiManifest = readJson("packages/ai/package.json") as { name?: string; version?: string };
  if (aiManifest.name && aiManifest.version) {
    packages.add(`${aiManifest.name}@${aiManifest.version}`);
  }
  return packages;
}

describe("package manager build policy", () => {
  it("keeps optional native Discord opus builds disabled by default", () => {
    const packageJson = readJson("package.json") as RootPackageJson;
    const workspace = parse(fs.readFileSync("pnpm-workspace.yaml", "utf8")) as WorkspaceConfig;

    expect(packageJson.pnpm).toBeUndefined();
    expect(workspace.allowBuilds?.["@discordjs/opus"]).toBe(false);
    expect(workspace.blockExoticSubdeps).toBe(true);
    expect(workspace.minimumReleaseAge).toBe(7 * 24 * 60);
    expect(workspace.minimumReleaseAgeStrict).toBe(true);
    expect(workspace.verifyDepsBeforeRun).toBe(false);
    expect(workspace.onlyBuiltDependencies).toBeUndefined();
  });

  it("includes third-party notices in the published root package", () => {
    const packageJson = readJson("package.json") as RootPackageJson;

    expect(packageJson.files).toContain("THIRD_PARTY_NOTICES.md");
  });

  it("omits source-only Crabbox wrapper modules from the published root package", () => {
    const packageJson = readJson("package.json") as RootPackageJson;

    for (const sourcePath of [
      "scripts/crabbox-wrapper.mjs",
      "scripts/crabbox-wrapper.mts",
      "scripts/crabbox-wrapper-providers.mts",
      "scripts/crabbox-routing-policy.mts",
      "scripts/testbox-lease-freshness.mts",
      "scripts/lib/tsx-cli-shim.mjs",
    ]) {
      expect(packageJson.files).not.toContain(sourcePath);
    }
  });

  it("pins forked transitive dependencies with parent-scoped npm-lock overrides", () => {
    const overrides = readNpmLockOverrides() as Record<string, unknown>;

    const packages = collectPnpmLockPackages();

    expect(overrides["lru-cache"]).toBeUndefined();
    // yallist no longer needs its own nested scope here: tar@8 dropped its
    // yallist@5 dependency, so yallist@4 (lru-cache's own dependency) is now
    // the only version in the graph and resolves without a forked pin.
    expect(overrides["lru-memoizer@2.3.0"]).toMatchObject({
      "lru-cache": "6.0.0",
    });
    if (packages.has("lru-memoizer@3.0.0")) {
      const lruCacheVersion = (overrides["lru-memoizer@3.0.0"] as Record<string, string>)[
        "lru-cache"
      ];
      expect(lruCacheVersion).toMatch(/^11\.\d+\.\d+$/u);
      expect(packages.has(`lru-cache@${lruCacheVersion}`)).toBe(true);
    }
  });

  it("merges exact npm-lock pins with nested lock-derived pins", () => {
    expect(
      mergeOverrides(
        { "@mistralai/mistralai": "2.2.1" },
        { "@mistralai/mistralai": { ".": "2.2.1", zod: "4.4.3" } },
        {},
      ),
    ).toEqual({
      "@mistralai/mistralai": { ".": "2.2.1", zod: "4.4.3" },
    });
  });

  it.each(
    (
      [
        ["package", "workspace"],
        ["package", "lock"],
        ["workspace", "lock"],
      ] as const
    ).flatMap(([first, second]) =>
      [false, true].flatMap((childrenFirst) =>
        ["1.2.3", "npm:@scope/parent@1.2.3"].map((rootSpec) => ({
          first,
          second,
          childrenFirst,
          rootSpec,
        })),
      ),
    ),
  )(
    "retains child policy and $rootSpec across sources $first/$second (childrenFirst=$childrenFirst)",
    ({ first, second, childrenFirst, rootSpec }) => {
      const sources: Record<"package" | "workspace" | "lock", Record<string, unknown>> = {
        package: {},
        workspace: {},
        lock: {},
      };
      const children = { parent: { child: "2.0.0" } };
      const self = { parent: rootSpec };
      sources[first] = childrenFirst ? children : self;
      sources[second] = childrenFirst ? self : children;

      expect(mergeOverrides(sources.package, sources.workspace, sources.lock)).toEqual({
        parent: { ".": rootSpec, child: "2.0.0" },
      });
    },
  );

  it("preserves npm alias pins when merging nested lock-derived pins", () => {
    expect(
      mergeOverrides(
        { "node-domexception": "npm:@nolyfill/domexception@1.0.28" },
        { "node-domexception": { ".": "1.0.28", child: "2.0.0" } },
        {},
      ),
    ).toEqual({
      "node-domexception": {
        ".": "npm:@nolyfill/domexception@1.0.28",
        child: "2.0.0",
      },
    });
  });

  it("preserves later npm alias pins when nested pins are already merged", () => {
    expect(
      mergeOverrides(
        { "node-domexception": { ".": "1.0.28", child: "2.0.0" } },
        { "node-domexception": "npm:@nolyfill/domexception@1.0.28" },
        {},
      ),
    ).toEqual({
      "node-domexception": {
        ".": "npm:@nolyfill/domexception@1.0.28",
        child: "2.0.0",
      },
    });
  });

  it.each([
    ["^1.0.0", "~1.0.0"],
    ["1.0.0", "2.0.0"],
  ])("rejects conflicting root pins %s and %s when merging nested pins", (left, right) => {
    expect(() =>
      mergeOverrides(
        { "floating-package": left },
        { "floating-package": { ".": right, child: "2.0.0" } },
        {},
      ),
    ).toThrow(/conflicts with pnpm lock policy/u);
    expect(() =>
      mergeOverrides(
        { "floating-package": { ".": left, child: "2.0.0" } },
        { "floating-package": right },
        {},
      ),
    ).toThrow(/conflicts with pnpm lock policy/u);
  });

  it("rejects distinct npm alias targets with matching versions", () => {
    expect(() =>
      mergeOverrides(
        { "aliased-package": "npm:@safe/foo@1.0.0" },
        { "aliased-package": { ".": "npm:@other/foo@1.0.0", child: "2.0.0" } },
        {},
      ),
    ).toThrow(/conflicts with pnpm lock policy/u);
    expect(() =>
      mergeOverrides(
        { "aliased-package": { ".": "npm:@safe/foo@1.0.0", child: "2.0.0" } },
        { "aliased-package": "npm:@other/foo@1.0.0" },
        {},
      ),
    ).toThrow(/conflicts with pnpm lock policy/u);
  });

  it("keeps npm shrinkwrap package versions inside the pnpm lock graph", () => {
    const pnpmLockPackages = collectPnpmLockPackages();
    const shrinkwrapPaths = [
      "npm-shrinkwrap.json",
      ...fs
        .readdirSync("extensions", { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => `extensions/${entry.name}/npm-shrinkwrap.json`)
        .filter((shrinkwrapPath) => fs.existsSync(shrinkwrapPath))
        .toSorted((left, right) => left.localeCompare(right)),
    ];

    for (const shrinkwrapPath of shrinkwrapPaths) {
      const shrinkwrap = readJson(shrinkwrapPath) as NpmShrinkwrap;
      // The root shrinkwrap keeps the latest published AI runtime until the
      // release workflow rewrites it to the just-packed workspace version.
      const publishedAiVersion = shrinkwrap.packages?.[""]?.dependencies?.["@openclaw/ai"];
      const allowedPackageKeys =
        shrinkwrapPath === "npm-shrinkwrap.json" && publishedAiVersion
          ? new Set([`@openclaw/ai@${publishedAiVersion}`])
          : new Set<string>();
      expect(
        collectPnpmLockViolations(shrinkwrap, pnpmLockPackages, allowedPackageKeys),
        shrinkwrapPath,
      ).toEqual([]);
    }
  });

  it("ships shrinkwrap for every publishable plugin package", () => {
    for (const entry of fs.readdirSync("extensions", { withFileTypes: true })) {
      if (!entry.isDirectory()) {
        continue;
      }
      const packageJsonPath = `extensions/${entry.name}/package.json`;
      if (!fs.existsSync(packageJsonPath)) {
        continue;
      }
      const packageJson = readJson(packageJsonPath) as {
        name?: string;
        version?: string;
        openclaw?: { release?: { publishToNpm?: boolean } };
      };
      if (packageJson.openclaw?.release?.publishToNpm !== true) {
        continue;
      }

      const shrinkwrapPath = `extensions/${entry.name}/npm-shrinkwrap.json`;
      const shrinkwrap = readJson(shrinkwrapPath) as NpmShrinkwrap;
      const devLockedPackages = Object.entries(shrinkwrap.packages ?? {}).filter(
        ([, lockedPackage]) => lockedPackage.dev === true,
      );

      expect(shrinkwrap.name, shrinkwrapPath).toBe(packageJson.name);
      expect(shrinkwrap.version, shrinkwrapPath).toBe(packageJson.version);
      expect(shrinkwrap.packages?.[""]?.name, shrinkwrapPath).toBe(packageJson.name);
      expect(shrinkwrap.packages?.[""]?.version, shrinkwrapPath).toBe(packageJson.version);
      expect(devLockedPackages, shrinkwrapPath).toEqual([]);
    }
  });
});
