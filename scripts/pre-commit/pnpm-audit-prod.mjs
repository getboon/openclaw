#!/usr/bin/env node

// Production dependency audit helper using pnpm lock data and npm bulk advisories.
import { readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
// This zero-install hook runs on Node 22.22.3+, where native TypeScript stripping is enabled.
import { truncateUtf16Safe } from "../../packages/normalization-core/src/utf16-slice.ts";
import { readBoundedResponseText as readBoundedResponseTextWithLimit } from "../lib/bounded-response.mjs";
import { pnpmLockfileDocuments } from "../lib/pnpm-lockfile-documents.mjs";

const DEFAULT_REGISTRY = "https://registry.npmjs.org";
const BULK_ADVISORY_PATH = "/-/npm/v1/security/advisories/bulk";
const MIN_SEVERITY = "high";
/** Maximum advisory error body characters retained in messages. */
export const BULK_ADVISORY_ERROR_BODY_MAX_CHARS = 4096;
export const BULK_ADVISORY_RESPONSE_BODY_MAX_BYTES = 8 * 1024 * 1024;
export const BULK_ADVISORY_REQUEST_TIMEOUT_MS = 60_000;
/** One retry after a transient failure (timeout/network/5xx) — registry.npmjs.org's
 *  bulk endpoint has been observed to time out on an otherwise-healthy request. */
export const BULK_ADVISORY_MAX_ATTEMPTS = 2;
export const BULK_ADVISORY_RETRY_DELAY_MS = 2_000;
const MAX_TIMER_TIMEOUT_MS = 2_147_000_000;
const SEVERITY_RANK = {
  info: 0,
  low: 1,
  moderate: 2,
  high: 3,
  critical: 4,
};
const TOP_LEVEL_INDENT = 0;
const SECTION_ENTRY_INDENT = 2;
const NESTED_SECTION_INDENT = 4;
const MAPPING_ENTRY_INDENT = 6;
const NESTED_MAPPING_ENTRY_INDENT = 8;
const SNAPSHOT_SECTIONS = ["dependencies", "optionalDependencies"];
const IMPORTER_SECTIONS = ["dependencies", "optionalDependencies"];
const LOCAL_REFERENCE_PREFIXES = ["file:", "link:", "portal:", "workspace:"];
// GitHub's GHSA-3q49-cfcf-g5fm feed includes an overbroad ">=0" range alongside
// the compromised @mistralai/mistralai versions. Keep the production audit
// blocking for the compromised releases while allowing pinned safe locks.
const AUDIT_ADVISORY_VERSION_OVERRIDES = [
  {
    packageName: "@mistralai/mistralai",
    advisoryIds: new Set(["1118204", "GHSA-3q49-cfcf-g5fm"]),
    unaffectedVersions: new Set(["2.2.1", "2.2.5"]),
  },
  // GHSA-mrhx-c7xc-m3w5's published range ("< 4.6.6") is written against
  // zod's v4 line only -- the bug lives in $ZodArray/handleArrayResult, a v4
  // internal class introduced in zod's v3->v4 rewrite that v3 never shipped
  // (confirmed via the advisory's own description and colinhacks/zod#6475).
  // The overbroad "< 4.6.6" range matches "< X.Y.Z" against every earlier
  // major too, so it also flags zod 3.25.76 (a2ui/web_core's pinned
  // dependency, current and unaffected) even though it predates the v4
  // rewrite entirely. npm's bulk endpoint returns the advisory once per
  // package regardless of which queried version tripped it, and the
  // suppression check below requires every currently-resolved version to be
  // listed, so the real v4 fix (4.6.7, already patched past 4.6.6) is listed
  // alongside the v3 false positive rather than just the latter.
  {
    packageName: "zod",
    advisoryIds: new Set(["1243066", "GHSA-mrhx-c7xc-m3w5"]),
    unaffectedVersions: new Set(["3.25.76", "4.6.7"]),
  },
  // GHSA-fc5q-39xc-vjpf (picomatch ReDoS via single-branch repeated extglobs,
  // e.g. `+(*a)`) is real and reproduced locally (confirmed exponential
  // backtracking at n=28-30 against inputs like `'a'.repeat(n) + '!'`).
  // picomatch has shipped no fix as of 2026-11-25 (latest published is
  // 4.0.7, unchanged in this regard since 4.0.4; first_patched_version is
  // still null on the advisory; the one linked PR, micromatch/picomatch#194,
  // remains unmerged and its own author says it does not fix this shape).
  // The 2026.8.35 upstream sync moved the dependency tree (vite/vitest under
  // tinyglobby and friends) onto a single resolved picomatch@4.0.5, so the
  // prior per-version patches (patches/picomatch@4.0.7.patch,
  // patches/picomatch@4.0.4.patch) were ported to patches/picomatch@4.0.5.patch
  // instead of kept alongside it: 4.0.5's lib/parse.js is otherwise identical
  // to 4.0.4's at the patched region (confirmed byte-for-byte before
  // patching), so the same fix -- a branch with a bare top-level `*`
  // alongside other content is now treated as risky and literalized, the
  // same safety/correctness trade-off picomatch's own prior ReDoS
  // mitigations (#182) already make -- applies unchanged. Re-verified
  // directly against 4.0.5: `+(*a)` hangs unpatched (n=30, no return within
  // 8s) and resolves instantly once patched; picomatch's own upstream test
  // suite (cloned at the 4.0.5 tag) goes from 1977/1977 passing unpatched to
  // 1975/1977 patched, the same two assertions regressing as under
  // 4.0.4/4.0.7 (`*(a*|b)` matching "ax", `*/*(W*, *)*` matching a benign
  // short string); `*(a*|b)` was independently reproduced as itself
  // exponential against an adversarial near-miss input (`'a'.repeat(28) +
  // '/'`, ~5.7s) on the unpatched 4.0.5 code, confirming it is another
  // instance of the same unfixed upstream bug class, not a false positive in
  // this patch. Remove this override once picomatch ships a real fix and the
  // floor is bumped past it.
  {
    packageName: "picomatch",
    advisoryIds: new Set(["1247710", "GHSA-fc5q-39xc-vjpf"]),
    unaffectedVersions: new Set(["4.0.5"]),
  },
];

/**
 * Excluded from the bulk advisory *request* entirely (not just filtered from
 * findings afterward) -- live-verified (2026-09-04): a bulk advisory request
 * containing only "@a2ui/web_core" hangs registry.npmjs.org's endpoint
 * indefinitely (confirmed twice, 15-20s+, zero bytes received), even though
 * the package's own registry metadata resolves normally in under a second.
 * This isn't payload-size related -- it reproduces with this single package
 * alone -- and blocks security-fast on every PR that pulls it in as a
 * production dependency (the canvas extension's a2ui bundle), not just ones
 * that touch it. Remove once npm fixes the underlying advisory-lookup bug
 * for this package.
 */
export const BULK_ADVISORY_EXCLUDED_PACKAGES = new Set(["@a2ui/web_core"]);

/** @typedef {{ write: (chunk: string) => boolean }} AuditOutput */
/**
 * @typedef {object} PnpmAuditOptions
 * @property {string} [rootDir]
 * @property {typeof fetch} [fetchImpl]
 * @property {AuditOutput} [stdout]
 * @property {AuditOutput} [stderr]
 * @property {string} [minSeverity]
 */

export function normalizeAuditLevel(level) {
  const normalized = String(level ?? "").toLowerCase();
  if (normalized in SEVERITY_RANK) {
    return normalized;
  }
  throw new Error(
    `Unsupported audit level "${String(level)}". Expected one of: ${Object.keys(SEVERITY_RANK).join(", ")}`,
  );
}

export function stripVersionDecorators(reference) {
  const openParenIndex = reference.indexOf("(");
  if (openParenIndex === -1) {
    return reference;
  }
  return reference.slice(0, openParenIndex);
}

export function parseSnapshotKey(snapshotKey) {
  let separatorIndex = -1;
  let parenDepth = 0;
  for (let index = 1; index < snapshotKey.length; index += 1) {
    const character = snapshotKey[index];
    if (character === "(") {
      parenDepth += 1;
      continue;
    }
    if (character === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      continue;
    }
    if (character === "@" && parenDepth === 0) {
      separatorIndex = index;
    }
  }
  if (separatorIndex <= 0) {
    throw new Error(`Unable to parse pnpm snapshot key "${snapshotKey}".`);
  }
  const packageName = snapshotKey.slice(0, separatorIndex);
  const reference = snapshotKey.slice(separatorIndex + 1);
  return {
    packageName,
    reference,
    version: stripVersionDecorators(reference),
  };
}

function isLocalReference(reference) {
  return LOCAL_REFERENCE_PREFIXES.some((prefix) => reference.startsWith(prefix));
}

function countIndentation(line) {
  let indentation = 0;
  while (indentation < line.length && line[indentation] === " ") {
    indentation += 1;
  }
  return indentation;
}

function isIgnorableYamlLine(trimmed) {
  return !trimmed || trimmed.startsWith("#");
}

function unquoteYamlString(value) {
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replaceAll("''", "'");
  }
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1).replaceAll('\\"', '"');
  }
  return value;
}

