// Telegram plugin module implements the durable send funnel's media-attachment
// concern: loading the remote/local media, choosing the right Bot API method
// (photo/animation/video/video note/voice/audio/document), sending the
// caption with the same HTML-parse-error fallback as text sends, and
// following up with a separate text message when the caption would exceed
// Telegram's caption limit.
import * as grammy from "grammy";
import { recordChannelActivity } from "openclaw/plugin-sdk/channel-activity-runtime";
import { createMessageReceiptFromOutboundResults } from "openclaw/plugin-sdk/channel-outbound";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import { formatErrorMessage } from "openclaw/plugin-sdk/ssrf-runtime";
import type { ResolvedTelegramAccount } from "./accounts.js";
import { splitTelegramCaption } from "./caption.js";
import { markTelegramDeliveryErrorVisible } from "./delivery-error.js";
import { telegramHtmlToPlainTextFallback } from "./format.js";
import { buildInlineKeyboard } from "./inline-keyboard.js";
import { recordOutboundMessageForPromptContext } from "./outbound-message-context.js";
import { buildTelegramThreadReplyParams } from "./reply-parameters.js";
import {
  logTelegramOutboundSendOk,
  resolveAcceptedReplyToMessageId,
  resolveTelegramMessageIdOrThrow,
  sendLogger,
  withTelegramHtmlParseFallback,
  type TelegramApi,
  type TelegramMessageLike,
  type TelegramSendOpts,
  type TelegramSendResult,
  type TelegramThreadScopedParams,
} from "./send-api-context.js";
import {
  buildOutboundMediaLoadOptions,
  getImageMetadata,
  isGifMedia,
  kindFromMime,
  loadWebMedia,
  type MediaKind,
  type OpenClawConfig,
  probeVideoDimensions,
} from "./send.runtime.js";
import { recordSentMessage } from "./sent-message-cache.js";
import { resolveTelegramVoiceSend } from "./voice.js";

const InputFileCtor = grammy.InputFile;
const MAX_TELEGRAM_PHOTO_DIMENSION_SUM = 10_000;
const MAX_TELEGRAM_PHOTO_ASPECT_RATIO = 20;

function inferFilename(kind: MediaKind) {
  switch (kind) {
    case "image":
      return "image.jpg";
    case "video":
      return "video.mp4";
    case "audio":
      return "audio.ogg";
    default:
      return "file.bin";
  }
}

async function shouldSendTelegramImageAsPhoto(buffer: Buffer): Promise<boolean> {
  try {
    const metadata = await getImageMetadata(buffer);
    const width = metadata?.width;
    const height = metadata?.height;

    if (typeof width !== "number" || typeof height !== "number") {
      sendLogger.warn("Photo dimensions are unavailable. Sending as document instead.");
      return false;
    }

    const shorterSide = Math.min(width, height);
    const longerSide = Math.max(width, height);
    const isValidPhoto =
      width + height <= MAX_TELEGRAM_PHOTO_DIMENSION_SUM &&
      shorterSide > 0 &&
      longerSide <= shorterSide * MAX_TELEGRAM_PHOTO_ASPECT_RATIO;

    if (!isValidPhoto) {
      sendLogger.warn(
        `Photo dimensions (${width}x${height}) are not valid for Telegram photos. Sending as document instead.`,
      );
      return false;
    }
    return true;
  } catch (err) {
    sendLogger.warn(
      `Failed to validate photo dimensions: ${formatErrorMessage(err)}. Sending as document instead.`,
    );
    return false;
  }
}

export type TelegramMediaDispatchParams = {
  text: string;
  mediaUrl: string;
  mediaMaxBytes: number;
  opts: TelegramSendOpts;
  cfg: OpenClawConfig;
  account: ResolvedTelegramAccount;
  api: TelegramApi;
  chatId: string;
  singleUseReplyTo: boolean;
  buildThreadParams: (includeReplyTo: boolean) => ReturnType<typeof buildTelegramThreadReplyParams>;
  replyMarkup: ReturnType<typeof buildInlineKeyboard>;
  renderHtmlText: (value: string) => string;
  textMode: "markdown" | "html";
  requestWithChatNotFound: <T>(fn: () => Promise<T>, label: string) => Promise<T>;
  reportDelivery: (messageId: string | number, deliveredChatId: string | number) => Promise<void>;
  sendChunkedText: (
    rawText: string,
    context: string,
    options?: { replyToAlreadyUsed?: boolean; priorVisibleDelivery?: boolean },
  ) => Promise<TelegramSendResult>;
};

/**
 * Dispatches a media attachment for the durable send funnel
 * (sendMessageTelegram). Only called when opts.mediaUrl is present; the
 * caller owns the plain-text send path for the no-media case.
 */
