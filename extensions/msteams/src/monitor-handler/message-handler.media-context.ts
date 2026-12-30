// Msteams plugin module implements media context behavior.
import {
  buildMSTeamsMediaPayload,
  resolveMSTeamsInboundAttachmentPresentation,
  type MSTeamsAccessTokenProvider,
  type MSTeamsAttachmentLike,
  type MSTeamsHtmlAttachmentSummary,
  type MSTeamsInboundMedia,
} from "../attachments.js";
import type {
  MSTeamsConversationStore,
  StoredConversationReference,
} from "../conversation-store.js";
import { resolveGraphChatId } from "../graph-upload.js";
import { translateMSTeamsDmConversationIdForGraph } from "../inbound.js";
import type { MSTeamsMonitorLogger } from "../monitor-types.js";
import type { MSTeamsTurnContext } from "../sdk-types.js";
import { resolveMSTeamsInboundMedia, resolveMSTeamsInboundMediaBody } from "./inbound-media.js";

/**
 * Resolve the Graph-compatible conversation id for DM media fallback, fetch
 * inbound media (direct download / Bot Framework / Graph fallback), and build
 * the resulting media payload plus the agent-facing message body.
 */
export async function resolveMSTeamsInboundMediaContext(params: {
  isDirectMessage: boolean;
  conversationId: string;
  fromAadObjectId?: string;
  appId: string;
  conversationStore: MSTeamsConversationStore;
  conversationRef: StoredConversationReference;
  tokenProvider: MSTeamsAccessTokenProvider;
  log: MSTeamsMonitorLogger;
  attachments: MSTeamsAttachmentLike[];
  htmlSummary?: MSTeamsHtmlAttachmentSummary;
  mediaMaxBytes: number;
  mediaAllowHosts?: string[];
  mediaAuthAllowHosts?: string[];
  conversationType: string;
  conversationMessageId?: string;
  serviceUrl?: string;
  activity: Pick<MSTeamsTurnContext["activity"], "id" | "replyToId" | "channelData">;
  graphMediaFallbackResolved: boolean;
  activityTeamAadGroupId?: string;
  resolveTeamAadGroupId: () => Promise<string | undefined>;
  preserveFilenames?: boolean;
  rawBody: string;
  attachmentPlaceholder: string;
  expectedMediaCount: number;
}): Promise<{
  graphConversationId: string;
  mediaPayload: ReturnType<typeof buildMSTeamsMediaPayload>;
  agentBody: string;
}> {
  const {
    isDirectMessage,
    conversationId,
    fromAadObjectId,
    appId,
    conversationStore,
    conversationRef,
    tokenProvider,
    log,
    attachments,
    htmlSummary,
    mediaMaxBytes,
    mediaAllowHosts,
    mediaAuthAllowHosts,
    conversationType,
    conversationMessageId,
    serviceUrl,
    activity,
    graphMediaFallbackResolved,
    activityTeamAadGroupId,
    resolveTeamAadGroupId,
    preserveFilenames,
    rawBody,
    attachmentPlaceholder,
    expectedMediaCount,
  } = params;

  let graphConversationId = translateMSTeamsDmConversationIdForGraph({
    isDirectMessage,
    conversationId,
    aadObjectId: fromAadObjectId,
    appId,
  });

  // For personal DMs the Bot Framework conversation ID (`a:...`) and the
  // synthetic `19:{userId}_{appId}@unq.gbl.spaces` format produced by
  // translateMSTeamsDmConversationIdForGraph are not always accepted by the
  // Graph `/chats/{chatId}/messages` endpoint. Resolve the real Graph chat
  // ID via the API (with conversation store caching) so the Graph media
  // download fallback works when the direct Bot Framework download fails.
  if (isDirectMessage && conversationId.startsWith("a:")) {
    const cached = await conversationStore.get(conversationId);
    if (cached?.graphChatId) {
      graphConversationId = cached.graphChatId;
    } else {
      try {
        const resolved = await resolveGraphChatId({
          botFrameworkConversationId: conversationId,
          userAadObjectId: fromAadObjectId ?? undefined,
          tokenProvider,
        });
        if (resolved) {
          graphConversationId = resolved;
          conversationStore
            .upsert(conversationId, { ...conversationRef, graphChatId: resolved })
            .catch(() => {});
        }
      } catch {
        log.debug?.("failed to resolve Graph chat ID for inbound media", { conversationId });
      }
    }
  }

  const { media: mediaList, failures: mediaFailures } = await resolveMSTeamsInboundMedia({
    attachments,
    htmlSummary: htmlSummary ?? undefined,
    maxBytes: mediaMaxBytes,
    tokenProvider,
    allowHosts: mediaAllowHosts,
    authAllowHosts: mediaAuthAllowHosts,
    conversationType,
    conversationId,
    graphConversationId,
    conversationMessageId: conversationMessageId ?? undefined,
    serviceUrl,
    activity: {
      id: activity.id,
      replyToId: activity.replyToId,
      channelData: activity.channelData,
    },
    log,
    graphMediaFallback: graphMediaFallbackResolved,
    teamAadGroupId: activityTeamAadGroupId,
    resolveTeamAadGroupId,
    preserveFilenames,
  });

  // Path-less placeholders carry diagnostic identity only and never reach
  // the agent as content; counting them would mask a fully-failed
  // attachment's own unavailable notice.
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
    body: rawBody,
    mediaPlaceholder: attachmentPlaceholder,
    materializedMediaPlaceholder,
    expectedMediaCount,
    mediaCount: resolvedMedia.length,
  });

  return { graphConversationId, mediaPayload, agentBody };
}
