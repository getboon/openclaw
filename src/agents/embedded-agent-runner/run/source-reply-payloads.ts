import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { SourceReplyDeliveryMode } from "../../../auto-reply/get-reply-options.types.js";
import type { ReplyPayload } from "../../../auto-reply/reply-payload.js";
import type {
  MessagingToolSend,
  MessagingToolSourceReplyPayload,
} from "../../embedded-agent-messaging.types.js";
import type { ToolFailureDigest } from "../../tool-failure-digest.js";
import { resolveExplicitFinalSourceReplyDeliveryEvidence } from "../delivery-evidence.js";

export type EmbeddedRunReplyItem = {
  text: string;
  media?: string[];
  mediaUrl?: string;
  isError?: boolean;
  isReasoning?: boolean;
  /** Marks pre-tool commentary (💬) — a display lane, suppressed unless the channel opts in. */
  isCommentary?: boolean;
  audioAsVoice?: boolean;
  attachments?: ReplyPayload["attachments"];
  trustedLocalMedia?: boolean;
  replyToId?: string;
  replyToTag?: boolean;
  replyToCurrent?: boolean;
  presentation?: ReplyPayload["presentation"];
  interactive?: ReplyPayload["interactive"];
  channelData?: Record<string, unknown>;
  nonTerminalToolErrorWarning?: boolean;
  /** Every unrecovered failed step behind a non-terminal note, for channels that render their own copy (ENG-18812). */
  toolFailureDigest?: ToolFailureDigest;
  /**
   * A run-level or tool-failure notice must reach the user even when
   * `message_tool_only` would otherwise suppress plain assistant prose — that
   * suppression exists to avoid double-sending a reply the message tool
   * already delivered, not to hide the one signal a failed delivery has left.
   */
  deliverDespiteSourceSuppression?: boolean;
  sourceReplyMirror?: { idempotencyKey?: string; transcriptOwner?: true };
};

/** Builds transcript mirrors and completion evidence for message-tool source replies. */
export function buildSourceReplyPayloadState(params: {
  payloads?: MessagingToolSourceReplyPayload[];
  sentTargets?: MessagingToolSend[];
  sourceReplyDeliveryMode?: SourceReplyDeliveryMode;
  didDeliverSourceReplyViaMessageTool?: boolean;
  runId?: string;
}): {
  replyItems: EmbeddedRunReplyItem[];
  hasSourceReplyPayload: boolean;
  deliveredSourceReplyViaMessageTool: boolean;
  explicitFinalSourceReply: boolean | undefined;
  completedSourceReplyViaMessageTool: boolean;
} {
  const sourceReplyPayloads = params.payloads ?? [];
  const replyItems = sourceReplyPayloads.flatMap((payload, index): EmbeddedRunReplyItem[] => {
    const text = normalizeOptionalString(payload.text) ?? "";
    const media = (
      payload.mediaUrls?.length ? payload.mediaUrls : payload.mediaUrl ? [payload.mediaUrl] : []
    ).filter((value) => value.trim().length > 0);
    if (
      !text &&
      media.length === 0 &&
      !payload.presentation &&
      !payload.interactive &&
      !payload.channelData
    ) {
      return [];
    }
    // These replies were already sent by the tool. Mirror them into the
    // transcript while marking channel delivery to suppress a duplicate send.
    return [
      {
        text,
        ...(payload.mediaUrl ? { mediaUrl: payload.mediaUrl } : {}),
        ...(media.length ? { media } : {}),
        ...(payload.audioAsVoice ? { audioAsVoice: true } : {}),
        ...(payload.attachments?.length ? { attachments: payload.attachments } : {}),
        ...(payload.trustedLocalMedia !== undefined
          ? { trustedLocalMedia: payload.trustedLocalMedia }
          : {}),
        ...(payload.presentation ? { presentation: payload.presentation } : {}),
        ...(payload.interactive ? { interactive: payload.interactive } : {}),
        ...(payload.channelData ? { channelData: payload.channelData } : {}),
        sourceReplyMirror: {
          idempotencyKey:
            payload.idempotencyKey ??
            (params.runId ? `${params.runId}:internal-source-reply:${index}` : undefined),
          ...(payload.transcriptOwner ? { transcriptOwner: true as const } : {}),
        },
      },
    ];
  });
  const hasSourceReplyPayload = replyItems.length > 0;
  const deliveredSourceReplyViaMessageTool =
    params.sourceReplyDeliveryMode === "message_tool_only" &&
    params.didDeliverSourceReplyViaMessageTool === true;
  const explicitFinalSourceReply = resolveExplicitFinalSourceReplyDeliveryEvidence({
    messagingToolSentTargets: params.sentTargets,
    messagingToolSourceReplyPayloads: sourceReplyPayloads,
  });
  return {
    replyItems,
    hasSourceReplyPayload,
    deliveredSourceReplyViaMessageTool,
    explicitFinalSourceReply,
    completedSourceReplyViaMessageTool:
      explicitFinalSourceReply ?? (hasSourceReplyPayload || deliveredSourceReplyViaMessageTool),
  };
}
