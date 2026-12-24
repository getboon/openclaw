// Workspace skill loading helpers discover and load skills from workspace directories.
import os from "node:os";
import path from "node:path";
import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveOsHomeDir } from "../../infra/home-dir.js";
import { isPathInside } from "../../infra/path-guards.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveConfigDir } from "../../utils.js";
import {
  resolveEffectiveAgentSkillFilter,
  resolveEffectiveAgentSkillsLimits,
} from "../discovery/agent-filter.js";
import { normalizeSkillFilter } from "../discovery/filter.js";
import {
  filterPromptVisibleSkillEntries,
  filterUserInvocableSkillEntries,
} from "../discovery/skill-index.js";
import type { SkillEligibilityContext, SkillEntry, SkillSnapshot } from "../types.js";
import { WORKSPACE_SKILLS_PROMPT_FORMAT_VERSION } from "../types.js";
import { resolveBundledAllowlist, shouldIncludeSkill } from "./config.js";
import { formatSkillsForPromptCore, type Skill } from "./skill-contract.js";
import { tryRealpath } from "./symlink-targets.js";

const skillsLogger = createSubsystemLogger("skills");

/**
 * Replace OS home directory prefixes with `~` in skill file paths to
 * reduce system prompt token usage while matching host file-tool expansion.
 *
 * Example: `/Users/alice/.bun/.../skills/github/SKILL.md`
 * → `~/.bun/.../skills/github/SKILL.md`
 *
 * Saves ~5–6 tokens per skill path × N skills ≈ 400–600 tokens total.
 */
function resolveUserHomeDir(): string | undefined {
  return resolveOsHomeDir(process.env, os.homedir);
}

function resolveNativeUserHomeDir(): string | undefined {
  try {
    return path.resolve(os.homedir());
  } catch {
    return undefined;
  }
}

function resolveCompactHomePrefixes(): string[] {
  const homes = [resolveUserHomeDir(), resolveNativeUserHomeDir()].filter((home): home is string =>
    Boolean(home),
  );
  const resolvedHomes = homes.map((home) => path.resolve(home));
  const realHomes = resolvedHomes
    .map((home) => tryRealpath(home))
    .filter((home): home is string => Boolean(home));
  return uniqueStrings([...resolvedHomes, ...realHomes]).toSorted((a, b) => b.length - a.length);
}

function compactSkillPaths(skills: Skill[]): Skill[] {
  const homes = resolveCompactHomePrefixes();
  if (homes.length === 0) {
    return skills;
  }
  const preservedRoots = resolvePreservedPromptSkillPathRoots();
  const tildeRoots = resolvePromptTildeRoots();
  return skills.map((s) => ({
    ...s,
    filePath: shouldPreservePromptSkillPath(s.filePath, preservedRoots, tildeRoots)
      ? s.filePath
      : compactHomePath(s.filePath, homes),
  }));
}

function resolvePreservedPromptSkillPathRoots(): string[] {
  const configDir = resolveConfigDir();
  const promptSkillDirs = [
    path.resolve(configDir, "skills"),
    path.resolve(configDir, "plugin-skills"),
  ];
  const realPromptSkillDirs = promptSkillDirs
    .map((dir) => tryRealpath(dir))
    .filter((dir): dir is string => Boolean(dir));
  return uniqueStrings([...promptSkillDirs, ...realPromptSkillDirs]);
}

function resolvePromptTildeRoots(): string[] {
  const nativeHome = resolveNativeUserHomeDir();
  if (!nativeHome) {
    return [];
  }
  const resolvedNativeHome = path.resolve(nativeHome);
  if (isContainerStateHomeWherePromptTildeEscapes(resolvedNativeHome)) {
    return [];
  }
  const realNativeHome = tryRealpath(resolvedNativeHome);
  return uniqueStrings([resolvedNativeHome, ...(realNativeHome ? [realNativeHome] : [])]);
}

function isContainerStateHomeWherePromptTildeEscapes(home: string): boolean {
  const configDir = path.resolve(resolveConfigDir());
  return (
    home === "/data" &&
    (configDir === "/data/.openclaw" || isPathInside("/data/.openclaw", configDir))
  );
}

