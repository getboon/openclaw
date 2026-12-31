// Telegram plugin module implements progress-draft text formatting: markdown
// code-fence escaping for streamed tool progress lines, and the reasoning
// token-count progress line shown while a model is thinking.
import type { ChannelProgressDraftLine } from "openclaw/plugin-sdk/channel-outbound";
import { clipTelegramProgressText } from "./truncate.js";

function sanitizeProgressMarkdownText(text: string): string {
  return text.replaceAll("`", "'");
}

function formatProgressAsMarkdownCode(text: string): string {
  const clipped = clipTelegramProgressText(text);
  return `\`${sanitizeProgressMarkdownText(clipped)}\``;
}

export function formatTelegramProgressLine(text: string): string {
  const trimmed = text.trim();
  return trimmed.startsWith("_") && trimmed.endsWith("_")
    ? trimmed
    : formatProgressAsMarkdownCode(text);
}

export function buildTelegramThinkingProgressLine(
  progressTokens: number,
): ChannelProgressDraftLine {
  const label = `Thinking… (~${Math.round(progressTokens)} tokens)`;
  const text = `🧠 ${label}`;
  return {
    id: "reasoning:token-progress",
    kind: "item",
    icon: "🧠",
    label,
    text,
    prefix: false,
  };
}