function parseYamlScalar(value) {
  return unquoteYamlString(value.trim());
}

function splitInlineYamlMapEntries(text) {
  const entries = [];
  let current = "";
  let quote = null;
  let depth = 0;

  for (const character of text) {
    if (quote) {
      current += character;
      if (character === quote) {
        quote = null;
      }
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      current += character;
      continue;
    }
    if (character === "{" || character === "[" || character === "(") {
      depth += 1;
      current += character;
      continue;
    }
    if (character === "}" || character === "]" || character === ")") {
      depth = Math.max(0, depth - 1);
      current += character;
      continue;
    }
    if (character === "," && depth === 0) {
      const entry = current.trim();
      if (entry) {
        entries.push(entry);
      }
      current = "";
      continue;
    }
    current += character;
  }

  const entry = current.trim();
  if (entry) {
    entries.push(entry);
  }
  return entries;
}

function parseInlineYamlMap(rawValue) {
  const trimmed = rawValue.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    return null;
  }

  const body = trimmed.slice(1, -1).trim();
  if (!body) {
    return {};
  }

  const result = {};
  for (const entry of splitInlineYamlMapEntries(body)) {
    const mapping = parseYamlMappingLine(entry);
    if (!mapping?.value) {
      continue;
    }
    result[mapping.key] = parseYamlScalar(mapping.value);
  }
  return result;
}