function shouldPreservePromptSkillPath(
  filePath: string,
  roots: readonly string[],
  tildeRoots: readonly string[],
): boolean {
  const resolvedFilePath = path.resolve(filePath);
  const isManagedPromptSkillPath = roots.some(
    (root) => resolvedFilePath === root || isPathInside(root, resolvedFilePath),
  );
  if (!isManagedPromptSkillPath) {
    return false;
  }
  return !tildeRoots.some(
    (root) => resolvedFilePath === root || isPathInside(root, resolvedFilePath),
  );
}

function compactHomePath(filePath: string, homes: readonly string[]): string {
  for (const home of homes) {
    for (const prefix of compactHomePrefixesForHome(home)) {
      if (filePath.startsWith(prefix)) {
        return "~/" + normalizeCompactedSkillPath(filePath.slice(prefix.length), prefix);
      }
    }
  }
  return filePath;
}

function compactHomePrefixesForHome(home: string): string[] {
  const prefixes = [home.endsWith(path.sep) ? home : home + path.sep];
  if (home.includes("\\") && !home.endsWith("\\")) {
    prefixes.push(home + "\\");
  }
  return prefixes;
}

function normalizeCompactedSkillPath(filePath: string, matchedHomePrefix: string): string {
  return matchedHomePrefix.includes("\\") ? filePath.replace(/\\/g, "/") : filePath;
}

function filterSkillEntries(
  entries: SkillEntry[],
  config?: OpenClawConfig,
  skillFilter?: string[],
  eligibility?: SkillEligibilityContext,
): SkillEntry[] {
  const bundledAllowlist = resolveBundledAllowlist(config);
  let filtered = entries.filter((entry) =>
    shouldIncludeSkill({ entry, config, bundledAllowlist, eligibility }),
  );
  // If skillFilter is provided, only include skills in the filter list.
  if (skillFilter !== undefined) {
    const normalized = normalizeSkillFilter(skillFilter) ?? [];
    const label = normalized.length > 0 ? normalized.join(", ") : "(none)";
    skillsLogger.debug(`Applying skill filter: ${label}`);
    if (normalized.length > 0) {
      const allowed = new Set(normalized);
      filtered = filtered.filter((entry) => allowed.has(entry.skill.name));
    } else {
      filtered = [];
    }
    skillsLogger.debug(
      `After skill filter: ${filtered.map((entry) => entry.skill.name).join(", ") || "(none)"}`,
    );
  }
  return filtered;
}

const DEFAULT_MAX_SKILLS_IN_PROMPT = 150;
const DEFAULT_MAX_SKILLS_PROMPT_CHARS = 18_000;

type ResolvedSkillsLimits = {
  maxSkillsInPrompt: number;
  maxSkillsPromptChars: number;
};

function resolveSkillsLimits(config?: OpenClawConfig, agentId?: string): ResolvedSkillsLimits {
  const limits = config?.skills?.limits;
  const agentSkillsLimits = resolveEffectiveAgentSkillsLimits(config, agentId);
  return {
    maxSkillsInPrompt: limits?.maxSkillsInPrompt ?? DEFAULT_MAX_SKILLS_IN_PROMPT,
    maxSkillsPromptChars:
      agentSkillsLimits?.maxSkillsPromptChars ??
      limits?.maxSkillsPromptChars ??
      DEFAULT_MAX_SKILLS_PROMPT_CHARS,
  };
}

