/** Media tool reference resolution: local/inbound roots, sandboxed access, and loading. */
import { normalizeInboundPathRoots } from "@openclaw/media-core/inbound-path-policy";
import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { safeFileURLToPath } from "../../infra/local-file-access.js";
import type { SsrFPolicy } from "../../infra/net/ssrf.js";
import { resolveChannelInboundAttachmentRootsForChannel } from "../../media/channel-inbound-roots.js";
import { getDefaultLocalRootsCore } from "../../media/local-media-access.js";
import { appendLocalMediaParentRoots } from "../../media/local-roots.js";
import {
  classifyMediaReferenceSource,
  normalizeMediaReferenceSource,
} from "../../media/media-reference.js";
import type { WebMediaResult } from "../../media/web-media.js";
import { resolveUserPath } from "../../utils.js";
import { buildTimeoutAbortSignal } from "../../utils/fetch-timeout.js";
import {
  createSandboxBridgeReadFile,
  resolveSandboxedBridgeMediaPath,
  type SandboxedBridgeMediaPathConfig,
} from "../sandbox-media-paths.js";
import { ToolInputError } from "./common.js";
import type { decodeDataUrl } from "./image-tool.helpers.js";
import { normalizeWorkspaceDir } from "./tool-runtime.helpers.js";

type MediaToolLocalRootOptions = {
  workspaceOnly?: boolean;
  rootExpansionAllowed?: boolean;
  cfg?: OpenClawConfig;
  channelId?: string | null;
  accountId?: string | null;
};

export const REMOTE_MEDIA_READ_IDLE_TIMEOUT_MS = 120_000;

/**
 * Resolves host-local read roots for tools that accept filesystem media references.
 */
export function resolveMediaToolLocalRoots(
  workspaceDirRaw: string | undefined,
  options?: MediaToolLocalRootOptions,
  mediaSources?: readonly string[],
): string[] {
  const workspaceDir = normalizeWorkspaceDir(workspaceDirRaw);
  if (options?.workspaceOnly) {
    return workspaceDir ? [workspaceDir] : [];
  }
  // Channel inbound attachment roots stay separate: those paths are scoped to inbound media
  // access, not broad host-local file reads.
  const roots = getDefaultLocalRootsCore();
  const scopedRoots = uniqueStrings([...roots, ...(workspaceDir ? [workspaceDir] : [])]);
  // Mirrors the outbound send path (getAgentScopedMediaLocalRootsForSources): when the agent
  // is already permitted host reads outside its workspace, a media tool must be able to open a
  // file the agent just wrote (e.g. a /tmp page render) instead of failing closed.
  return options?.rootExpansionAllowed
    ? appendLocalMediaParentRoots(scopedRoots, mediaSources)
    : scopedRoots;
}

/**
 * Resolves the common filesystem access shape for media-tool references.
 */
export async function resolveMediaToolReferenceAccess(params: {
  input: string;
  isDataUrl: boolean;
  workspaceDir?: string;
  sandbox?: SandboxedBridgeMediaPathConfig | null;
  rootOptions?: MediaToolLocalRootOptions;
}): Promise<{ resolvedPath: string | null; localRoots: string[]; rewrittenFrom?: string }> {
  const pathInfo: { resolved: string; rewrittenFrom?: string } = params.isDataUrl
    ? { resolved: "" }
    : params.sandbox
      ? await resolveSandboxedBridgeMediaPath({
          sandbox: params.sandbox,
          mediaPath: params.input,
          inboundFallbackDir: "media/inbound",
        })
      : {
          resolved: classifyMediaReferenceSource(params.input).isFileUrl
            ? safeFileURLToPath(params.input)
            : params.input,
        };
  const resolvedPath = params.isDataUrl ? null : pathInfo.resolved;
  const rootOptions = params.rootOptions ?? {
    workspaceOnly: params.sandbox?.workspaceOnly === true,
  };
  return {
    resolvedPath,
    // Forward the resolved reference itself as a root-expansion source: when
    // rootExpansionAllowed is set, this lets a file the agent already wrote
    // outside its workspace/default roots (e.g. a /tmp page render) resolve
    // via its own parent directory instead of failing closed. Mirrors every
    // other appendLocalMediaParentRoots caller (outbound send path, gateway
    // reply/source finalization).
    localRoots: resolveMediaToolLocalRoots(
      params.workspaceDir,
      rootOptions,
      resolvedPath ? [resolvedPath] : undefined,
    ),
    ...(pathInfo.rewrittenFrom ? { rewrittenFrom: pathInfo.rewrittenFrom } : {}),
  };
}

type LoadedToolReferenceMedia = WebMediaResult | ReturnType<typeof decodeDataUrl>;

export type MediaToolSandbox = Pick<
  SandboxedBridgeMediaPathConfig,
  "root" | "bridge" | "stagedMediaPaths"
>;

export function resolveMediaToolSandboxConfig(
  sandbox: MediaToolSandbox | null | undefined,
  workspaceOnly: boolean | undefined,
): SandboxedBridgeMediaPathConfig | null {
  if (!sandbox) {
    return null;
  }
  const root = sandbox.root.trim();
  return root ? { ...sandbox, root, workspaceOnly: workspaceOnly === true } : null;
}

