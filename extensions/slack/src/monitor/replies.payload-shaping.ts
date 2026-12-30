import {
  getReplyPayloadTtsSupplement,
  resolveSendableOutboundReplyParts,
  type ReplyPayload,
} from "openclaw/plugin-sdk/reply-payload";
import { sanitizeAssistantVisibleText } from "openclaw/plugin-sdk/text-chunking";
import { hasSlackReplyStructuredContent, resolveSlackReplyBlocks } from "../reply-blocks.js";

export function readSlackReplyBlocks(payload: ReplyPayload) {
  return resolveSlackReplyBlocks(payload);
}

export function sanitizeSlackMonitorReplyPayload(payload: ReplyPayload): ReplyPayload | null {
  if (payload.isReasoning === true || typeof payload.text !== "string") {
    return payload.isReasoning === true ? null : payload;
  }
  const text = sanitizeAssistantVisibleText(payload.text);
  if (text === payload.text) {
    return payload;
  }
  return text ||
    resolveSendableOutboundReplyParts(payload).hasMedia ||
    hasSlackReplyStructuredContent(payload)
    ? { ...payload, text: text || undefined }
    : null;
}

export function resolveSlackMediaHookSpokenText(payload: ReplyPayload): string | undefined {
  const spokenText = getReplyPayloadTtsSupplement(payload)?.spokenText ?? payload.spokenText;
  return spokenText?.trim() || undefined;
}