function findYamlMappingSeparator(line) {
  let quote = null;
  let depth = 0;

  for (let index = 0; index < line.length; index += 1) {
    const character = line[index];
    if (quote) {
      if (character === quote) {
        quote = null;
      }
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      continue;
    }
    if (character === "{" || character === "[" || character === "(") {
      depth += 1;
      continue;
    }
    if (character === "}" || character === "]" || character === ")") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (character !== ":" || depth !== 0) {
      continue;
    }

    const nextCharacter = line[index + 1];
    if (nextCharacter === undefined || /\s/u.test(nextCharacter)) {
      return index;
    }
  }

  return -1;
}

function parseYamlMappingLine(line) {
  const separatorIndex = findYamlMappingSeparator(line);
  if (separatorIndex === -1) {
    return null;
  }
  return {
    key: parseYamlScalar(line.slice(0, separatorIndex)),
    value: line.slice(separatorIndex + 1).trim(),
  };
}

function isNamedYamlSection(trimmed, sectionNames) {
  return sectionNames.some((sectionName) => trimmed === `${sectionName}:`);
}

function readNestedVersionValue(lines, startIndex, parentIndent) {
  let index = startIndex;
  let version = null;

  while (index < lines.length) {
    const nestedLine = lines[index];
    const nestedTrimmed = nestedLine.trim();
    const nestedIndentation = countIndentation(nestedLine);
    if (isIgnorableYamlLine(nestedTrimmed)) {
      index += 1;
      continue;
    }
    if (nestedIndentation <= parentIndent) {
      break;
    }
    if (nestedIndentation === NESTED_MAPPING_ENTRY_INDENT) {
      const nestedEntry = parseYamlMappingLine(nestedTrimmed);
      if (nestedEntry?.key === "version") {
        version = parseYamlScalar(nestedEntry.value);
      }
    }
    index += 1;
  }

  return { nextIndex: index, version };
}

function collectIndentedStringMap(lines, startIndex, entryIndent) {
  const entries = {};
  let index = startIndex;

  while (index < lines.length) {
    const line = lines[index];
    const trimmed = line.trim();
    const indentation = countIndentation(line);

    if (isIgnorableYamlLine(trimmed)) {
      index += 1;
      continue;
    }
    if (indentation < entryIndent) {
      break;
    }
    if (indentation !== entryIndent) {
      index += 1;
      continue;
    }

    const entry = parseYamlMappingLine(trimmed);
    if (entry?.value) {
      entries[entry.key] = parseYamlScalar(entry.value);
    }
    index += 1;
  }

  return { entries, nextIndex: index };
}