function filterArchivedSkillEntries(entries: SkillEntry[]): SkillEntry[] {
  // Skill-lifecycle archiving (skill_lifecycle table, pin/unpin/restore) is
  // retired upstream (see SKILL_LIFECYCLE_CURATION_RETIRED_MESSAGE in
  // workshop/curator.ts); there is no longer a source of archived skill files
  // to filter against.
  return entries;
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Compact skill catalog: name + location only (no description).
 * Used as a fallback when the full format exceeds the char budget,
 * preserving awareness of all skills before resorting to dropping.
 */
export function formatSkillsCompact(skills: Skill[]): string {
  if (skills.length === 0) {
    return "";
  }
  const lines = [
    "\n\nThe following skills provide specialized instructions for specific tasks.",
    "Use the read tool to load a skill's file when the task matches its name.",
    "If a skill's <version> differs from a previous turn, re-read its SKILL.md before using it.",
    "When a skill file references a relative path, resolve it against the skill directory (parent of SKILL.md / dirname of the path) and use that absolute path in tool commands.",
    "",
    "<available_skills>",
  ];
  for (const skill of skills) {
    lines.push("  <skill>");
    lines.push(`    <name>${escapeXml(skill.name)}</name>`);
    lines.push(`    <location>${escapeXml(skill.filePath)}</location>`);
    if (skill.promptVersion) {
      lines.push(`    <version>${escapeXml(skill.promptVersion)}</version>`);
    }
    lines.push("  </skill>");
  }
  lines.push("</available_skills>");
  return lines.join("\n");
}

function buildSkillsLimitNote(params: {
  truncated: boolean;
  compact: boolean;
  included: number;
  total: number;
}): string {
  if (params.truncated) {
    return `⚠️ Skills truncated: included ${params.included} of ${params.total}${params.compact ? " (compact format, descriptions omitted)" : ""}. Run \`openclaw skills check\` to audit.`;
  }
  if (params.compact) {
    return `⚠️ Skills catalog using compact format (descriptions omitted). Run \`openclaw skills check\` to audit.`;
  }
  return "";
}

function buildRenderedSkillsPrompt(params: {
  remoteNote?: string;
  skills: Skill[];
  total: number;
  compact: boolean;
}): string {
  const truncated = params.skills.length < params.total;
  const limitNote = buildSkillsLimitNote({
    truncated,
    compact: params.compact,
    included: params.skills.length,
    total: params.total,
  });
  const catalog = params.compact
    ? formatSkillsCompact(params.skills)
    : formatSkillsForPromptCore(params.skills);
  return [params.remoteNote, limitNote, catalog].filter(Boolean).join("\n");
}

function applySkillsPromptLimits(params: {
  skills: Skill[];
  config?: OpenClawConfig;
  agentId?: string;
  remoteNote?: string;
}): {
  skillsForPrompt: Skill[];
  compact: boolean;
} {
  const limits = resolveSkillsLimits(params.config, params.agentId);
  const total = params.skills.length;
  const byCount = params.skills.slice(0, Math.max(0, limits.maxSkillsInPrompt));

  let skillsForPrompt = byCount;
  let compact = false;

  const fitsFull = (skills: Skill[]): boolean =>
    buildRenderedSkillsPrompt({
      remoteNote: params.remoteNote,
      skills,
      total,
      compact: false,
    }).length <= limits.maxSkillsPromptChars;

  const fitsCompact = (skills: Skill[]): boolean =>
    buildRenderedSkillsPrompt({
      remoteNote: params.remoteNote,
      skills,
      total,
      compact: true,
    }).length <= limits.maxSkillsPromptChars;

  if (!fitsFull(skillsForPrompt)) {
    // Full format exceeds budget. Try compact (name + location, no description)
    // to preserve awareness of all skills before dropping any.
    if (fitsCompact(skillsForPrompt)) {
      compact = true;
    } else {
      // Compact still too large — binary search the largest prefix that fits.
      compact = true;
      let lo = 0;
      let hi = skillsForPrompt.length;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (fitsCompact(skillsForPrompt.slice(0, mid))) {
          lo = mid;
        } else {
          hi = mid - 1;
        }
      }
      skillsForPrompt = skillsForPrompt.slice(0, lo);
    }
  }

  return { skillsForPrompt, compact };
}

type WorkspaceSkillBuildOptions = {
  config?: OpenClawConfig;
  entries?: SkillEntry[];
  agentId?: string;
  /** If provided, only include skills with these names */
  skillFilter?: string[];
  eligibility?: SkillEligibilityContext;
};

export function buildWorkspaceSkillSnapshot(
  // Kept for call-site compatibility; discovery (and the workspace path it
  // needs) now lives in workspace-skill-loader.ts, which supplies entries.
  _workspaceDir: string,
  opts?: WorkspaceSkillBuildOptions & { snapshotVersion?: number },
): SkillSnapshot {
  const { commandSkills, eligible, prompt, resolvedSkills } =
    resolveWorkspaceSkillPromptState(opts);
  const skillFilter = resolveEffectiveWorkspaceSkillFilter(opts);
  return {
    prompt,
    skills: eligible.map((entry) => ({
      name: entry.skill.name,
      primaryEnv: entry.metadata?.primaryEnv,
      requiredEnv: entry.metadata?.requires?.env?.slice(),
    })),
    ...(skillFilter === undefined ? {} : { skillFilter }),
    resolvedSkills,
    commandSkills,
    version: opts?.snapshotVersion,
    promptFormatVersion: WORKSPACE_SKILLS_PROMPT_FORMAT_VERSION,
  };
}

