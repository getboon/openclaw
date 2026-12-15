import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

// fs-safe >=0.6 ships its native binding as a separate per-platform optional
// dependency (@openclaw/fs-safe-<target>/fs-safe-native.node) instead of a
// bundled dist/native tree; npm installs only the one matching the current
// machine, so that's the one native-asset directory to copy.
export function resolveFsSafeNativePlatformDir(): string {
  const scopeDir = path.dirname(
    path.dirname(createRequire(import.meta.url).resolve("@openclaw/fs-safe/package.json")),
  );
  const candidates = fs
    .readdirSync(scopeDir)
    .filter((name) => name.startsWith("fs-safe-") && name !== "fs-safe");
  const target = candidates[0];
  if (!target || candidates.length !== 1) {
    throw new Error(
      `Expected exactly one @openclaw/fs-safe-* native package installed, found: ${candidates.join(", ") || "none"}`,
    );
  }
  return path.join(scopeDir, target);
}

export function fsSafeNativeCopy({ outDir }: { outDir: string }) {
  return {
    from: resolveFsSafeNativePlatformDir(),
    // Runtime loaders and the sealed worker share one native tree. Private test
    // generations use the same layout inside their own output root.
    to: path.resolve(outDir, "..", "dist"),
  };
}
