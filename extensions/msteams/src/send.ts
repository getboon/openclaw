// Msteams plugin module implements send behavior.
import {
  createMessageReceiptFromOutboundResults,
  type MessageReceipt,
  type MessageReceiptPart,
  type MessageReceiptPartKind,
} from "openclaw/plugin-sdk/channel-outbound";
import { resolveMarkdownTableMode } from "openclaw/plugin-sdk/markdown-table-runtime";
import {
  loadOutboundMediaFromUrl,
  type MSTeamsReplyStyle,
  type OpenClawConfig,
  type OutboundMediaAccess,
} from "../runtime-api.js";
import {
  classifyMSTeamsSendError,
  formatMSTeamsErrorDetail,
  formatMSTeamsSendErrorHint,
} from "./errors.js";
import { prepareFileConsentActivityFs } from "./file-consent-helpers.js";
import {
  buildMSTeamsSharePointFileLinkText,
  buildMSTeamsUndeliverableFileNotice,
  MSTEAMS_MAX_MEDIA_BYTES,
  resolveMSTeamsOutboundFilePlan,
} from "./file-plan.js";
import { formatMSTeamsMarkdown } from "./format.js";
import { uploadAndShareSharePoint } from "./graph-upload.js";
import { extractFilename, extractMessageId, isLocalPath } from "./media-helpers.js";
import { buildConversationReference, sendMSTeamsMessages } from "./messenger.js";
import { setPendingUploadActivityIdFs } from "./pending-uploads-fs.js";
import { setPendingUploadActivityId } from "./pending-uploads.js";
import { buildMSTeamsPollCard } from "./polls.js";
import {
  deleteMSTeamsActivityWithReference,
  sendMSTeamsActivityWithReference,
  updateMSTeamsActivityWithReference,
} from "./sdk-proactive.js";
import { resolveMSTeamsSendContext, type MSTeamsProactiveContext } from "./send-context.js";

type SendMSTeamsMessageParams = {
  /** Full config (for credentials) */
  cfg: OpenClawConfig;
  /** Conversation ID or user ID to send to */
  to: string;
  /** Message text */
  text: string;
  /** Optional media URL */
  mediaUrl?: string;
  /** Optional filename override for uploaded media/files */
  filename?: string;
  mediaAccess?: OutboundMediaAccess;
  mediaLocalRoots?: readonly string[];
  mediaReadFile?: (filePath: string) => Promise<Buffer>;
  /**
   * Per-send replyStyle override. When set, overrides the resolved
   * channel/global replyStyle for this send only — lets a scheduled cron post a
   * fresh top-level channel message while interactive conversations stay threaded.
   */
  replyStyleOverride?: MSTeamsReplyStyle;
};

type SendMSTeamsMessageResult = {
  messageId: string;
  conversationId: string;
  receipt: MessageReceipt;
  /** If a FileConsentCard was sent instead of the file, this contains the upload ID */
  pendingUploadId?: string;
};

function createMSTeamsSendError(errorPrefix: string, error: unknown): Error {
  const classification = classifyMSTeamsSendError(error);
  const hint = formatMSTeamsSendErrorHint(classification);
  const status = classification.statusCode ? ` (HTTP ${classification.statusCode})` : "";
  return new Error(
    `${errorPrefix} failed${status}: ${formatMSTeamsErrorDetail(error)}${hint ? ` (${hint})` : ""}`,
    { cause: error },
  );
}

