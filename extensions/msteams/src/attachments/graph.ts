// Msteams plugin module implements graph behavior.
import {
  readProviderJsonArrayFieldResponse,
  readProviderJsonResponse,
} from "openclaw/plugin-sdk/provider-http";
import { fetchWithSsrFGuard, type SsrFPolicy } from "openclaw/plugin-sdk/ssrf-runtime";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
  uniqueStrings,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { getMSTeamsRuntime } from "../runtime.js";
import { ensureUserAgentHeader } from "../user-agent.js";
import { downloadMSTeamsAttachments } from "./download.js";
import { downloadAndStoreMSTeamsRemoteMedia } from "./remote-media.js";
import {
  applyAuthorizationHeaderForUrl,
  encodeGraphShareId,
  GRAPH_ROOT,
  inferPlaceholder,
  readNestedString,
  isUrlAllowed,
  type MSTeamsAttachmentDownloadLogger,
  type MSTeamsAttachmentFetchPolicy,
  type MSTeamsAttachmentResolveFn,
  estimateBase64DecodedBytes,
  normalizeContentType,
  resolveMediaSsrfPolicy,
  resolveAttachmentFetchPolicy,
  resolveMSTeamsMediaKind,
  resolveRequestUrl,
  safeFetchWithPolicy,
} from "./shared.js";
import type {
  MSTeamsAccessTokenProvider,
  MSTeamsAttachmentFailure,
  MSTeamsAttachmentLike,
  MSTeamsGraphMediaLogger,
  MSTeamsGraphMediaResult,
  MSTeamsInboundMedia,
} from "./types.js";

type GraphHostedContent = {
  id?: string | null;
  contentType?: string | null;
  contentBytes?: string | null;
};

type GraphAttachment = {
  id?: string | null;
  contentType?: string | null;
  contentUrl?: string | null;
  name?: string | null;
  thumbnailUrl?: string | null;
  content?: unknown;
};

export function buildMSTeamsGraphMessageUrls(params: {
  conversationType?: string | null;
  conversationId?: string | null;
  messageId?: string | null;
  replyToId?: string | null;
  conversationMessageId?: string | null;
  channelData?: unknown;
  /**
   * Caller-resolved Graph AAD group id for the activity's team (e.g. via
   * `team-identity.ts`'s `getTeamDetails` round-trip), when the activity
   * itself has no inline `channelData.team.aadGroupId`. Takes priority over
   * every `channelData` key below so a fallback caller's already-resolved
   * identity is never discarded in favor of a raw, Graph-incompatible id.
   */
  teamAadGroupId?: string | null;
}): string[] {
  const conversationType = normalizeLowercaseStringOrEmpty(params.conversationType ?? "");
  const messageIdCandidates = new Set<string>();
  const pushCandidate = (value: string | null | undefined) => {
    const trimmed = normalizeOptionalString(value) ?? "";
    if (trimmed) {
      messageIdCandidates.add(trimmed);
    }
  };

  pushCandidate(params.messageId);
  pushCandidate(params.conversationMessageId);
  pushCandidate(readNestedString(params.channelData, ["messageId"]));
  pushCandidate(readNestedString(params.channelData, ["teamsMessageId"]));

  const replyToId = normalizeOptionalString(params.replyToId) ?? "";

  if (conversationType === "channel") {
    // Graph `/teams/{id}` requires the AAD group GUID, not the Teams thread-style
    // ID (`19:...thread.tacv2`) that Bot Framework puts on `channelData.team.id`.
    // Both forms ride along on the activity; prefer aadGroupId. Fall through to
    // the legacy keys so older payloads (or alternate channelData shapes) keep
    // working — Graph just rejects those with 400, but the fallback path stays
    // in place rather than masking the regression.
    const teamId =
      normalizeOptionalString(params.teamAadGroupId) ??
      readNestedString(params.channelData, ["team", "aadGroupId"]) ??
      readNestedString(params.channelData, ["teamAadGroupId"]) ??
      readNestedString(params.channelData, ["team", "id"]) ??
      readNestedString(params.channelData, ["teamId"]);
    const channelId =
      readNestedString(params.channelData, ["channel", "id"]) ??
      readNestedString(params.channelData, ["channelId"]) ??
      readNestedString(params.channelData, ["teamsChannelId"]);
    if (!teamId || !channelId) {
      return [];
    }
    const urls: string[] = [];
    if (replyToId) {
      for (const candidate of messageIdCandidates) {
        if (candidate === replyToId) {
          continue;
        }
        urls.push(
          `${GRAPH_ROOT}/teams/${encodeURIComponent(teamId)}/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(replyToId)}/replies/${encodeURIComponent(candidate)}`,
        );
      }
    }
    if (messageIdCandidates.size === 0 && replyToId) {
      messageIdCandidates.add(replyToId);
    }
    for (const candidate of messageIdCandidates) {
      urls.push(
        `${GRAPH_ROOT}/teams/${encodeURIComponent(teamId)}/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(candidate)}`,
      );
    }
    return uniqueStrings(urls);
  }

  const chatId = params.conversationId?.trim() || readNestedString(params.channelData, ["chatId"]);
  if (!chatId) {
    return [];
  }
  if (messageIdCandidates.size === 0 && replyToId) {
    messageIdCandidates.add(replyToId);
  }
  const urls = Array.from(messageIdCandidates).map(
    (candidate) =>
      `${GRAPH_ROOT}/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(candidate)}`,
  );
  return uniqueStrings(urls);
}

