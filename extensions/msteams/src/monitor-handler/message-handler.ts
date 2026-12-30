// Msteams plugin module implements message handler behavior.
import {
  resolveInboundMentionDecision,
  resolveInboundSessionEnvelopeContext,
} from "openclaw/plugin-sdk/channel-inbound";
import { resolveChannelContextVisibilityMode } from "openclaw/plugin-sdk/context-visibility-runtime";
import {
  DEFAULT_GROUP_HISTORY_LIMIT,
  createChannelHistoryWindow,
  type HistoryEntry,
} from "openclaw/plugin-sdk/reply-history";
import { sliceUtf16Safe, truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import { serializeMSTeamsAdaptiveCardActionValue } from "../adaptive-card-submit.js";
import {
  resolveMSTeamsInboundAttachmentPresentation,
  summarizeMSTeamsHtmlAttachments,
  type MSTeamsAttachmentLike,
} from "../attachments.js";
import { extractHtmlFromAttachment } from "../attachments/shared.js";
import { tryNormalizeBotFrameworkServiceUrl } from "../bot-framework-service-url.js";
import type { StoredConversationReference } from "../conversation-store.js";
import { formatUnknownError } from "../errors.js";
import {
  extractMSTeamsConversationMessageId,
  extractMSTeamsQuoteInfo,
  normalizeMSTeamsConversationId,
  parseMSTeamsActivityTimestamp,
  stripMSTeamsMentionTags,
  wasMSTeamsBotMentioned,
} from "../inbound.js";
import type { MSTeamsMessageHandlerDeps } from "../monitor-handler.types.js";
import type { MSTeamsIngressLifecycle } from "../msteams-ingress.js";
import { resolveMSTeamsAllowlistMatch, resolveMSTeamsReplyPolicy } from "../policy.js";
import { extractMSTeamsPollVote } from "../polls.js";
import { createMSTeamsInboundDeadline, type MSTeamsRequestDeadline } from "../request-timeout.js";
import { getMSTeamsRuntime } from "../runtime.js";
import type { MSTeamsTurnContext } from "../sdk-types.js";
import { wasMSTeamsMessageSentWithPersistence } from "../sent-message-cache.js";
import { resolveTeamGroupId } from "../team-identity.js";
import { resolveMSTeamsSenderAccess } from "./access.js";
import { resolveMSTeamsGraphMediaFallback } from "./graph-fallback-default.js";
import { evaluateMSTeamsInboundAccess } from "./message-handler.inbound-access.js";
import { resolveMSTeamsInboundMediaContext } from "./message-handler.media-context.js";
import {
  resolveMSTeamsFullQuoteBody,
  resolveMSTeamsThreadContext,
} from "./message-handler.thread-context.js";
import { dispatchMSTeamsTurn } from "./message-handler.turn-dispatch.js";
import { resolveMSTeamsRouteSessionKey } from "./thread-session.js";

function extractTextFromHtmlAttachments(attachments: MSTeamsAttachmentLike[]): string {
  for (const attachment of attachments) {
    const raw = extractHtmlFromAttachment(attachment);
    if (!raw) {
      continue;
    }
    const text = raw
      .replace(/<at[^>]*>.*?<\/at>/gis, " ")
      .replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>(.*?)<\/a>/gis, "$2 $1")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/p>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/gi, " ")
      .replace(/&amp;/gi, "&")
      .replace(/\s+/g, " ")
      .trim();
    if (text) {
      return text;
    }
  }
  return "";
}

