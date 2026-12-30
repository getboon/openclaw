import { recordChannelActivity } from "openclaw/plugin-sdk/channel-activity-runtime";
// Telegram plugin module implements the durable text/rich-message send funnel.
import type { MessageReceipt } from "openclaw/plugin-sdk/channel-outbound";
import type { MarkdownTableMode, ReplyToMode } from "openclaw/plugin-sdk/config-contracts";
import type { OutboundMediaAccess } from "openclaw/plugin-sdk/media-runtime";
import { resolveTextChunkLimit } from "openclaw/plugin-sdk/reply-chunking";
import { isSingleUseReplyToMode } from "openclaw/plugin-sdk/reply-reference";
import type { RetryConfig } from "openclaw/plugin-sdk/retry-runtime";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import { formatErrorMessage } from "openclaw/plugin-sdk/ssrf-runtime";
import type { TelegramInlineButtons } from "./button-types.js";
import { markTelegramDeliveryErrorVisible } from "./delivery-error.js";
import {
  renderTelegramHtmlText,
  splitTelegramHtmlChunks,
  telegramHtmlToPlainTextFallback,
} from "./format.js";
import { buildInlineKeyboard } from "./inline-keyboard.js";
import { recordOutboundMessageForPromptContext } from "./outbound-message-context.js";
import {
  buildTelegramThreadReplyParams,
  resolveTelegramSendThreadSpec,
} from "./reply-parameters.js";
import {
  getTelegramRichRawApi,
  removeTelegramRichNativeQuoteParam,
  splitTelegramRichMessageTextChunks,
  TELEGRAM_RICH_TEXT_LIMIT,
  toTelegramRichMessageContextParams,
  type TelegramRichMessageContextParams,
  type TelegramRichTextChunk,
} from "./rich-message.js";
import {
  splitTelegramPlainTextChunks,
  splitTelegramPlainTextFallback,
  warnTelegramRichBlocksDegradations,
  withTelegramPlainFallback,
} from "./rich-plain-fallback.js";
import { sendTelegramOutboundMediaMessage } from "./send-media-message.js";
import {
  buildTelegramTextSendReceipt,
  createRequestWithChatNotFound,
  createTelegramNonIdempotentRequestWithDiag,
  logTelegramOutboundSendOk,
  resolveAcceptedReplyToMessageId,
  resolveAndPersistChatId,
  resolveTelegramApiContext,
  resolveTelegramMessageIdOrThrow,
  sendLogger,
  toAcceptedThreadScopedParams,
  type TelegramApiOverride,
  type TelegramMessageLike,
  type TelegramThreadScopedParams,
  withTelegramHtmlParseFallback,
  withTelegramNativeQuoteFallback,
} from "./send-request-runtime.js";
import { type OpenClawConfig, resolveMarkdownTableMode } from "./send.runtime.js";
import { recordSentMessage } from "./sent-message-cache.js";
import {
  buildTelegramStandardFragmentAbort,
  buildTelegramStandardTextChunks,
  stripTelegramStandardFragmentMarker,
} from "./standard-text.js";
import { parseTelegramTarget } from "./targets.js";

type TelegramApiForSendMessage = ReturnType<typeof resolveTelegramApiContext>["api"];
type TelegramSendMessageParams = Parameters<TelegramApiForSendMessage["sendMessage"]>[2];

type TelegramSendOpts = {
  cfg: OpenClawConfig;
  token?: string;
  accountId?: string;
  verbose?: boolean;
  mediaUrl?: string;
  mediaAccess?: OutboundMediaAccess;
  mediaLocalRoots?: readonly string[];
  mediaReadFile?: (filePath: string) => Promise<Buffer>;
  gatewayClientScopes?: readonly string[];
  maxBytes?: number;
  api?: TelegramApiOverride;
  retry?: RetryConfig;
  textMode?: "markdown" | "html";
  tableMode?: MarkdownTableMode;
  /** Use the standard Bot API text method instead of rich messages. */
  standardMessage?: boolean;
  /** Send audio as voice message instead of audio file. Defaults to false. */
  asVoice?: boolean;
  /** Send video as video note instead of regular video. Defaults to false. */
  asVideoNote?: boolean;
  /** Send message silently (no notification). Defaults to false. */
  silent?: boolean;
  /** Override the prompt-context cache timestamp for transcript-aligned sends. */
  promptContextTimestampMs?: number;
  /** Message ID to reply to (for threading) */
  replyToMessageId?: number;
  /** Whether replyToMessageId came from ambient context or explicit payload/action input. */
  replyToIdSource?: "explicit" | "implicit";
  /** Controls whether replyToMessageId is applied to every internal text chunk. */
  replyToMode?: ReplyToMode;
  /** Quote text for Telegram reply_parameters. */
  quoteText?: string;
  /** Forum topic thread ID (for forum supergroups) */
  messageThreadId?: number;
  /** Inline keyboard buttons (reply markup). */
  buttons?: TelegramInlineButtons;
  /** Send image as document to avoid Telegram compression. Defaults to false. */
  forceDocument?: boolean;
  /** Persist each concrete platform send before any later chunk can fail. */
  onDeliveryResult?: (result: TelegramSendResult) => Promise<void> | void;
  /** Invoked immediately before each concrete platform API dispatch. */
  onPlatformSendDispatch?: () => Promise<void>;
  /** Throws if the caller is not authorized to dispatch a platform send. */
  assertPlatformSendAuthorized?: () => void;
};

