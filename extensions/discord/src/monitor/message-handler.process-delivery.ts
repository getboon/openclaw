// Discord plugin module owns per-payload final delivery decisions, fallback-only-tool-warning
// suppression, and draft/live-preview finalization for one processed message.
import type { APIAllowedMentions } from "discord-api-types/v10";
import {
  defineFinalizableLivePreviewAdapter,
  deliverWithFinalizableLivePreviewAdapter,
  resolveTranscriptBackedChannelFinalText,
} from "openclaw/plugin-sdk/channel-outbound";
import type { resolveAgentScopedOutboundMediaAccess } from "openclaw/plugin-sdk/media-runtime";
import {
  buildTtsSupplementMediaPayload,
  getReplyPayloadTtsSupplement,
  resolveSendableOutboundReplyParts,
} from "openclaw/plugin-sdk/reply-payload";
import type { ReplyDispatchKind, ReplyPayload } from "openclaw/plugin-sdk/reply-runtime";
import { danger, logVerbose } from "openclaw/plugin-sdk/runtime-env";
import { chunkDiscordTextWithMode } from "../chunk.js";
import { discordTextHasBroadcastMention } from "../mentions.js";
import { editMessageDiscord } from "../send.messages.js";
import type { DiscordMessageEdit } from "../send.types.js";
import type { createDiscordDraftPreviewController } from "./message-handler.draft-preview.js";
import type { DiscordMessagePreflightContext } from "./message-handler.preflight.js";
import type { createDiscordMessageReactionRuntime } from "./message-handler.process-reactions.js";
import type { createDiscordMessageReplyRuntime } from "./message-handler.process-reply-runtime.js";
import { formatDiscordReasoningQuote } from "./message-handler.process-reply-runtime.js";
import type { createDiscordMessageActiveThreadRoute } from "./message-handler.process-thread-route.js";
import {
  deliverDiscordReply,
  formatDiscordReplyDeliveryFailure,
  formatDiscordReplySkip,
} from "./reply-delivery.js";
import { sanitizeDiscordFrontChannelReplyPayloads } from "./reply-safety.js";

const TARGETED_ONLY_ALLOWED_MENTIONS = {
  parse: ["users", "roles"],
} as APIAllowedMentions; // SAFETY: the literal array widens to string[]; both values are exact AllowedMentionsTypes enum members.

function isProcessAborted(abortSignal?: AbortSignal): boolean {
  return Boolean(abortSignal?.aborted);
}

export type DiscordMessageProcessObserver = {
  onFinalReplyStart?: () => void;
  onFinalReplyDelivered?: () => void;
  onReplyPlanResolved?: (params: { createdThreadId?: string; sessionKey?: string }) => void;
};

type DiscordProviderDeliveryInfo = {
  kind: ReplyDispatchKind;
  bindPendingFinalDelivery?: <T extends ReplyPayload>(payload: T) => T;
  onPlatformSendDispatch: () => Promise<void>;
  assertPlatformSendAuthorized: () => void;
};

type ReplyRuntimeHandles = ReturnType<typeof createDiscordMessageReplyRuntime>;
type ReactionRuntimeHandles = ReturnType<typeof createDiscordMessageReactionRuntime>;
type ActiveThreadRouteHandles = ReturnType<typeof createDiscordMessageActiveThreadRoute>;