function collectImporterDependencyReferences(lines, startIndex) {
  const references = [];
  let index = startIndex;

  while (index < lines.length) {
    const line = lines[index];
    const trimmed = line.trim();
    const indentation = countIndentation(line);

    if (isIgnorableYamlLine(trimmed)) {
      index += 1;
      continue;
    }
    if (indentation < MAPPING_ENTRY_INDENT) {
      break;
    }
    if (indentation > MAPPING_ENTRY_INDENT) {
      index += 1;
      continue;
    }

    const entry = parseYamlMappingLine(trimmed);
    index += 1;
    if (!entry) {
      continue;
    }

    if (entry.value) {
      const inlineMap = parseInlineYamlMap(entry.value);
      if (inlineMap && typeof inlineMap.version === "string") {
        references.push({ dependencyName: entry.key, reference: inlineMap.version });
        continue;
      }
      references.push({ dependencyName: entry.key, reference: parseYamlScalar(entry.value) });
      continue;
    }

    const nestedVersion = readNestedVersionValue(lines, index, MAPPING_ENTRY_INDENT);
    index = nestedVersion.nextIndex;
    if (nestedVersion.version) {
      references.push({ dependencyName: entry.key, reference: nestedVersion.version });
    }
  }

  return {
    nextIndex: index,
    references,
  };
}

function collectSnapshotDependencies(lines, startIndex) {
  const result = collectIndentedStringMap(lines, startIndex, MAPPING_ENTRY_INDENT);
  return { dependencies: result.entries, nextIndex: result.nextIndex };
}

function parsePnpmLockfileSections(lockfileText) {
  // Keep this parser dependency-free: security-fast runs this hook without pnpm install.
  // It only needs the small pnpm-lock subset used to collect production snapshots.
  const importers = [];
  const snapshots = {};
  const lines = lockfileText.split(/\r?\n/u);
  let currentTopLevelSection = null;
  let hasImportersSection = false;
  let hasSnapshotsSection = false;

  for (let index = 0; index < lines.length;) {
    const line = lines[index];
    const trimmed = line.trim();
    const indentation = countIndentation(line);

    if (isIgnorableYamlLine(trimmed)) {
      index += 1;
      continue;
    }

    if (indentation === TOP_LEVEL_INDENT && trimmed.endsWith(":")) {
      currentTopLevelSection = parseYamlScalar(trimmed.slice(0, -1));
      if (currentTopLevelSection === "importers") {
        hasImportersSection = true;
      }
      if (currentTopLevelSection === "snapshots") {
        hasSnapshotsSection = true;
      }
      index += 1;
      continue;
    }

    if (
      currentTopLevelSection === "importers" &&
      indentation === SECTION_ENTRY_INDENT &&
      trimmed.endsWith(":")
    ) {
      index += 1;
      while (index < lines.length) {
        const nestedLine = lines[index];
        const nestedTrimmed = nestedLine.trim();
        const nestedIndentation = countIndentation(nestedLine);

        if (isIgnorableYamlLine(nestedTrimmed)) {
          index += 1;
          continue;
        }
        if (nestedIndentation <= SECTION_ENTRY_INDENT) {
          break;
        }
        if (
          nestedIndentation === NESTED_SECTION_INDENT &&
          isNamedYamlSection(nestedTrimmed, IMPORTER_SECTIONS)
        ) {
          const result = collectImporterDependencyReferences(lines, index + 1);
          importers.push(...result.references);
          index = result.nextIndex;
          continue;
        }
        index += 1;
      }
      continue;
    }

    if (currentTopLevelSection === "snapshots" && indentation === SECTION_ENTRY_INDENT) {
      const snapshotEntry = parseYamlMappingLine(trimmed);
      if (!snapshotEntry) {
        index += 1;
        continue;
      }
      if (snapshotEntry.value) {
        snapshots[snapshotEntry.key] = {};
        index += 1;
        continue;
      }

      const snapshotKey = snapshotEntry.key;
      const snapshot = {};
      index += 1;
      while (index < lines.length) {
        const nestedLine = lines[index];
        const nestedTrimmed = nestedLine.trim();
        const nestedIndentation = countIndentation(nestedLine);

        if (isIgnorableYamlLine(nestedTrimmed)) {
          index += 1;
          continue;
        }
        if (nestedIndentation <= SECTION_ENTRY_INDENT) {
          break;
        }
        if (
          nestedIndentation === NESTED_SECTION_INDENT &&
          isNamedYamlSection(nestedTrimmed, SNAPSHOT_SECTIONS)
        ) {
          const result = collectSnapshotDependencies(lines, index + 1);
          snapshot[nestedTrimmed.slice(0, -1)] = result.dependencies;
          index = result.nextIndex;
          continue;
        }
        index += 1;
      }
      snapshots[snapshotKey] = snapshot;
      continue;
    }

    index += 1;
  }

  return { hasImportersSection, hasSnapshotsSection, importers, snapshots };
}

