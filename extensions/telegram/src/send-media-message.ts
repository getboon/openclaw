// Telegram plugin module implements the media-attachment branch of the durable send funnel.
import * as grammy from "grammy";
import { recordChannelActivity } from "openclaw/plugin-sdk/channel-activity-runtime";
import {
  createMessageReceiptFromOutboundResults,
  type MessageReceipt,
} from "openclaw/plugin-sdk/channel-outbound";
import type { OutboundMediaAccess } from "openclaw/plugin-sdk/media-runtime";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import { formatErrorMessage } from "openclaw/plugin-sdk/ssrf-runtime";
import type { ResolvedTelegramAccount } from "./accounts.js";
import { resolveTelegramPlainCaption, splitTelegramCaption } from "./caption.js";
import { markTelegramDeliveryErrorVisible } from "./delivery-error.js";
import { telegramHtmlToPlainTextFallback } from "./format.js";
import { recordOutboundMessageForPromptContext } from "./outbound-message-context.js";
import {
  logTelegramOutboundSendOk,
  type TelegramApi,
  type TelegramMessageLike,
  resolveTelegramMessageIdOrThrow,
  resolveAcceptedReplyToMessageId,
  type TelegramThreadScopedParams,
  sendLogger,
  withTelegramHtmlParseFallback,
} from "./send-request-runtime.js";
import {
  buildOutboundMediaLoadOptions,
  getImageMetadata,
  isGifMedia,
  kindFromMime,
  loadWebMedia,
  type MediaKind,
  probeVideoDimensions,
  type OpenClawConfig,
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

export type TelegramSendMediaResult = {
  messageId: string;
  chatId: string;
  receipt?: MessageReceipt;
};

/**
 * Dispatches the media branch of `sendMessageTelegram`: loads the media,
 * picks the right Bot API method (photo/animation/video/video_note/voice/
 * audio/document), sends it with an HTML-then-plain caption fallback, then
 * sends any caption overflow as a separate chunked follow-up text message.
 *
 * Takes the send funnel's closure state as explicit parameters instead of
 * capturing it, since this used to be an inline branch of `sendMessageTelegram`.
 */
export async function sendTelegramOutboundMediaMessage(params: {
  cfg: OpenClawConfig;
  account: ResolvedTelegramAccount;
  api: TelegramApi;
  chatId: string;
  text: string;
  mediaUrl: string;
  mediaMaxBytes: number;
  mediaAccess?: OutboundMediaAccess;
  mediaLocalRoots?: readonly string[];
  mediaReadFile?: (filePath: string) => Promise<Buffer>;
  forceDocument?: boolean;
  asVoice?: boolean;
  asVideoNote?: boolean;
  silent?: boolean;
  verbose?: boolean;
  textMode: "markdown" | "html";
  replyMarkup: unknown;
  promptContextTimestampMs?: number;
  buildThreadParams: (includeReplyTo: boolean) => TelegramThreadScopedParams;
  renderHtmlText: (value: string) => string;
  requestWithChatNotFound: <T>(fn: () => Promise<T>, label: string) => Promise<T>;
  sendChunkedText: (
    rawText: string,
    context: string,
    options: { replyToAlreadyUsed?: boolean; priorVisibleDelivery?: boolean },
  ) => Promise<TelegramSendMediaResult>;
  reportDelivery: (messageId: string | number, deliveredChatId: string | number) => Promise<void>;
  singleUseReplyTo: boolean;
  replyToMessageId?: number;
}): Promise<TelegramSendMediaResult> {
  const {
    cfg,
    account,
    api,
    chatId,
    text,
    mediaUrl,
    mediaMaxBytes,
    textMode,
    replyMarkup,
    buildThreadParams,
    renderHtmlText,
    requestWithChatNotFound,
    sendChunkedText,
    reportDelivery,
    singleUseReplyTo,
  } = params;

  const media = await loadWebMedia(
    mediaUrl,
    buildOutboundMediaLoadOptions({
      maxBytes: mediaMaxBytes,
      mediaAccess: params.mediaAccess,
      mediaLocalRoots: params.mediaLocalRoots,
      mediaReadFile: params.mediaReadFile,
      optimizeImages: params.forceDocument ? false : undefined,
    }),
  );
  const kind = kindFromMime(media.contentType ?? undefined);
  const isGif = isGifMedia({
    contentType: media.contentType,
    fileName: media.fileName,
  });

  let sendImageAsPhoto = true;
  const deliveryKind =
    params.forceDocument === true && (kind === "image" || kind === "video") ? "document" : kind;
  if (deliveryKind === "image" && !isGif) {
    sendImageAsPhoto = await shouldSendTelegramImageAsPhoto(media.buffer);
  }
  const isVideoNote = deliveryKind === "video" && params.asVideoNote === true;
  const fileName =
    media.fileName ?? (isGif ? "animation.gif" : inferFilename(kind ?? "document")) ?? "file";
  const file = new InputFileCtor(media.buffer, fileName);
  let caption: string | undefined;
  let followUpText: string | undefined;

  if (isVideoNote) {
    caption = undefined;
    followUpText = text.trim() ? text : undefined;
  } else {
    const split = splitTelegramCaption(text, renderHtmlText(text.trim()));
    caption = split.caption;
    followUpText = split.followUpText;
  }
  const htmlCaption = caption ? renderHtmlText(caption) : undefined;
  const plainCaption = resolveTelegramPlainCaption(
    caption && textMode === "html" ? telegramHtmlToPlainTextFallback(caption) : caption,
    htmlCaption,
  );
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
    ...(params.silent === true ? { disable_notification: true } : {}),
    ...(videoDimensions ? { width: videoDimensions.width, height: videoDimensions.height } : {}),
  };
  const plainMediaParams = {
    ...(plainCaption ? { caption: plainCaption } : {}),
    ...baseMediaParams,
    ...(params.silent === true ? { disable_notification: true } : {}),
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
      verbose: params.verbose,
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
            effectiveParams as Parameters<typeof api.sendAnimation>[2], // SAFETY: grammY typed per-method params match the shared thread-scoped params shape at runtime
          ) as Promise<TelegramMessageLike>, // SAFETY: grammY's per-method return type collapses to the shared message-like shape used by callers
      };
    }
    if (deliveryKind === "image" && !isGif && sendImageAsPhoto) {
      return {
        label: "photo",
        sender: (effectiveParams: TelegramThreadScopedParams | undefined) =>
          api.sendPhoto(
            chatId,
            file,
            effectiveParams as Parameters<typeof api.sendPhoto>[2], // SAFETY: grammY typed per-method params match the shared thread-scoped params shape at runtime
          ) as Promise<TelegramMessageLike>, // SAFETY: grammY's per-method return type collapses to the shared message-like shape used by callers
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
              effectiveParams as Parameters<typeof api.sendVideoNote>[2], // SAFETY: grammY typed per-method params match the shared thread-scoped params shape at runtime
            ) as Promise<TelegramMessageLike>, // SAFETY: grammY's per-method return type collapses to the shared message-like shape used by callers
        };
      }
      return {
        label: "video",
        sender: (effectiveParams: TelegramThreadScopedParams | undefined) =>
          api.sendVideo(
            chatId,
            file,
            effectiveParams as Parameters<typeof api.sendVideo>[2], // SAFETY: grammY typed per-method params match the shared thread-scoped params shape at runtime
          ) as Promise<TelegramMessageLike>, // SAFETY: grammY's per-method return type collapses to the shared message-like shape used by callers
      };
    }
    if (kind === "audio") {
      const { useVoice } = resolveTelegramVoiceSend({
        wantsVoice: params.asVoice === true, // default false (backward compatible)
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
              effectiveParams as Parameters<typeof api.sendVoice>[2], // SAFETY: grammY typed per-method params match the shared thread-scoped params shape at runtime
            ) as Promise<TelegramMessageLike>, // SAFETY: grammY's per-method return type collapses to the shared message-like shape used by callers
        };
      }
      return {
        label: "audio",
        sender: (effectiveParams: TelegramThreadScopedParams | undefined) =>
          api.sendAudio(
            chatId,
            file,
            effectiveParams as Parameters<typeof api.sendAudio>[2], // SAFETY: grammY typed per-method params match the shared thread-scoped params shape at runtime
          ) as Promise<TelegramMessageLike>, // SAFETY: grammY's per-method return type collapses to the shared message-like shape used by callers
      };
    }
    return {
      label: "document",
      sender: (effectiveParams: TelegramThreadScopedParams | undefined) =>
        api.sendDocument(
          chatId,
          file,
          (params.forceDocument
            ? { ...effectiveParams, disable_content_type_detection: true }
            : effectiveParams) as Parameters<typeof api.sendDocument>[2], // SAFETY: grammY typed per-method params match the shared thread-scoped params shape at runtime
        ) as Promise<TelegramMessageLike>, // SAFETY: grammY's per-method return type collapses to the shared message-like shape used by callers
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
    promptContextTimestampMs: params.promptContextTimestampMs,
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
    replyToMessageId: params.replyToMessageId,
    silent: params.silent,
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
      const receipt = createMessageReceiptFromOutboundResults({
        results: [
          {
            messageId: String(mediaMessageId),
            chatId: resolvedChatId,
            receipt: {
              platformMessageIds: [String(mediaMessageId)],
              parts: [{ platformMessageId: String(mediaMessageId), kind: "media", index: 0 }],
              sentAt: Date.now(),
            },
          },
          {
            messageId: textResult.messageId,
            chatId: textResult.chatId,
            receipt: textResult.receipt,
          },
        ],
        kind: "text",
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
