// Slack plugin module implements the response_url slash-command reply delivery path.
import type { Block, KnownBlock } from "@slack/web-api";
import { createChannelPartialDeliveryError } from "openclaw/plugin-sdk/channel-inbound";
import type { MarkdownTableMode } from "openclaw/plugin-sdk/config-contracts";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import {
  chunkMarkdownTextWithMode,
  isSilentReplyText,
  SILENT_REPLY_TOKEN,
  type ChunkMode,
} from "openclaw/plugin-sdk/reply-chunking";
import {
  getReplyPayloadTtsSupplement,
  resolveSendableOutboundReplyParts,
  type ReplyPayload,
} from "openclaw/plugin-sdk/reply-payload";
import { buildSlackBlocksFallbackText } from "../blocks-fallback.js";
import { SLACK_MAX_BLOCKS } from "../blocks-input.js";
import { markdownToSlackMrkdwnChunks } from "../format.js";
import { SLACK_MESSAGE_TEXT_HARD_LIMIT, SLACK_TEXT_LIMIT } from "../limits.js";
import { emitSlackMessageSentHooks } from "../message-sent-hook.js";
import {
  buildSlackNativeDataAccessibilityText,
  hasSlackNativeDataBlock,
  isSlackInvalidBlocksResponse,
  isSlackNativeResponseUrlRejection,
} from "../native-data-blocks.js";
import {
  buildSlackNativeDataDeliveryPlan,
  chunkSlackTextAtHardLimit,
  type SlackFormattingDisabledMessage,
} from "../native-data-fallback.js";
import {
  hasSlackReplyStructuredContent,
  resolveSlackReplyBlockResolution,
} from "../reply-blocks.js";
import type { resolveSlackReplyBlocks } from "../reply-blocks.js";
import {
  createSlackResponseUrlBudget,
  SlackResponseAlreadyReportedError,
  type SlackResponseUrlBudget as ResponseUrlBudget,
} from "./response-url-budget.js";

export function resolveSlackMediaHookSpokenText(payload: ReplyPayload): string | undefined {
  const spokenText = getReplyPayloadTtsSupplement(payload)?.spokenText ?? payload.spokenText;
  return spokenText?.trim() || undefined;
}

// Receipt-tracked Web API fallbacks stay at 4k, but response_url gets only five calls.
// Repack its complete fallback parts up to Slack's hard text and block limits.
function compactSlackResponseUrlFallback(
  messages: readonly SlackFormattingDisabledMessage[],
): SlackFormattingDisabledMessage[] {
  if (messages.length <= 1) {
    return [...messages];
  }
  if (messages.every((message) => !message.blocks?.length)) {
    return chunkSlackTextAtHardLimit(messages.map((message) => message.text).join("")).map(
      (text) => ({ text, mrkdwn: false }),
    );
  }

  const compacted: SlackFormattingDisabledMessage[] = [];
  let pending: SlackFormattingDisabledMessage | undefined;
  const flush = () => {
    if (pending) {
      compacted.push(pending);
      pending = undefined;
    }
  };
  for (const message of messages) {
    if (!message.blocks?.length) {
      flush();
      compacted.push(message);
      continue;
    }
    if (!pending?.blocks?.length) {
      pending = { ...message, blocks: [...message.blocks] };
      continue;
    }
    const text = `${pending.text}\n\n${message.text}`;
    const blocks = [...pending.blocks, ...message.blocks];
    if (text.length > SLACK_MESSAGE_TEXT_HARD_LIMIT || blocks.length > SLACK_MAX_BLOCKS) {
      flush();
      pending = { ...message, blocks: [...message.blocks] };
      continue;
    }
    pending = { text, blocks, mrkdwn: false };
  }
  flush();
  return compacted;
}

type SlackRespondFn = (payload: {
  text: string;
  blocks?: (Block | KnownBlock)[];
  mrkdwn?: false;
  response_type?: "ephemeral" | "in_channel";
}) => Promise<unknown>;

type SlackResponseUrlBudget = ResponseUrlBudget<Parameters<SlackRespondFn>[0]>;