function resolveSnapshot({ dependencyName, reference, snapshots }) {
  if (isLocalReference(reference)) {
    return null;
  }

  const directKey = `${dependencyName}@${reference}`;
  if (directKey in snapshots) {
    return {
      snapshotKey: directKey,
      ...parseSnapshotKey(directKey),
    };
  }

  if (reference in snapshots) {
    return {
      snapshotKey: reference,
      ...parseSnapshotKey(reference),
    };
  }

  if (reference.startsWith("npm:")) {
    const aliasKey = reference.slice(4);
    if (aliasKey in snapshots) {
      return {
        snapshotKey: aliasKey,
        ...parseSnapshotKey(aliasKey),
      };
    }
  }

  throw new Error(
    `Unable to resolve pnpm snapshot for dependency "${dependencyName}" with reference "${reference}".`,
  );
}

export function collectProdResolvedPackagesFromLockfile(lockfileText) {
  const lockfile = parsePnpmLockfileSections(pnpmLockfileDocuments(lockfileText).dependencies);
  if (!lockfile.hasImportersSection) {
    throw new Error("pnpm-lock.yaml is missing the importers section.");
  }
  if (!lockfile.hasSnapshotsSection) {
    throw new Error("pnpm-lock.yaml is missing the snapshots section.");
  }

  const versionsByPackage = new Map();
  const seenSnapshots = new Set();
  const queue = [...lockfile.importers];

  while (queue.length > 0) {
    const next = queue.pop();
    if (!next) {
      continue;
    }
    const resolved = resolveSnapshot({
      dependencyName: next.dependencyName,
      reference: next.reference,
      snapshots: lockfile.snapshots,
    });
    if (!resolved) {
      continue;
    }

    let versions = versionsByPackage.get(resolved.packageName);
    if (!versions) {
      versions = new Set();
      versionsByPackage.set(resolved.packageName, versions);
    }
    versions.add(resolved.version);

    if (seenSnapshots.has(resolved.snapshotKey)) {
      continue;
    }
    seenSnapshots.add(resolved.snapshotKey);

    const snapshot = lockfile.snapshots[resolved.snapshotKey];
    if (!snapshot || typeof snapshot !== "object") {
      continue;
    }
    for (const sectionName of SNAPSHOT_SECTIONS) {
      const dependencies = snapshot[sectionName];
      if (!dependencies || typeof dependencies !== "object") {
        continue;
      }
      for (const [dependencyName, reference] of Object.entries(dependencies)) {
        if (typeof reference !== "string") {
          continue;
        }
        queue.push({ dependencyName, reference });
      }
    }
  }

  return versionsByPackage;
}

export function collectAllResolvedPackagesFromLockfile(lockfileText) {
  const versionsByPackage = new Map();
  for (const document of Object.values(pnpmLockfileDocuments(lockfileText))) {
    if (document === null) {
      continue;
    }
    const lockfile = parsePnpmLockfileSections(document);
    if (!lockfile.hasSnapshotsSection) {
      throw new Error("pnpm-lock.yaml is missing the snapshots section.");
    }

    for (const snapshotKey of Object.keys(lockfile.snapshots)) {
      const resolved = parseSnapshotKey(snapshotKey);
      let versions = versionsByPackage.get(resolved.packageName);
      if (!versions) {
        versions = new Set();
        versionsByPackage.set(resolved.packageName, versions);
      }
      versions.add(resolved.version);
    }
  }

  return versionsByPackage;
}

/**
 * @param {Map<string, Set<string>>} versionsByPackage
 * @returns {Record<string, string[]>}
 */
export function createBulkAdvisoryPayload(versionsByPackage) {
  return Object.fromEntries(
    [...versionsByPackage.entries()]
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([packageName, versions]) => [
        packageName,
        [...versions].toSorted((left, right) => left.localeCompare(right)),
      ]),
  );
}

function normalizeSeverity(severity) {
  if (typeof severity !== "string") {
    return "info";
  }
  return severity.toLowerCase();
}

function advisoryMatchesOverride(advisory, override) {
  const advisoryId = String(advisory?.id ?? "");
  const advisoryUrl = typeof advisory?.url === "string" ? advisory.url : "";
  return (
    override.advisoryIds.has(advisoryId) ||
    [...override.advisoryIds].some((id) => advisoryUrl.includes(id))
  );
}

function shouldSuppressAdvisoryFinding({ packageName, advisory, versionsByPackage }) {
  if (!versionsByPackage) {
    return false;
  }
  const override = AUDIT_ADVISORY_VERSION_OVERRIDES.find(
    (candidate) =>
      candidate.packageName === packageName && advisoryMatchesOverride(advisory, candidate),
  );
  if (!override) {
    return false;
  }
  const resolvedVersions = versionsByPackage.get(packageName);
  if (!resolvedVersions || resolvedVersions.size === 0) {
    return false;
  }
  return [...resolvedVersions].every((version) => override.unaffectedVersions.has(version));
}

