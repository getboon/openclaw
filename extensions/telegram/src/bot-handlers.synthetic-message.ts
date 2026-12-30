// Telegram plugin module implements synthetic message/context construction:
// building a text-only `Message`/`TelegramContext` pair from a native
// callback or buffered event so it can replay through the same inbound
// pipeline as a real text message, plus the ambient-transcript line
// formatting shared by those replay paths.
import type { Message } from "grammy/types";
import {
  buildSenderName,
  getTelegramTextParts,
  resolveTelegramMediaPlaceholder,
  withResolvedTelegramForumFlag,
} from "./bot/helpers.js";
import type { TelegramContext } from "./bot/types.js";

export function buildSyntheticTextMessage(params: {
  base: Message;
  text: string;
  date?: number;
  from?: Message["from"];
}): Message {
  return {
    ...params.base,
    ...(params.from ? { from: params.from } : {}),
    text: params.text,
    caption: undefined,
    caption_entities: undefined,
    entities: undefined,
    ...(params.date != null ? { date: params.date } : {}),
  };
}

// grammy's Context.getFile reads update state via `this`; keep the receiver bound.
export function buildSyntheticContext(
  ctx: Pick<TelegramContext, "me" | "getFile">,
  message: Message,
): TelegramContext {
  return { message, me: ctx.me, getFile: ctx.getFile.bind(ctx) };
}

export function formatTelegramAmbientTranscriptLine(msg: Message): string {
  const text = getTelegramTextParts(msg).text.trim();
  const body = text || resolveTelegramMediaPlaceholder(msg) || "[User sent media without caption]";
  const messageId = msg.message_id ? `#${msg.message_id}` : undefined;
  const sender = buildSenderName(msg);
  const prefix = [messageId, sender].filter(Boolean).join(" ");
  return prefix ? `${prefix}: ${body}` : body;
}

export function formatTelegramAmbientTranscriptBody(
  messages: readonly Message[],
): string | undefined {
  const lines = messages.map(formatTelegramAmbientTranscriptLine);
  return lines.length > 0 ? lines.join("\n") : undefined;
}

export function buildCallbackSyntheticTextContext(params: {
  ctx: Pick<TelegramContext, "me" | "getFile">;
  callbackMessage: Message;
  callback: { from?: Message["from"] };
  text: string;
  isForum: boolean;
}): { ctx: TelegramContext; message: Message } {
  const message = buildSyntheticTextMessage({
    base: withResolvedTelegramForumFlag(params.callbackMessage, params.isForum),
    from: params.callback.from,
    text: params.text,
  });
  return { ctx: buildSyntheticContext(params.ctx, message), message };
}