async function fetchGraphCollection(params: {
  url: string;
  accessToken: string;
  fetchFn?: typeof fetch;
  ssrfPolicy?: SsrFPolicy;
}): Promise<{ status: number; items: unknown[] }> {
  const fetchFn = params.fetchFn ?? fetch;
  const { response, release } = await fetchWithSsrFGuard({
    url: params.url,
    fetchImpl: fetchFn,
    init: {
      headers: ensureUserAgentHeader({ Authorization: `Bearer ${params.accessToken}` }),
    },
    policy: params.ssrfPolicy,
    auditContext: "msteams.graph.collection",
  });
  try {
    const status = response.status;
    if (!response.ok) {
      return { status, items: [] };
    }
    try {
      const items = await readProviderJsonArrayFieldResponse(
        response,
        "MS Teams Graph collection",
        "value",
      );
      return { status, items };
    } catch {
      return { status, items: [] };
    }
  } finally {
    await release();
  }
}

function normalizeGraphAttachment(att: GraphAttachment): MSTeamsAttachmentLike {
  let content: unknown = att.content;
  if (typeof content === "string") {
    try {
      content = JSON.parse(content);
    } catch {
      // Keep as raw string if it's not JSON.
    }
  }
  return {
    contentType: normalizeContentType(att.contentType) ?? undefined,
    contentUrl: att.contentUrl ?? undefined,
    name: att.name ?? undefined,
    thumbnailUrl: att.thumbnailUrl ?? undefined,
    content,
  };
}

/**
 * Download all hosted content from a Teams message (images, documents, etc.).
 * Renamed from downloadGraphHostedImages to support all file types.
 */
