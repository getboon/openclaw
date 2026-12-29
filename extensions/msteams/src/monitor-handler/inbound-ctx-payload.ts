// Msteams plugin module implements inbound ctx payload behavior.
import {
  buildChannelInboundEventContext,
  type BuildChannelInboundEventContextParams,
  type BuiltChannelInboundEventContext,
} from "openclaw/plugin-sdk/channel-inbound";
import type { extractMSTeamsQuoteInfo } from "../inbound.js";
import { resolveMSTeamsAllowlistMatch } from "../policy.js";
import type { resolveMSTeamsSenderAccess } from "./access.js";

type MSTeamsQuoteInfo = ReturnType<typeof extractMSTeamsQuoteInfo>;
type MSTeamsSenderAccessResolution = Awaited<ReturnType<typeof resolveMSTeamsSenderAccess>>;

/**
 * Resolves the Graph-only `aadGroupId/channelId` NativeChannelId (needed so
 * downstream action handlers can route through
 * `/teams/{aadGroupId}/channels/{channelId}`) and the quote-sender allowlist
 * check, then assembles the inbound ctx payload. Both computations are only
 * ever used by this payload, so owning them here keeps the two call sites —
 * `conversation.nativeChannelId` and `reply.nativeChannelId` — from drifting.
 */
export async function buildMSTeamsInboundCtxPayload(
  params: Omit<BuildChannelInboundEventContextParams, "conversation" | "reply" | "supplemental"> & {
    conversation: Omit<BuildChannelInboundEventContextParams["conversation"], "nativeChannelId">;
    reply: Omit<BuildChannelInboundEventContextParams["reply"], "nativeChannelId" | "replyToId">;
    isChannel: boolean;
    activityTeamAadGroupId: string | undefined;
    resolveTeamAadGroupId: () => Promise<string | undefined>;
    channelDataChannelId: string | undefined;
    quoteInfo: MSTeamsQuoteInfo;
    quoteBody: string | undefined;
    quoteSenderId: string | undefined;
    quoteSenderName: string | undefined;
    groupPolicy: string;
    effectiveGroupAllowFrom: MSTeamsSenderAccessResolution["senderAccess"]["effectiveGroupAllowFrom"];
    allowNameMatching: boolean;
    replyToId: string | undefined;
  },
): Promise<BuiltChannelInboundEventContext> {
  const {
    conversation,
    reply,
    isChannel,
    activityTeamAadGroupId,
    resolveTeamAadGroupId,
    channelDataChannelId,
    quoteInfo,
    quoteBody,
    quoteSenderId,
    quoteSenderName,
    groupPolicy,
    effectiveGroupAllowFrom,
    allowNameMatching,
    replyToId,
    ...rest
  } = params;

  // No `conversationId` fallback: it can carry a `;messageid=` suffix or
  // otherwise differ from `channelData.channel.id`, so it is not a safe
  // channel-id substitute. Graph rejects the Bot Framework team id
  // (`19:...@thread.skype`), so a failed AAD group resolution degrades to
  // `undefined` rather than leaking the raw, Graph-incompatible team id.
  const resolvedChannelTeamAadGroupId = isChannel
    ? (activityTeamAadGroupId ?? (await resolveTeamAadGroupId().catch(() => undefined)))
    : undefined;
  const nativeChannelId =
    resolvedChannelTeamAadGroupId && channelDataChannelId
      ? `${resolvedChannelTeamAadGroupId}/${channelDataChannelId}`
      : undefined;

  const quoteSenderAllowed =
    quoteInfo && quoteInfo.sender
      ? !isChannel || groupPolicy !== "allowlist"
        ? true
        : resolveMSTeamsAllowlistMatch({
            allowFrom: effectiveGroupAllowFrom,
            senderId: quoteSenderId ?? "",
            senderName: quoteSenderName,
            allowNameMatching,
          }).allowed
      : true;

  return buildChannelInboundEventContext({
    ...rest,
    supplemental: {
      quote: quoteInfo
        ? {
            id: quoteInfo.id ?? replyToId,
            body: quoteBody,
            sender: quoteInfo.sender,
            senderAllowed: quoteSenderAllowed,
            isQuote: true,
          }
        : undefined,
    },
    conversation: { ...conversation, nativeChannelId },
    reply: { ...reply, replyToId: quoteInfo?.id ?? replyToId, nativeChannelId },
  });
}
