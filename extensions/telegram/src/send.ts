// Telegram plugin module implements send behavior.
import { recordChannelActivity } from "openclaw/plugin-sdk/channel-activity-runtime";
import { isSingleUseReplyToMode } from "openclaw/plugin-sdk/reply-reference";
import { renderTelegramHtmlText } from "./format.js";
import { buildInlineKeyboard } from "./inline-keyboard.js";
import {
  buildTelegramThreadReplyParams,
  resolveTelegramSendThreadSpec,
} from "./reply-parameters.js";
import { splitTelegramPlainTextChunks } from "./rich-plain-fallback.js";
import {
  createRequestWithChatNotFound,
  createTelegramNonIdempotentRequestWithDiag,
  resolveAndPersistChatId,
  resolveTelegramApiContext,
  type TelegramSendOpts,
  type TelegramSendResult,
} from "./send-api-context.js";
import { dispatchTelegramMediaMessage } from "./send-media-dispatch.js";
import { createTelegramTextChunkDispatcher } from "./send-text-chunks.js";
import { resolveMarkdownTableMode } from "./send.runtime.js";
import { parseTelegramTarget } from "./targets.js";

export { buildInlineKeyboard } from "./inline-keyboard.js";
export { sendLocationTelegram } from "./send-location.js";
export {
  resetTelegramClientOptionsCacheForTests,
  type TelegramApiOverride,
} from "./send-api-context.js";
// sendStickerTelegram and sendPollTelegram live in send-special.ts: it owns the
// platform-send authorization hooks (onPlatformSendDispatch/assertPlatformSendAuthorized)
// and poll-answer-routing registration that callers (action-runtime.ts,
// outbound-adapter.ts) depend on; duplicating the request flow here would drift.
export { sendStickerTelegram, sendPollTelegram } from "./send-special.js";
export {
  deleteMessageTelegram,
  pinMessageTelegram,
  reactMessageTelegram,
  sendTypingTelegram,
  unpinMessageTelegram,
} from "./send-message-actions.js";
export { editMessageReplyMarkupTelegram, editMessageTelegram } from "./send-message-edits.js";
export {
  createForumTopicTelegram,
  editForumTopicTelegram,
  renameForumTopicTelegram,
} from "./send-forum-topics.js";

// Test-only handle: the plain-text splitter is internal, but its surrogate-safe
// chunk boundary needs direct behavior coverage.
export function splitTelegramPlainTextChunksForTests(text: string, limit: number): string[] {
  return splitTelegramPlainTextChunks(text, limit);
}

export async function sendMessageTelegram(
  to: string,
  text: string,
  opts: TelegramSendOpts,
): Promise<TelegramSendResult> {
  const { cfg, account, api } = resolveTelegramApiContext(opts);
  const target = parseTelegramTarget(to);
  const chatId = await resolveAndPersistChatId({
    cfg,
    api,
    lookupTarget: target.chatId,
    persistTarget: to,
    verbose: opts.verbose,
    gatewayClientScopes: opts.gatewayClientScopes,
  });
  const reportDelivery = async (messageId: string | number, deliveredChatId: string | number) => {
    await opts.onDeliveryResult?.({
      messageId: String(messageId),
      chatId: String(deliveredChatId),
    });
  };
  const mediaUrl = opts.mediaUrl?.trim();
  const mediaMaxBytes =
    opts.maxBytes ??
    (typeof account.config.mediaMaxMb === "number" ? account.config.mediaMaxMb : 100) * 1024 * 1024;
  const replyMarkup = buildInlineKeyboard(opts.buttons);

  const threadSpec = resolveTelegramSendThreadSpec({
    targetMessageThreadId: target.messageThreadId,
    messageThreadId: opts.messageThreadId,
    chatType: target.chatType,
  });
  const singleUseReplyTo =
    opts.replyToIdSource === "implicit" &&
    opts.replyToMode !== undefined &&
    isSingleUseReplyToMode(opts.replyToMode);
  const buildThreadParams = (includeReplyTo: boolean) =>
    buildTelegramThreadReplyParams({
      thread: threadSpec,
      ...(includeReplyTo
        ? {
            replyToMessageId: opts.replyToMessageId,
            replyQuoteText: opts.quoteText,
            useReplyIdAsQuoteSource: true,
          }
        : {}),
    });
  const requestWithDiag = createTelegramNonIdempotentRequestWithDiag({
    cfg,
    account,
    retry: opts.retry,
    verbose: opts.verbose,
  });
  const dispatchRequestWithChatNotFound = createRequestWithChatNotFound({
    requestWithDiag,
    chatId,
    input: to,
  });
  // Every concrete platform dispatch for this send funnels through here, so the
  // platform-send authorization gate and dispatch hook apply uniformly across
  // the plain-text, rich-block, and media branches below.
  const requestWithChatNotFound = async <T>(fn: () => Promise<T>, label: string) => {
    opts.assertPlatformSendAuthorized?.();
    await opts.onPlatformSendDispatch?.();
    return dispatchRequestWithChatNotFound(fn, label);
  };

  const textMode = opts.textMode ?? "markdown";
  // Rich wire path is blocks-only: caller-authored HTML stays on the legacy
  // parse_mode HTML funnel even for rich accounts (see rich-message.ts).
  const useRichMessages =
    account.config.richMessages === true && opts.standardMessage !== true && textMode !== "html";
  const tableMode =
    opts.tableMode ??
    resolveMarkdownTableMode({
      cfg,
      channel: "telegram",
      accountId: account.accountId,
      supportsBlockTables: useRichMessages,
    });
  const renderHtmlText = (value: string) => renderTelegramHtmlText(value, { textMode, tableMode });
  // Resolve link preview setting from config (default: enabled).
  const linkPreviewEnabled = account.config.linkPreview ?? true;
  const linkPreviewOptions = linkPreviewEnabled ? undefined : { is_disabled: true };

  const { sendChunkedText } = createTelegramTextChunkDispatcher({
    api,
    cfg,
    account,
    chatId,
    opts,
    textMode,
    tableMode,
    useRichMessages,
    renderHtmlText,
    linkPreviewOptions,
    singleUseReplyTo,
    buildThreadParams,
    replyMarkup,
    requestWithChatNotFound,
    reportDelivery,
  });

  if (mediaUrl) {
    return await dispatchTelegramMediaMessage({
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
    });
  }

  if (!text || !text.trim()) {
    throw new Error("Message must be non-empty for Telegram sends");
  }
  const textResult = await sendChunkedText(text, "text send");
  recordChannelActivity({
    channel: "telegram",
    accountId: account.accountId,
    direction: "outbound",
  });
  return textResult;
}