function buildStoredConversationReference(params: {
  activity: MSTeamsTurnContext["activity"];
  conversationId: string;
  conversationType: string;
  teamId?: string;
  /** Thread root message ID for channel thread messages. */
  threadId?: string;
}): StoredConversationReference {
  const { activity, conversationId, conversationType, teamId, threadId } = params;
  const from = activity.from;
  const conversation = activity.conversation;
  const agent = activity.recipient;
  const clientInfo = activity.entities?.find((e) => e.type === "clientInfo") as
    | { timezone?: unknown }
    | undefined;
  const clientInfoTimezone =
    typeof clientInfo?.timezone === "string" ? clientInfo.timezone : undefined;
  // Bot Framework requires `tenantId` on outbound proactive activities so the
  // connector can route them to the correct Azure AD tenant; missing it causes
  // HTTP 403. Channel activities often leave `conversation.tenantId` unset, so
  // prefer the canonical `channelData.tenant.id` source when available.
  const channelDataTenantId = activity.channelData?.tenant?.id;
  const tenantId = channelDataTenantId ?? conversation?.tenantId;
  const aadObjectId = from?.aadObjectId;
  const serviceUrl = tryNormalizeBotFrameworkServiceUrl(activity.serviceUrl);
  return {
    activityId: activity.id,
    user: from ? { id: from.id, name: from.name, aadObjectId: from.aadObjectId } : undefined,
    agent,
    conversation: {
      id: conversationId,
      conversationType,
      tenantId,
    },
    ...(tenantId ? { tenantId } : {}),
    ...(aadObjectId ? { aadObjectId } : {}),
    teamId,
    channelId: activity.channelId,
    ...(serviceUrl ? { serviceUrl } : {}),
    locale: activity.locale,
    ...(clientInfoTimezone ? { timezone: clientInfoTimezone } : {}),
    ...(threadId ? { threadId } : {}),
  };
}

