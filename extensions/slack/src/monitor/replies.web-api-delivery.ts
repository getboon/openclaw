import type { MessageMetadata } from "@slack/types";
import type { Block, KnownBlock } from "@slack/web-api";
import { createChannelPartialDeliveryError } from "openclaw/plugin-sdk/channel-inbound";
import { createMessageReceiptFromOutboundResults } from "openclaw/plugin-sdk/channel-outbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { isSilentReplyText, SILENT_REPLY_TOKEN } from "openclaw/plugin-sdk/reply-chunking";
import {
  deliverTextOrMediaReply,
  resolveSendableOutboundReplyParts,
  type ReplyPayload,
} from "openclaw/plugin-sdk/reply-payload";
import type { RuntimeEnv } from "openclaw/plugin-sdk/runtime-env";
import { buildSlackBlocksFallbackText } from "../blocks-fallback.js";
import { emitSlackMessageSentHooks } from "../message-sent-hook.js";
import { buildSlackNativeDataAccessibilityText } from "../native-data-blocks.js";
import { chunkSlackTextAtHardLimit } from "../native-data-fallback.js";
import {
  hasSlackReplyStructuredContent,
  resolveSlackAuditTraceBlock,
  resolveSlackReplyBlockResolution,
} from "../reply-blocks.js";
import type { SlackEventScope } from "./event-scope.js";
import { resolveSlackMediaHookSpokenText } from "./replies.payload-shaping.js";
import { resolveDeliveredSlackReplyThreadTs } from "./replies.thread-planning.js";
import { sendMessageSlack, type SlackSendIdentity, type SlackSendResult } from "./send.runtime.js";

