// Telegram plugin module implements OpenClaw-managed select/multiselect
// inline-keyboard state: parsing the callback-data protocol
// (OC_SELECT|.../OC_MULTI|...) and deriving the next keyboard render from the
// current one. Preserve callback-data delimiters exactly (extensions/telegram/CLAUDE.md
// "Interactive Surfaces"): a wrong split here desyncs the keyboard from the
// model's selected-value state.
import type { Message } from "grammy/types";

const MULTI_SELECT_PREFIX = "OC_MULTI|";
const MULTI_SELECT_TOGGLE_PREFIX = `${MULTI_SELECT_PREFIX}toggle|`;
const SELECT_PREFIX = "OC_SELECT|";
const SELECTED_PREFIX = "✅ ";

type TelegramManagedSelectCallback =
  | { type: "multi-toggle"; value: string }
  | { type: "multi-clear" }
  | { type: "multi-submit" }
  | { type: "select"; value: string };

type TelegramCallbackButton = {
  text: string;
  callback_data: string;
  style?: "danger" | "success" | "primary";
};

export function parseTelegramManagedSelectCallback(
  data: string,
): TelegramManagedSelectCallback | undefined {
  if (data.startsWith(MULTI_SELECT_TOGGLE_PREFIX)) {
    return { type: "multi-toggle", value: data.slice(MULTI_SELECT_TOGGLE_PREFIX.length) };
  }
  if (data === `${MULTI_SELECT_PREFIX}clear`) {
    return { type: "multi-clear" };
  }
  if (data === `${MULTI_SELECT_PREFIX}submit`) {
    return { type: "multi-submit" };
  }
  if (data.startsWith(SELECT_PREFIX)) {
    return { type: "select", value: data.slice(SELECT_PREFIX.length) };
  }
  return undefined;
}

export function cloneInlineKeyboardButtons(message: Message): TelegramCallbackButton[][] {
  // SAFETY: grammY's Message type omits reply_markup on inbound updates; read defensively below.
  const rows = (message as { reply_markup?: { inline_keyboard?: unknown } }).reply_markup
    ?.inline_keyboard;
  if (!Array.isArray(rows)) {
    return [];
  }
  return rows
    .map((row) =>
      Array.isArray(row)
        ? row
            .map((button): TelegramCallbackButton | null => {
              // SAFETY: row came from the untyped reply_markup cast; checked via typeof below.
              const candidate = button as {
                text?: unknown;
                callback_data?: unknown;
                style?: unknown;
              };
              if (
                typeof candidate.text !== "string" ||
                typeof candidate.callback_data !== "string"
              ) {
                return null;
              }
              const style =
                candidate.style === "danger" ||
                candidate.style === "success" ||
                candidate.style === "primary"
                  ? candidate.style
                  : undefined;
              return {
                text: candidate.text,
                callback_data: candidate.callback_data,
                ...(style ? { style } : {}),
              };
            })
            .filter((button): button is TelegramCallbackButton => button !== null)
        : [],
    )
    .filter((row) => row.length > 0);
}

function stripMultiSelectPrefix(text: string): string {
  return text.replace(/^✅\s*/, "");
}

function isSelectedMultiButton(button: TelegramCallbackButton): boolean {
  return /^✅\s*/.test(button.text);
}

function isMultiToggleButton(button: TelegramCallbackButton): boolean {
  return button.callback_data.startsWith(MULTI_SELECT_TOGGLE_PREFIX);
}

export function resolveMultiSelectedValues(buttons: TelegramCallbackButton[][]): string[] {
  return buttons.flatMap((row) =>
    row.flatMap((button) => {
      if (!isMultiToggleButton(button) || !isSelectedMultiButton(button)) {
        return [];
      }
      return [button.callback_data.slice(MULTI_SELECT_TOGGLE_PREFIX.length)];
    }),
  );
}

export function updateMultiSelectKeyboard(
  message: Message,
  action: "toggle" | "clear",
  value = "",
): TelegramCallbackButton[][] {
  return cloneInlineKeyboardButtons(message).map((row) =>
    row.map((button) => {
      if (!isMultiToggleButton(button)) {
        return button;
      }
      const buttonValue = button.callback_data.slice(MULTI_SELECT_TOGGLE_PREFIX.length);
      const baseText = stripMultiSelectPrefix(button.text);
      const selected =
        action === "clear"
          ? false
          : buttonValue === value
            ? !isSelectedMultiButton(button)
            : isSelectedMultiButton(button);
      return {
        ...button,
        text: selected ? `${SELECTED_PREFIX}${baseText}` : baseText,
      };
    }),
  );
}
