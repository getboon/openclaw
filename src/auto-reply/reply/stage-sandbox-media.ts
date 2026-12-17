// Stages inbound media into sandbox workspaces before agent execution.
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isInboundPathAllowed } from "@openclaw/media-core/inbound-path-policy";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { assertSandboxPath } from "../../agents/sandbox-paths.js";
import { ensureSandboxWorkspaceForSession } from "../../agents/sandbox.js";
import { slugifySessionKey } from "../../agents/sandbox/shared.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { logVerbose } from "../../globals.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { root as fsRoot, FsSafeError } from "../../infra/fs-safe.js";
import { normalizeScpRemoteHost, normalizeScpRemotePath } from "../../infra/scp-host.js";
import { resolvePreferredOpenClawTmpDir } from "../../infra/tmp-openclaw-dir.js";
import { resolveChannelRemoteInboundAttachmentRoots } from "../../media/channel-inbound-roots.js";
import { resolveInboundMediaReference } from "../../media/media-reference.js";
import { getMediaDir, MEDIA_MAX_BYTES } from "../../media/store.js";
import { CONFIG_DIR } from "../../utils.js";
import type { MsgContext, TemplateContext } from "../templating.js";

/** Default per-file sandbox-staging cap, used only when no account mediaMaxMb is configured. */
const STAGED_MEDIA_MAX_BYTES = MEDIA_MAX_BYTES;
export const SCP_STDERR_TAIL_CHARS = 16_384;

/**
 * Resolves the sandbox-staging byte cap from the account's own configured
 * `agents.defaults.mediaMaxMb` when set, instead of always applying the
 * internal media-store default below it. A channel (e.g. anychat-boon-web)
 * already enforces its own, often much larger, download cap derived from
 * this same config value before a file ever reaches this module — reusing
 * it here keeps sandbox staging from reintroducing a stricter cliff under
 * whatever the channel already admitted (ENG-23317).
 */
function resolveStagedMediaMaxBytes(cfg: OpenClawConfig): number {
  const configuredMb = cfg.agents?.defaults?.mediaMaxMb;
  return configuredMb ? configuredMb * 1024 * 1024 : STAGED_MEDIA_MAX_BYTES;
}

// `staged` maps every absolute source path that was copied into the sandbox
// (or remote cache) to its rewritten ctx path. Callers like chat.send's
// prestage use this to detect partial failures: unstaged sources keep their
// original absolute path in ctx.MediaPaths, so a length check against the
// input cannot distinguish "everything staged" from "silently skipped some"
// (e.g. the cap resolveStagedMediaMaxBytes applies rejecting files that a
// channel already admitted under its own, larger download cap). A
// channel-turn (non-chat.send) caller has no `staged` map to inspect, so
// every skip/catch below also pushes an InboundMediaFailure onto
// ctx.MediaFailures — that is the general-purpose signal a channel path, the
// model note, and the attachment-failure notice all read.
export type StageSandboxMediaResult = {
  staged: ReadonlyMap<string, string>;
};

const EMPTY_STAGE_RESULT: StageSandboxMediaResult = { staged: new Map() };

// Tracks, per ctx, the exact absolute source paths already recorded as a
// staging failure — keyed by ctx identity (not name+reason) so two distinct
// files that happen to share a basename (allocateStagedFileName renames
// staged-success collisions to `name-1.ext`, but a failure never reaches
// that rename) are never conflated: only a genuine re-invocation on the SAME
// source is suppressed. A WeakMap lets entries be collected once ctx is no
// longer referenced elsewhere.
const recordedStagingFailureSources = new WeakMap<MsgContext, Set<string>>();

type StageableMediaSource = {
  lookupKey: string;
  pathForFileName: string;
  physicalPath: string;
};

