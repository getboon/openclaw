// Msteams plugin module implements inbound media behavior.
import { formatInboundMediaUnavailableText } from "openclaw/plugin-sdk/channel-inbound";
import {
  buildMSTeamsGraphMessageUrls,
  buildMSTeamsMediaPayload,
  downloadMSTeamsAttachments,
  downloadMSTeamsBotFrameworkAttachments,
  downloadMSTeamsGraphMedia,
  extractMSTeamsHtmlAttachmentIds,
  isBotFrameworkPersonalChatId,
  resolveMSTeamsInboundAttachmentPresentation,
  type MSTeamsAccessTokenProvider,
  type MSTeamsAttachmentFailure,
  type MSTeamsAttachmentLike,
  type MSTeamsHtmlAttachmentSummary,
  type MSTeamsInboundMedia,
} from "../attachments.js";
import type { MSTeamsTurnContext } from "../sdk-types.js";

type MSTeamsLogger = {
  debug?: (message: string, meta?: Record<string, unknown>) => void;
  warn?: (message: string, meta?: Record<string, unknown>) => void;
  error?: (message: string, meta?: Record<string, unknown>) => void;
};

export function resolveMSTeamsInboundMediaBody(params: {
  body: string;
  mediaPlaceholder: string;
  materializedMediaPlaceholder: string;
  expectedMediaCount: number;
  mediaCount: number;
}): string {
  const unavailableCount = Math.max(0, params.expectedMediaCount - params.mediaCount);
  if (unavailableCount === 0) {
    // Everything resolved. If the body was nothing but the auto-generated
    // marker text (no real user-typed content), drop it — the `media` array
    // already conveys the attachment, so repeating a placeholder is noise.
    return params.body === params.mediaPlaceholder ? "" : params.body;
  }
  const body =
    params.mediaCount > 0 && params.body === params.mediaPlaceholder
      ? params.materializedMediaPlaceholder
      : params.body;
  // Nothing resolved and body is still just the raw inline placeholder: drop
  // it rather than showing a placeholder for media that doesn't exist
  // alongside the unavailable notice (formatInboundMediaUnavailableText no
  // longer does this dedup itself).
  const effectiveBody =
    params.mediaCount === 0 && body === params.mediaPlaceholder ? undefined : body;
  return formatInboundMediaUnavailableText({
    body: effectiveBody,
    notice: `[msteams ${unavailableCount > 1 ? `${unavailableCount} attachments` : "attachment"} unavailable]`,
  });
}

