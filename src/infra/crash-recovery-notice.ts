// Sends a best-effort plain-text notice after a crash/restart may have lost a
// message.
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { isDeliverableMessageChannel, normalizeMessageChannel } from "../utils/message-channel.js";
import { buildOutboundSessionContext } from "./outbound/session-context.js";

const log = createSubsystemLogger("crash-recovery-notice");

export type CrashRecoveryNoticeTarget = {
  channel?: string;
  to?: string;
  accountId?: string;
  threadId?: string | number;
  sessionKey?: string;
};

/**
 * Send a plain-text crash-recovery notice directly, without a delivery-queue entry.
 * Never throws — returns false on any failure (missing routing, unsupported
 * channel, or a send error) so callers can decide whether to retry.
 */
export async function sendCrashRecoveryNotice(params: {
  cfg: OpenClawConfig;
  text: string;
  target: CrashRecoveryNoticeTarget;
}): Promise<boolean> {
  const { target } = params;
  if (!target.channel || !target.to) {
    return false;
  }
  const channel = normalizeMessageChannel(target.channel) ?? target.channel;
  if (!isDeliverableMessageChannel(channel)) {
    return false;
  }
  try {
    const { sendDurableMessageBatchCore } = await import("../channels/message/runtime.js");
    const outboundSession = target.sessionKey
      ? buildOutboundSessionContext({ cfg: params.cfg, sessionKey: target.sessionKey })
      : undefined;
    const send = await sendDurableMessageBatchCore({
      cfg: params.cfg,
      channel,
      to: target.to,
      accountId: target.accountId,
      threadId: target.threadId,
      payloads: [{ text: params.text }],
      ...(outboundSession ? { session: outboundSession } : {}),
      // A queued notice to a dead recipient is abandoned by the next startup
      // recovery, which then sends another notice: one per restart, forever.
      skipQueue: true,
    });
    return send.status !== "failed" && send.status !== "partial_failed";
  } catch (err) {
    log.warn(`Failed to send crash recovery notice: ${String(err)}`);
    return false;
  }
}