export async function stageSandboxMedia(params: {
  ctx: MsgContext;
  sessionCtx: TemplateContext;
  cfg: OpenClawConfig;
  sessionKey?: string;
  workspaceDir: string;
  remoteMediaMode?: "sandbox-or-cache" | "cache";
}): Promise<StageSandboxMediaResult> {
  const { ctx, sessionCtx, cfg, sessionKey, workspaceDir } = params;
  const hasPathsArray = Array.isArray(ctx.MediaPaths) && ctx.MediaPaths.length > 0;
  const rawPaths = resolveRawPaths(ctx);
  if (rawPaths.length === 0 || !sessionKey) {
    return EMPTY_STAGE_RESULT;
  }

  const forceRemoteCache = ctx.MediaRemoteHost && params.remoteMediaMode === "cache";
  const sandbox = forceRemoteCache
    ? null
    : await ensureSandboxWorkspaceForSession({
        config: cfg,
        sessionKey,
        workspaceDir,
      });

  // For remote attachments without sandbox, use ~/.openclaw/media (not agent workspace for privacy).
  // Managed local inbound refs are already in OpenClaw's media store; when no sandbox is
  // active, copy them into the runner workspace so host-mode shell/doc readers get a path.
  const remoteMediaCacheDir = ctx.MediaRemoteHost
    ? path.join(CONFIG_DIR, "media", "remote-cache", slugifySessionKey(sessionKey))
    : null;
  const effectiveWorkspaceDir = sandbox?.workspaceDir ?? remoteMediaCacheDir ?? workspaceDir;
  if (!effectiveWorkspaceDir) {
    return EMPTY_STAGE_RESULT;
  }

  await fs.mkdir(effectiveWorkspaceDir, { recursive: true });
  const remoteAttachmentRoots = ctx.MediaRemoteHost
    ? (resolveChannelRemoteInboundAttachmentRoots({ cfg, ctx }) ?? [])
    : [];

  const usedNames = new Set<string>();
  const staged = new Map<string, string>(); // original/resolved source -> runner-visible path
  const hostWorkspaceStagingDir =
    !sandbox && !ctx.MediaRemoteHost
      ? path.join("media", "inbound", `openclaw-staged-${crypto.randomUUID()}`)
      : undefined;

  const maxBytes = resolveStagedMediaMaxBytes(cfg);

  // Pushes an InboundMediaFailure for a source that downloaded fine (it made
  // it this far as a MediaPaths entry) but silently failed to stage — most
  // commonly a sandbox-staging cap below the channel's own, larger download
  // cap (see the module comment on StageSandboxMediaResult).
  // Without this, the sandboxed agent gets an unstaged absolute host path it
  // cannot open and may confidently describe a file it never read.
  //
  // Idempotent per exact source path: stageRemoteInboundMediaBeforeUnderstandingIfNeeded
  // (get-reply.ts) can invoke stageSandboxMedia a second time on the SAME ctx
  // for remote-host media when the first attempt staged nothing — without
  // this guard the same file's failure would be appended twice.
  const recordStagingFailure = (source: string, reason: "too_large" | "unavailable") => {
    let recordedSources = recordedStagingFailureSources.get(ctx);
    if (!recordedSources) {
      recordedSources = new Set();
      recordedStagingFailureSources.set(ctx, recordedSources);
    }
    if (recordedSources.has(source)) {
      return;
    }
    recordedSources.add(source);
    (ctx.MediaFailures ??= []).push({ name: path.basename(source), reason });
  };

  for (const raw of rawPaths) {
    const source = await resolveStageableMediaSource(raw);
    if (!source || staged.has(source.lookupKey) || staged.has(source.physicalPath)) {
      continue;
    }
    const allowed = await isAllowedSourcePath({
      source: source.physicalPath,
      mediaRemoteHost: ctx.MediaRemoteHost,
      remoteAttachmentRoots,
    });
    if (!allowed) {
      recordStagingFailure(source.physicalPath, "unavailable");
      continue;
    }
    const fileName = allocateStagedFileName(source.pathForFileName, usedNames);
    if (!fileName) {
      recordStagingFailure(source.physicalPath, "unavailable");
      continue;
    }
    const stageIntoSandboxMediaDir = Boolean(sandbox);
    const relativeDest =
      stageIntoSandboxMediaDir || hostWorkspaceStagingDir
        ? path.join(hostWorkspaceStagingDir ?? path.join("media", "inbound"), fileName)
        : fileName;
    const dest = path.join(effectiveWorkspaceDir, relativeDest);

    try {
      if (ctx.MediaRemoteHost) {
        await stageRemoteFileIntoRoot({
          remoteHost: ctx.MediaRemoteHost,
          remotePath: source.physicalPath,
          rootDir: effectiveWorkspaceDir,
          relativeDestPath: relativeDest,
          maxBytes,
        });
      } else {
        const copySource = await fs.realpath(source.physicalPath).catch(() => source.physicalPath);
        await stageLocalFileIntoRoot({
          sourcePath: copySource,
          rootDir: effectiveWorkspaceDir,
          relativeDestPath: relativeDest,
          maxBytes,
        });
      }
    } catch (err) {
      if (err instanceof FsSafeError && err.code === "too-large") {
        logVerbose(
          `Blocking inbound media staging above ${maxBytes} bytes: ${source.physicalPath}`,
        );
        recordStagingFailure(source.physicalPath, "too_large");
      } else {
        logVerbose(`Failed to stage inbound media path ${source.physicalPath}: ${String(err)}`);
        recordStagingFailure(source.physicalPath, "unavailable");
      }
      continue;
    }

    // For sandbox use relative path, for remote cache use absolute path
    const stagedPath = stageIntoSandboxMediaDir ? toPosixRelativePath(relativeDest) : dest;
    staged.set(source.lookupKey, stagedPath);
    if (source.physicalPath !== source.lookupKey) {
      staged.set(source.physicalPath, stagedPath);
    }
  }

  rewriteStagedMediaPaths({
    ctx,
    sessionCtx,
    rawPaths,
    staged,
    hasPathsArray,
  });

  return { staged };
}

