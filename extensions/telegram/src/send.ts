// Barrel for the durable send funnel: re-exports every public entry point from its sibling module.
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