export function filterFindingsBySeverity(advisoriesByPackage, minSeverity, versionsByPackage) {
  const threshold = normalizeAuditLevel(minSeverity);
  const findings = [];

  for (const [packageName, advisories] of Object.entries(advisoriesByPackage ?? {})) {
    if (!Array.isArray(advisories)) {
      continue;
    }
    for (const advisory of advisories) {
      if (!advisory || typeof advisory !== "object") {
        continue;
      }
      const severity = normalizeSeverity(advisory.severity);
      if ((SEVERITY_RANK[severity] ?? -1) < SEVERITY_RANK[threshold]) {
        continue;
      }
      if (shouldSuppressAdvisoryFinding({ packageName, advisory, versionsByPackage })) {
        continue;
      }
      findings.push({
        packageName,
        id: advisory.id ?? "unknown",
        severity,
        title: advisory.title ?? "Untitled advisory",
        url: advisory.url ?? null,
        vulnerableVersions: advisory.vulnerable_versions ?? null,
      });
    }
  }

  findings.sort((left, right) => {
    const severityDelta =
      (SEVERITY_RANK[right.severity] ?? -1) - (SEVERITY_RANK[left.severity] ?? -1);
    if (severityDelta !== 0) {
      return severityDelta;
    }
    return left.packageName.localeCompare(right.packageName);
  });

  return findings;
}

function chunkEntries(entries, size) {
  const chunks = [];
  for (let index = 0; index < entries.length; index += size) {
    chunks.push(entries.slice(index, index + size));
  }
  return chunks;
}

export function resolveRegistryBaseUrl() {
  const configured =
    process.env.npm_config_registry ??
    process.env.NPM_CONFIG_REGISTRY ??
    process.env.npm_config_userconfig_registry ??
    DEFAULT_REGISTRY;
  return configured.replace(/\/+$/u, "");
}

function parsePositiveIntegerEnv(name, fallback) {
  const raw = process.env[name]?.trim();
  if (!raw) {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || String(parsed) !== raw) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}

function resolveBulkAdvisoryRequestTimeoutMs() {
  return clampBulkAdvisoryTimeoutMs(
    parsePositiveIntegerEnv(
      "OPENCLAW_PNPM_AUDIT_BULK_TIMEOUT_MS",
      BULK_ADVISORY_REQUEST_TIMEOUT_MS,
    ),
  );
}

function resolveBulkAdvisoryResponseBodyMaxBytes() {
  return parsePositiveIntegerEnv(
    "OPENCLAW_PNPM_AUDIT_BULK_RESPONSE_MAX_BYTES",
    BULK_ADVISORY_RESPONSE_BODY_MAX_BYTES,
  );
}

function clampBulkAdvisoryTimeoutMs(valueMs) {
  const value = Number.isFinite(valueMs) ? valueMs : BULK_ADVISORY_REQUEST_TIMEOUT_MS;
  return Math.min(Math.max(Math.floor(value), 1), MAX_TIMER_TIMEOUT_MS);
}

/**
 * @template T
 * @param {{ label: string, timeoutMs: number, run: (options: { signal: AbortSignal, timeoutPromise: Promise<never> }) => Promise<T> }} options
 * @returns {Promise<T>}
 */
export async function withAdvisoryRequestTimeout({ label, timeoutMs, run }) {
  const resolvedTimeoutMs = clampBulkAdvisoryTimeoutMs(timeoutMs);
  const controller = new AbortController();
  let timeout;
  /** @type {Promise<never>} */
  const timeoutPromise = new Promise((_resolve, reject) => {
    timeout = setTimeout(() => {
      const error = new Error(`${label} exceeded timeout of ${resolvedTimeoutMs}ms`);
      controller.abort(error);
      reject(error);
    }, resolvedTimeoutMs);
  });
  try {
    return await Promise.race([run({ signal: controller.signal, timeoutPromise }), timeoutPromise]);
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
  }
}

async function readBoundedResponseText(response, maxBytes, label, options = {}) {
  return await readBoundedResponseTextWithLimit(response, label, maxBytes, {
    signal: options.signal,
    timeoutPromise: options.timeoutPromise,
    formatTooLargeMessage: (messageLabel, bytes) => `${messageLabel} exceeded ${bytes} bytes`,
    createTooLargeError: (message) => Object.assign(new Error(message), { code: "ETOOBIG" }),
  });
}

