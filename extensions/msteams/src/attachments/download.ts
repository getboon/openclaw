// Msteams plugin module implements download behavior.
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { getMSTeamsRuntime } from "../runtime.js";
import { downloadAndStoreMSTeamsRemoteMedia } from "./remote-media.js";
import {
  extractInlineImageCandidates,
  inferPlaceholder,
  isDownloadableAttachment,
  isRecord,
  isUrlAllowed,
  type MSTeamsAttachmentDownloadLogger,
  type MSTeamsAttachmentFetchPolicy,
  type MSTeamsAttachmentResolveFn,
  normalizeContentType,
  resolveMediaSsrfPolicy,
  resolveAttachmentFetchPolicy,
  resolveMSTeamsMediaKind,
  resolveRequestUrl,
  safeFetchWithPolicy,
  tryBuildGraphSharesUrlForSharedLink,
} from "./shared.js";
import type {
  MSTeamsAccessTokenProvider,
  MSTeamsAttachmentFailure,
  MSTeamsAttachmentLike,
  MSTeamsInboundMedia,
} from "./types.js";

type DownloadCandidate = {
  url: string;
  fileHint?: string;
  contentTypeHint?: string;
  placeholder: string;
  /**
   * Forces the saved media's `kind` regardless of the server's reported
   * content type. Only set for candidates whose origin already proves the
   * kind (e.g. an HTML `<img src>` reference), since a server can answer an
   * opaque or wrong content type (`application/octet-stream`) for a file
   * that is genuinely an image.
   */
  mediaKind?: MSTeamsInboundMedia["kind"];
};

function resolveDownloadCandidate(att: MSTeamsAttachmentLike): DownloadCandidate | null {
  const contentType = normalizeContentType(att.contentType);
  const name = normalizeOptionalString(att.name) ?? "";

  if (contentType === "application/vnd.microsoft.teams.file.download.info") {
    if (!isRecord(att.content)) {
      return null;
    }
    const downloadUrl = normalizeOptionalString(att.content.downloadUrl) ?? "";
    if (!downloadUrl) {
      return null;
    }

    const fileType = normalizeOptionalString(att.content.fileType) ?? "";
    const uniqueId = normalizeOptionalString(att.content.uniqueId) ?? "";
    const fileName = normalizeOptionalString(att.content.fileName) ?? "";

    const fileHint = name || fileName || (uniqueId && fileType ? `${uniqueId}.${fileType}` : "");
    return {
      url: downloadUrl,
      fileHint: fileHint || undefined,
      contentTypeHint: undefined,
      placeholder: inferPlaceholder({
        contentType,
        fileName: fileHint,
        fileType,
      }),
    };
  }

  const contentUrl = normalizeOptionalString(att.contentUrl) ?? "";
  if (!contentUrl) {
    return null;
  }

  // OneDrive/SharePoint shared links (delivered in 1:1 DMs when the user
  // picks "Attach > OneDrive") cannot be fetched directly — the URL returns
  // an HTML landing page rather than the file bytes. Rewrite them to the
  // Graph shares endpoint so the auth fallback attaches a Graph-scoped token
  // and the response is the real file content.
  const sharesUrl = tryBuildGraphSharesUrlForSharedLink(contentUrl);
  const resolvedUrl = sharesUrl ?? contentUrl;
  // Graph shares returns raw bytes without a declared content type we can
  // trust for routing — let the downloader infer MIME from the buffer.
  const resolvedContentTypeHint = sharesUrl ? undefined : contentType;

  return {
    url: resolvedUrl,
    fileHint: name || undefined,
    contentTypeHint: resolvedContentTypeHint,
    placeholder: inferPlaceholder({ contentType, fileName: name }),
  };
}