export async function resolveMSTeamsInboundMedia(params: {
  attachments: MSTeamsAttachmentLike[];
  htmlSummary?: MSTeamsHtmlAttachmentSummary;
  maxBytes: number;
  allowHosts?: string[];
  authAllowHosts?: string[];
  tokenProvider: MSTeamsAccessTokenProvider;
  conversationType: string;
  conversationId: string;
  conversationMessageId?: string;
  serviceUrl?: string;
  activity: Pick<MSTeamsTurnContext["activity"], "id" | "replyToId" | "channelData">;
  log: MSTeamsLogger;
  /** When true, embeds original filename in stored path for later extraction. */
  preserveFilenames?: boolean;
  /**
   * When true, always run the Graph re-fetch fallback even when the inbound
   * HTML body has no `<attachment id=...>` stub. Workaround for tenants
   * where Bot Framework strips file refs from inbound activities. For a
   * personal chat this only has effect once `graphConversationId` resolves
   * to a real Graph chat id (see below); a raw, unresolved Bot Framework id
   * still routes exclusively through the Bot Framework endpoint. This param
   * is the resolved runtime value; the message handler applies
   * `resolveMSTeamsGraphMediaFallback` before calling in. Upstream default:
   * `false`. Boon fork default: `true` (see `graph-fallback-default.ts`).
   */
  graphMediaFallback?: boolean;
  /**
   * Known AAD group id for the activity's team, and a lazy resolver for it,
   * forwarded from the message handler's own single-resolution-per-activity
   * call. `buildMSTeamsGraphMessageUrls` below reads `channelData.team.aadGroupId`
   * directly when the activity already carries it inline; when it does not
   * (common for channel activities Graph `getTeamDetails` must resolve),
   * these let the Graph-URL path reuse that same resolution instead of
   * falling back to the raw, Graph-incompatible Bot Framework team id.
   */
  teamAadGroupId?: string;
  resolveTeamAadGroupId?: () => Promise<string | undefined>;
  /**
   * Graph-compatible chat id for a personal/group-chat conversation, when the
   * caller already resolved one (e.g. a Bot Framework `a:...` DM id
   * translated to `19:{userId}_{appId}@unq.gbl.spaces`, or the real Graph
   * chat id looked up via the API). `conversationId` must stay the raw Bot
   * Framework id so `isBotFrameworkPersonalChatId` below still recognizes a
   * personal chat and routes it through the Bot Framework attachment
   * endpoint first; a value here that differs from `conversationId` also
   * lets a personal chat enter the Graph fallback branch below when the Bot
   * Framework attempt didn't materialize anything, instead of being excluded
   * outright. Falls back to `conversationId` when not supplied.
   */
  graphConversationId?: string;
}): Promise<{ media: MSTeamsInboundMedia[]; failures: MSTeamsAttachmentFailure[] }> {
  const {
    attachments,
    htmlSummary,
    maxBytes,
    tokenProvider,
    allowHosts,
    conversationType,
    conversationId,
    conversationMessageId,
    serviceUrl,
    activity,
    log,
    preserveFilenames,
    graphMediaFallback,
    graphConversationId,
    teamAadGroupId,
    resolveTeamAadGroupId,
  } = params;

  // Failures ACCUMULATE across every path (unlike `mediaList`): direct
  // download and a BF/Graph fallback cover disjoint attachments, so an
  // earlier failure must survive a later path recovering a different file.
  // The direct path and the Graph fallback CAN both fail the SAME attachment
  // (e.g. a dragged SharePoint reference); dedupe those by the internal
  // sourceUrl identity each path reports alongside the failure — never by
  // name/contentType, which two distinct files can share (code-review
  // finding). Multiplicity is preserved whenever no identity is available.
  // A later path can also RESOLVE an attachment the earlier path already
  // failed on (e.g. a transient 403 followed by a successful Graph retry);
  // `resolvedSourceUrls` + the final filter below drop that stale failure
  // instead of reporting a success and a failure for the same file.
  const trackedFailures: Array<{ failure: MSTeamsAttachmentFailure; sourceUrl?: string }> = [];
  const seenFailureUrls = new Set<string>();
  const resolvedSourceUrls = new Set<string>();
  const addFailure = (failure: MSTeamsAttachmentFailure, sourceUrl?: string) => {
    if (sourceUrl !== undefined) {
      if (seenFailureUrls.has(sourceUrl)) {
        return;
      }
      seenFailureUrls.add(sourceUrl);
    }
    trackedFailures.push({ failure, sourceUrl });
  };
  const markResolved = (sourceUrl: string) => resolvedSourceUrls.add(sourceUrl);
  let mediaList = await downloadMSTeamsAttachments({
    attachments,
    maxBytes,
    tokenProvider,
    allowHosts,
    authAllowHosts: params.authAllowHosts,
    preserveFilenames,
    logger: log,
    onFailure: addFailure,
    onSuccess: markResolved,
  });

  // A failed download path can push a path-less, `sourceId`-tagged failure
  // placeholder onto `mediaList` so the operator/agent sees the attachment
  // existed; that placeholder is diagnostic only, not resolved media, so
  // deciding whether a recovery path already succeeded must check for a
  // real path, not just array length.
  const hasResolvedMedia = () => mediaList.some((media) => Boolean(media.path));

  // Range of `trackedFailures` entries pushed for a Bot Framework attempt
  // that materialized nothing real. Those failures have no `sourceUrl` (the
  // Bot Framework endpoint carries no such identity), so the sourceUrl-based
  // dedup below can never evict them on its own; a Graph retry for the SAME
  // message that recovers real media makes them stale and must drop them
  // explicitly instead of reporting a success and a failure for one file.
  let bfFailureRange: { start: number; end: number } | undefined;

  if (!hasResolvedMedia()) {
    // Gate the Graph/Bot Framework media fallback on the presence of real
    // `<attachment id="...">` tags inside any `text/html` attachment. Teams
    // delivers @mention cards and other chrome as `text/html` attachments
    // too, so keying off contentType alone produces spurious 404 diagnostics
    // for every mention-only message and masks real file attachments (#58617).
    const attachmentIds = extractMSTeamsHtmlAttachmentIds(attachments);
    const hasHtmlFileAttachment = attachmentIds.length > 0;

    // Personal DMs with the bot use Bot Framework conversation IDs (`a:...`
    // or `8:orgid:...`) which Graph's `/chats/{id}` endpoint rejects with
    // "Invalid ThreadId". Fetch media via the Bot Framework v3 attachments
    // endpoint instead, which speaks the same identifier space.
    if (hasHtmlFileAttachment && isBotFrameworkPersonalChatId(conversationId)) {
      if (!serviceUrl) {
        log.debug?.("bot framework attachment skipped (missing serviceUrl)", {
          conversationType,
          conversationId,
        });
      } else {
        const bfMedia = await downloadMSTeamsBotFrameworkAttachments({
          serviceUrl,
          attachmentIds,
          tokenProvider,
          maxBytes,
          allowHosts,
          authAllowHosts: params.authAllowHosts,
          preserveFilenames,
        });
        if (bfMedia.media.length > 0) {
          mediaList = bfMedia.media;
        } else {
          log.debug?.("bot framework attachments fetch empty", {
            conversationType,
            attachmentCount: bfMedia.attachmentCount ?? attachmentIds.length,
          });
        }
        if (bfMedia.failures.length > 0) {
          const start = trackedFailures.length;
          for (const failure of bfMedia.failures) {
            trackedFailures.push({ failure, sourceUrl: undefined });
          }
          bfFailureRange = { start, end: trackedFailures.length };
        }
      }
    }

    // Bot Framework normally embeds an `<attachment id=...>` HTML stub on
    // channel-message activities that carry a file. Some tenants strip those
    // stubs from delivery despite RSC consent, leaving the bot blind to
    // attachments that DO exist server-side. The opt-in
    // `graphMediaFallback` flag forces the Graph re-fetch path even
    // without a stub, recovering the file refs through Graph's view of the
    // message.
    //
    // A personal chat only reaches here when the Bot Framework attempt above
    // materialized nothing real (`!hasResolvedMedia()`); it still needs a
    // genuinely resolved Graph chat id (`graphConversationId` distinct from
    // the raw id) to proceed, since the raw Bot Framework id is never
    // Graph-compatible.
    const hasResolvedGraphChatId =
      graphConversationId !== undefined && graphConversationId !== conversationId;
    if (
      (hasHtmlFileAttachment || graphMediaFallback === true) &&
      !hasResolvedMedia() &&
      (!isBotFrameworkPersonalChatId(conversationId) || hasResolvedGraphChatId)
    ) {
      // Reuse the caller's already-made team-identity resolution (shares its
      // single Graph round-trip via `team-identity.ts`'s cache) instead of
      // letting the URL builder fall back to a raw, Graph-incompatible team
      // id whenever the activity has no inline `channelData.team.aadGroupId`.
      // Identity is an optional enhancement here, not a precondition for
      // attachment recovery, so a failed/expired lookup degrades to
      // `undefined` rather than aborting the whole inbound turn.
      const resolvedTeamAadGroupId =
        teamAadGroupId ?? (await resolveTeamAadGroupId?.().catch(() => undefined));
      const messageUrls = buildMSTeamsGraphMessageUrls({
        conversationType,
        conversationId: graphConversationId ?? conversationId,
        messageId: activity.id ?? undefined,
        replyToId: activity.replyToId ?? undefined,
        conversationMessageId,
        channelData: activity.channelData,
        teamAadGroupId: resolvedTeamAadGroupId,
      });
      if (messageUrls.length === 0) {
        log.debug?.("graph message url unavailable", {
          conversationType,
          hasChannelData: Boolean(activity.channelData),
          messageId: activity.id ?? undefined,
          replyToId: activity.replyToId ?? undefined,
        });
      } else {
        const attempts: Array<{
          url: string;
          hostedStatus?: number;
          attachmentStatus?: number;
          hostedCount?: number;
          attachmentCount?: number;
          tokenError?: boolean;
        }> = [];
        // `messageUrls` are different ID guesses for the SAME message, so a
        // batch seen before (any earlier URL, not just the immediately
        // preceding one) is a retry, not distinct attachments — skip it.
        // This only ever holds hosted-content failures: anything reported
        // via `onFailure` below (reference/sub-attachment, which carries a
        // real sourceUrl identity) is excluded by object identity so it is
        // never double-added here on top of `addFailure`. Relies on graph.ts
        // pushing the exact same failure object to both its local list and
        // `onFailure` — it does today for every identity-bearing failure.
        const seenGraphBatchKeys = new Set<string>();
        const reportedViaOnFailure = new Set<MSTeamsAttachmentFailure>();
        for (const messageUrl of messageUrls) {
          const graphMedia = await downloadMSTeamsGraphMedia({
            messageUrl,
            tokenProvider,
            maxBytes,
            allowHosts,
            authAllowHosts: params.authAllowHosts,
            preserveFilenames,
            log,
            logger: log,
            onFailure: (failure, sourceUrl) => {
              reportedViaOnFailure.add(failure);
              addFailure(failure, sourceUrl);
            },
            onSuccess: markResolved,
          });
          attempts.push({
            url: messageUrl,
            hostedStatus: graphMedia.hostedStatus,
            attachmentStatus: graphMedia.attachmentStatus,
            hostedCount: graphMedia.hostedCount,
            attachmentCount: graphMedia.attachmentCount,
            tokenError: graphMedia.tokenError,
          });
          const batch = graphMedia.failures.filter((failure) => !reportedViaOnFailure.has(failure));
          if (batch.length > 0) {
            const batchKey = stableFailureBatchKey(batch);
            if (!seenGraphBatchKeys.has(batchKey)) {
              for (const failure of batch) {
                trackedFailures.push({ failure, sourceUrl: undefined });
              }
              seenGraphBatchKeys.add(batchKey);
            }
          }
          if (graphMedia.media.length > 0) {
            mediaList = graphMedia.media;
            if (bfFailureRange) {
              // Graph recovered real media for this message, so the earlier
              // Bot Framework placeholder failures for it are stale — drop
              // them instead of reporting a success and a failure for the
              // same attachment.
              trackedFailures.splice(
                bfFailureRange.start,
                bfFailureRange.end - bfFailureRange.start,
              );
            }
            break;
          }
          if (graphMedia.tokenError) {
            break;
          }
        }
        if (!hasResolvedMedia()) {
          log.debug?.("graph media fetch empty", {
            attempts,
            attachmentIdCount: attachmentIds.length,
          });
        }
      }
    }
  }

  if (hasResolvedMedia()) {
    log.debug?.("downloaded attachments", { count: mediaList.length });
  } else if (htmlSummary?.imgTags) {
    log.debug?.("inline images detected but none downloaded", {
      imgTags: htmlSummary.imgTags,
      srcHosts: htmlSummary.srcHosts,
      dataImages: htmlSummary.dataImages,
      cidImages: htmlSummary.cidImages,
    });
  }

  // Deduped above by sourceUrl identity (via `addFailure`) wherever the
  // direct path and Graph fallback can report the SAME attachment; every
  // other failure (no identity available) keeps full multiplicity. Drop any
  // failure whose sourceUrl a later path went on to resolve successfully —
  // otherwise a retried-and-recovered attachment reports as both a success
  // and a failure.
  const failures = trackedFailures
    .filter(({ sourceUrl }) => sourceUrl === undefined || !resolvedSourceUrls.has(sourceUrl))
    .map(({ failure }) => failure);
  return { media: mediaList, failures };
}