export async function deliverSlackSlashReplies(params: {
  replies: ReplyPayload[];
  respond: SlackRespondFn;
  ephemeral: boolean;
  textLimit: number;
  tableMode?: MarkdownTableMode;
  chunkMode?: ChunkMode;
  messageSentHookTarget?: string;
  accountId?: string;
  sessionKeyForInternalHooks?: string;
  isGroup?: boolean;
  groupId?: string;
  responseBudget?: SlackResponseUrlBudget;
  onReplySettled?: (settlement: {
    replyIndex: number;
    visibleReplySent: boolean;
    error?: unknown;
  }) => void;
}) {
  type SlashReplyMessage = {
    text: string;
    blocks?: (Block | KnownBlock)[];
    mrkdwn?: false;
  };
  type PlannedSlashReplyMessage = {
    message: SlashReplyMessage;
    nativeFallback?: SlackFormattingDisabledMessage[];
    skipOriginalBlocks?: true;
  };
  type SlashReplyDelivery = {
    replyIndex: number;
    hookContent: string;
    messages: PlannedSlashReplyMessage[];
  };
  const deliveries: SlashReplyDelivery[] = [];
  const responseBudget = params.responseBudget ?? createSlackResponseUrlBudget(params.respond);
  const chunkLimit = Math.max(1, Math.min(params.textLimit, SLACK_TEXT_LIMIT));
  const createBlockMessagePlan = (input: {
    blocks: NonNullable<ReturnType<typeof resolveSlackReplyBlocks>>;
    baseText?: string;
  }): PlannedSlashReplyMessage => {
    const plan = buildSlackNativeDataDeliveryPlan({
      blocks: input.blocks,
      baseText: input.baseText,
    });
    const nativeFallback =
      responseBudget.remaining() === undefined
        ? plan.fallbackMessages
        : compactSlackResponseUrlFallback(plan.fallbackMessages);
    return {
      message: {
        text: plan.accessibilityText,
        blocks: input.blocks,
        mrkdwn: false,
      },
      nativeFallback,
      ...(plan.skipOriginalBlocks ? { skipOriginalBlocks: true as const } : {}),
    };
  };

  for (const [replyIndex, payload] of params.replies.entries()) {
    if (payload.isReasoning === true) {
      continue;
    }
    const reply = resolveSendableOutboundReplyParts(payload);
    const textRaw =
      reply.hasText && !isSilentReplyText(reply.trimmedText, SILENT_REPLY_TOKEN)
        ? reply.trimmedText
        : undefined;
    const materializeAuthoredText = hasSlackReplyStructuredContent(payload);
    const { authoredTextPlacement, segments } = resolveSlackReplyBlockResolution(payload, {
      materializeAuthoredText,
    });
    let outsideText = authoredTextPlacement === "outside-blocks" ? (textRaw ?? "") : "";
    const messages: PlannedSlashReplyMessage[] = [];
    const hookParts: string[] = [];
    for (const segment of segments) {
      if (segment.kind === "text") {
        const text = [outsideText, segment.text].filter(Boolean).join("\n\n");
        outsideText = "";
        if (text) {
          hookParts.push(text);
          messages.push(
            ...chunkSlackTextAtHardLimit(text).map(
              (chunk): PlannedSlashReplyMessage => ({
                message: { text: chunk, mrkdwn: false },
              }),
            ),
          );
        }
        continue;
      }
      const baseText = outsideText;
      outsideText = "";
      const accessibilityText =
        buildSlackNativeDataAccessibilityText(baseText, segment.blocks) ||
        buildSlackBlocksFallbackText(segment.blocks);
      hookParts.push(accessibilityText);
      const blockPlan = createBlockMessagePlan({ blocks: segment.blocks, baseText });
      messages.push(
        hasSlackNativeDataBlock(segment.blocks) || blockPlan.skipOriginalBlocks
          ? blockPlan
          : {
              message: {
                text: accessibilityText,
                blocks: segment.blocks,
                mrkdwn: false,
              },
            },
      );
    }
    if (outsideText) {
      hookParts.push(outsideText);
    }
    if (reply.mediaUrls.length > 0) {
      hookParts.push(...reply.mediaUrls);
    }

    if (segments.length > 0) {
      const trailingText = [outsideText, ...reply.mediaUrls].filter(Boolean).join("\n");
      if (trailingText) {
        messages.push(
          ...chunkSlackTextAtHardLimit(trailingText).map(
            (text): PlannedSlashReplyMessage => ({ message: { text, mrkdwn: false } }),
          ),
        );
      }
      if (messages.length > 0) {
        deliveries.push({
          replyIndex,
          hookContent: hookParts.filter(Boolean).join("\n\n"),
          messages,
        });
      }
      continue;
    }

    const combined = [textRaw ?? "", ...reply.mediaUrls].filter(Boolean).join("\n");
    if (!combined) {
      continue;
    }
    const chunkMode = params.chunkMode ?? "length";
    const chunks = (
      chunkMode === "newline"
        ? chunkMarkdownTextWithMode(combined, chunkLimit, chunkMode)
        : [combined]
    ).flatMap((markdown) =>
      markdownToSlackMrkdwnChunks(markdown, chunkLimit, { tableMode: params.tableMode }),
    );
    deliveries.push({
      replyIndex,
      hookContent: textRaw ?? resolveSlackMediaHookSpokenText(payload) ?? combined,
      messages: (chunks.length > 0 ? chunks : [combined]).map((text) => ({ message: { text } })),
    });
  }

  const plannedReplyIndexes = new Set(deliveries.map((delivery) => delivery.replyIndex));
  for (const replyIndex of params.replies.keys()) {
    if (!plannedReplyIndexes.has(replyIndex)) {
      params.onReplySettled?.({ replyIndex, visibleReplySent: false });
    }
  }

  if (deliveries.length === 0) {
    return;
  }

  // Slack slash command responses can be multi-part by sending follow-ups via response_url.
  const responseType = params.ephemeral ? "ephemeral" : "in_channel";
  const respond = async (message: SlashReplyMessage) =>
    await responseBudget.respond({
      text: message.text,
      response_type: responseType,
      ...(message.blocks ? { blocks: message.blocks } : {}),
      ...(message.mrkdwn === false ? { mrkdwn: false as const } : {}),
    });
  const emitDeliveryFailure = (delivery: SlashReplyDelivery, error: unknown) => {
    if (!params.messageSentHookTarget) {
      return;
    }
    emitSlackMessageSentHooks({
      sessionKeyForInternalHooks: params.sessionKeyForInternalHooks,
      to: params.messageSentHookTarget,
      accountId: params.accountId,
      content: delivery.hookContent,
      success: false,
      error: formatErrorMessage(error),
      isGroup: params.isGroup,
      groupId: params.groupId,
    });
  };

  const plannedMessages = deliveries.flatMap((delivery) => delivery.messages);
  // A message whose original blocks can still be attempted only needs its
  // native call counted as the minimum: it may succeed in one call and never
  // touch its fallback. Only a message forced straight to fallback
  // (skipOriginalBlocks) must reserve its full fallback call count.
  const minimumCalls = plannedMessages.map((planned) =>
    planned.nativeFallback && planned.skipOriginalBlocks ? planned.nativeFallback.length : 1,
  );
  const minimumRemainingCalls = Array.from({ length: minimumCalls.length + 1 }, () => 0);
  for (let index = minimumCalls.length - 1; index >= 0; index -= 1) {
    minimumRemainingCalls[index] =
      (minimumRemainingCalls[index + 1] ?? 0) + (minimumCalls[index] ?? 0);
  }
  const failOversizedDelivery = async (): Promise<never> => {
    const message = "Slack response exceeds the remaining response_url delivery budget.";
    let failure: unknown = new Error(message);
    if (responseBudget.remaining() !== 0) {
      try {
        await responseBudget.respond({
          text: "This Slack response is too large to deliver within the remaining response window.",
          response_type: "ephemeral",
        });
        failure = new SlackResponseAlreadyReportedError(message);
      } catch (error) {
        failure = error;
      }
    }
    for (const delivery of deliveries) {
      emitDeliveryFailure(delivery, failure);
      params.onReplySettled?.({
        replyIndex: delivery.replyIndex,
        visibleReplySent: false,
        error: failure,
      });
    }
    throw failure;
  };
  const initialRemaining = responseBudget.remaining();
  const initialMinimumCalls = minimumCalls.reduce((total, calls) => total + calls, 0);
  if (initialRemaining !== undefined && initialMinimumCalls > initialRemaining) {
    await failOversizedDelivery();
  }

  const deliverNativeFallback = async (
    messages: readonly SlackFormattingDisabledMessage[],
    onVisible: () => void,
  ) => {
    for (const message of messages) {
      const response = await respond(message);
      if (await isSlackInvalidBlocksResponse(response)) {
        throw new Error("Slack rejected the native-data fallback blocks with invalid_blocks.");
      }
      onVisible();
    }
  };

  let plannedIndex = 0;
  for (const delivery of deliveries) {
    let visibleReplySent = false;
    const markVisible = () => {
      visibleReplySent = true;
    };
    try {
      for (const planned of delivery.messages) {
        const minimumAfter = minimumRemainingCalls[plannedIndex + 1] ?? 0;
        plannedIndex += 1;
        const fallback = planned.nativeFallback;
        if (!fallback) {
          await respond(planned.message);
          markVisible();
          continue;
        }
        const remaining = responseBudget.remaining();
        const canAttemptNative =
          !planned.skipOriginalBlocks &&
          (remaining === undefined || 1 + fallback.length + minimumAfter <= remaining);
        if (!canAttemptNative) {
          await deliverNativeFallback(fallback, markVisible);
          continue;
        }
        let rejectedNativeBlocks = false;
        try {
          const response = await respond(planned.message);
          rejectedNativeBlocks = await isSlackInvalidBlocksResponse(response);
          if (!rejectedNativeBlocks) {
            markVisible();
          }
        } catch (error) {
          if (!isSlackNativeResponseUrlRejection(error)) {
            throw error;
          }
          rejectedNativeBlocks = true;
        }
        if (rejectedNativeBlocks) {
          await deliverNativeFallback(fallback, markVisible);
        }
      }
    } catch (error) {
      const deliveryError = visibleReplySent
        ? createChannelPartialDeliveryError(error, {
            content: delivery.hookContent,
            visibleReplySent: true,
          })
        : error;
      emitDeliveryFailure(delivery, deliveryError);
      params.onReplySettled?.({
        replyIndex: delivery.replyIndex,
        visibleReplySent,
        error: deliveryError,
      });
      throw deliveryError;
    }
    if (params.messageSentHookTarget) {
      emitSlackMessageSentHooks({
        sessionKeyForInternalHooks: params.sessionKeyForInternalHooks,
        to: params.messageSentHookTarget,
        accountId: params.accountId,
        content: delivery.hookContent,
        success: true,
        isGroup: params.isGroup,
        groupId: params.groupId,
      });
    }
    params.onReplySettled?.({ replyIndex: delivery.replyIndex, visibleReplySent: true });
  }
}