export function createMSTeamsMessageHandler(deps: MSTeamsMessageHandlerDeps) {
  const {
    cfg,
    runtime,
    appId,
    app,
    tokenProvider,
    textLimit,
    mediaMaxBytes,
    conversationStore,
    pollStore,
    log,
  } = deps;
  const core = getMSTeamsRuntime();
  const logVerboseMessage = (message: string) => {
    if (core.logging.shouldLogVerbose()) {
      log.debug?.(message);
    }
  };
  const msteamsCfg = cfg.channels?.msteams;
  const contextVisibilityMode = resolveChannelContextVisibilityMode({
    cfg,
    channel: "msteams",
  });
  const historyLimit = Math.max(
    0,
    msteamsCfg?.historyLimit ??
      cfg.messages?.groupChat?.historyLimit ??
      DEFAULT_GROUP_HISTORY_LIMIT,
  );
  const conversationHistories = new Map<string, HistoryEntry[]>();
  const inboundDebounceMs = core.channel.debounce.resolveInboundDebounceMs({
    cfg,
    channel: "msteams",
  });

  type MSTeamsDebounceEntry = {
    context: MSTeamsTurnContext;
    rawText: string;
    text: string;
    attachments: MSTeamsAttachmentLike[];
    wasMentioned: boolean;
    implicitMentionKinds: Array<"reply_to_bot">;
    turnAdoptionLifecycle?: MSTeamsIngressLifecycle;
  };

  const handleTeamsMessageNow = async (params: MSTeamsDebounceEntry) => {
    const context = params.context;
    const activity = context.activity;
    const rawText = params.rawText;
    const text = params.text;
    const turnAdoptionLifecycle = params.turnAdoptionLifecycle;
    const attachments = params.attachments;
    const attachmentPresentation = resolveMSTeamsInboundAttachmentPresentation(attachments, {
      maxInlineBytes: mediaMaxBytes,
      maxInlineTotalBytes: mediaMaxBytes,
    });
    const attachmentPlaceholder = attachmentPresentation.placeholder;
    const rawBody = text || attachmentPlaceholder;
    const quoteInfo = extractMSTeamsQuoteInfo(attachments);
    const from = activity.from;
    const conversation = activity.conversation;

    const attachmentTypes = attachments
      .map((att) => (typeof att.contentType === "string" ? att.contentType : undefined))
      .filter(Boolean)
      .slice(0, 3);
    const htmlSummary = summarizeMSTeamsHtmlAttachments(attachments);

    log.info("received message", {
      rawText: truncateUtf16Safe(rawText, 50),
      text: truncateUtf16Safe(text, 50),
      attachments: attachments.length,
      attachmentTypes,
      from: from?.id,
      conversation: conversation?.id,
    });
    if (htmlSummary) {
      log.debug?.("html attachment summary", htmlSummary);
    }

    if (!from?.id) {
      log.debug?.("skipping message without from.id");
      return;
    }

    // Teams conversation.id may include ";messageid=..." suffix - strip it for session key.
    const rawConversationId = conversation?.id ?? "";
    const conversationId = normalizeMSTeamsConversationId(rawConversationId);
    const conversationMessageId = extractMSTeamsConversationMessageId(rawConversationId);
    const conversationType = conversation?.conversationType ?? "personal";
    const teamId = activity.channelData?.team?.id;
    // For channel thread messages, resolve the thread root message ID so outbound
    // replies land in the correct thread. The root ID comes from the `messageid=`
    // portion of conversation.id (preferred) or from activity.replyToId.
    const threadId =
      conversationType === "channel"
        ? (conversationMessageId ?? activity.replyToId ?? undefined)
        : undefined;
    const conversationRef = buildStoredConversationReference({
      activity,
      conversationId,
      conversationType,
      teamId,
      threadId,
    });

    const allowTextCommands = core.channel.commands.shouldHandleTextCommands({
      cfg,
      surface: "msteams",
    });
    const isControlCommand =
      allowTextCommands && core.channel.commands.isControlCommandMessage(text, cfg);
    const {
      dmPolicy,
      senderId,
      senderName,
      pairing,
      isDirectMessage,
      channelGate,
      senderAccess,
      commandAccess,
      allowNameMatching,
      groupPolicy,
      channelIngress,
    } = await resolveMSTeamsSenderAccess({
      cfg,
      activity,
      hasControlCommand: isControlCommand,
    });
    const commandAuthorized = commandAccess.requested ? commandAccess.authorized : undefined;
    const effectiveDmAllowFrom = senderAccess.effectiveAllowFrom;
    const effectiveGroupAllowFrom = senderAccess.effectiveGroupAllowFrom;
    const isChannel = conversationType === "channel";
    const graphMediaFallbackResolved = resolveMSTeamsGraphMediaFallback(
      msteamsCfg?.graphMediaFallback,
    );

    const accessDecision = await evaluateMSTeamsInboundAccess({
      isDirectMessage,
      msteamsCfg,
      senderAccess,
      dmPolicy,
      senderId,
      senderName,
      effectiveDmAllowFrom,
      allowNameMatching,
      pairing,
      conversationStore,
      conversationId,
      conversationRef,
      groupPolicy,
      channelGate,
      effectiveGroupAllowFrom,
      commandAccess,
      log,
      logVerboseMessage,
    });
    if (accessDecision === "drop") {
      return;
    }

    const pollVote = extractMSTeamsPollVote(activity);
    if (pollVote) {
      try {
        const poll = await pollStore.recordVote({
          pollId: pollVote.pollId,
          voterId: senderId,
          selections: pollVote.selections,
        });
        if (!poll) {
          log.debug?.("poll vote ignored (poll not found)", {
            pollId: pollVote.pollId,
          });
        } else {
          log.info("recorded poll vote", {
            pollId: pollVote.pollId,
            voter: senderId,
            selections: pollVote.selections,
          });
        }
      } catch (err) {
        log.error("failed to record poll vote", {
          pollId: pollVote.pollId,
          error: formatUnknownError(err),
        });
      }
      return;
    }

    if (!rawBody) {
      log.debug?.("skipping empty message after stripping mentions");
      return;
    }

    const teamsFrom = isDirectMessage
      ? `msteams:${senderId}`
      : isChannel
        ? `msteams:channel:${conversationId}`
        : `msteams:group:${conversationId}`;
    const teamsTo = isDirectMessage ? `user:${senderId}` : `conversation:${conversationId}`;

    const route = core.channel.routing.resolveAgentRoute({
      cfg,
      channel: "msteams",
      teamId,
      peer: {
        kind: isDirectMessage ? "direct" : isChannel ? "channel" : "group",
        id: isDirectMessage ? senderId : conversationId,
      },
    });

    // Isolate channel thread sessions: each thread gets its own session key so
    // context does not bleed across threads. Prefer conversationMessageId (the
    // ;messageid= portion of conversation.id, i.e. the thread root) over
    // activity.replyToId (which may point to a non-root parent in deep threads).
    // DMs and group chats are unaffected — only channel thread replies fork.
    route.sessionKey = resolveMSTeamsRouteSessionKey({
      baseSessionKey: route.sessionKey,
      isChannel,
      conversationMessageId,
      replyToId: activity.replyToId,
    });

    const preview = sliceUtf16Safe(rawBody.replace(/\s+/g, " "), 0, 160);
    const inboundLabel = isDirectMessage
      ? `Teams DM from ${senderName}`
      : `Teams message in ${conversationType} from ${senderName}`;

    const enqueuePrimaryMessageSystemEvent = () =>
      core.system.enqueueSystemEvent(inboundLabel, {
        sessionKey: route.sessionKey,
        contextKey: `msteams:message:${conversationId}:${activity.id ?? "unknown"}`,
      });

    const channelId = conversationId;
    const { teamConfig, channelConfig } = channelGate;
    const { requireMention, replyStyle } = resolveMSTeamsReplyPolicy({
      isDirectMessage,
      globalConfig: msteamsCfg,
      teamConfig,
      channelConfig,
    });
    const timestamp = parseMSTeamsActivityTimestamp(activity.timestamp);
    const mentionDecision = resolveInboundMentionDecision({
      facts: {
        canDetectMention: true,
        wasMentioned: params.wasMentioned,
        implicitMentionKinds: params.implicitMentionKinds,
      },
      policy: {
        isGroup: !isDirectMessage,
        requireMention,
        allowTextCommands,
        hasControlCommand: isControlCommand,
        commandAuthorized: commandAuthorized === true,
      },
    });

    if (!isDirectMessage) {
      const mentioned = mentionDecision.effectiveWasMentioned;
      if (requireMention && mentionDecision.shouldSkip) {
        log.debug?.("skipping message (mention required)", {
          teamId,
          channelId,
          requireMention,
          mentioned,
        });
        enqueuePrimaryMessageSystemEvent();
        createChannelHistoryWindow({ historyMap: conversationHistories }).record({
          historyKey: conversationId,
          limit: historyLimit,
          entry: {
            sender: senderName,
            body: rawBody,
            timestamp: timestamp?.getTime(),
            messageId: activity.id ?? undefined,
          },
        });
        return;
      }
    }
    enqueuePrimaryMessageSystemEvent();

    // Team identity: `channelData.team.id` is the raw Bot Framework team id,
    // not a valid Graph AAD group GUID. Resolve the AAD group id once per
    // activity — directly off `channelData.team.aadGroupId` when the
    // activity already carries it, else lazily via Graph `getTeamDetails`
    // (cached by `team-identity.ts`, so every downstream consumer below that
    // calls `resolveTeamAadGroupId` shares the same single Graph round-trip).
    const activityTeamAadGroupId = activity.channelData?.team?.aadGroupId;
    // Created lazily on first use: an eager deadline would count unrelated
    // preprocessing time below against identity resolution's 10s budget.
    let teamIdentityDeadline: MSTeamsRequestDeadline | undefined;
    // Always a function (never `undefined`) so callers can invoke it
    // unconditionally; non-channel activities have no team to resolve, so it
    // resolves to `undefined` without ever reaching Graph.
    const resolveTeamAadGroupId = (): Promise<string | undefined> => {
      if (!teamId) {
        return Promise.resolve(undefined);
      }
      teamIdentityDeadline ??= createMSTeamsInboundDeadline();
      return resolveTeamGroupId({
        conversationTeamId: teamId,
        aadGroupId: activityTeamAadGroupId,
        getTeamDetails: context.getTeamDetails,
        deadline: teamIdentityDeadline,
      });
    };

    const { graphConversationId, mediaPayload, agentBody } =
      await resolveMSTeamsInboundMediaContext({
        isDirectMessage,
        conversationId,
        fromAadObjectId: from.aadObjectId,
        appId,
        conversationStore,
        conversationRef,
        tokenProvider,
        log,
        attachments,
        htmlSummary: htmlSummary ?? undefined,
        mediaMaxBytes,
        mediaAllowHosts: msteamsCfg?.mediaAllowHosts,
        mediaAuthAllowHosts: msteamsCfg?.mediaAuthAllowHosts,
        conversationType,
        conversationMessageId: conversationMessageId ?? undefined,
        serviceUrl: activity.serviceUrl,
        activity: {
          id: activity.id,
          replyToId: activity.replyToId,
          channelData: activity.channelData,
        },
        graphMediaFallbackResolved,
        activityTeamAadGroupId,
        resolveTeamAadGroupId,
        preserveFilenames: (cfg as { media?: { preserveFilenames?: boolean } }).media
          ?.preserveFilenames,
        rawBody,
        attachmentPlaceholder,
        expectedMediaCount: attachmentPresentation.expectedMediaCount,
      });

    const { threadContext, quoteSenderId, quoteSenderName } = await resolveMSTeamsThreadContext({
      tokenProvider,
      resolveTeamAadGroupId,
      conversationId,
      threadId,
      activityId: activity.id,
      isChannel,
      teamId,
      groupPolicy,
      effectiveGroupAllowFrom,
      allowNameMatching,
      contextVisibilityMode,
      sessionKey: route.sessionKey,
      quoteInfo,
      log,
    });

    const envelopeFrom = isDirectMessage ? senderName : conversationType;
    const { envelopeOptions, previousTimestamp } = resolveInboundSessionEnvelopeContext({
      cfg,
      agentId: route.agentId,
      sessionKey: route.sessionKey,
    });
    const body = core.channel.reply.formatAgentEnvelope({
      channel: "Teams",
      from: envelopeFrom,
      timestamp,
      previousTimestamp,
      envelope: envelopeOptions,
      body: agentBody,
    });
    let combinedBody = body;
    const isRoomish = !isDirectMessage;
    const historyKey = isRoomish ? conversationId : undefined;
    if (isRoomish && historyKey) {
      const channelHistory = createChannelHistoryWindow({ historyMap: conversationHistories });
      combinedBody = channelHistory.buildPendingContext({
        historyKey,
        limit: historyLimit,
        currentMessage: combinedBody,
        formatEntry: (entry) =>
          core.channel.reply.formatAgentEnvelope({
            channel: "Teams",
            from: conversationType,
            timestamp: entry.timestamp,
            body: `${entry.sender}: ${entry.body}${entry.messageId ? ` [id:${entry.messageId}]` : ""}`,
            envelope: envelopeOptions,
          }),
      });
    }

    const inboundHistory =
      isRoomish && historyKey && historyLimit > 0
        ? createChannelHistoryWindow({ historyMap: conversationHistories }).buildInboundHistory({
            historyKey,
            limit: historyLimit,
          })
        : undefined;
    const commandBody = text.trim();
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
    // Prepend thread history to the agent body so the agent has full thread context.
    const bodyForAgent = threadContext
      ? `[Thread history]\n${threadContext}\n[/Thread history]\n\n${agentBody}`
      : agentBody;

    const quoteBody = await resolveMSTeamsFullQuoteBody({
      isDirectMessage,
      quoteInfo,
      tokenProvider,
      graphConversationId,
      log,
    });

    await dispatchMSTeamsTurn({
      cfg,
      runtime,
      appId,
      app,
      tokenProvider,
      textLimit,
      log,
      logVerboseMessage,
      context,
      activity,
      isChannel,
      isDirectMessage,
      isRoomish,
      activityTeamAadGroupId,
      resolveTeamAadGroupId,
      channelIngress,
      contextVisibilityMode,
      quoteInfo,
      quoteBody,
      quoteSenderAllowed,
      preview,
      timestamp,
      teamsFrom,
      teamsTo,
      senderId,
      senderName,
      conversationId,
      envelopeFrom,
      teamId,
      conversationType,
      route,
      combinedBody,
      bodyForAgent,
      inboundHistory,
      rawBody,
      commandBody,
      mentionEffectiveWasMentioned: mentionDecision.effectiveWasMentioned,
      commandAuthorized: commandAuthorized === true,
      mediaPayload,
      sharePointSiteId: msteamsCfg?.sharePointSiteId,
      conversationRef,
      replyStyle,
      isRoomishHistoryKey: historyKey,
      conversationHistories,
      historyLimit,
      turnAdoptionLifecycle,
    });
  };

  const inboundDebouncer = core.channel.debounce.createInboundDebouncer<MSTeamsDebounceEntry>({
    debounceMs: inboundDebounceMs,
    buildKey: (entry) => {
      const conversationId = normalizeMSTeamsConversationId(
        entry.context.activity.conversation?.id ?? "",
      );
      const senderId =
        entry.context.activity.from?.aadObjectId ?? entry.context.activity.from?.id ?? "";
      if (!senderId || !conversationId) {
        return null;
      }
      return `msteams:${appId}:${conversationId}:${senderId}`;
    },
    shouldDebounce: (entry) => {
      if (!entry.text.trim()) {
        return false;
      }
      if (entry.attachments.length > 0) {
        return false;
      }
      return !core.channel.commands.isControlCommandMessage(entry.text, cfg);
    },
    // No per-entry admission signal is wired here: a durable ingress turn
    // adopts via the resolveTurn `replyOptions` lifecycle binding below, so
    // the generic debounce lifecycle resolves at completion like the
    // pre-contract `await`-to-completion behavior it replaces.
    onFlush: (entries, createFlush) =>
      createFlush({
        dispatch: async () => {
          const last = entries.at(-1);
          if (!last) {
            return;
          }
          if (entries.length === 1) {
            await handleTeamsMessageNow(last);
            return;
          }
          const combinedText = entries
            .map((entry) => entry.text)
            .filter(Boolean)
            .join("\n");
          if (!combinedText.trim()) {
            return;
          }
          const combinedRawText = entries
            .map((entry) => entry.rawText)
            .filter(Boolean)
            .join("\n");
          const wasMentioned = entries.some((entry) => entry.wasMentioned);
          const implicitMentionKinds = entries.flatMap((entry) => entry.implicitMentionKinds);
          await handleTeamsMessageNow({
            context: last.context,
            rawText: combinedRawText,
            text: combinedText,
            attachments: [],
            wasMentioned,
            implicitMentionKinds,
            turnAdoptionLifecycle: last.turnAdoptionLifecycle,
          });
        },
      }),
    onError: (err) => {
      runtime.error(`msteams debounce flush failed: ${formatUnknownError(err)}`);
    },
  });

  return async function handleTeamsMessage(
    context: MSTeamsTurnContext,
    turnAdoptionLifecycle?: MSTeamsIngressLifecycle,
  ) {
    const activity = context.activity;
    const attachments = Array.isArray(activity.attachments)
      ? (activity.attachments as MSTeamsAttachmentLike[])
      : [];
    const rawText = activity.text?.trim() ?? "";
    const htmlText = extractTextFromHtmlAttachments(attachments);
    const valueText =
      rawText || htmlText ? "" : serializeMSTeamsAdaptiveCardActionValue(activity.value);
    const text = stripMSTeamsMentionTags(rawText || htmlText || valueText || "");
    const wasMentioned = wasMSTeamsBotMentioned(activity);
    const conversationId = normalizeMSTeamsConversationId(activity.conversation?.id ?? "");
    const replyToId = activity.replyToId ?? undefined;
    const implicitMentionKinds: Array<"reply_to_bot"> =
      conversationId &&
      replyToId &&
      (await wasMSTeamsMessageSentWithPersistence({ conversationId, messageId: replyToId }))
        ? ["reply_to_bot"]
        : [];

    await inboundDebouncer.enqueue({
      context,
      rawText,
      text,
      attachments,
      wasMentioned,
      implicitMentionKinds,
      turnAdoptionLifecycle,
    });
  };
}
