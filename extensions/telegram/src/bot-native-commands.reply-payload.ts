// Telegram plugin module implements native command reply-payload shaping and progress cleanup.
import type { Bot } from "grammy";
import { resolveSendableOutboundReplyParts } from "openclaw/plugin-sdk/reply-payload";
import type { RuntimeEnv } from "openclaw/plugin-sdk/runtime-env";
import { withTelegramApiErrorLogging } from "./api-logging.js";
import type {
  TelegramNativeReplyChannelData,
  TelegramNativeReplyPayload,
} from "./bot-native-commands.types.js";

export function resolveTelegramNativeReplyChannelData(
  result: TelegramNativeReplyPayload,
): TelegramNativeReplyChannelData | undefined {
  // SAFETY: channelData.telegram is untyped at the ReplyPayload boundary; this is the single place that narrows it to the Telegram-native reply shape this module writes.
  return result.channelData?.telegram as TelegramNativeReplyChannelData | undefined;
}

export function normalizeTelegramNativeReplyPayload(
  result: TelegramNativeReplyPayload | null | undefined,
): TelegramNativeReplyPayload {
  return result && typeof result === "object" ? result : {};
}

export function isSuppressedTelegramNativeReplyPayload(
  result: TelegramNativeReplyPayload,
): boolean {
  return result.suppressReply === true;
}

export function hasRenderableTelegramNativeReplyPayload(
  result: TelegramNativeReplyPayload,
): boolean {
  return resolveSendableOutboundReplyParts(result).hasContent;
}

export function isEditableTelegramProgressResult(result: TelegramNativeReplyPayload): boolean {
  const telegramData = resolveTelegramNativeReplyChannelData(result);
  return Boolean(
    typeof result.text === "string" &&
    result.text.trim() &&
    !result.mediaUrl &&
    (!result.mediaUrls || result.mediaUrls.length === 0) &&
    !result.presentation &&
    !result.interactive &&
    !result.btw &&
    telegramData?.pin !== true,
  );
}

export async function cleanupTelegramProgressPlaceholder(params: {
  bot: Bot;
  chatId: number;
  progressMessageId?: number;
  runtime: RuntimeEnv;
}): Promise<void> {
  const progressMessageId = params.progressMessageId;
  if (progressMessageId == null) {
    return;
  }
  try {
    await withTelegramApiErrorLogging({
      operation: "deleteMessage",
      runtime: params.runtime,
      fn: () => params.bot.api.deleteMessage(params.chatId, progressMessageId),
    });
  } catch {
    // Best-effort cleanup before fallback or suppression exits.
  }
}