async function downloadGraphHostedContent(params: {
  accessToken: string;
  messageUrl: string;
  maxBytes: number;
  fetchFn?: typeof fetch;
  preserveFilenames?: boolean;
  ssrfPolicy?: SsrFPolicy;
  logger?: MSTeamsAttachmentDownloadLogger;
}): Promise<{
  media: MSTeamsInboundMedia[];
  failures: MSTeamsAttachmentFailure[];
  status: number;
  count: number;
}> {
  const hosted = (await fetchGraphCollection({
    url: `${params.messageUrl}/hostedContents`,
    accessToken: params.accessToken,
    fetchFn: params.fetchFn,
    ssrfPolicy: params.ssrfPolicy,
  })) as { status: number; items: GraphHostedContent[] };
  if (hosted.items.length === 0) {
    return { media: [], failures: [], status: hosted.status, count: 0 };
  }

  const out: MSTeamsInboundMedia[] = [];
  const failures: MSTeamsAttachmentFailure[] = [];
  for (const item of hosted.items) {
    const itemContentType = item.contentType ?? undefined;
    const contentBytes = typeof item.contentBytes === "string" ? item.contentBytes : "";
    let buffer: Buffer;
    if (contentBytes) {
      if (estimateBase64DecodedBytes(contentBytes) > params.maxBytes) {
        failures.push({ name: undefined, contentType: itemContentType, reason: "too_large" });
        continue;
      }
      try {
        buffer = Buffer.from(contentBytes, "base64");
      } catch (err) {
        params.logger?.warn?.("msteams graph hostedContent base64 decode failed", {
          error: err instanceof Error ? err.message : String(err),
        });
        failures.push({ name: undefined, contentType: itemContentType, reason: "fetch_failed" });
        continue;
      }
    } else if (item.id) {
      // contentBytes not inline — fetch from the individual $value endpoint.
      try {
        const valueUrl = `${params.messageUrl}/hostedContents/${encodeURIComponent(item.id)}/$value`;
        const { response: valRes, release } = await fetchWithSsrFGuard({
          url: valueUrl,
          fetchImpl: params.fetchFn ?? fetch,
          init: {
            headers: ensureUserAgentHeader({ Authorization: `Bearer ${params.accessToken}` }),
          },
          policy: params.ssrfPolicy,
          auditContext: "msteams.graph.hostedContent.value",
        });
        try {
          if (!valRes.ok) {
            failures.push({
              name: undefined,
              contentType: itemContentType,
              reason: "fetch_failed",
            });
            continue;
          }
          const saved = await getMSTeamsRuntime().channel.media.saveResponseMedia(valRes, {
            sourceUrl: valueUrl,
            maxBytes: params.maxBytes,
            fallbackContentType: itemContentType,
            subdir: "inbound",
          });
          out.push({
            path: saved.path,
            contentType: saved.contentType,
            kind: resolveMSTeamsMediaKind({ contentType: saved.contentType }),
            placeholder: inferPlaceholder({ contentType: saved.contentType }),
          });
        } finally {
          await release();
        }
      } catch (err) {
        params.logger?.warn?.("msteams graph hostedContent value fetch failed", {
          error: err instanceof Error ? err.message : String(err),
        });
        // Cause is opaque here (could be the network, or saveResponseMedia's
        // own maxBytes guard throwing) — `fetch_failed` is the honest bucket
        // since we can't distinguish without a typed error from the SDK.
        failures.push({ name: undefined, contentType: itemContentType, reason: "fetch_failed" });
        continue;
      }
      continue;
    } else {
      // Neither inline bytes nor an id to fetch from — nothing retrievable,
      // but still a real item the agent will never see.
      failures.push({ name: undefined, contentType: itemContentType, reason: "fetch_failed" });
      continue;
    }
    if (buffer.byteLength > params.maxBytes) {
      failures.push({ name: undefined, contentType: itemContentType, reason: "too_large" });
      continue;
    }
    const mime = await getMSTeamsRuntime().media.detectMime({
      buffer,
      headerMime: itemContentType,
    });
    // Download any file type, not just images
    try {
      const saved = await getMSTeamsRuntime().channel.media.saveMediaBuffer(
        buffer,
        mime ?? itemContentType,
        "inbound",
        params.maxBytes,
      );
      out.push({
        path: saved.path,
        contentType: saved.contentType,
        kind: resolveMSTeamsMediaKind({ contentType: saved.contentType }),
        placeholder: inferPlaceholder({ contentType: saved.contentType }),
      });
    } catch (err) {
      params.logger?.warn?.("msteams graph hostedContent save failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      failures.push({ name: undefined, contentType: itemContentType, reason: "fetch_failed" });
    }
  }

  return { media: out, failures, status: hosted.status, count: hosted.items.length };
}

export async function downloadMSTeamsGraphMedia(params: {
  messageUrl?: string | null;
  tokenProvider?: MSTeamsAccessTokenProvider;
  maxBytes: number;
  allowHosts?: string[];
  authAllowHosts?: string[];
  fetchFn?: typeof fetch;
  fetchFnSupportsDispatcher?: boolean;
  resolveFn?: MSTeamsAttachmentResolveFn;
  /** When true, embeds original filename in stored path for later extraction. */
  preserveFilenames?: boolean;
  /** Optional logger used to surface Graph/SharePoint fetch errors. */
  logger?: MSTeamsAttachmentDownloadLogger;
  /** Back-compat diagnostic logger used by older tests/callers. */
  log?: MSTeamsGraphMediaLogger;
  /**
   * Invoked once per download attempted and failed, alongside (not instead
   * of) the `failures` field of the returned result — lets a caller dedupe
   * the SAME attachment reported by more than one download path, keyed on
   * an internal URL identity rather than guessing from name/contentType.
   */
  onFailure?: (failure: MSTeamsAttachmentFailure, sourceUrl?: string) => void;
  /**
   * Invoked once per download attempted and succeeded, carrying the same
   * URL identity as `onFailure` — lets a caller clear an earlier failure
   * for this exact attachment reported by a different download path.
   */
  onSuccess?: (sourceUrl: string) => void;
}): Promise<MSTeamsGraphMediaResult> {
  if (!params.messageUrl || !params.tokenProvider) {
    return { media: [], failures: [] };
  }
  const policy: MSTeamsAttachmentFetchPolicy = resolveAttachmentFetchPolicy({
    allowHosts: params.allowHosts,
    authAllowHosts: params.authAllowHosts,
  });
  const ssrfPolicy = resolveMediaSsrfPolicy(policy.allowHosts);
  const messageUrl = params.messageUrl;
  const debugLog =
    params.log ?? (params.logger as MSTeamsGraphMediaLogger | undefined) ?? undefined;
  let accessToken: string;
  try {
    accessToken = await params.tokenProvider.getAccessToken("https://graph.microsoft.com");
  } catch (err) {
    debugLog?.debug?.("graph media token acquisition failed", {
      messageUrl,
      error: err instanceof Error ? err.message : String(err),
    });
    params.logger?.warn?.("msteams graph token acquisition failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    return { media: [], failures: [], messageUrl, tokenError: true };
  }

  const fetchFn = params.fetchFn ?? fetch;
  const sharePointMedia: MSTeamsInboundMedia[] = [];
  // Collects downloads attempted and failed (most commonly a Graph shares
  // 401/403 from missing Files.Read.All/Sites.Read.All) so the caller can
  // surface them as MediaFailures instead of silently vanishing.
  const failures: MSTeamsAttachmentFailure[] = [];
  // Every reference URL that reached a terminal outcome here (success,
  // failure, or allowlist-blocked) — excludes it below so the generic
  // retry path never double-attempts and double-reports it.
  const attemptedReferenceUrls = new Set<string>();
  // Counts every attachment entry attempted, including a duplicate URL the
  // Set above collapses — attachmentCount is a per-entry diagnostic, not a
  // per-unique-URL one.
  let referenceAttemptCount = 0;
  let messageAttachments: GraphAttachment[] = [];
  let messageStatus: number | undefined;
  try {
    const { response: msgRes, release } = await fetchWithSsrFGuard({
      url: messageUrl,
      fetchImpl: fetchFn,
      init: {
        headers: ensureUserAgentHeader({ Authorization: `Bearer ${accessToken}` }),
      },
      policy: ssrfPolicy,
      auditContext: "msteams.graph.message",
    });
    try {
      messageStatus = msgRes.status;
      if (msgRes.ok) {
        let msgData: {
          body?: { content?: string; contentType?: string };
          attachments?: GraphAttachment[];
        };
        try {
          msgData = await readProviderJsonResponse<typeof msgData>(
            msgRes,
            "MS Teams Graph message",
          );
        } catch (err) {
          debugLog?.debug?.("graph media message parse failed", {
            messageUrl,
            error: err instanceof Error ? err.message : String(err),
          });
          params.logger?.warn?.("msteams graph message parse failed", {
            error: err instanceof Error ? err.message : String(err),
            messageUrl,
          });
          msgData = {};
        }
        messageAttachments = Array.isArray(msgData.attachments) ? msgData.attachments : [];

        const spAttachments = messageAttachments.filter(
          (a) => a.contentType === "reference" && a.contentUrl && a.name,
        );
        for (const att of spAttachments) {
          const name = att.name ?? "file";
          const shareUrl = att.contentUrl ?? "";
          if (!shareUrl) {
            continue;
          }
          referenceAttemptCount++;
          // Two attachment entries can carry the identical contentUrl (e.g. a
          // quoted/forwarded message) — only attempt it once.
          if (attemptedReferenceUrls.has(shareUrl)) {
            continue;
          }
          attemptedReferenceUrls.add(shareUrl);
          const sharesUrl = `${GRAPH_ROOT}/shares/${encodeGraphShareId(shareUrl)}/driveItem/content`;

          try {
            if (!isUrlAllowed(sharesUrl, policy.allowHosts)) {
              debugLog?.debug?.("graph media sharepoint url not in allowHosts", {
                messageUrl,
                sharesUrl,
              });
              const failure: MSTeamsAttachmentFailure = {
                name,
                contentType: undefined,
                reason: "fetch_failed",
              };
              failures.push(failure);
              params.onFailure?.(failure, sharesUrl);
              continue;
            }

            const media = await downloadAndStoreMSTeamsRemoteMedia({
              url: sharesUrl,
              filePathHint: name,
              maxBytes: params.maxBytes,
              contentTypeHint: "application/octet-stream",
              preserveFilenames: params.preserveFilenames,
              ssrfPolicy,
              useDirectFetch: true,
              fetchImpl: async (input, init) => {
                const requestUrl = resolveRequestUrl(input);
                const headers = ensureUserAgentHeader(init?.headers);
                applyAuthorizationHeaderForUrl({
                  headers,
                  url: requestUrl,
                  authAllowHosts: policy.authAllowHosts,
                  bearerToken: accessToken,
                });
                return await safeFetchWithPolicy({
                  url: requestUrl,
                  policy,
                  fetchFn,
                  fetchFnSupportsDispatcher: params.fetchFnSupportsDispatcher,
                  requestInit: {
                    ...init,
                    headers,
                  },
                  resolveFn: params.resolveFn,
                });
              },
            });
            sharePointMedia.push(media);
            params.onSuccess?.(sharesUrl);
          } catch (err) {
            params.logger?.warn?.("msteams SharePoint reference download failed", {
              error: err instanceof Error ? err.message : String(err),
              name,
            });
            const failure: MSTeamsAttachmentFailure = {
              name,
              contentType: undefined,
              reason: "fetch_failed",
            };
            failures.push(failure);
            params.onFailure?.(failure, sharesUrl);
          }
        }
      } else {
        debugLog?.debug?.("graph media message fetch not ok", {
          messageUrl,
          status: messageStatus,
        });
      }
    } finally {
      await release();
    }
  } catch (err) {
    debugLog?.debug?.("graph media message fetch failed", {
      messageUrl,
      error: err instanceof Error ? err.message : String(err),
    });
    params.logger?.warn?.("msteams graph message fetch failed", {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  const hosted = await downloadGraphHostedContent({
    accessToken,
    messageUrl,
    maxBytes: params.maxBytes,
    fetchFn: params.fetchFn,
    preserveFilenames: params.preserveFilenames,
    ssrfPolicy,
    logger: params.logger,
  });
  failures.push(...hosted.failures);

  const normalizedAttachments = messageAttachments.map(normalizeGraphAttachment);
  // Vacuously keeps everything when `attemptedReferenceUrls` is empty, so no
  // separate unconditional-pass-through branch is needed.
  const filteredAttachments = normalizedAttachments.filter((att) => {
    const contentType = normalizeOptionalLowercaseString(att.contentType);
    if (contentType !== "reference") {
      return true;
    }
    const url = typeof att.contentUrl === "string" ? att.contentUrl : "";
    if (!url) {
      return true;
    }
    // Already got its one terminal outcome above (success or failure) —
    // exclude it here so it is never retried generically below and
    // double-reported.
    return !attemptedReferenceUrls.has(url);
  });
  let attachmentMedia: MSTeamsInboundMedia[] = [];
  try {
    attachmentMedia = await downloadMSTeamsAttachments({
      attachments: filteredAttachments,
      maxBytes: params.maxBytes,
      tokenProvider: params.tokenProvider,
      allowHosts: policy.allowHosts,
      authAllowHosts: policy.authAllowHosts,
      fetchFn: params.fetchFn,
      fetchFnSupportsDispatcher: params.fetchFnSupportsDispatcher,
      resolveFn: params.resolveFn,
      preserveFilenames: params.preserveFilenames,
      logger: params.logger,
      onFailure: (failure, sourceUrl) => {
        failures.push(failure);
        params.onFailure?.(failure, sourceUrl);
      },
      onSuccess: (sourceUrl) => params.onSuccess?.(sourceUrl),
    });
  } catch (err) {
    params.logger?.warn?.("msteams graph attachment download failed", {
      error: err instanceof Error ? err.message : String(err),
      messageUrl,
    });
  }

  return {
    media: [...sharePointMedia, ...hosted.media, ...attachmentMedia],
    failures,
    hostedCount: hosted.count,
    // referenceAttemptCount (every entry, not attemptedReferenceUrls.size)
    // so a duplicate-URL attachment entry still counts as attempted here.
    attachmentCount: filteredAttachments.length + referenceAttemptCount,
    hostedStatus: hosted.status,
    attachmentStatus: messageStatus,
    messageUrl,
  };
}