function createMSTeamsSendResult(params: {
  conversationId: string;
  messageId: string;
  platformMessageIds?: readonly string[];
  kind: MessageReceiptPartKind;
  /** Per-part kind override when distinct platform messages carry different content (e.g. text then media). */
  kinds?: readonly MessageReceiptPartKind[];
  pendingUploadId?: string;
}): SendMSTeamsMessageResult {
  const platformMessageIds = (
    params.platformMessageIds?.length ? [...params.platformMessageIds] : [params.messageId]
  )
    .map((messageId) => messageId.trim())
    .filter((messageId) => messageId && messageId !== "unknown");
  const receipt = createMessageReceiptFromOutboundResults({
    kind: params.kind,
    results: platformMessageIds.map((messageId) => ({
      channel: "msteams",
      messageId,
      conversationId: params.conversationId,
    })),
  });
  const kinds = params.kinds;
  return {
    messageId: params.messageId,
    conversationId: params.conversationId,
    receipt: kinds
      ? {
          ...receipt,
          parts: receipt.parts.map((part, index) => {
            const nextPart: MessageReceiptPart = {
              platformMessageId: part.platformMessageId,
              kind: kinds[index] ?? params.kind,
              index: part.index,
            };
            if (part.threadId) {
              nextPart.threadId = part.threadId;
            }
            if (part.replyToId) {
              nextPart.replyToId = part.replyToId;
            }
            if (part.raw) {
              nextPart.raw = part.raw;
            }
            return nextPart;
          }),
        }
      : receipt,
    ...(params.pendingUploadId ? { pendingUploadId: params.pendingUploadId } : {}),
  };
}

type SendMSTeamsPollParams = {
  /** Full config (for credentials) */
  cfg: OpenClawConfig;
  /** Conversation ID or user ID to send to */
  to: string;
  /** Poll question */
  question: string;
  /** Poll options */
  options: string[];
  /** Max selections (defaults to 1) */
  maxSelections?: number;
};

type SendMSTeamsPollResult = {
  pollId: string;
  messageId: string;
  conversationId: string;
};

type SendMSTeamsCardParams = {
  /** Full config (for credentials) */
  cfg: OpenClawConfig;
  /** Conversation ID or user ID to send to */
  to: string;
  /** Adaptive Card JSON object */
  card: Record<string, unknown>;
  /**
   * Per-send replyStyle override; see SendMSTeamsMessageParams.replyStyleOverride.
   * Carries the message tool's `topLevel` / cron `replyStyle` intent for
   * presentation-card sends.
   */
  replyStyleOverride?: MSTeamsReplyStyle;
};

type SendMSTeamsCardResult = {
  messageId: string;
  conversationId: string;
};

/**
 * Send a message to a Teams conversation or user.
 *
 * Uses the stored ConversationReference from previous interactions.
 * The bot must have received at least one message from the conversation
 * before proactive messaging works.
 *
 * File handling by conversation type — see resolveMSTeamsOutboundFilePlan in
 * file-plan.ts for the exact decision tree (consent card, inline base64,
 * SharePoint upload, or an explicit undeliverable notice).
 */
