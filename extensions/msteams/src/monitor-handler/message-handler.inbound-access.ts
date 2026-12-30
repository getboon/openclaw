// Msteams plugin module implements inbound access behavior.
import { formatAllowlistMatchMeta } from "openclaw/plugin-sdk/allow-from";
import { logInboundDrop } from "openclaw/plugin-sdk/channel-inbound";
import type {
  MSTeamsConversationStore,
  StoredConversationReference,
} from "../conversation-store.js";
import { formatUnknownError } from "../errors.js";
import type { MSTeamsMonitorLogger } from "../monitor-types.js";
import { resolveMSTeamsAllowlistMatch, resolveMSTeamsRouteConfig } from "../policy.js";
import { resolveMSTeamsSenderAccess } from "./access.js";

type MSTeamsSenderAccess = Awaited<ReturnType<typeof resolveMSTeamsSenderAccess>>;

function formatMSTeamsSenderReason(params: {
  reasonCode: string;
  dmPolicy?: string;
  groupPolicy?: string;
}): string {
  switch (params.reasonCode) {
    case "dm_policy_open":
      return "dmPolicy=open";
    case "dm_policy_disabled":
      return "dmPolicy=disabled";
    case "dm_policy_pairing_required":
      return "dmPolicy=pairing (not allowlisted)";
    case "dm_policy_allowlisted":
      return `dmPolicy=${params.dmPolicy ?? "allowlist"} (allowlisted)`;
    case "dm_policy_not_allowlisted":
      return `dmPolicy=${params.dmPolicy ?? "allowlist"} (not allowlisted)`;
    case "group_policy_disabled":
      return "groupPolicy=disabled";
    case "group_policy_empty_allowlist":
    case "route_sender_empty":
      return "groupPolicy=allowlist (empty allowlist)";
    case "group_policy_not_allowlisted":
      return "groupPolicy=allowlist (not allowlisted)";
    case "group_policy_open":
      return "groupPolicy=open";
    case "group_policy_allowed":
      return `groupPolicy=${params.groupPolicy ?? "allowlist"}`;
    default:
      return params.reasonCode;
  }
}

/**
 * Evaluate DM/group allowlist policy and control-command authorization for an
 * inbound Teams message, replicating every drop path's own log lines. Returns
 * `"continue"` only after performing the same unconditional conversation
 * reference upsert the pre-extraction inline flow did right before dispatch.
 */
export async function evaluateMSTeamsInboundAccess(params: {
  isDirectMessage: boolean;
  msteamsCfg: unknown;
  senderAccess: MSTeamsSenderAccess["senderAccess"];
  dmPolicy?: string;
  senderId: string;
  senderName: string;
  effectiveDmAllowFrom: MSTeamsSenderAccess["senderAccess"]["effectiveAllowFrom"];
  allowNameMatching: boolean;
  pairing: MSTeamsSenderAccess["pairing"];
  conversationStore: MSTeamsConversationStore;
  conversationId: string;
  conversationRef: StoredConversationReference;
  groupPolicy?: string;
  channelGate: ReturnType<typeof resolveMSTeamsRouteConfig>;
  effectiveGroupAllowFrom: MSTeamsSenderAccess["senderAccess"]["effectiveGroupAllowFrom"];
  commandAccess: MSTeamsSenderAccess["commandAccess"];
  log: MSTeamsMonitorLogger;
  logVerboseMessage: (message: string) => void;
}): Promise<"drop" | "continue"> {
  const {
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
  } = params;

  if (isDirectMessage && msteamsCfg && senderAccess.decision !== "allow") {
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

  if (!isDirectMessage && msteamsCfg) {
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