export async function readBoundedBulkAdvisoryErrorText(
  response,
  maxChars = BULK_ADVISORY_ERROR_BODY_MAX_CHARS,
  options = {},
) {
  if (!response.body) {
    return "";
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let truncated = false;
  let canceled = false;

  try {
    while (text.length <= maxChars) {
      const read = reader.read();
      const readWithTimeout = options.timeoutPromise
        ? Promise.race([
            read,
            options.timeoutPromise.catch((error) => {
              canceled = true;
              void Promise.resolve()
                .then(() => reader.cancel())
                .catch(() => undefined);
              throw error;
            }),
          ])
        : read;
      const { done, value } = await readWithTimeout;
      if (done) {
        text += decoder.decode();
        break;
      }

      text += decoder.decode(value, { stream: true });
      if (text.length > maxChars) {
        text = truncateUtf16Safe(text, maxChars);
        truncated = true;
        break;
      }
    }
  } finally {
    if (truncated) {
      await reader.cancel().catch(() => undefined);
    } else if (!canceled) {
      reader.releaseLock();
    }
  }

  return truncated ? `${text}\n[truncated]` : text;
}

async function readBulkAdvisoryJson(response, maxBytes, options = {}) {
  const text = await readBoundedResponseText(
    response,
    maxBytes,
    "Bulk advisory response body",
    options,
  );
  if (!text.trim()) {
    throw Object.assign(new Error("Bulk advisory response body was empty"), {
      code: "EEMPTYBODY",
    });
  }
  return JSON.parse(text);
}

async function fetchBulkAdvisoriesOnce({
  payload,
  fetchImpl,
  registryBaseUrl,
  responseBodyMaxBytes,
  timeoutMs,
}) {
  const url = `${registryBaseUrl}${BULK_ADVISORY_PATH}`;
  return await withAdvisoryRequestTimeout({
    label: "Bulk advisory request",
    timeoutMs,
    run: async ({ signal, timeoutPromise }) => {
      const response = await fetchImpl(url, {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
        },
        body: JSON.stringify(payload),
        signal,
      });

      if (!response.ok) {
        const bodyText = await readBoundedBulkAdvisoryErrorText(response, undefined, {
          timeoutPromise,
        });
        throw Object.assign(
          new Error(
            `Bulk advisory request failed (${response.status} ${response.statusText}): ${bodyText}`,
          ),
          { status: response.status },
        );
      }

      return await readBulkAdvisoryJson(response, responseBodyMaxBytes, {
        signal,
        timeoutPromise,
      });
    },
  });
}

/**
 * Deterministic failures (a 4xx rejection, a response over the size cap, a
 * malformed JSON body) will fail identically on retry, so retrying them only
 * adds a delayImpl(retryDelayMs) wait plus a duplicate request before
 * reporting the same finding. Only timeouts, network errors, and 5xx
 * responses are worth a retry.
 */
export function isRetryableBulkAdvisoryError(error) {
  if (error?.code === "ETOOBIG" || error?.code === "EEMPTYBODY") {
    return false;
  }
  if (error instanceof SyntaxError) {
    return false;
  }
  if (typeof error?.status === "number") {
    return error.status >= 500;
  }
  return true;
}

/**
 * Retries once on a transient failure (timeout, network error, 5xx) before
 * giving up — registry.npmjs.org's bulk advisory endpoint has been observed
 * to time out on an otherwise-healthy request (two consecutive CI failures,
 * same payload that had passed minutes earlier on an equivalent PR). A retry
 * does not weaken the audit: a real advisory finding only surfaces once the
 * request actually succeeds, so this only shortens the gap between "the
 * registry hiccuped" and "the check passes," not what counts as a finding.
 */
export async function fetchBulkAdvisories({
  payload,
  fetchImpl = fetch,
  registryBaseUrl = resolveRegistryBaseUrl(),
  responseBodyMaxBytes = resolveBulkAdvisoryResponseBodyMaxBytes(),
  timeoutMs = resolveBulkAdvisoryRequestTimeoutMs(),
  maxAttempts = BULK_ADVISORY_MAX_ATTEMPTS,
  retryDelayMs = BULK_ADVISORY_RETRY_DELAY_MS,
  delayImpl = (ms) =>
    new Promise((resolve) => {
      setTimeout(resolve, ms);
    }),
}) {
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await fetchBulkAdvisoriesOnce({
        payload,
        fetchImpl,
        registryBaseUrl,
        responseBodyMaxBytes,
        timeoutMs,
      });
    } catch (error) {
      lastError = error;
      if (attempt >= maxAttempts || !isRetryableBulkAdvisoryError(error)) {
        throw error;
      }
      await delayImpl(retryDelayMs);
    }
  }
  throw lastError;
}