export function createDiscordMessagePayloadDeliveryRuntime(params: {
  ctx: DiscordMessagePreflightContext;
  observer?: DiscordMessageProcessObserver;
  sessionKey?: string;
  messageSid?: string;
  mediaAccess: ReturnType<typeof resolveAgentScopedOutboundMediaAccess>;
  isRoomEvent: boolean;
  configuredTypingMode: string | undefined;
  isFallbackOnlyToolWarningFinal: (payload: ReplyPayload) => boolean;
  draftPreview: ReturnType<typeof createDiscordDraftPreviewController>;
  replyReference: ActiveThreadRouteHandles["replyReference"];
  reactions: Pick<ReactionRuntimeHandles, "deliveryRest" | "controller">;
  replyPipeline: ReplyRuntimeHandles["replyPipeline"];
  tableMode: ReplyRuntimeHandles["tableMode"];
  maxLinesPerMessage: ReplyRuntimeHandles["maxLinesPerMessage"];
  chunkMode: ReplyRuntimeHandles["chunkMode"];
  resolveCurrentTurnTranscriptFinalText: ReplyRuntimeHandles["resolveCurrentTurnTranscriptFinalText"];
  getDeliverTarget: () => string;
  getDeliverChannelId: () => string;
  markDispatchErrored: () => void;
}) {
  const { ctx, draftPreview, replyReference } = params;
  const { cfg, accountId, token, runtime, textLimit, replyToMode, message, threadBindings } = ctx;

  let finalReplyStartNotified = false;
  let userFacingFinalDelivered = false;
  let userFacingFinalDeliveryFailed = false;
  let pendingToolWarningFinal:
    | { payload: ReplyPayload; info: DiscordProviderDeliveryInfo }
    | undefined;
  // Set when a progress draft collapses: the draft message deletes once the
  // final answer has actually delivered.
  let clearProgressDraftAfterFinalDelivery = false;
  let replyLifecycleStarted = false;

  const notifyFinalReplyStart = () => {
    if (finalReplyStartNotified) {
      return;
    }
    finalReplyStartNotified = true;
    draftPreview.markFinalReplyStarted();
    params.observer?.onFinalReplyStart?.();
  };

  const markFinalReplyDelivered = (isError = false) => {
    draftPreview.markFinalReplyDelivered(isError);
    if (!isError) {
      userFacingFinalDelivered = true;
      userFacingFinalDeliveryFailed = false;
      pendingToolWarningFinal = undefined;
      params.observer?.onFinalReplyDelivered?.();
    }
  };

  const resetDeliveryState = () => {
    finalReplyStartNotified = false;
    userFacingFinalDelivered = false;
    userFacingFinalDeliveryFailed = false;
    pendingToolWarningFinal = undefined;
    clearProgressDraftAfterFinalDelivery = false;
  };

  const onDiscordReplyStart = async () => {
    if (isProcessAborted(ctx.abortSignal)) {
      return;
    }
    replyLifecycleStarted = true;
    await params.replyPipeline.typingCallbacks?.onReplyStart();
    await params.reactions.controller.setThinking();
  };

  const deliverDiscordPayload = async (
    payload: ReplyPayload,
    info: DiscordProviderDeliveryInfo,
    options?: {
      allowFallbackOnlyToolWarning?: boolean;
      allowProgressBlock?: boolean;
    },
  ) => {
    if (isProcessAborted(ctx.abortSignal)) {
      // Surface so operators don't chase missing replies when an abort
      // drops a model-produced text payload.
      logVerbose(
        formatDiscordReplySkip({
          kind: info.kind,
          reason: "aborted before delivery",
          target: params.getDeliverTarget(),
          sessionKey: params.sessionKey,
        }),
      );
      return { visibleReplySent: false };
    }
    const isFinal = info.kind === "final";
    if (payload.isReasoning) {
      const raw = (payload.text ?? "").trim();
      const body = raw.startsWith("Reasoning:\n") ? raw.slice("Reasoning:\n".length).trim() : raw;
      if (!body) {
        return { visibleReplySent: false };
      }
      const chunkLimit = Math.max(256, Math.min(textLimit, 2000) - 8);
      const chunks = chunkDiscordTextWithMode(body, {
        maxChars: chunkLimit,
        maxLines: params.maxLinesPerMessage,
        chunkMode: params.chunkMode,
      });
      const replies = (chunks.length ? chunks : [body])
        .map((chunk) => formatDiscordReasoningQuote(chunk))
        .filter((quote): quote is string => Boolean(quote))
        .map((quote) => Object.assign({}, payload, { text: quote, isReasoning: undefined }));
      if (!replies.length) {
        return { visibleReplySent: false };
      }
      const result = await deliverDiscordReply({
        cfg,
        replies,
        target: params.getDeliverTarget(),
        token,
        accountId,
        rest: params.reactions.deliveryRest,
        runtime,
        replyToId: replyReference.use(),
        replyToMode,
        textLimit,
        maxLinesPerMessage: params.maxLinesPerMessage,
        tableMode: params.tableMode,
        chunkMode: params.chunkMode,
        sessionKey: params.sessionKey,
        threadBindings,
        mediaAccess: params.mediaAccess,
        kind: "block",
        bindPendingFinalDelivery: info.bindPendingFinalDelivery,
        onPlatformSendDispatch: info.onPlatformSendDispatch,
        assertPlatformSendAuthorized: info.assertPlatformSendAuthorized,
      });
      if (result.visibleReplySent) {
        replyReference.markSent();
      }
      return result;
    }
    if (
      isFinal &&
      !options?.allowFallbackOnlyToolWarning &&
      params.isFallbackOnlyToolWarningFinal(payload)
    ) {
      if (
        !userFacingFinalDelivered &&
        (!finalReplyStartNotified || userFacingFinalDeliveryFailed)
      ) {
        pendingToolWarningFinal = { payload, info };
      }
      return { visibleReplySent: false };
    }
    if (isFinal) {
      draftPreview.markFinalReplyStarted();
    }
    const finalText =
      isFinal && typeof payload.text === "string"
        ? await resolveTranscriptBackedChannelFinalText({
            finalText: payload.text,
            resolveCandidateText: params.resolveCurrentTurnTranscriptFinalText,
          })
        : payload.text;
    const effectivePayload = finalText !== payload.text ? { ...payload, text: finalText } : payload;
    const [deliverablePayload] = sanitizeDiscordFrontChannelReplyPayloads([effectivePayload], {
      kind: info.kind,
    });
    if (!deliverablePayload) {
      logVerbose(
        formatDiscordReplySkip({
          kind: info.kind,
          reason: "internal-only payload",
          target: params.getDeliverTarget(),
          sessionKey: params.sessionKey,
        }),
      );
      return { visibleReplySent: false };
    }
    if (
      isFinal &&
      !replyLifecycleStarted &&
      !params.isRoomEvent &&
      params.configuredTypingMode !== "never"
    ) {
      // Fast replies can bypass the normal resolver lifecycle. Start feedback
      // only after a deliverable final survives every suppression boundary.
      await onDiscordReplyStart();
    }
    const draftStream = draftPreview.draftStream;
    if (
      draftStream &&
      draftPreview.isProgressMode &&
      info.kind === "block" &&
      !options?.allowProgressBlock
    ) {
      const reply = resolveSendableOutboundReplyParts(deliverablePayload);
      if (!reply.hasMedia && !deliverablePayload.isError) {
        return { visibleReplySent: false };
      }
    }
    const shouldCollapseProgressDraft =
      draftStream &&
      isFinal &&
      draftPreview.isProgressMode &&
      !deliverablePayload.isError &&
      draftPreview.hasProgressDraftToCollapse;
    if (shouldCollapseProgressDraft && draftStream) {
      await draftPreview.flush();
      // The working draft deletes once the final answer lands, so busy channels
      // keep no orphaned tool log above the reply. Error finals skip this and
      // keep the draft as the visible record of the failed turn.
      clearProgressDraftAfterFinalDelivery = true;
      // Fall through to the generic fresh send below for the final itself.
    }
    const shouldFinalizeDraftPreview =
      draftStream && isFinal && !draftPreview.isProgressMode && !deliverablePayload.isError;
    if (shouldFinalizeDraftPreview) {
      const ttsSupplement = getReplyPayloadTtsSupplement(deliverablePayload);
      const previewReplyToId = replyReference.peek();

      const result = await deliverWithFinalizableLivePreviewAdapter({
        kind: info.kind,
        payload: deliverablePayload,
        adapter: defineFinalizableLivePreviewAdapter({
          draft: {
            flush: () => draftPreview.flush(),
            clear: () => draftStream.clear(),
            discardPending: () => draftStream.discardPending(),
            seal: () => draftStream.seal(),
            id: draftStream.messageId,
          },
          buildFinalEdit: (): DiscordMessageEdit | undefined => {
            // Final replies need MESSAGE_CREATE so Discord advances unread state.
            // Editing the preview only emits MESSAGE_UPDATE and can stay unnoticed.
            return undefined;
          },
          editFinal: async (previewMessageId, edit) => {
            if (isProcessAborted(ctx.abortSignal)) {
              throw new Error("process aborted");
            }
            notifyFinalReplyStart();
            await editMessageDiscord(params.getDeliverChannelId(), previewMessageId, edit, {
              cfg,
              accountId,
              rest: params.reactions.deliveryRest,
            });
          },
          onPreviewFinalized: () => {
            markFinalReplyDelivered();
            draftPreview.markPreviewFinalized();
            replyReference.markSent();
          },
          buildSupplementalPayload: () =>
            ttsSupplement ? buildTtsSupplementMediaPayload(deliverablePayload) : undefined,
          deliverSupplemental: async (supplementalPayload) => {
            if (isProcessAborted(ctx.abortSignal)) {
              return false;
            }
            const supplementalReplyToId =
              previewReplyToId ??
              replyReference.peek() ??
              (replyToMode === "all"
                ? typeof message.id === "string" && message.id
                  ? message.id
                  : params.messageSid
                : undefined);
            await deliverDiscordReply({
              cfg,
              replies: [supplementalPayload],
              target: params.getDeliverTarget(),
              token,
              accountId,
              rest: params.reactions.deliveryRest,
              runtime,
              replyToId: supplementalReplyToId,
              replyToMode,
              textLimit,
              maxLinesPerMessage: params.maxLinesPerMessage,
              tableMode: params.tableMode,
              chunkMode: params.chunkMode,
              sessionKey: params.sessionKey,
              threadBindings,
              mediaAccess: params.mediaAccess,
              kind: info.kind,
            });
            return true;
          },
          logPreviewEditFailure: (err) => {
            logVerbose(
              `discord: preview final edit failed; falling back to standard send (${String(err)})`,
            );
          },
        }),
        deliverNormally: async () => {
          if (isProcessAborted(ctx.abortSignal)) {
            return false;
          }
          const fallbackPayload =
            ttsSupplement &&
            ttsSupplement.visibleTextAlreadyDelivered !== true &&
            !deliverablePayload.text?.trim()
              ? { ...deliverablePayload, text: ttsSupplement.spokenText }
              : deliverablePayload;
          // Fresh bot messages parse broadcasts by default. Preserve intended
          // user/role pings without escalating @everyone or @here.
          const allowedMentions = discordTextHasBroadcastMention(fallbackPayload.text ?? "")
            ? TARGETED_ONLY_ALLOWED_MENTIONS
            : undefined;
          const replyToId = replyReference.use();
          notifyFinalReplyStart();
          const deliveryResult = await deliverDiscordReply({
            cfg,
            replies: [fallbackPayload],
            target: params.getDeliverTarget(),
            token,
            accountId,
            rest: params.reactions.deliveryRest,
            runtime,
            replyToId,
            replyToMode,
            textLimit,
            maxLinesPerMessage: params.maxLinesPerMessage,
            tableMode: params.tableMode,
            chunkMode: params.chunkMode,
            sessionKey: params.sessionKey,
            threadBindings,
            allowedMentions,
            mediaAccess: params.mediaAccess,
            kind: info.kind,
            bindPendingFinalDelivery: info.bindPendingFinalDelivery,
            onPlatformSendDispatch: info.onPlatformSendDispatch,
            assertPlatformSendAuthorized: info.assertPlatformSendAuthorized,
          });
          return deliveryResult.visibleReplySent;
        },
        onNormalDelivered: () => {
          markFinalReplyDelivered();
          replyReference.markSent();
        },
      });
      if (result.kind !== "normal-skipped") {
        return { visibleReplySent: true };
      }
    }
    if (isProcessAborted(ctx.abortSignal)) {
      // Mirror the entry-point abort log so a mid-deliver abort (after
      // the preview path bowed out) does not silently drop the reply.
      logVerbose(
        formatDiscordReplySkip({
          kind: info.kind,
          reason: "aborted before delivery",
          target: params.getDeliverTarget(),
          sessionKey: params.sessionKey,
        }),
      );
      return { visibleReplySent: false };
    }

    const replyToId = replyReference.use();
    if (isFinal) {
      notifyFinalReplyStart();
    }
    const result = await deliverDiscordReply({
      cfg,
      replies: [deliverablePayload],
      target: params.getDeliverTarget(),
      token,
      accountId,
      rest: params.reactions.deliveryRest,
      runtime,
      replyToId,
      replyToMode,
      textLimit,
      maxLinesPerMessage: params.maxLinesPerMessage,
      tableMode: params.tableMode,
      chunkMode: params.chunkMode,
      sessionKey: params.sessionKey,
      threadBindings,
      mediaAccess: params.mediaAccess,
      kind: info.kind,
      bindPendingFinalDelivery: info.bindPendingFinalDelivery,
      onPlatformSendDispatch: info.onPlatformSendDispatch,
      assertPlatformSendAuthorized: info.assertPlatformSendAuthorized,
    });
    if (!result.visibleReplySent) {
      return result;
    }
    replyReference.markSent();
    if (isFinal) {
      markFinalReplyDelivered(deliverablePayload.isError === true);
      if (deliverablePayload.isError !== true && clearProgressDraftAfterFinalDelivery) {
        clearProgressDraftAfterFinalDelivery = false;
        // Commit only after Discord accepted the final. A failed send leaves
        // the draft intact as the visible record for the queued retry.
        draftPreview.markProgressDraftCollapsed();
        // Delete the working draft only after the final landed so a failed
        // send never erases the only visible record of the turn.
        await draftStream?.discardPending();
        await draftStream?.clear();
      }
    }
    return result;
  };

  const onDiscordDeliveryError = (err: unknown, info: { kind: string }) => {
    if (info.kind === "final" && finalReplyStartNotified && !userFacingFinalDelivered) {
      userFacingFinalDeliveryFailed = true;
    }
    runtime.error(
      danger(
        formatDiscordReplyDeliveryFailure({
          kind: info.kind,
          err,
          target: params.getDeliverTarget(),
          sessionKey: params.sessionKey,
        }),
      ),
    );
  };

  const deliverPendingToolWarningFinalIfNeeded = async () => {
    if (!pendingToolWarningFinal || userFacingFinalDelivered || isProcessAborted(ctx.abortSignal)) {
      return undefined;
    }
    const pending = pendingToolWarningFinal;
    pendingToolWarningFinal = undefined;
    try {
      return await deliverDiscordPayload(pending.payload, pending.info, {
        allowFallbackOnlyToolWarning: true,
      });
    } catch (err) {
      params.markDispatchErrored();
      onDiscordDeliveryError(err, pending.info);
      return { visibleReplySent: false };
    }
  };

  return {
    deliverDiscordPayload,
    onDiscordDeliveryError,
    deliverPendingToolWarningFinalIfNeeded,
    onReplyStart: onDiscordReplyStart,
    resetDeliveryState,
    markFinalReplyDelivered,
    get userFacingFinalDelivered() {
      return userFacingFinalDelivered;
    },
  };
}
