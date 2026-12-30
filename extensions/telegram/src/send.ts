// Telegram plugin module implements send behavior.
//
// This file is the barrel for the durable send funnel: it re-exports every
// public entry point so callers never need to know which sibling module a
// given function lives in. Split into siblings (by Telegram API family) to
// stay under the oxlint max-lines budget:
//   - send-request-runtime.ts: shared request/chat-id/error-classification infra
//   - send-media-message.ts: the media-attachment branch of sendMessageTelegram
//   - send-text-message.ts: the text/rich-message send funnel
//   - send-typing-reactions.ts: typing indicator + reactions
//   - send-message-lifecycle.ts: delete/pin/unpin
//   - send-forum-topics.ts: forum topic create/edit/rename
//   - send-message-editing.ts: message text/caption/reply-markup edits
export { buildInlineKeyboard } from "./inline-keyboard.js";
export { sendLocationTelegram } from "./send-location.js";

export type { TelegramApiOverride } from "./send-request-runtime.js";
export { resetTelegramClientOptionsCacheForTests } from "./send-request-runtime.js";

export { sendMessageTelegram, splitTelegramPlainTextChunksForTests } from "./send-text-message.js";

export { sendTypingTelegram, reactMessageTelegram } from "./send-typing-reactions.js";

export {
  deleteMessageTelegram,
  pinMessageTelegram,
  unpinMessageTelegram,
} from "./send-message-lifecycle.js";

export {
  editForumTopicTelegram,
  renameForumTopicTelegram,
  createForumTopicTelegram,
} from "./send-forum-topics.js";

export { editMessageReplyMarkupTelegram, editMessageTelegram } from "./send-message-editing.js";

// sendStickerTelegram and sendPollTelegram live in send-special.ts: it owns the
// platform-send authorization hooks (onPlatformSendDispatch/assertPlatformSendAuthorized)
// and poll-answer-routing registration that callers (action-runtime.ts,
// outbound-adapter.ts) depend on; duplicating the request flow here would drift.
export { sendStickerTelegram, sendPollTelegram } from "./send-special.js";