export async function dispatchTelegramMediaMessage(
  params: TelegramMediaDispatchParams,
): Promise<TelegramSendResult> {
  const {
    text,
    mediaUrl,
    mediaMaxBytes,
    opts,
    cfg,
    account,
    api,
    chatId,
    singleUseReplyTo,
    buildThreadParams,
    replyMarkup,
    renderHtmlText,
    textMode,
    requestWithChatNotFound,
    reportDelivery,
    sendChunkedText,
  } = params;

  const media = await loadWebMedia(
    mediaUrl,
    buildOutboundMediaLoadOptions({
      maxBytes: mediaMaxBytes,
      mediaAccess: opts.mediaAccess,
      mediaLocalRoots: opts.mediaLocalRoots,
      mediaReadFile: opts.mediaReadFile,
      optimizeImages: opts.forceDocument ? false : undefined,
    }),
  );
  const kind = kindFromMime(media.contentType ?? undefined);
  const isGif = isGifMedia({
    contentType: media.contentType,
    fileName: media.fileName,
  });

  let sendImageAsPhoto = true;
  const deliveryKind =
    opts.forceDocument === true && (kind === "image" || kind === "video") ? "document" : kind;
  if (deliveryKind === "image" && !isGif) {
    sendImageAsPhoto = await shouldSendTelegramImageAsPhoto(media.buffer);
  }
  const isVideoNote = deliveryKind === "video" && opts.asVideoNote === true;
  const fileName =
    media.fileName ?? (isGif ? "animation.gif" : inferFilename(kind ?? "document")) ?? "file";
  const file = new InputFileCtor(media.buffer, fileName);
  let caption: string | undefined;
  let followUpText: string | undefined;

  if (isVideoNote) {
    caption = undefined;
    followUpText = text.trim() ? text : undefined;
  } else {
    // Measure the rendered/visible text, not the raw markdown source, so
    // formatting syntax doesn't push a caption that actually fits into the
    // follow-up text message.
    const split = splitTelegramCaption(text, text.trim() ? renderHtmlText(text.trim()) : undefined);
    caption = split.caption;
    followUpText = split.followUpText;
  }
  const htmlCaption = caption ? renderHtmlText(caption) : undefined;
  const plainCaption =
    caption && textMode === "html" ? telegramHtmlToPlainTextFallback(caption) : caption;
  // If text exceeds Telegram's caption limit, send media without caption
  // then send text as a separate follow-up message.
  const needsSeparateText = Boolean(followUpText);
  // When splitting, put reply_markup only on the follow-up text (the "main" content),
  // not on the media message.
  const mediaThreadParams = buildThreadParams(true);
  const mediaUsedReplyTo = resolveAcceptedReplyToMessageId(mediaThreadParams) !== undefined;
  const baseMediaParams = {
    ...mediaThreadParams,
    ...(!needsSeparateText && replyMarkup ? { reply_markup: replyMarkup } : {}),
  };
  const videoDimensions =
    deliveryKind === "video" && !isVideoNote ? await probeVideoDimensions(media.buffer) : undefined;
  const mediaParams = {
    ...(htmlCaption ? { caption: htmlCaption, parse_mode: "HTML" as const } : {}),
    ...baseMediaParams,
    ...(opts.silent === true ? { disable_notification: true } : {}),
    ...(videoDimensions ? { width: videoDimensions.width, height: videoDimensions.height } : {}),
  };
  const plainMediaParams = {
    ...(plainCaption ? { caption: plainCaption } : {}),
    ...baseMediaParams,
    ...(opts.silent === true ? { disable_notification: true } : {}),
    ...(videoDimensions ? { width: videoDimensions.width, height: videoDimensions.height } : {}),
  };
  const sendMedia = async (
    label: string,
    sender: (
      effectiveParams: TelegramThreadScopedParams | undefined,
    ) => Promise<TelegramMessageLike>,
  ) => {
    if (!htmlCaption || !plainCaption) {
      return await requestWithChatNotFound(() => sender(mediaParams), label);
    }
    // Same contract as text sends: Telegram HTML parse failures retry once
    // with the already visible plain caption so final media replies survive.
    return await withTelegramHtmlParseFallback({
      label,
      verbose: opts.verbose,
      requestHtml: (retryLabel) => requestWithChatNotFound(() => sender(mediaParams), retryLabel),
      requestPlain: (retryLabel) =>
        requestWithChatNotFound(() => sender(plainMediaParams), retryLabel),
    });
  };

  const mediaSender = (() => {
    if (isGif && deliveryKind !== "document") {
      return {
        label: "animation",
        sender: (effectiveParams: TelegramThreadScopedParams | undefined) =>
          api.sendAnimation(
            chatId,
            file,
            effectiveParams as Parameters<typeof api.sendAnimation>[2],
          ) as Promise<TelegramMessageLike>,
      };
    }
    if (deliveryKind === "image" && !isGif && sendImageAsPhoto) {
      return {
        label: "photo",
        sender: (effectiveParams: TelegramThreadScopedParams | undefined) =>
          api.sendPhoto(
            chatId,
            file,
            effectiveParams as Parameters<typeof api.sendPhoto>[2],
          ) as Promise<TelegramMessageLike>,
      };
    }
    if (deliveryKind === "video") {
      if (isVideoNote) {
        return {
          label: "video_note",
          sender: (effectiveParams: TelegramThreadScopedParams | undefined) =>
            api.sendVideoNote(
              chatId,
              file,
              effectiveParams as Parameters<typeof api.sendVideoNote>[2],
            ) as Promise<TelegramMessageLike>,
        };
      }
      return {
        label: "video",
        sender: (effectiveParams: TelegramThreadScopedParams | undefined) =>
          api.sendVideo(
            chatId,
            file,
            effectiveParams as Parameters<typeof api.sendVideo>[2],
          ) as Promise<TelegramMessageLike>,
      };
    }
    if (kind === "audio") {
      const { useVoice } = resolveTelegramVoiceSend({
        wantsVoice: opts.asVoice === true, // default false (backward compatible)
        contentType: media.contentType,
        fileName,
        logFallback: logVerbose,
      });
      if (useVoice) {
        return {
          label: "voice",
          sender: (effectiveParams: TelegramThreadScopedParams | undefined) =>
            api.sendVoice(
              chatId,
              file,
              effectiveParams as Parameters<typeof api.sendVoice>[2],
            ) as Promise<TelegramMessageLike>,
        };
      }
      return {
        label: "audio",
        sender: (effectiveParams: TelegramThreadScopedParams | undefined) =>
          api.sendAudio(
            chatId,
            file,
            effectiveParams as Parameters<typeof api.sendAudio>[2],
          ) as Promise<TelegramMessageLike>,
      };
    }
    return {
      label: "document",
      sender: (effectiveParams: TelegramThreadScopedParams | undefined) =>
        api.sendDocument(
          chatId,
          file,
          (opts.forceDocument
            ? { ...effectiveParams, disable_content_type_detection: true }
            : effectiveParams) as Parameters<typeof api.sendDocument>[2],
        ) as Promise<TelegramMessageLike>,
    };
  })();

  const result = await sendMedia(mediaSender.label, mediaSender.sender);
  const mediaMessageId = resolveTelegramMessageIdOrThrow(result, "media send");
  const resolvedChatId = String(result?.chat?.id ?? chatId);
  recordSentMessage(chatId, mediaMessageId, cfg);
  await reportDelivery(mediaMessageId, resolvedChatId);
  await recordOutboundMessageForPromptContext({
    cfg,
    account,
    chatId,
    message: result,
    messageId: mediaMessageId,
    ...(caption ? { text: caption } : {}),
    promptContextTimestampMs: opts.promptContextTimestampMs,
    ...(mediaParams.message_thread_id !== undefined
      ? { messageThreadId: mediaParams.message_thread_id }
      : {}),
  });
  logTelegramOutboundSendOk({
    accountId: account.accountId,
    chatId: resolvedChatId,
    messageId: String(mediaMessageId),
    operation: `send${mediaSender.label
      .split("_")
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join("")}`,
    deliveryKind: mediaSender.label,
    messageThreadId: mediaParams.message_thread_id,
    replyToMessageId: opts.replyToMessageId,
    silent: opts.silent,
  });
  recordChannelActivity({
    channel: "telegram",
    accountId: account.accountId,
    direction: "outbound",
  });

  // If text was too long for a caption, send it as a separate follow-up message.
  // Use HTML conversion so markdown renders like captions.
  if (needsSeparateText && followUpText) {
    try {
      const textResult = await sendChunkedText(followUpText, "text follow-up send", {
        replyToAlreadyUsed: singleUseReplyTo && mediaUsedReplyTo,
        priorVisibleDelivery: true,
      });
      // The media message was already delivered above; merge it into the
      // receipt so callers don't lose it behind the follow-up text's result.
      const mediaReceipt = createMessageReceiptFromOutboundResults({
        results: [{ messageId: String(mediaMessageId), chatId: resolvedChatId }],
        kind: "media",
        ...(typeof mediaParams.message_thread_id === "number"
          ? { threadId: String(mediaParams.message_thread_id) }
          : {}),
      });
      const receipt = createMessageReceiptFromOutboundResults({
        results: [
          { messageId: String(mediaMessageId), chatId: resolvedChatId, receipt: mediaReceipt },
          {
            messageId: textResult.messageId,
            chatId: textResult.chatId,
            receipt: textResult.receipt,
          },
        ],
        kind: "text",
        ...(typeof opts.replyToMessageId === "number"
          ? { replyToId: String(opts.replyToMessageId) }
          : {}),
      });
      return {
        ...textResult,
        chatId: resolvedChatId,
        receipt,
      };
    } catch (error) {
      throw markTelegramDeliveryErrorVisible(error);
    }
  }

  return { messageId: String(mediaMessageId), chatId: resolvedChatId };
}