export async function sendMessageMSTeams(
  params: SendMSTeamsMessageParams,
): Promise<SendMSTeamsMessageResult> {
  const {
    cfg,
    to,
    text,
    mediaUrl,
    filename,
    mediaAccess,
    mediaLocalRoots,
    mediaReadFile,
    replyStyleOverride,
  } = params;
  const tableMode = resolveMarkdownTableMode({
    cfg,
    channel: "msteams",
  });
  const messageText = formatMSTeamsMarkdown(text ?? "", tableMode);
  const ctx = await resolveMSTeamsSendContext({ cfg, to, replyStyleOverride });
  const { conversationId, log, conversationType, tokenProvider, sharePointSiteId } = ctx;

  log.debug?.("sending proactive message", {
    conversationId,
    conversationType,
    textLength: messageText.length,
    hasMedia: Boolean(mediaUrl),
  });

  if (!mediaUrl) {
    return sendTextWithMedia(ctx, messageText, undefined);
  }

  const mediaMaxBytes = ctx.mediaMaxBytes ?? MSTEAMS_MAX_MEDIA_BYTES;
  const media = await loadOutboundMediaFromUrl(mediaUrl, {
    maxBytes: mediaMaxBytes,
    mediaAccess,
    mediaLocalRoots,
    mediaReadFile,
  });
  const fallbackFileName = await extractFilename(mediaUrl);
  const fileName = filename?.trim() || media.fileName || fallbackFileName;

  const plan = resolveMSTeamsOutboundFilePlan({
    conversationType,
    contentType: media.contentType,
    bufferSize: media.buffer.length,
    sharePointSiteId,
    hasTokenProvider: Boolean(tokenProvider),
  });

  log.debug?.("processing media", {
    fileName,
    contentType: media.contentType,
    size: media.buffer.length,
    conversationType,
    plan: plan.kind,
  });

  if (plan.kind === "consent") {
    // Proactive CLI sends run in a different process from the gateway's
    // monitor that receives the fileConsent/invoke callback. Use the FS-
    // backed helper so the invoke handler can find the pending upload when
    // the user clicks "Allow".
    const { activity, uploadId } = await prepareFileConsentActivityFs({
      media: { buffer: media.buffer, filename: fileName, contentType: media.contentType },
      conversationId,
      description: messageText || undefined,
    });

    log.debug?.("sending file consent card", { uploadId, fileName, size: media.buffer.length });

    const messageId = await sendProactiveActivity(ctx, activity, "msteams consent card send");

    // Store the activity ID so the accept handler can replace the consent
    // card in-place. Mirror it into the FS store too because the invoke
    // callback may be delivered to a different process than the CLI send.
    setPendingUploadActivityId(uploadId, messageId);
    await setPendingUploadActivityIdFs(uploadId, messageId);

    log.info("sent file consent card", { conversationId, messageId, uploadId });

    return createMSTeamsSendResult({
      messageId,
      conversationId,
      kind: "card",
      pendingUploadId: uploadId,
    });
  }

  if (plan.kind === "inline-image") {
    const base64 = media.buffer.toString("base64");
    const finalMediaUrl = `data:${media.contentType};base64,${base64}`;
    return sendTextWithMedia(ctx, messageText, finalMediaUrl);
  }

  if (plan.kind === "undeliverable") {
    // No SharePoint site is configured, so there is no working path to a
    // real file attachment in this group/channel (a bot has no personal
    // OneDrive — /me/drive requires a signed-in user, not an app-only token).
    // Tell the user plainly instead of throwing an opaque Graph error or
    // silently dropping the file.
    log.warn?.("file undeliverable in this conversation", {
      conversationType,
      fileName,
      reason: plan.reason,
    });
    const notice = buildMSTeamsUndeliverableFileNotice({
      fileName,
      reason: plan.reason,
      sourceUrl: isLocalPath(mediaUrl) ? undefined : mediaUrl,
      precedingText: messageText || undefined,
    });
    return sendTextWithMedia(ctx, notice, undefined);
  }

  // plan.kind === "sharepoint-upload"
  log.debug?.("uploading file for link send", { fileName, conversationType, target: "sharepoint" });

  let fileText: string;
  try {
    const uploaded = await uploadAndShareSharePoint({
      buffer: media.buffer,
      filename: fileName,
      contentType: media.contentType,
      tokenProvider,
      siteId: plan.siteId,
      // Use the Graph-native chat ID (19:xxx format) — the Bot Framework conversationId
      // for personal DMs uses a different format that Graph API rejects.
      chatId: ctx.graphChatId ?? conversationId,
      usePerUserSharing: conversationType === "groupChat",
    });

    log.debug?.("file upload complete", {
      itemId: uploaded.itemId,
      shareUrl: uploaded.shareUrl,
    });

    fileText = buildMSTeamsSharePointFileLinkText({
      name: uploaded.name,
      shareUrl: uploaded.shareUrl,
      precedingText: messageText || undefined,
    });
  } catch (err) {
    const classification = classifyMSTeamsSendError(err);
    const hint = formatMSTeamsSendErrorHint(classification);
    const status = classification.statusCode ? ` (HTTP ${classification.statusCode})` : "";
    throw new Error(
      `msteams file send failed${status}: ${formatMSTeamsErrorDetail(err)}${hint ? ` (${hint})` : ""}`,
      { cause: err },
    );
  }

  // Deliberately outside the try: sendTextWithMedia wraps its own send errors,
  // and the file-send catch above would double-wrap them. Threading lives in
  // sendMSTeamsMessages — a raw proactive send here would drop the
  // `;messageid=` suffix and post the file link at channel root (ENG-17134).
  return await sendTextWithMedia(ctx, fileText, undefined, "media");
}