/** @param {PnpmAuditOptions} [options] */
export async function runPnpmAuditProd({
  rootDir = process.cwd(),
  fetchImpl = fetch,
  stdout = process.stdout,
  stderr = process.stderr,
  minSeverity = MIN_SEVERITY,
} = {}) {
  const normalizedMinSeverity = normalizeAuditLevel(minSeverity);
  const lockfilePath = path.join(rootDir, "pnpm-lock.yaml");
  const lockfileText = await readFile(lockfilePath, "utf8");
  const versionsByPackage = collectProdResolvedPackagesFromLockfile(lockfileText);
  const payload = createBulkAdvisoryPayload(versionsByPackage);
  const excludedPackagesPresent = Object.keys(payload).filter((packageName) =>
    BULK_ADVISORY_EXCLUDED_PACKAGES.has(packageName),
  );
  // Loud, not silent: excluding a package from the bulk request means it was
  // NOT checked for advisories this run. A clean exit code must not read as
  // "everything was audited" when that isn't true -- surface exactly what
  // was skipped and why, every time it applies, so nobody mistakes a passing
  // security-fast for full coverage.
  for (const packageName of excludedPackagesPresent) {
    stderr.write(
      `SECURITY WARNING: "${packageName}" was not checked for advisories this run (excluded ` +
        "from the bulk advisory request -- see BULK_ADVISORY_EXCLUDED_PACKAGES in " +
        "scripts/pre-commit/pnpm-audit-prod.mjs for why).\n",
    );
  }
  const payloadEntries = Object.entries(payload).filter(
    ([packageName]) => !BULK_ADVISORY_EXCLUDED_PACKAGES.has(packageName),
  );

  if (payloadEntries.length === 0) {
    stdout.write(
      excludedPackagesPresent.length > 0
        ? "No production dependencies to audit: the only one(s) present were excluded from " +
            "the bulk advisory request (see the SECURITY WARNING above).\n"
        : "No production dependencies found in pnpm-lock.yaml.\n",
    );
    return 0;
  }

  const advisoryResults = {};
  for (const payloadChunk of chunkEntries(payloadEntries, 400)) {
    const chunkPayload = Object.fromEntries(payloadChunk);
    const chunkResults = await fetchBulkAdvisories({
      payload: chunkPayload,
      fetchImpl,
    });
    Object.assign(advisoryResults, chunkResults);
  }

  const findings = filterFindingsBySeverity(
    advisoryResults,
    normalizedMinSeverity,
    versionsByPackage,
  );
  if (findings.length === 0) {
    stdout.write(
      `No matching ${normalizedMinSeverity} or higher advisories returned by npm bulk for production dependencies. ` +
        "Upstream repository advisories were not checked; this is not comprehensive vulnerability clearance.\n",
    );
    return 0;
  }

  stderr.write(
    `Found ${findings.length} ${normalizedMinSeverity} or higher advisories from npm bulk in production dependencies ` +
      "(upstream repository advisories not checked):\n",
  );
  for (const finding of findings.slice(0, 25)) {
    const details = [
      `${finding.severity.toUpperCase()} ${finding.packageName}`,
      `id=${finding.id}`,
      `title=${finding.title}`,
    ];
    if (finding.vulnerableVersions) {
      details.push(`range=${finding.vulnerableVersions}`);
    }
    if (finding.url) {
      details.push(`url=${finding.url}`);
    }
    stderr.write(`- ${details.join(" · ")}\n`);
  }
  if (findings.length > 25) {
    stderr.write(`...and ${findings.length - 25} more advisories.\n`);
  }
  return 1;
}

function readSeverityValue(value, optionName) {
  if (value === undefined || value === "" || value.startsWith("-")) {
    throw new Error(`${optionName} requires a value`);
  }
  return value;
}

export function parseArgs(argv) {
  let minSeverity = MIN_SEVERITY;

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--audit-level" || argument === "--min-severity") {
      minSeverity = readSeverityValue(argv[index + 1], argument);
      index += 1;
      continue;
    }
    if (argument.startsWith("--audit-level=")) {
      minSeverity = readSeverityValue(argument.slice("--audit-level=".length), "--audit-level");
      continue;
    }
    if (argument.startsWith("--min-severity=")) {
      minSeverity = readSeverityValue(argument.slice("--min-severity=".length), "--min-severity");
      continue;
    }
    throw new Error(`Unknown argument "${argument}".`);
  }

  return { minSeverity };
}

async function main() {
  try {
    const { minSeverity } = parseArgs(process.argv.slice(2));
    process.exitCode = await runPnpmAuditProd({ minSeverity });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
  if (process.exitCode) {
    process.stderr.write(`[pnpm-audit-prod] FAILED (exit ${process.exitCode})\n`);
  }
}
