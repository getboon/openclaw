// Telegram plugin module implements the status-reaction / reply-fence /
// turn-adoption lifecycle for dispatchTelegramMessage: the ack-reaction
// finalize sequence, the reply-fence supersession check every sender reads
// before delivering, and the single canonical adoption lifecycle shared by
// the reply dispatcher and the inbound-event adapter.
import { DEFAULT_TIMING } from "openclaw/plugin-sdk/channel-feedback";
import { sleepWithAbort } from "openclaw/plugin-sdk/runtime-env";
import type { TelegramMessageContext } from "./bot-message-context.js";
import type { TelegramDispatchTurnState } from "./bot-message-dispatch.turn-state.js";
import { getTelegramSequentialKey } from "./sequential-key.js";
import {
  beginTelegramReplyFence,
  buildTelegramNonInterruptingReplyFenceKey,
  buildTelegramReplyFenceLaneKey,
  endTelegramReplyFence,
  isTelegramReplyFenceSuperseded,
  releaseTelegramReplyFenceAbortController,
  resolveTelegramReplyFenceKey,
  shouldSupersedeTelegramReplyFence,
  supersedeTelegramReplyFence,
} from "./telegram-reply-fence.js";

export function createTelegramTurnLifecycle(
  state: TelegramDispatchTurnState,
  deps: {
    context: TelegramMessageContext;
    ctxPayload: TelegramMessageContext["ctxPayload"];
    msg: TelegramMessageContext["msg"];
    chatId: TelegramMessageContext["chatId"];
    threadSpec: TelegramMessageContext["threadSpec"];
    route: TelegramMessageContext["route"];
    reactionApi: TelegramMessageContext["reactionApi"];
    statusReactionController: TelegramMessageContext["statusReactionController"];
    turnAbortSignal?: AbortSignal;
    onTurnAdopted?: () => void | Promise<void>;
    onTurnDeferred?: () => void;
    onTurnAbandoned?: () => void;
  },
) {
  const {
    context,
    ctxPayload,
    msg,
    chatId,
    threadSpec,
    route,
    reactionApi,
    statusReactionController,
    turnAbortSignal,
    onTurnAdopted,
    onTurnDeferred,
    onTurnAbandoned,
  } = deps;

  // Retired config toggle (messages.removeAckAfterReply, messages.statusReactions.timing);
  // every channel now keeps the ack reaction and uses the fixed default timing, matching
  // whatsapp's hardcoded removeAfterReply: false.
  const removeAckAfterReply = false;
  const statusReactionTiming = DEFAULT_TIMING;
  const clearTelegramStatusReaction = async () => {
    if (!msg.message_id || !reactionApi) {
      return;
    }
    await reactionApi(chatId, msg.message_id, []);
  };
  const finalizeTelegramStatusReaction = async (params: {
    outcome: "done" | "error";
    hasFinalResponse: boolean;
  }) => {
    if (!statusReactionController) {
      return;
    }
    if (params.outcome === "done") {
      await statusReactionController.setDone();
      if (removeAckAfterReply) {
        await sleepWithAbort(statusReactionTiming.doneHoldMs);
        await clearTelegramStatusReaction();
      } else {
        await statusReactionController.restoreInitial();
      }
      return;
    }
    await statusReactionController.setError();
    if (params.hasFinalResponse) {
      if (removeAckAfterReply) {
        await sleepWithAbort(statusReactionTiming.errorHoldMs);
        await clearTelegramStatusReaction();
      } else {
        await statusReactionController.restoreInitial();
      }
      return;
    }
    if (removeAckAfterReply) {
      await sleepWithAbort(statusReactionTiming.errorHoldMs);
    }
    await statusReactionController.restoreInitial();
  };
  const replyFenceKey = resolveTelegramReplyFenceKey({
    ctxPayload,
    chatId,
    threadSpec,
  });
  const replyFenceLaneKey = getTelegramSequentialKey({
    message: msg,
    ...(context.primaryCtx.me ? { me: context.primaryCtx.me } : {}),
  });
  const scopedReplyFenceLaneKey = buildTelegramReplyFenceLaneKey({
    accountId: route.accountId,
    sequentialKey: replyFenceLaneKey,
  });
  state.activeReplyFenceKey = replyFenceKey.activeKey;
  const replyAbortController = new AbortController();
  const replyAbortSignal = turnAbortSignal
    ? AbortSignal.any([replyAbortController.signal, turnAbortSignal])
    : replyAbortController.signal;
  // Queued source dispatches release their generation before admission but retain this controller.
  // Its aborted bit preserves supersession across the later async adoption handoff.
  const isDispatchSuperseded = () =>
    replyAbortController.signal.aborted ||
    (state.replyFenceGeneration !== undefined &&
      isTelegramReplyFenceSuperseded({
        key: state.activeReplyFenceKey,
        generation: state.replyFenceGeneration,
      }));
  const releaseReplyFence = () => {
    if (state.replyFenceGeneration === undefined) {
      return;
    }
    endTelegramReplyFence(
      state.activeReplyFenceKey,
      state.replyAbortControllerQueued ? undefined : replyAbortController,
    );
    state.replyFenceGeneration = undefined;
  };
  const adoptReplyTurn = async () => {
    // Fence abort and supersession authority end at adoption. Core (queue
    // interrupt mode / reply-run registry abort) owns adopted runs.
    await onTurnAdopted?.();
    releaseReplyFence();
    releaseTelegramReplyFenceAbortController(state.activeReplyFenceKey, replyAbortController);
  };
  // Single canonical adoption lifecycle shared by the reply dispatcher
  // (replyOptions.turnAdoptionLifecycle) and the inbound-event adapter
  // (resolveTurn().runDispatchLifecycle), per TurnAdoptionLifecycle's own
  // contract as the one surface for durable ingress + reply-lane transfer.
  const turnAdoptionLifecycle = {
    onAdopted: adoptReplyTurn,
    onDeferred: () => {
      // Preserve supersession across the async adoption handoff: a queued
      // dispatch keeps its abort controller alive past fence release.
      state.replyAbortControllerQueued = true;
      onTurnDeferred?.();
    },
    onAbandoned: () => {
      onTurnAbandoned?.();
    },
    onSettled: () => {
      state.replyAbortControllerQueued = false;
      releaseTelegramReplyFenceAbortController(state.activeReplyFenceKey, replyAbortController);
    },
  };
  const beginReplyFenceForDispatch = () => {
    const supersedeReplyFence = shouldSupersedeTelegramReplyFence(ctxPayload);
    state.activeReplyFenceKey = supersedeReplyFence
      ? replyFenceKey.activeKey
      : buildTelegramNonInterruptingReplyFenceKey({
          activeKey: replyFenceKey.activeKey,
          laneKey: scopedReplyFenceLaneKey,
        });
    // Ambient room-event work uses a separate fence key. Any non-room-event
    // inbound may cancel it without owning abort authority over adopted user turns.
    const isRoomEvent = ctxPayload.InboundEventKind === "room_event";
    if (!isRoomEvent) {
      supersedeTelegramReplyFence(replyFenceKey.roomEventKey);
    }
    state.replyFenceGeneration = beginTelegramReplyFence({
      key: state.activeReplyFenceKey,
      supersede: supersedeReplyFence,
      abortController: replyAbortController,
      laneKey: scopedReplyFenceLaneKey,
    });
  };

  return {
    removeAckAfterReply,
    clearTelegramStatusReaction,
    finalizeTelegramStatusReaction,
    replyAbortSignal,
    isDispatchSuperseded,
    releaseReplyFence,
    turnAdoptionLifecycle,
    beginReplyFenceForDispatch,
  };
}