/**
 * Send a text message with optional base64 media URL.
 *
 * `receiptKind` overrides the derived receipt kind so uploaded-file link sends
 * (text on the wire, a file to the user) keep reporting `"media"`.
 */
async function sendTextWithMedia(
  ctx: MSTeamsProactiveContext,
  text: string,
  mediaUrl: string | undefined,
  receiptKind?: MessageReceiptPartKind,
): Promise<SendMSTeamsMessageResult> {
  const {
    app,
    appId,
    conversationId,
    ref,
    log,
    tokenProvider,
    sharePointSiteId,
    mediaMaxBytes,
    replyStyle,
  } = ctx;
  const messages =
    text && mediaUrl ? [{ text }, { mediaUrl }] : [{ text: text || undefined, mediaUrl }];

  let platformMessageIds: string[];
  try {
    platformMessageIds = await sendMSTeamsMessages({
      replyStyle,
      app,
      appId,
      conversationRef: ref,
      messages,
      retry: {},
      onRetry: (event) => {
        log.debug?.("retrying send", { conversationId, ...event });
      },
      tokenProvider,
      sharePointSiteId,
      mediaMaxBytes,
      serviceUrlBoundary: ctx.sdkCloudOptions,
    });
  } catch (err) {
    throw createMSTeamsSendError("msteams send", err);
  }

  const messageId = platformMessageIds[0] ?? "unknown";
  log.info("sent proactive message", { conversationId, messageId });

  return createMSTeamsSendResult({
    conversationId,
    messageId,
    platformMessageIds,
    kind: receiptKind ?? (mediaUrl ? "media" : "text"),
    ...(text && mediaUrl ? { kinds: ["text", "media"] } : {}),
  });
}

/**
 * Send a pre-built activity (consent card, Adaptive Card, poll) proactively.
 * Threads via `ctx.threadActivityId` so card-shaped sends land in the same
 * thread as text sends instead of at channel root (ENG-17134).
 */
async function sendProactiveActivity(
  ctx: MSTeamsProactiveContext,
  activity: Record<string, unknown>,
  errorPrefix: string,
): Promise<string> {
  try {
    const baseRef = buildConversationReference(ctx.ref);
    const response = await sendMSTeamsActivityWithReference(ctx.app, baseRef, activity, {
      threadActivityId: ctx.threadActivityId,
      serviceUrlBoundary: ctx.sdkCloudOptions,
    });
    return extractMessageId(response) ?? "unknown";
  } catch (err) {
    throw createMSTeamsSendError(errorPrefix, err);
  }
}

/**
 * Send a poll (Adaptive Card) to a Teams conversation or user.
 */
export async function sendPollMSTeams(
  params: SendMSTeamsPollParams,
): Promise<SendMSTeamsPollResult> {
  const { cfg, to, question, options, maxSelections } = params;
  const ctx = await resolveMSTeamsSendContext({ cfg, to });
  const { conversationId, log } = ctx;

  const pollCard = buildMSTeamsPollCard({
    question,
    options,
    maxSelections,
  });

  log.debug?.("sending poll", {
    conversationId,
    pollId: pollCard.pollId,
    optionCount: pollCard.options.length,
  });

  const activity = {
    type: "message",
    attachments: [
      {
        contentType: "application/vnd.microsoft.card.adaptive",
        content: pollCard.card,
      },
    ],
  };

  // Send poll via proactive conversation (Adaptive Cards require direct activity send)
  const messageId = await sendProactiveActivity(ctx, activity, "msteams poll send");

  log.info("sent poll", { conversationId, pollId: pollCard.pollId, messageId });

  return {
    pollId: pollCard.pollId,
    messageId,
    conversationId,
  };
}