export function buildWorkspaceSkillsPrompt(
  _workspaceDir: string,
  opts?: WorkspaceSkillBuildOptions,
): string {
  return resolveWorkspaceSkillPromptState(opts).prompt;
}

function resolveEffectiveWorkspaceSkillFilter(
  opts?: WorkspaceSkillBuildOptions,
): string[] | undefined {
  if (opts?.skillFilter !== undefined) {
    return normalizeSkillFilter(opts.skillFilter);
  }
  if (!opts?.config || !opts.agentId) {
    return undefined;
  }
  return resolveEffectiveAgentSkillFilter(opts.config, opts.agentId);
}

function resolveWorkspaceSkillPromptState(opts?: WorkspaceSkillBuildOptions): {
  commandSkills: Skill[];
  eligible: SkillEntry[];
  prompt: string;
  resolvedSkills: Skill[];
} {
  const effectiveSkillFilter = resolveEffectiveWorkspaceSkillFilter(opts);
  if (effectiveSkillFilter !== undefined && effectiveSkillFilter.length === 0) {
    return { commandSkills: [], eligible: [], prompt: "", resolvedSkills: [] };
  }
  // Filesystem discovery moved to workspace-skill-loader.ts; this module only
  // filters and renders entries its callers already loaded there.
  const skillEntries = filterArchivedSkillEntries(opts?.entries ?? []);
  const eligible = filterSkillEntries(
    skillEntries,
    opts?.config,
    effectiveSkillFilter,
    opts?.eligibility,
  );
  const promptEntries = filterPromptVisibleSkillEntries(eligible);
  const commandEntries = filterUserInvocableSkillEntries(eligible);
  const remoteNote = opts?.eligibility?.remote?.note?.trim();
  const resolvedSkills = promptEntries.map((entry) => entry.skill);
  const commandSkills = commandEntries.map((entry) => entry.skill);
  // Derive prompt-facing skills with compacted paths (e.g. ~/...) once.
  // Budget checks and final render both use this same representation so the
  // tier decision is based on the exact strings that end up in the prompt.
  // Runtime snapshot lists keep canonical paths for downstream consumers.
  const promptSkills = compactSkillPaths(resolvedSkills).toSorted((a, b) =>
    a.name.localeCompare(b.name, "en"),
  );
  const { skillsForPrompt, compact } = applySkillsPromptLimits({
    skills: promptSkills,
    config: opts?.config,
    agentId: opts?.agentId,
    remoteNote,
  });
  const prompt = buildRenderedSkillsPrompt({
    remoteNote,
    skills: skillsForPrompt,
    total: resolvedSkills.length,
    compact,
  });
  return { commandSkills, eligible, prompt, resolvedSkills };
}

export function resolveExplicitSkillForRun(params: {
  skillsSnapshot?: SkillSnapshot;
  entries?: SkillEntry[];
  explicitSkillName?: string;
}): Skill | undefined {
  if (!params.explicitSkillName) {
    return undefined;
  }
  const candidates =
    (params.entries
      ? filterUserInvocableSkillEntries(params.entries).map((entry) => entry.skill)
      : undefined) ??
    params.skillsSnapshot?.commandSkills ??
    [];
  return candidates.find((skill) => skill.name === params.explicitSkillName);
}

export function resolveSkillsPromptForRun(params: {
  skillsSnapshot?: SkillSnapshot;
  entries?: SkillEntry[];
  config?: OpenClawConfig;
  workspaceDir: string;
  agentId?: string;
  eligibility?: SkillEligibilityContext;
  explicitSkillName?: string;
}): string {
  if (params.explicitSkillName) {
    const selected = resolveExplicitSkillForRun(params);
    return selected ? formatSkillsForPromptCore(compactSkillPaths([selected])) : "";
  }
  const snapshotPrompt = params.skillsSnapshot?.prompt?.trim();
  if (snapshotPrompt) {
    return snapshotPrompt;
  }
  if (params.entries && params.entries.length > 0) {
    const prompt = buildWorkspaceSkillsPrompt(params.workspaceDir, {
      entries: params.entries,
      config: params.config,
      agentId: params.agentId,
      eligibility: params.eligibility,
    });
    return prompt.trim() ? prompt : "";
  }
  return "";
}
