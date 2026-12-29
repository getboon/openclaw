// Msteams plugin module implements inbound access decision behavior.
import { formatAllowlistMatchMeta } from "openclaw/plugin-sdk/allow-from";
import { logInboundDrop } from "openclaw/plugin-sdk/channel-inbound";
import type {
  MSTeamsConversationStore,
  StoredConversationReference,
} from "../conversation-store.js";
import { formatUnknownError } from "../errors.js";
import type { MSTeamsMonitorLogger } from "../monitor-types.js";
import { resolveMSTeamsAllowlistMatch } from "../policy.js";
import { formatMSTeamsSenderReason, type resolveMSTeamsSenderAccess } from "./access.js";

type MSTeamsSenderAccessResolution = Awaited<ReturnType<typeof resolveMSTeamsSenderAccess>>;

/**
 * Applies the same DM/group allowlist and control-command gates, drop
 * logging, and pairing-request side effects the inline handler used to run
 * before dispatching to the agent. Returns "drop" when the caller must stop
 * processing the message, or "continue" once the conversation reference has
 * been persisted.
 */
export async function resolveMSTeamsInboundAccessDecision(params: {
  isDirectMessage: boolean;
  msteamsCfgConfigured: boolean;
  senderAccess: MSTeamsSenderAccessResolution["senderAccess"];
  dmPolicy: MSTeamsSenderAccessResolution["dmPolicy"];
  groupPolicy: MSTeamsSenderAccessResolution["groupPolicy"];
  channelGate: MSTeamsSenderAccessResolution["channelGate"];
  commandAccess: MSTeamsSenderAccessResolution["commandAccess"];
  effectiveDmAllowFrom: MSTeamsSenderAccessResolution["senderAccess"]["effectiveAllowFrom"];
  effectiveGroupAllowFrom: MSTeamsSenderAccessResolution["senderAccess"]["effectiveGroupAllowFrom"];
  senderId: MSTeamsSenderAccessResolution["senderId"];
  senderName: MSTeamsSenderAccessResolution["senderName"];
  allowNameMatching: MSTeamsSenderAccessResolution["allowNameMatching"];
  conversationId: string;
  conversationRef: StoredConversationReference;
  conversationStore: MSTeamsConversationStore;
  pairing: MSTeamsSenderAccessResolution["pairing"];
  log: MSTeamsMonitorLogger;
  logVerboseMessage: (message: string) => void;
}): Promise<"drop" | "continue"> {
  const {
    isDirectMessage,
    msteamsCfgConfigured,
    senderAccess,
    dmPolicy,
    groupPolicy,
    channelGate,
    commandAccess,
    effectiveDmAllowFrom,
    effectiveGroupAllowFrom,
    senderId,
    senderName,
    allowNameMatching,
    conversationId,
    conversationRef,
    conversationStore,
    pairing,
    log,
    logVerboseMessage,
  } = params;

  if (isDirectMessage && msteamsCfgConfigured && senderAccess.decision !== "allow") {
    if (senderAccess.reasonCode === "dm_policy_disabled") {
      log.info("dropping dm (dms disabled)", {
        sender: senderId,
        label: senderName,
      });
      log.debug?.("dropping dm (dms disabled)");
      return "drop";
    }
    const allowMatch = resolveMSTeamsAllowlistMatch({
      allowFrom: effectiveDmAllowFrom,
      senderId,
      senderName,
      allowNameMatching,
    });
    if (senderAccess.decision === "pairing") {
      conversationStore.upsert(conversationId, conversationRef).catch((err: unknown) => {
        log.debug?.("failed to save conversation reference", {
          error: formatUnknownError(err),
        });
      });
      const request = await pairing.upsertPairingRequest({
        id: senderId,
        meta: { name: senderName },
      });
      if (request) {
        log.info("msteams pairing request created", {
          sender: senderId,
          label: senderName,
        });
      }
    }
    log.debug?.("dropping dm (not allowlisted)", {
      sender: senderId,
      label: senderName,
      allowlistMatch: formatAllowlistMatchMeta(allowMatch),
    });
    log.info("dropping dm (not allowlisted)", {
      sender: senderId,
      label: senderName,
      dmPolicy,
      reason: formatMSTeamsSenderReason({
        reasonCode: senderAccess.reasonCode,
        dmPolicy,
        groupPolicy,
      }),
      allowlistMatch: formatAllowlistMatchMeta(allowMatch),
    });
    return "drop";
  }

  if (!isDirectMessage && msteamsCfgConfigured) {
    if (channelGate.allowlistConfigured && !channelGate.allowed) {
      log.info("dropping group message (not in team/channel allowlist)", {
        conversationId,
        teamKey: channelGate.teamKey ?? "none",
        channelKey: channelGate.channelKey ?? "none",
        channelMatchKey: channelGate.channelMatchKey ?? "none",
        channelMatchSource: channelGate.channelMatchSource ?? "none",
      });
      log.debug?.("dropping group message (not in team/channel allowlist)", {
        conversationId,
        teamKey: channelGate.teamKey ?? "none",
        channelKey: channelGate.channelKey ?? "none",
        channelMatchKey: channelGate.channelMatchKey ?? "none",
        channelMatchSource: channelGate.channelMatchSource ?? "none",
      });
      return "drop";
    }

    if (!senderAccess.allowed) {
      if (senderAccess.reasonCode === "group_policy_disabled") {
        log.info("dropping group message (groupPolicy: disabled)", {
          conversationId,
        });
        log.debug?.("dropping group message (groupPolicy: disabled)", {
          conversationId,
        });
        return "drop";
      }
      if (
        senderAccess.reasonCode === "group_policy_empty_allowlist" ||
        senderAccess.reasonCode === "route_sender_empty"
      ) {
        log.info("dropping group message (groupPolicy: allowlist, no allowlist)", {
          conversationId,
        });
        log.debug?.("dropping group message (groupPolicy: allowlist, no allowlist)", {
          conversationId,
        });
        return "drop";
      }
      // Fail closed for every other block reason too — including an unresolved or
      // unsupported access-group reference in groupAllowFrom. A reason code this
      // handler has no bespoke log line for is not permission to let the sender
      // through; it must still drop the message the same as "not allowlisted".
      const allowMatch = resolveMSTeamsAllowlistMatch({
        allowFrom: effectiveGroupAllowFrom,
        senderId,
        senderName,
        allowNameMatching,
      });
      log.debug?.("dropping group message (not in groupAllowFrom)", {
        sender: senderId,
        label: senderName,
        allowlistMatch: formatAllowlistMatchMeta(allowMatch),
      });
      log.info("dropping group message (not in groupAllowFrom)", {
        sender: senderId,
        label: senderName,
        allowlistMatch: formatAllowlistMatchMeta(allowMatch),
      });
      return "drop";
    }
  }

  if (commandAccess.shouldBlockControlCommand) {
    logInboundDrop({
      log: logVerboseMessage,
      channel: "msteams",
      reason: "control command (unauthorized)",
      target: senderId,
    });
    return "drop";
  }

  conversationStore.upsert(conversationId, conversationRef).catch((err: unknown) => {
    log.debug?.("failed to save conversation reference", {
      error: formatUnknownError(err),
    });
  });

  return "continue";
}