/**
 * Send an arbitrary Adaptive Card to a Teams conversation or user.
 */
export async function sendAdaptiveCardMSTeams(
  params: SendMSTeamsCardParams,
): Promise<SendMSTeamsCardResult> {
  const { cfg, to, card, replyStyleOverride } = params;
  const ctx = await resolveMSTeamsSendContext({ cfg, to, replyStyleOverride });
  const { conversationId, log } = ctx;

  log.debug?.("sending adaptive card", {
    conversationId,
    cardType: card.type,
    cardVersion: card.version,
  });

  const activity = {
    type: "message",
    attachments: [
      {
        contentType: "application/vnd.microsoft.card.adaptive",
        content: card,
      },
    ],
  };

  // Send card via proactive conversation
  const messageId = await sendProactiveActivity(ctx, activity, "msteams card send");

  log.info("sent adaptive card", { conversationId, messageId });

  return {
    messageId,
    conversationId,
  };
}

type MSTeamsMessageMutationParams = {
  /** Full config (for credentials) */
  cfg: OpenClawConfig;
  /** Conversation ID or user ID */
  to: string;
  /** Activity ID of the message to edit or delete */
  activityId: string;
};

type MSTeamsMessageMutationResult = {
  conversationId: string;
};

/**
 * Edit (update) a previously sent message in a Teams conversation.
 *
 * Uses the Bot Framework REST API for proactive edits outside of the
 * original turn context.
 */
export async function editMessageMSTeams(
  params: MSTeamsMessageMutationParams & { text: string },
): Promise<MSTeamsMessageMutationResult> {
  return updateMSTeamsMessageActivity({
    ...params,
    activity: {
      type: "message",
      id: params.activityId,
      text: params.text,
    },
  });
}

export async function editAdaptiveCardMSTeams(
  params: MSTeamsMessageMutationParams & { card: Record<string, unknown> },
): Promise<MSTeamsMessageMutationResult> {
  return updateMSTeamsMessageActivity({
    ...params,
    activity: {
      type: "message",
      id: params.activityId,
      attachments: [
        {
          contentType: "application/vnd.microsoft.card.adaptive",
          content: params.card,
        },
      ],
    },
  });
}

async function updateMSTeamsMessageActivity(
  params: MSTeamsMessageMutationParams & { activity: Record<string, unknown> },
): Promise<MSTeamsMessageMutationResult> {
  const { cfg, to, activityId, activity } = params;
  const { app, conversationId, ref, log, sdkCloudOptions } = await resolveMSTeamsSendContext({
    cfg,
    to,
  });

  log.debug?.("editing proactive message", { conversationId, activityId });

  try {
    const baseRef = buildConversationReference(ref);
    await updateMSTeamsActivityWithReference(app, baseRef, activityId, activity, {
      serviceUrlBoundary: sdkCloudOptions,
    });
  } catch (err) {
    throw createMSTeamsSendError("msteams edit", err);
  }

  log.info("edited proactive message", { conversationId, activityId });

  return { conversationId };
}

/**
 * Delete a previously sent message in a Teams conversation.
 *
 * Uses the Bot Framework REST API for proactive deletes outside of the
 * original turn context.
 */
export async function deleteMessageMSTeams(
  params: MSTeamsMessageMutationParams,
): Promise<MSTeamsMessageMutationResult> {
  const { cfg, to, activityId } = params;
  const { app, conversationId, ref, log, sdkCloudOptions } = await resolveMSTeamsSendContext({
    cfg,
    to,
  });

  log.debug?.("deleting proactive message", { conversationId, activityId });

  try {
    const baseRef = buildConversationReference(ref);
    await deleteMSTeamsActivityWithReference(app, baseRef, activityId, {
      serviceUrlBoundary: sdkCloudOptions,
    });
  } catch (err) {
    throw createMSTeamsSendError("msteams delete", err);
  }

  log.info("deleted proactive message", { conversationId, activityId });

  return { conversationId };
}
