// Telegram plugin module implements the durable send funnel's text-chunking
// concern: splitting an outbound message into plain/HTML chunks or rich
// message blocks, and dispatching each chunk with the funnel's native-quote
// and HTML-parse-error fallbacks. Rich delivery falls back to plain chunk
// delivery on rich-specific failures (see extensions/telegram/CLAUDE.md "Send
// funnel parity"), so this factory owns both concerns together rather than
// splitting them into separately-coupled modules.
import type { MarkdownTableMode } from "openclaw/plugin-sdk/config-contracts";
import { resolveTextChunkLimit } from "openclaw/plugin-sdk/reply-chunking";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import { formatErrorMessage } from "openclaw/plugin-sdk/ssrf-runtime";
import type { ResolvedTelegramAccount } from "./accounts.js";
import { markTelegramDeliveryErrorVisible } from "./delivery-error.js";
import { splitTelegramHtmlChunks, telegramHtmlToPlainTextFallback } from "./format.js";
import { buildInlineKeyboard } from "./inline-keyboard.js";
import { recordOutboundMessageForPromptContext } from "./outbound-message-context.js";
import { buildTelegramThreadReplyParams } from "./reply-parameters.js";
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
import {
  buildTelegramTextSendReceipt,
  logTelegramOutboundSendOk,
  resolveAcceptedReplyToMessageId,
  resolveTelegramMessageIdOrThrow,
  sendLogger,
  toAcceptedThreadScopedParams,
  withTelegramHtmlParseFallback,
  withTelegramNativeQuoteFallback,
  type TelegramApi,
  type TelegramMessageLike,
  type TelegramSendOpts,
  type TelegramSendResult,
  type TelegramThreadScopedParams,
} from "./send-api-context.js";
import { type OpenClawConfig } from "./send.runtime.js";
import { recordSentMessage } from "./sent-message-cache.js";
import {
  buildTelegramStandardFragmentAbort,
  buildTelegramStandardTextChunks,
  stripTelegramStandardFragmentMarker,
} from "./standard-text.js";

type TelegramTextChunk = {
  text: string;
  plainText: string;
  htmlText?: string;
};

type TelegramSendMessageParams = Parameters<TelegramApi["sendMessage"]>[2];

type TelegramChunkSendOptions = {
  replyToAlreadyUsed?: boolean;
  priorVisibleDelivery?: boolean;
};

export type TelegramTextChunkDispatcherDeps = {
  api: TelegramApi;
  cfg: OpenClawConfig;
  account: ResolvedTelegramAccount;
  chatId: string;
  opts: TelegramSendOpts;
  textMode: "markdown" | "html";
  tableMode: MarkdownTableMode;
  useRichMessages: boolean;
  renderHtmlText: (value: string) => string;
  linkPreviewOptions: { is_disabled: boolean } | undefined;
  singleUseReplyTo: boolean;
  buildThreadParams: (includeReplyTo: boolean) => ReturnType<typeof buildTelegramThreadReplyParams>;
  replyMarkup: ReturnType<typeof buildInlineKeyboard>;
  requestWithChatNotFound: <T>(fn: () => Promise<T>, label: string) => Promise<T>;
  reportDelivery: (messageId: string | number, deliveredChatId: string | number) => Promise<void>;
};

/**
 * Builds the chunked-text sender used by the durable send funnel
 * (sendMessageTelegram). Rich-message chunk delivery is wired to fall back to
 * the plain/HTML chunk sender on rich-specific failures, which is why both
 * live in one factory instead of two independently composable ones.
 */
export function createTelegramTextChunkDispatcher(deps: TelegramTextChunkDispatcherDeps) {
  const {
    api,
    cfg,
    account,
    chatId,
    opts,
    tableMode,
    useRichMessages,
    renderHtmlText,
    linkPreviewOptions,
    singleUseReplyTo,
    buildThreadParams,
    replyMarkup,
    requestWithChatNotFound,
    reportDelivery,
  } = deps;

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
    options: TelegramChunkSendOptions = {},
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
    // Always derive the plain fallback from rendered HTML, not raw source: a
    // markdown-mode fallback must not expose `[label](url)` syntax to users.
    const fallbackText = telegramHtmlToPlainTextFallback(htmlText);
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
    options: TelegramChunkSendOptions = {},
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

  const sendChunkedText = async (
    rawText: string,
    context: string,
    options: TelegramChunkSendOptions = {},
  ) =>
    useRichMessages
      ? await sendTelegramRichTextChunks(buildRichTextPlan(rawText), context, options)
      : await sendTelegramTextChunks(buildChunkedTextPlan(rawText, context), context, options);

  return { sendChunkedText };
}