/** Loads generation references while retaining each tool's distinct transport and sandbox policy. */
export async function loadMediaToolReferences<T>(params: {
  inputs: string[];
  toolName: "image_generate" | "video_generate" | "music_generate";
  expectedKind: "image" | "video" | "audio";
  sandbox: SandboxedBridgeMediaPathConfig | null;
  workspaceDir?: string;
  maxBytes: number;
  ssrfPolicy?: SsrFPolicy;
  timeoutMs?: number;
  signal?: AbortSignal;
  mapMedia: (media: LoadedToolReferenceMedia) => T;
  mapRemote?: (url: string) => T;
}): Promise<Array<{ source: T; resolvedInput: string; rewrittenFrom?: string }>> {
  const loaded: Array<{ source: T; resolvedInput: string; rewrittenFrom?: string }> = [];
  for (const rawInput of params.inputs) {
    params.signal?.throwIfAborted();
    const input = normalizeMediaReferenceSource(rawInput.trim().replace(/^@\s*/, ""));
    if (!input) {
      throw new ToolInputError(`${params.expectedKind} required (empty string in array)`);
    }
    const reference = classifyMediaReferenceSource(input);
    if (reference.hasUnsupportedScheme) {
      throw new ToolInputError(
        `Unsupported ${params.expectedKind} reference: ${rawInput}. Use a file path, a file:// URL, a data: URL, or an http(s) URL.`,
      );
    }
    if (params.sandbox && reference.isHttpUrl) {
      const label = params.toolName === "image_generate" ? "" : `${params.expectedKind} `;
      throw new ToolInputError(`Sandboxed ${params.toolName} does not allow remote ${label}URLs.`);
    }
    const resolvedInput = !params.sandbox && input.startsWith("~") ? resolveUserPath(input) : input;
    if (reference.isHttpUrl && params.mapRemote) {
      loaded.push({ source: params.mapRemote(resolvedInput), resolvedInput });
      continue;
    }
    const { resolvedPath, localRoots, rewrittenFrom } = await resolveMediaToolReferenceAccess({
      input: resolvedInput,
      isDataUrl: reference.isDataUrl,
      workspaceDir: params.workspaceDir,
      sandbox: params.sandbox,
    });
    params.signal?.throwIfAborted();
    if (reference.isDataUrl && params.expectedKind !== "image") {
      throw new ToolInputError(
        `${params.expectedKind} data: URLs are not supported for ${params.toolName}.`,
      );
    }
    let media: LoadedToolReferenceMedia;
    if (reference.isDataUrl) {
      const { decodeDataUrl } = await import("./image-tool.helpers.js");
      params.signal?.throwIfAborted();
      media = decodeDataUrl(resolvedInput, { maxBytes: params.maxBytes });
    } else {
      const { loadWebMedia } = await import("../../media/web-media.js");
      params.signal?.throwIfAborted();
      const timeout =
        params.toolName === "music_generate" && !params.sandbox
          ? buildTimeoutAbortSignal({
              timeoutMs: params.timeoutMs ?? 30_000,
              operation: "music-generate.reference-fetch",
              ...(params.signal ? { signal: params.signal } : {}),
              ...(reference.isHttpUrl ? { url: resolvedPath ?? resolvedInput } : {}),
            })
          : undefined;
      try {
        media = await loadWebMedia(resolvedPath ?? resolvedInput, {
          maxBytes: params.maxBytes,
          ...(params.sandbox
            ? {
                sandboxValidated: true,
                readFile: createSandboxBridgeReadFile({ sandbox: params.sandbox }),
              }
            : { localRoots, ssrfPolicy: params.ssrfPolicy }),
          ...(params.toolName === "image_generate" && reference.isHttpUrl
            ? { readIdleTimeoutMs: REMOTE_MEDIA_READ_IDLE_TIMEOUT_MS }
            : {}),
          ...(timeout?.signal || params.signal
            ? { requestInit: { signal: timeout?.signal ?? params.signal } }
            : {}),
        });
      } finally {
        timeout?.cleanup();
      }
    }
    params.signal?.throwIfAborted();
    if (media.kind !== params.expectedKind) {
      const kind = params.toolName === "image_generate" ? media.kind : (media.kind ?? "unknown");
      throw new ToolInputError(`Unsupported media type: ${kind}`);
    }
    const loadedReference = { source: params.mapMedia(media), resolvedInput };
    loaded.push(rewrittenFrom ? { ...loadedReference, rewrittenFrom } : loadedReference);
  }
  return loaded;
}

/**
 * Resolves channel-scoped inbound attachment roots separately from host-local roots.
 */
export function resolveMediaToolInboundRoots(options?: {
  workspaceOnly?: boolean;
  cfg?: OpenClawConfig;
  channelId?: string | null;
  accountId?: string | null;
}): string[] {
  if (options?.workspaceOnly || !options?.cfg || !options.channelId) {
    return [];
  }
  return normalizeInboundPathRoots(
    resolveChannelInboundAttachmentRootsForChannel({
      cfg: options.cfg,
      channelId: options.channelId,
      accountId: options.accountId,
    }),
  );
}