export async function deliverReplies(params: {
  cfg: OpenClawConfig;
  replies: ReplyPayload[];
  target: string;
  token: string;
  accountId?: string;
  runtime: RuntimeEnv;
  textLimit: number;
  mediaMaxBytes?: number;
  replyThreadTs?: string;
  replyToMode: "off" | "first" | "all" | "batched";
  identity?: SlackSendIdentity;
  metadata?: MessageMetadata;
  /** Logical conversation target used by lifecycle hooks when delivery uses a physical Slack id. */
  messageSentHookTarget?: string;
  /**
   * Canonical session key for the internal `message:sent` hook. When set, the
   * internal hook fires alongside the plugin `message_sent` hook. The plugin
   * hook fires regardless (self-gated on registered listeners).
   */
  sessionKeyForInternalHooks?: string;
  /** Whether the reply target is a group/channel (vs a DM). */
  isGroup?: boolean;
  /** Group/channel id for the `message_sent` event when `isGroup` is true. */
  groupId?: string;
  /**
   * Defer hook emission to a caller that must resolve another delivery path
   * before reporting the terminal outcome.
   */
  deferMessageSentHooks?: true;
  /** Validated non-serializable client scope for an enterprise listener turn. */
  eventScope?: SlackEventScope;
}) {
  let latestResult: SlackSendResult | undefined;
  // Deliver the "How this was verified" audit-trace as a trailing, standalone
  // context-block message so the primary reply's native text rendering is not
  // suppressed by Slack's text→fallback demotion when `blocks` are present.
  // Mirrors openclaw PR #80's separate-segment semantics on boon's flat model.
  const deliverAuditTrace = async (payload: ReplyPayload, threadTs?: string) => {
    const traceBlock = resolveSlackAuditTraceBlock(payload);
    if (!traceBlock) {
      return;
    }
    try {
      await sendMessageSlack(params.target, "", {
        cfg: params.cfg,
        token: params.token,
        threadTs,
        accountId: params.accountId,
        blocks: [traceBlock],
        ...(params.identity ? { identity: params.identity } : {}),
      });
    } catch (error) {
      // Audit trace is supplemental; never fail the primary reply on its send.
      params.runtime.log?.(`slack audit-trace delivery failed: ${String(error)}`);
    }
  };
  for (const payload of params.replies) {
    if (payload.isReasoning === true) {
      continue;
    }
    const threadTs = resolveDeliveredSlackReplyThreadTs({
      replyToMode: params.replyToMode,
      payloadReplyToId: payload.replyToId,
      replyThreadTs: params.replyThreadTs,
    });
    const reply = resolveSendableOutboundReplyParts(payload);
    const textRaw =
      reply.hasText && !isSilentReplyText(reply.trimmedText, SILENT_REPLY_TOKEN)
        ? reply.trimmedText
        : undefined;
    const materializeAuthoredText = !reply.hasMedia && hasSlackReplyStructuredContent(payload);
    const { authoredTextPlacement, segments } = resolveSlackReplyBlockResolution(payload, {
      materializeAuthoredText,
    });
    if (!textRaw && !reply.hasMedia && segments.length === 0) {
      continue;
    }

    const acceptedResults: SlackSendResult[] = [];
    const sendReply = async (input: {
      text: string;
      threadTs?: string | undefined;
      mediaUrl?: string | undefined;
      blocks?: (Block | KnownBlock)[] | undefined;
      authoredTextPlacement?: "none" | "blocks" | "outside-blocks";
      nativeDataFallbackBaseText?: string;
      textIsSlackMrkdwn?: boolean;
      textIsSlackPlainText?: boolean;
    }): Promise<SlackSendResult> => {
      return await sendMessageSlack(params.target, input.text, {
        cfg: params.cfg,
        token: params.token,
        threadTs: input.threadTs,
        accountId: params.accountId,
        onDeliveryResult: (result) => {
          acceptedResults.push(result);
        },
        ...(input.mediaUrl ? { mediaUrl: input.mediaUrl } : {}),
        ...(input.blocks ? { blocks: input.blocks } : {}),
        ...(input.authoredTextPlacement
          ? { authoredTextPlacement: input.authoredTextPlacement }
          : {}),
        ...(Object.hasOwn(input, "nativeDataFallbackBaseText")
          ? { nativeDataFallbackBaseText: input.nativeDataFallbackBaseText }
          : {}),
        ...(input.textIsSlackMrkdwn ? { textIsSlackMrkdwn: true } : {}),
        ...(input.textIsSlackPlainText ? { textIsSlackPlainText: true } : {}),
        ...(params.eventScope
          ? {
              eventScope: params.eventScope,
              textLimit: params.textLimit,
              ...(params.mediaMaxBytes !== undefined
                ? { mediaMaxBytes: params.mediaMaxBytes }
                : {}),
            }
          : {}),
        ...(params.identity ? { identity: params.identity } : {}),
        ...(params.metadata ? { metadata: params.metadata } : {}),
      });
    };

    // Fire the `message_sent` hook(s) after delivery, mirroring Telegram's
    // `emitMessageSentHooks` in `extensions/telegram/src/bot/delivery.replies.ts`.
    // `emitSlackMessageSentHooks` self-gates on registered listeners, so this is
    // a no-op when no plugin observes `message_sent`.
    const emitSent = (content: string, result?: SlackSendResult) => {
      if (params.deferMessageSentHooks) {
        return;
      }
      emitSlackMessageSentHooks({
        sessionKeyForInternalHooks: params.sessionKeyForInternalHooks,
        to: params.messageSentHookTarget ?? params.target,
        accountId: params.accountId,
        content,
        success: true,
        messageId: result?.messageId,
        isGroup: params.isGroup,
        groupId: params.groupId,
      });
    };
    const emitFailed = (content: string, error: unknown) => {
      if (params.deferMessageSentHooks) {
        return;
      }
      emitSlackMessageSentHooks({
        sessionKeyForInternalHooks: params.sessionKeyForInternalHooks,
        to: params.messageSentHookTarget ?? params.target,
        accountId: params.accountId,
        content,
        success: false,
        error: formatErrorMessage(error),
        isGroup: params.isGroup,
        groupId: params.groupId,
      });
    };

    const spokenText = resolveSlackMediaHookSpokenText(payload);
    const hookParts: string[] = [];
    let outsideText = authoredTextPlacement === "outside-blocks" ? (textRaw ?? "") : "";
    let lastResult: SlackSendResult | undefined;
    let delivered = false;
    try {
      if (reply.hasMedia) {
        const mediaCaption = outsideText;
        if (mediaCaption) {
          hookParts.push(mediaCaption);
          outsideText = "";
        } else if (!textRaw && spokenText) {
          hookParts.push(spokenText);
        }
        const mediaDelivery = await deliverTextOrMediaReply({
          payload,
          text: mediaCaption,
          sendText: async (text) => {
            lastResult = await sendReply({ text, threadTs });
          },
          sendMedia: async ({ mediaUrl, caption }) => {
            lastResult = await sendReply({ text: caption ?? "", mediaUrl, threadTs });
          },
        });
        delivered ||= mediaDelivery !== "empty";
      }

      for (const segment of segments) {
        if (segment.kind === "text") {
          const text = [outsideText, segment.text].filter(Boolean).join("\n\n");
          outsideText = "";
          if (!text) {
            continue;
          }
          hookParts.push(text);
          for (const chunk of chunkSlackTextAtHardLimit(text)) {
            lastResult = await sendReply({ text: chunk, threadTs, textIsSlackPlainText: true });
            delivered = true;
          }
          continue;
        }
        const baseText = outsideText;
        outsideText = "";
        const accessibilityText =
          buildSlackNativeDataAccessibilityText(baseText, segment.blocks) ||
          buildSlackBlocksFallbackText(segment.blocks);
        hookParts.push(accessibilityText);
        const segmentPlacement = baseText
          ? "outside-blocks"
          : authoredTextPlacement === "blocks"
            ? "blocks"
            : "none";
        lastResult = await sendReply({
          text: baseText,
          threadTs,
          blocks: segment.blocks,
          authoredTextPlacement: segmentPlacement,
          ...(baseText ? { nativeDataFallbackBaseText: baseText } : {}),
        });
        delivered = true;
      }

      if (outsideText && !reply.hasMedia) {
        hookParts.push(outsideText);
        lastResult = await sendReply({ text: outsideText, threadTs });
        delivered = true;
      }
    } catch (error) {
      const hookContent = hookParts.join("\n\n") || textRaw || spokenText || "";
      emitFailed(hookContent, error);
      if (acceptedResults.length === 0) {
        throw error;
      }
      const receipt = createMessageReceiptFromOutboundResults({ results: acceptedResults });
      throw createChannelPartialDeliveryError(error, {
        messageIds: receipt.platformMessageIds,
        receipt,
        visibleReplySent: true,
      });
    }
    if (delivered) {
      const hookContent = hookParts.join("\n\n") || textRaw || spokenText || "";
      // Preserve the media hook contract even when a trailing block send has a
      // message `ts`; the logical payload still spans multiple Slack objects.
      emitSent(hookContent, reply.hasMedia ? undefined : lastResult);
      latestResult = lastResult;
      params.runtime.log?.(`delivered reply to ${params.target}`);
      // Follow the ACTUAL delivered thread (undefined when a chunk/media send
      // degraded to the channel on a rejected anchor). Falling back to the
      // request `threadTs` here would re-post the trace against the dead thread
      // and trigger another invalid-thread retry.
      await deliverAuditTrace(payload, lastResult?.threadTs);
    }
  }
  return latestResult;
}