/**
 * Resolves inbound media and folds the result straight into the agent-facing
 * body text and reply payload, so callers never have to re-derive the
 * resolved-media filter (path-less placeholders carry diagnostic identity
 * only and never reach the agent as content) or the media placeholder shared
 * between the two outputs.
 */
export async function resolveMSTeamsInboundMediaForDispatch(
  params: Parameters<typeof resolveMSTeamsInboundMedia>[0] & {
    body: string;
    mediaPlaceholder: string;
    expectedMediaCount: number;
  },
): Promise<{
  agentBody: string;
  mediaPayload: ReturnType<typeof buildMSTeamsMediaPayload>;
}> {
  const { body, mediaPlaceholder, expectedMediaCount, ...mediaParams } = params;
  const { media: mediaList, failures: mediaFailures } =
    await resolveMSTeamsInboundMedia(mediaParams);
  const resolvedMedia = mediaList.filter((media): media is MSTeamsInboundMedia & { path: string } =>
    Boolean(media.path),
  );
  const mediaPayload = buildMSTeamsMediaPayload(
    resolvedMedia.map((media) => ({ path: media.path, contentType: media.contentType })),
    mediaFailures,
  );
  const materializedMediaPlaceholder = resolveMSTeamsInboundAttachmentPresentation(
    resolvedMedia.map((media) => ({ contentType: media.contentType, name: media.path })),
  ).placeholder;
  const agentBody = resolveMSTeamsInboundMediaBody({
    body,
    mediaPlaceholder,
    materializedMediaPlaceholder,
    expectedMediaCount,
    mediaCount: resolvedMedia.length,
  });
  return { agentBody, mediaPayload };
}

// Explicit field order (not JSON.stringify's insertion order, which a future
// push-site edit could silently change) so equal batches always compare
// equal, keeping the Graph messageUrl-retry dedup above reliable.
function stableFailureBatchKey(batch: MSTeamsAttachmentFailure[]): string {
  return batch.map((f) => `${f.name ?? ""}\u0000${f.contentType ?? ""}\u0000${f.reason}`).join("|");
}