function scopeCandidatesForUrl(url: string): string[] {
  try {
    const host = normalizeLowercaseStringOrEmpty(new URL(url).hostname);
    const looksLikeGraph =
      host.endsWith("graph.microsoft.com") ||
      host.endsWith("sharepoint.com") ||
      host.endsWith("1drv.ms") ||
      host.includes("sharepoint");
    return looksLikeGraph
      ? ["https://graph.microsoft.com", "https://api.botframework.com"]
      : ["https://api.botframework.com", "https://graph.microsoft.com"];
  } catch {
    return ["https://api.botframework.com", "https://graph.microsoft.com"];
  }
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

async function resolveInlineDataImageMime(inline: {
  data: Buffer;
  contentType?: string;
}): Promise<string | undefined> {
  const detectedMime = await getMSTeamsRuntime().media.detectMime({
    buffer: inline.data,
    headerMime: inline.contentType,
  });
  const mime = normalizeOptionalLowercaseString(detectedMime ?? inline.contentType);
  return mime?.startsWith("image/") ? mime : undefined;
}

async function fetchWithAuthFallback(params: {
  url: string;
  tokenProvider?: MSTeamsAccessTokenProvider;
  fetchFn?: typeof fetch;
  fetchFnSupportsDispatcher?: boolean;
  requestInit?: RequestInit;
  resolveFn?: MSTeamsAttachmentResolveFn;
  policy: MSTeamsAttachmentFetchPolicy;
}): Promise<Response> {
  const firstAttempt = await safeFetchWithPolicy({
    url: params.url,
    policy: params.policy,
    fetchFn: params.fetchFn,
    fetchFnSupportsDispatcher: params.fetchFnSupportsDispatcher,
    requestInit: params.requestInit,
    resolveFn: params.resolveFn,
  });
  if (firstAttempt.ok) {
    return firstAttempt;
  }
  if (!params.tokenProvider) {
    return firstAttempt;
  }
  if (firstAttempt.status !== 401 && firstAttempt.status !== 403) {
    return firstAttempt;
  }
  if (!isUrlAllowed(params.url, params.policy.authAllowHosts)) {
    return firstAttempt;
  }
  // `fallbackAttempt` is whichever attempt the caller will ultimately read
  // (or discard) once every scope has been tried; only ever cancel an
  // attempt we are REPLACING, never the one we are about to return, so the
  // final result's body always stays readable.
  let fallbackAttempt = firstAttempt;

  const scopes = scopeCandidatesForUrl(params.url);
  const fetchFn = params.fetchFn ?? fetch;
  for (const scope of scopes) {
    try {
      const token = await params.tokenProvider.getAccessToken(scope);
      const authHeaders = new Headers(params.requestInit?.headers);
      authHeaders.set("Authorization", `Bearer ${token}`);
      const authAttempt = await safeFetchWithPolicy({
        url: params.url,
        policy: params.policy,
        fetchFn,
        fetchFnSupportsDispatcher: params.fetchFnSupportsDispatcher,
        requestInit: {
          ...params.requestInit,
          headers: authHeaders,
        },
        resolveFn: params.resolveFn,
      });
      if (authAttempt.ok || isRedirectStatus(authAttempt.status)) {
        // Redirects in guarded fetch mode must propagate to the outer guard.
        await fallbackAttempt.body?.cancel().catch(() => undefined);
        return authAttempt;
      }
      await fallbackAttempt.body?.cancel().catch(() => undefined);
      fallbackAttempt = authAttempt;
      if (authAttempt.status !== 401 && authAttempt.status !== 403) {
        // Preserve scope fallback semantics for non-auth failures.
        continue;
      }
    } catch {
      // Try the next scope.
    }
  }

  return fallbackAttempt;
}

/**
 * Download all file attachments from a Teams message (images, documents, etc.).
 * Renamed from downloadMSTeamsImageAttachments to support all file types.
 */
export async function downloadMSTeamsAttachments(params: {
  attachments: MSTeamsAttachmentLike[] | undefined;
  maxBytes: number;
  tokenProvider?: MSTeamsAccessTokenProvider;
  allowHosts?: string[];
  authAllowHosts?: string[];
  fetchFn?: typeof fetch;
  fetchFnSupportsDispatcher?: boolean;
  resolveFn?: MSTeamsAttachmentResolveFn;
  /** When true, embeds original filename in stored path for later extraction. */
  preserveFilenames?: boolean;
  /**
   * Optional logger used to surface inline data decode failures and remote
   * media download errors. Errors that are not logged here are invisible at
   * INFO level and block diagnosis of issues like #63396.
   */
  logger?: MSTeamsAttachmentDownloadLogger;
  /**
   * Invoked once per attachment download attempted and failed (e.g. a
   * SharePoint/OneDrive Graph shares fetch 401/403), so callers can surface
   * MediaFailures without changing this function's array return shape.
   * `sourceUrl` (internal-only, never part of the public failure shape) lets
   * a caller dedupe the SAME attachment reported by more than one download
   * path without guessing identity from name/contentType alone.
   */
  onFailure?: (failure: MSTeamsAttachmentFailure, sourceUrl?: string) => void;
  /**
   * Invoked once per attachment download attempted and succeeded, carrying
   * the same `sourceUrl` identity as `onFailure` — lets a caller clear an
   * earlier failure for this exact attachment reported by a different
   * download path instead of leaving a stale failure next to a success.
   */
  onSuccess?: (sourceUrl: string) => void;
}): Promise<MSTeamsInboundMedia[]> {
  const list = Array.isArray(params.attachments) ? params.attachments : [];
  if (list.length === 0) {
    return [];
  }
  const policy = resolveAttachmentFetchPolicy({
    allowHosts: params.allowHosts,
    authAllowHosts: params.authAllowHosts,
  });
  const allowHosts = policy.allowHosts;
  const ssrfPolicy = resolveMediaSsrfPolicy(allowHosts);

  // Download ANY downloadable attachment (not just images)
  const downloadable = list.filter(isDownloadableAttachment);
  const candidates: DownloadCandidate[] = downloadable
    .map(resolveDownloadCandidate)
    .filter(Boolean) as DownloadCandidate[];

  const { candidates: inlineCandidates, failures: inlineExtractionFailures } =
    extractInlineImageCandidates(list, {
      maxInlineBytes: params.maxBytes,
      maxInlineTotalBytes: params.maxBytes,
    });
  for (const failure of inlineExtractionFailures) {
    params.onFailure?.(failure);
  }

  const seenUrls = new Set<string>();
  for (const inline of inlineCandidates) {
    if (inline.kind === "url") {
      // Dedup before the allowlist check so the SAME blocked URL repeated in
      // one message (e.g. a quoted/resent message) is reported once, not
      // once per occurrence (code-review finding).
      if (seenUrls.has(inline.url)) {
        continue;
      }
      seenUrls.add(inline.url);
      if (!isUrlAllowed(inline.url, allowHosts)) {
        // Never attempted (operator policy, not a real fetch), but the file
        // still never reaches the agent — report it rather than go silent.
        params.onFailure?.({
          name: inline.fileHint,
          contentType: inline.contentType,
          reason: "fetch_failed",
        });
        continue;
      }
      candidates.push({
        url: inline.url,
        fileHint: inline.fileHint,
        contentTypeHint: inline.contentType,
        placeholder: inline.placeholder,
        mediaKind: "image",
      });
    }
  }
  if (candidates.length === 0 && inlineCandidates.length === 0) {
    return [];
  }

  const out: MSTeamsInboundMedia[] = [];
  for (const inline of inlineCandidates) {
    if (inline.kind !== "data") {
      continue;
    }
    if (inline.data.byteLength > params.maxBytes) {
      // Defensive only: `extractInlineImageCandidates` enforces this same
      // limit before a candidate ever reaches this loop — not reachable
      // through the public entry point, so left without an onFailure call.
      continue;
    }
    try {
      const contentType = await resolveInlineDataImageMime(inline);
      if (!contentType) {
        continue;
      }
      // Data inline candidates (base64 data URLs) don't have original filenames
      const saved = await getMSTeamsRuntime().channel.media.saveMediaBuffer(
        inline.data,
        contentType,
        "inbound",
        params.maxBytes,
      );
      out.push({
        path: saved.path,
        contentType: saved.contentType,
        kind: resolveMSTeamsMediaKind({ contentType: saved.contentType ?? contentType }),
        placeholder: inferPlaceholder({ contentType: saved.contentType ?? contentType }),
      });
    } catch (err) {
      params.logger?.warn?.("msteams inline attachment decode failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      // Distinct from the non-image-sniff `continue` above (a correct,
      // deliberate skip) — this branch means a decode genuinely threw, so
      // it belongs in MediaFailures same as a remote fetch failure.
      params.onFailure?.({
        name: undefined,
        contentType: inline.contentType,
        reason: "fetch_failed",
      });
    }
  }
  for (const candidate of candidates) {
    if (!isUrlAllowed(candidate.url, allowHosts)) {
      // See the matching comment in the inline-candidate loop above.
      params.onFailure?.(
        {
          name: candidate.fileHint,
          contentType: candidate.contentTypeHint,
          reason: "fetch_failed",
        },
        candidate.url,
      );
      continue;
    }
    try {
      const media = await downloadAndStoreMSTeamsRemoteMedia({
        url: candidate.url,
        filePathHint: candidate.fileHint ?? candidate.url,
        maxBytes: params.maxBytes,
        contentTypeHint: candidate.contentTypeHint,
        placeholder: candidate.placeholder,
        kind: candidate.mediaKind,
        preserveFilenames: params.preserveFilenames,
        ssrfPolicy,
        // `fetchImpl` below owns Teams auth fallback and enforces the
        // attachment fetch policy through `safeFetchWithPolicy`.
        useDirectFetch: true,
        fetchImpl: (input, init) =>
          fetchWithAuthFallback({
            url: resolveRequestUrl(input),
            tokenProvider: params.tokenProvider,
            fetchFn: params.fetchFn,
            fetchFnSupportsDispatcher: params.fetchFnSupportsDispatcher,
            requestInit: init,
            resolveFn: params.resolveFn,
            policy,
          }),
      });
      out.push(media);
      params.onSuccess?.(candidate.url);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      params.logger?.warn?.(
        `msteams attachment download failed host=${safeHostForLog(candidate.url)} error=${msg}`,
      );
      params.onFailure?.(
        {
          name: candidate.fileHint,
          contentType: candidate.contentTypeHint,
          reason: "fetch_failed",
        },
        candidate.url,
      );
    }
  }
  return out;
}

function safeHostForLog(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "invalid-url";
  }
}