type TelegramSendResult = {
  messageId: string;
  chatId: string;
  receipt?: MessageReceipt;
};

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
    targetDirectMessagesTopicId: target.directMessagesTopicId,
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

  type TelegramTextChunk = {
    text: string;
    plainText: string;
    htmlText?: string;
  };

  const sendTelegramTextChunk = async (
    chunk: TelegramTextChunk,
    params?: TelegramSendMessageParams,
  ) => {
    const baseParams = params ? { ...params } : {};
    if (linkPreviewOptions) {
      baseParams.link_preview_options = linkPreviewOptions;
    }
    const plainParams: TelegramSendMessageParams = {
      ...baseParams,
      ...(opts.silent === true ? { disable_notification: true } : {}),
    };
    const requestSendMessage = (
      label: string,
      messageText: string,
      requestParams: Record<string, unknown>,
    ) =>
      withTelegramNativeQuoteFallback({
        label,
        requestParams,
        request: (effectiveParams, retryLabel) =>
          requestWithChatNotFound(
            () =>
              Object.keys(effectiveParams).length > 0
                ? api.sendMessage(chatId, messageText, effectiveParams)
                : api.sendMessage(chatId, messageText),
            retryLabel,
          ),
      });
    const requestPlain = (label: string) =>
      requestSendMessage(label, chunk.plainText, plainParams ?? {});
    const result = !chunk.htmlText
      ? await requestPlain("message")
      : await withTelegramHtmlParseFallback({
          label: "message",
          verbose: opts.verbose,
          requestHtml: (label) =>
            requestSendMessage(label, chunk.htmlText ?? chunk.plainText, {
              parse_mode: "HTML" as const,
              ...plainParams,
            }),
          requestPlain,
        });
    return {
      result: result.result,
      acceptedParams: toAcceptedThreadScopedParams(result.acceptedParams),
    };
  };

  const shouldIncludeReplyForChunk = (
    index: number,
    chunkCount: number,
    replyToAlreadyUsed: boolean,
  ) =>
    // Telegram Desktop can render long formatted reply chunks as unsupported messages.
    // Multi-part `first` replies keep chat/topic routing but avoid hiding chunk text.
    !replyToAlreadyUsed && (!singleUseReplyTo || (chunkCount === 1 && index === 0));

  const buildTextParams = (
    index: number,
    chunkCount: number,
    isLastChunk: boolean,
    replyToAlreadyUsed: boolean,
  ) => {
    const params = buildThreadParams(
      shouldIncludeReplyForChunk(index, chunkCount, replyToAlreadyUsed),
    );
    return Object.keys(params).length > 0 || (isLastChunk && replyMarkup)
      ? {
          ...params,
          ...(isLastChunk && replyMarkup ? { reply_markup: replyMarkup } : {}),
        }
      : undefined;
  };

  const buildRichTextParams = (
    index: number,
    chunkCount: number,
    isLastChunk: boolean,
    replyToAlreadyUsed: boolean,
  ) => {
    const params = toTelegramRichMessageContextParams(
      buildThreadParams(shouldIncludeReplyForChunk(index, chunkCount, replyToAlreadyUsed)),
    );
    return Object.keys(params).length > 0 || (isLastChunk && replyMarkup)
      ? {
          ...params,
          ...(isLastChunk && replyMarkup ? { reply_markup: replyMarkup } : {}),
        }
      : undefined;
  };

  const sendTelegramTextChunks = async (
    chunks: TelegramTextChunk[],
    context: string,
    options: { replyToAlreadyUsed?: boolean; priorVisibleDelivery?: boolean } = {},
  ): Promise<TelegramSendResult> => {
    let lastMessageId = "";
    let lastChatId = chatId;
    let lastAcceptedParams: TelegramThreadScopedParams | undefined;
    let lastContextMessage: TelegramMessageLike | undefined;
    let lastContextMessageId: number | undefined;
    let acceptedReplyToMessageId: number | undefined;
    const messageIds: string[] = [];
    let sentChunkCount = 0;
    const isFramedStandardBatch = opts.standardMessage === true && chunks.length > 1;
    for (let index = 0; index < chunks.length; index += 1) {
      const chunk = chunks[index];
      if (!chunk) {
        continue;
      }
      try {
        const { result: res, acceptedParams } = await sendTelegramTextChunk(
          chunk,
          buildTextParams(
            index,
            chunks.length,
            index === chunks.length - 1,
            options.replyToAlreadyUsed === true,
          ),
        );
        sentChunkCount += 1;
        const messageId = resolveTelegramMessageIdOrThrow(res, context);
        recordSentMessage(chatId, messageId, cfg);
        await reportDelivery(messageId, res?.chat?.id ?? chatId);
        if (isFramedStandardBatch) {
          lastContextMessage = res;
          lastContextMessageId = messageId;
        } else {
          await recordOutboundMessageForPromptContext({
            cfg,
            account,
            chatId,
            message: res,
            messageId,
            text: chunk.plainText,
            promptContextTimestampMs: opts.promptContextTimestampMs,
            ...(acceptedParams?.message_thread_id !== undefined
              ? { messageThreadId: acceptedParams.message_thread_id }
              : {}),
          });
        }
        lastMessageId = String(messageId);
        lastChatId = String(res?.chat?.id ?? chatId);
        lastAcceptedParams = acceptedParams;
        acceptedReplyToMessageId ??= resolveAcceptedReplyToMessageId(acceptedParams);
        messageIds.push(lastMessageId);
      } catch (error) {
        if (sentChunkCount === 0) {
          throw error;
        }
        if (opts.standardMessage === true && chunks.length > 1) {
          // Framed prefixes are transport-only: the peer drops them unless the
          // end frame arrives. Retire the batch before an unframed fallback.
          const abortText = buildTelegramStandardFragmentAbort(chunks[0]?.text ?? "");
          if (abortText) {
            await sendTelegramTextChunk(
              { text: abortText, plainText: abortText },
              buildTextParams(0, chunks.length, false, options.replyToAlreadyUsed === true),
            ).catch(() => undefined);
          }
          if (!options.priorVisibleDelivery) {
            throw error;
          }
        }
        throw markTelegramDeliveryErrorVisible(error);
      }
    }
    if (isFramedStandardBatch && lastContextMessage && lastContextMessageId != null) {
      const logicalText = chunks
        .map((chunk) => stripTelegramStandardFragmentMarker(chunk.plainText ?? chunk.text))
        .join("");
      // Transport is complete once the end frame lands. Context persistence must
      // not turn that visible logical send into a retryable delivery failure.
      await recordOutboundMessageForPromptContext({
        cfg,
        account,
        chatId,
        message: { ...lastContextMessage, text: logicalText },
        messageId: lastContextMessageId,
        text: logicalText,
        promptContextTimestampMs: opts.promptContextTimestampMs,
        ...(lastAcceptedParams?.message_thread_id !== undefined
          ? { messageThreadId: lastAcceptedParams.message_thread_id }
          : {}),
      }).catch(() => undefined);
    }
    if (lastMessageId) {
      logTelegramOutboundSendOk({
        accountId: account.accountId,
        chatId: lastChatId,
        messageId: lastMessageId,
        operation: "sendMessage",
        deliveryKind: "text",
        messageThreadId: lastAcceptedParams?.message_thread_id,
        replyToMessageId: opts.replyToMessageId,
        silent: opts.silent,
        chunkCount: sentChunkCount,
      });
    }
    const receipt = buildTelegramTextSendReceipt({
      messageIds,
      chatId: lastChatId,
      messageThreadId: lastAcceptedParams?.message_thread_id,
      replyToMessageId: acceptedReplyToMessageId,
    });
    return {
      messageId: lastMessageId,
      chatId: lastChatId,
      ...(receipt ? { receipt } : {}),
    };
  };

  const buildChunkedTextPlan = (rawText: string, context: string): TelegramTextChunk[] => {
    if (opts.standardMessage === true) {
      return buildTelegramStandardTextChunks(rawText, { tableMode }).map((chunk) => {
        const textChunk: TelegramTextChunk = {
          text: chunk.plainText,
          plainText: chunk.plainText,
        };
        if (chunk.htmlText) {
          textChunk.htmlText = chunk.htmlText;
        }
        return textChunk;
      });
    }
    const htmlText = renderHtmlText(rawText);
    const fallbackText = textMode === "html" ? telegramHtmlToPlainTextFallback(htmlText) : rawText;
    let htmlChunks: string[];
    try {
      htmlChunks = splitTelegramHtmlChunks(htmlText, 4000);
    } catch (error) {
      logVerbose(
        `telegram ${context} failed HTML chunk planning, retrying as plain text: ${formatErrorMessage(
          error,
        )}`,
      );
      return splitTelegramPlainTextChunks(fallbackText, 4000).map((plainText) => ({
        text: plainText,
        plainText,
      }));
    }
    const fixedPlainTextChunks = splitTelegramPlainTextChunks(fallbackText, 4000);
    if (fixedPlainTextChunks.length > htmlChunks.length) {
      logVerbose(
        `telegram ${context} plain-text fallback needs more chunks than HTML; sending plain text`,
      );
      return fixedPlainTextChunks.map((plainText) => ({ text: plainText, plainText }));
    }
    const plainTextChunks = splitTelegramPlainTextFallback(fallbackText, htmlChunks.length, 4000);
    return htmlChunks.map((htmlTextLocal, index) => ({
      text: plainTextChunks[index] ?? htmlTextLocal,
      htmlText: htmlTextLocal,
      plainText: plainTextChunks[index] ?? htmlTextLocal,
    }));
  };

  const sendChunkedText = async (
    rawText: string,
    context: string,
    options: { replyToAlreadyUsed?: boolean; priorVisibleDelivery?: boolean } = {},
  ) =>
    useRichMessages
      ? await sendTelegramRichTextChunks(buildRichTextPlan(rawText), context, options)
      : await sendTelegramTextChunks(buildChunkedTextPlan(rawText, context), context, options);

  const buildRichTextPlan = (rawText: string): TelegramRichTextChunk[] => {
    const textLimit = Math.min(
      resolveTextChunkLimit(cfg, "telegram", account.accountId, {
        fallbackLimit: TELEGRAM_RICH_TEXT_LIMIT,
      }),
      TELEGRAM_RICH_TEXT_LIMIT,
    );
    return splitTelegramRichMessageTextChunks({
      text: rawText,
      textLimit,
      tableMode,
      skipEntityDetection: account.config.linkPreview === false,
    });
  };

  const sendTelegramRichTextChunks = async (
    chunks: TelegramRichTextChunk[],
    context: string,
    options: { replyToAlreadyUsed?: boolean; priorVisibleDelivery?: boolean } = {},
  ): Promise<TelegramSendResult> => {
    const richRawApi = getTelegramRichRawApi(api);
    let lastMessageId = "";
    let lastChatId = chatId;
    let lastAcceptedParams:
      | TelegramThreadScopedParams
      | TelegramRichMessageContextParams
      | undefined;
    let acceptedReplyToMessageId: number | undefined;
    const messageIds: string[] = [];
    let sentChunkCount = 0;
    for (let index = 0; index < chunks.length; index += 1) {
      const chunk = chunks[index];
      if (!chunk) {
        continue;
      }
      const acceptedParams = buildRichTextParams(
        index,
        chunks.length,
        index === chunks.length - 1,
        options.replyToAlreadyUsed === true,
      );
      if (!chunk.plainText?.trim()) {
        // plainText derives from the rendered blocks, so an empty rich render
        // has no sendable fallback.
        sendLogger.warn("telegram richMessage chunk rendered no content; skipping");
        continue;
      }
      await withTelegramPlainFallback<void>({
        kind: "rich",
        context: "richMessage",
        plainText: chunk.plainText,
        warn: (message) => sendLogger.warn(message),
        sendFormatted: async () => {
          warnTelegramRichBlocksDegradations({
            context: "richMessage",
            reasons: chunk.degradationReasons,
            warn: (message) => sendLogger.warn(message),
          });
          const richResult = await withTelegramNativeQuoteFallback<TelegramMessageLike>({
            label: "richMessage",
            requestParams: acceptedParams ?? {},
            removeNativeQuoteParam: removeTelegramRichNativeQuoteParam,
            request: (effectiveParams, retryLabel) =>
              requestWithChatNotFound(
                () =>
                  richRawApi.sendRichMessage({
                    chat_id: chatId,
                    rich_message: chunk.richMessage,
                    ...effectiveParams,
                    ...(opts.silent === true ? { disable_notification: true } : {}),
                  }),
                retryLabel,
              ),
          });
          const result = richResult.result;
          const recordedParams = toTelegramRichMessageContextParams(richResult.acceptedParams);
          const messageId = resolveTelegramMessageIdOrThrow(result, context);
          recordSentMessage(chatId, messageId, cfg);
          await reportDelivery(messageId, result?.chat?.id ?? chatId);
          await recordOutboundMessageForPromptContext({
            cfg,
            account,
            chatId,
            message: result,
            messageId,
            text: chunk.plainText,
            promptContextTimestampMs: opts.promptContextTimestampMs,
            ...(recordedParams?.message_thread_id !== undefined
              ? { messageThreadId: recordedParams.message_thread_id }
              : {}),
          });
          lastMessageId = String(messageId);
          lastChatId = String(result?.chat?.id ?? chatId);
          lastAcceptedParams = recordedParams;
          acceptedReplyToMessageId ??= resolveAcceptedReplyToMessageId(recordedParams);
          messageIds.push(lastMessageId);
          sentChunkCount += 1;
        },
        sendPlain: async (plan) => {
          const fallbackChunks = plan.chunks;
          const fallbackReplyChunkCount = Math.max(chunks.length, fallbackChunks.length);
          for (let fallbackIndex = 0; fallbackIndex < fallbackChunks.length; fallbackIndex += 1) {
            const fallbackText = fallbackChunks[fallbackIndex] ?? "";
            const fallbackReplyIndex = chunks.length === 1 ? fallbackIndex : index;
            const fallbackParams = buildTextParams(
              fallbackReplyIndex,
              fallbackReplyChunkCount,
              index === chunks.length - 1 && fallbackIndex === fallbackChunks.length - 1,
              options.replyToAlreadyUsed === true,
            );
            const plainResult = await sendTelegramTextChunk(
              { text: fallbackText, plainText: fallbackText },
              fallbackParams,
            );
            const fallbackMessageId = resolveTelegramMessageIdOrThrow(plainResult.result, context);
            recordSentMessage(chatId, fallbackMessageId, cfg);
            await reportDelivery(fallbackMessageId, plainResult.result?.chat?.id ?? chatId);
            await recordOutboundMessageForPromptContext({
              cfg,
              account,
              chatId,
              message: plainResult.result,
              messageId: fallbackMessageId,
              text: fallbackText,
              promptContextTimestampMs: opts.promptContextTimestampMs,
              ...(plainResult.acceptedParams?.message_thread_id !== undefined
                ? { messageThreadId: plainResult.acceptedParams.message_thread_id }
                : {}),
            });
            lastMessageId = String(fallbackMessageId);
            lastChatId = String(plainResult.result?.chat?.id ?? chatId);
            lastAcceptedParams = plainResult.acceptedParams;
            acceptedReplyToMessageId ??= resolveAcceptedReplyToMessageId(
              plainResult.acceptedParams,
            );
            messageIds.push(lastMessageId);
            sentChunkCount += 1;
          }
        },
      });
    }
    if (lastMessageId) {
      logTelegramOutboundSendOk({
        accountId: account.accountId,
        chatId: lastChatId,
        messageId: lastMessageId,
        operation: "sendRichMessage",
        deliveryKind: "text",
        messageThreadId: lastAcceptedParams?.message_thread_id,
        replyToMessageId: opts.replyToMessageId,
        silent: opts.silent,
        chunkCount: sentChunkCount,
      });
    }
    const receipt = buildTelegramTextSendReceipt({
      messageIds,
      chatId: lastChatId,
      messageThreadId: lastAcceptedParams?.message_thread_id,
      replyToMessageId: acceptedReplyToMessageId,
    });
    return {
      messageId: lastMessageId,
      chatId: lastChatId,
      ...(receipt ? { receipt } : {}),
    };
  };

  if (mediaUrl) {
    return sendTelegramOutboundMediaMessage({
      cfg,
      account,
      api,
      chatId,
      text,
      mediaUrl,
      mediaMaxBytes,
      mediaAccess: opts.mediaAccess,
      mediaLocalRoots: opts.mediaLocalRoots,
      mediaReadFile: opts.mediaReadFile,
      forceDocument: opts.forceDocument,
      asVoice: opts.asVoice,
      asVideoNote: opts.asVideoNote,
      silent: opts.silent,
      verbose: opts.verbose,
      textMode,
      replyMarkup,
      promptContextTimestampMs: opts.promptContextTimestampMs,
      buildThreadParams,
      renderHtmlText,
      requestWithChatNotFound,
      sendChunkedText,
      reportDelivery,
      singleUseReplyTo,
      replyToMessageId: opts.replyToMessageId,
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