function toPosixRelativePath(filePath: string): string {
  return filePath.split(path.sep).join(path.posix.sep);
}

async function resolveStageableMediaSource(value: string): Promise<StageableMediaSource | null> {
  const raw = value.trim();
  if (!raw) {
    return null;
  }
  const inboundReference = await resolveInboundMediaReference(raw).catch(() => null);
  if (inboundReference) {
    return {
      lookupKey: raw,
      pathForFileName: inboundReference.physicalPath,
      physicalPath: inboundReference.physicalPath,
    };
  }
  const source = resolveAbsolutePath(raw);
  return source
    ? {
        lookupKey: source,
        pathForFileName: source,
        physicalPath: source,
      }
    : null;
}

async function stageLocalFileIntoRoot(params: {
  sourcePath: string;
  rootDir: string;
  relativeDestPath: string;
  maxBytes?: number;
}): Promise<void> {
  const root = await fsRoot(params.rootDir);
  await root.copyIn(params.relativeDestPath, params.sourcePath, {
    maxBytes: params.maxBytes,
  });
}

async function stageRemoteFileIntoRoot(params: {
  remoteHost: string;
  remotePath: string;
  rootDir: string;
  relativeDestPath: string;
  maxBytes?: number;
}): Promise<void> {
  const tmpRoot = resolvePreferredOpenClawTmpDir();
  await fs.mkdir(tmpRoot, { recursive: true });
  const tmpDir = await fs.mkdtemp(path.join(tmpRoot, "stage-sandbox-media-"));
  const tmpPath = path.join(tmpDir, "download");
  try {
    await scpFile(params.remoteHost, params.remotePath, tmpPath);
    await stageLocalFileIntoRoot({
      sourcePath: tmpPath,
      rootDir: params.rootDir,
      relativeDestPath: params.relativeDestPath,
      maxBytes: params.maxBytes,
    });
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

function resolveRawPaths(ctx: MsgContext): string[] {
  const pathsFromArray = Array.isArray(ctx.MediaPaths) ? ctx.MediaPaths : undefined;
  return pathsFromArray && pathsFromArray.length > 0
    ? pathsFromArray
    : normalizeOptionalString(ctx.MediaPath)
      ? [normalizeOptionalString(ctx.MediaPath)!]
      : [];
}

function resolveAbsolutePath(value: string): string | null {
  let resolved = value.trim();
  if (!resolved) {
    return null;
  }
  if (resolved.startsWith("file://")) {
    try {
      resolved = fileURLToPath(resolved);
    } catch {
      return null;
    }
  }
  if (!path.isAbsolute(resolved)) {
    return null;
  }
  return resolved;
}

async function isAllowedSourcePath(params: {
  source: string;
  mediaRemoteHost?: string;
  remoteAttachmentRoots: readonly string[];
}): Promise<boolean> {
  if (params.mediaRemoteHost) {
    if (
      !isInboundPathAllowed({
        filePath: params.source,
        roots: params.remoteAttachmentRoots,
      })
    ) {
      logVerbose(`Blocking remote media staging from disallowed attachment path: ${params.source}`);
      return false;
    }
    return true;
  }
  const inboundReference = await resolveInboundMediaReference(params.source).catch(() => null);
  if (inboundReference) {
    return true;
  }
  const mediaDir = getMediaDir();
  const canonicalMediaDir = await fs.realpath(mediaDir).catch(() => mediaDir);
  if (
    !isInboundPathAllowed({
      filePath: params.source,
      roots: [mediaDir, canonicalMediaDir],
    })
  ) {
    logVerbose(`Blocking attempt to stage media from outside media directory: ${params.source}`);
    return false;
  }
  try {
    const canonicalSource = await fs.realpath(params.source).catch(() => params.source);
    await assertSandboxPath({
      filePath: canonicalSource,
      cwd: canonicalMediaDir,
      root: canonicalMediaDir,
    });
    return true;
  } catch {
    logVerbose(`Blocking attempt to stage media from outside media directory: ${params.source}`);
    return false;
  }
}

function allocateStagedFileName(source: string, usedNames: Set<string>): string | null {
  const baseName = path.basename(source);
  if (!baseName) {
    return null;
  }
  const parsed = path.parse(baseName);
  let fileName = baseName;
  let suffix = 1;
  while (usedNames.has(fileName)) {
    fileName = `${parsed.name}-${suffix}${parsed.ext}`;
    suffix += 1;
  }
  usedNames.add(fileName);
  return fileName;
}

function rewriteStagedMediaPaths(params: {
  ctx: MsgContext;
  sessionCtx: TemplateContext;
  rawPaths: string[];
  staged: Map<string, string>;
  hasPathsArray: boolean;
}): void {
  const rewriteIfStaged = (value: string | undefined): string | undefined => {
    const raw = normalizeOptionalString(value);
    if (!raw) {
      return value;
    }
    const abs = resolveAbsolutePath(raw);
    const mapped = params.staged.get(raw) ?? (abs ? params.staged.get(abs) : undefined);
    return mapped ?? value;
  };

  const nextMediaPaths = params.hasPathsArray
    ? params.rawPaths.map((p) => rewriteIfStaged(p) ?? p)
    : undefined;
  if (nextMediaPaths) {
    params.ctx.MediaPaths = nextMediaPaths;
    params.sessionCtx.MediaPaths = nextMediaPaths;
    params.ctx.MediaPath = nextMediaPaths[0];
    params.sessionCtx.MediaPath = nextMediaPaths[0];
  } else {
    const rewritten = rewriteIfStaged(params.ctx.MediaPath);
    if (rewritten && rewritten !== params.ctx.MediaPath) {
      params.ctx.MediaPath = rewritten;
      params.sessionCtx.MediaPath = rewritten;
    }
  }

  if (Array.isArray(params.ctx.MediaUrls) && params.ctx.MediaUrls.length > 0) {
    const nextUrls = params.ctx.MediaUrls.map((u) => rewriteIfStaged(u) ?? u);
    params.ctx.MediaUrls = nextUrls;
    params.sessionCtx.MediaUrls = nextUrls;
  }
  const rewrittenUrl = rewriteIfStaged(params.ctx.MediaUrl);
  if (rewrittenUrl && rewrittenUrl !== params.ctx.MediaUrl) {
    params.ctx.MediaUrl = rewrittenUrl;
    params.sessionCtx.MediaUrl = rewrittenUrl;
  }
}

async function scpFile(remoteHost: string, remotePath: string, localPath: string): Promise<void> {
  const safeRemoteHost = normalizeScpRemoteHost(remoteHost);
  if (!safeRemoteHost) {
    throw new Error("invalid remote host for SCP");
  }
  const safeRemotePath = normalizeScpRemotePath(remotePath);
  if (!safeRemotePath) {
    throw new Error("invalid remote path for SCP");
  }
  return new Promise((resolve, reject) => {
    const child = spawn(
      "scp",
      [
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=yes",
        "--",
        `${safeRemoteHost}:${safeRemotePath}`,
        localPath,
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );

    let stderr = "";
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    };

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk) => {
      stderr = appendScpStderrTail(stderr, chunk);
    });
    child.stderr?.on("error", (error) => {
      // stderr is diagnostic; child close remains transfer authority so the
      // caller cannot remove the staging directory while scp is still alive.
      stderr = appendScpStderrTail(stderr, formatErrorMessage(error));
    });

    child.once("error", finish);
    child.once("close", (code) => {
      if (code === 0) {
        finish();
      } else {
        finish(new Error(`scp failed (${code}): ${stderr.trim()}`));
      }
    });
  });
}

export function appendScpStderrTail(
  current: string,
  chunk: string,
  maxChars = SCP_STDERR_TAIL_CHARS,
): string {
  const combined = `${current}${chunk}`;
  if (combined.length <= maxChars) {
    return combined;
  }
  return sliceUtf16Safe(combined, Math.max(0, combined.length - maxChars));
}

export const testing = { scpFile } as const;
