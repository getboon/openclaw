// Counts consecutive failed user turns per session and resets sessions that keep failing.
import { hasDeliberateSilentTerminalReply } from "../../agents/embedded-agent-runner/result-fallback-classifier.js";
import type { EmbeddedAgentRunResult } from "../../agents/embedded-agent-runner/types.js";
import { isSignalTimeoutReason } from "../../agents/failover-error.js";
import { isAgentRunStuckRecoveryAbortReason } from "../../agents/run-termination.js";
import {
  messageOriginCodeCopy,
  type GatewayFailureCode,
} from "../../channels/message/message-origin.js";
import type { OpenClawConfig } from "../../config/config.js";
import { resolveAgentMainSessionKey } from "../../config/sessions/main-session.js";
import { loadSessionEntry, updateSessionEntry } from "../../config/sessions/session-accessor.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { logVerbose } from "../../globals.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import {
  isAcpSessionKey,
  isCronSessionKey,
  isSubagentSessionKey,
  parseAgentSessionKey,
} from "../../sessions/session-key-utils.js";
import {
  getReplyPayloadMetadata,
  isReplyPayloadStatusNotice,
  markReplyPayloadForSourceSuppressionDelivery,
  setReplyPayloadMetadata,
} from "../reply-payload.js";
import type { ReplyPayload } from "../types.js";
import { buildPreflightCompactionFailureText } from "./agent-runner-failure-reply.js";
import {
  resolveDominantFailoverReason,
  resolveGatewayFailureCode,
} from "./gateway-failure-code.js";
import { normalizeReplyPayload } from "./normalize-reply.js";
import type { FollowupRun } from "./queue.js";
import type { ReplyOperationResult } from "./reply-run-registry.js";

const log = createSubsystemLogger("auto-reply/poison-session");

const POISONED_SESSION_FAILED_TURN_THRESHOLD = 3;
const POISONED_SESSION_RESET_CODE = "session_reset_after_repeated_failures";

const COUNTED_FAILURE_CODES: ReadonlySet<GatewayFailureCode> = new Set([
  "provider_malformed_history",
  "model_context_length_exceeded",
]);
const UNCOUNTED_FAILURE_CAUSE_CODES: ReadonlySet<GatewayFailureCode> = new Set([
  "token_allocation_exhausted",
  "boon_core_unreachable",
  "provider_rate_limit_shared",
  "provider_upstream_5xx",
]);

export type ReplyTurnOutcome = "success" | "failed" | "neutral";

export type PoisonSessionBackstopTarget = { sessionKey: string; storePath: string };

type ReplyTurnRunEvidence = { delivered: boolean; quiet: boolean };

export function resolvePoisonSessionBackstopTarget(params: {
  cfg: OpenClawConfig;
  sessionKey?: string;
  storePath?: string;
  isHeartbeat: boolean;
  inputProvenance?: InputProvenance;
  inboundEventKind?: FollowupRun["currentInboundEventKind"];
}): PoisonSessionBackstopTarget | undefined {
  const { sessionKey, storePath } = params;
  if (!sessionKey || !storePath || params.isHeartbeat || params.inboundEventKind === "room_event") {
    return undefined;
  }
  if (params.inputProvenance && params.inputProvenance.kind !== "external_user") {
    return undefined;
  }
  const parsed = parseAgentSessionKey(sessionKey);
  if (
    !parsed ||
    isSubagentSessionKey(sessionKey) ||
    isCronSessionKey(sessionKey) ||
    isAcpSessionKey(sessionKey)
  ) {
    return undefined;
  }
  const isMainSession =
    sessionKey === resolveAgentMainSessionKey({ cfg: params.cfg, agentId: parsed.agentId }) ||
    sessionKey === resolveAgentMainSessionKey({ agentId: parsed.agentId });
  return isMainSession ? undefined : { sessionKey, storePath };
}

export function resolveReplyTurnRunEvidence(params: {
  runResult: EmbeddedAgentRunResult;
  followupRun: FollowupRun;
  delivered: boolean;
}): ReplyTurnRunEvidence {
  const { meta } = params.runResult;
  const silent = hasDeliberateSilentTerminalReply(params.runResult);
  const quiet =
    silent ||
    meta.yielded === true ||
    (meta.pendingToolCalls?.length ?? 0) > 0 ||
    params.followupRun.run.silentExpected === true ||
    params.followupRun.run.allowEmptyAssistantReplyAsSilent === true;
  // Errored runs can carry their error copy as the final text; that is not an answer.
  const hasFinalText = !silent && !meta.error && Boolean(meta.finalAssistantVisibleText?.trim());
  return { delivered: params.delivered || hasFinalText, quiet };
}

function listReplyPayloads(reply: ReplyPayload | ReplyPayload[] | undefined): ReplyPayload[] {
  if (!reply) {
    return [];
  }
  return Array.isArray(reply) ? reply : [reply];
}

function isVisibleAnswerPayload(payload: ReplyPayload): boolean {
  return (
    payload.isError !== true &&
    payload.isReasoning !== true &&
    payload.isCommentary !== true &&
    !isReplyPayloadStatusNotice(payload) &&
    normalizeReplyPayload(payload, { applyChannelTransforms: false }) !== null
  );
}

function isUncountedFailureCause(cause: unknown): boolean {
  // A compaction safety timeout reads as a provider timeout but is session-specific.
  if (buildPreflightCompactionFailureText(formatErrorMessage(cause)) !== null) {
    return false;
  }
  if (UNCOUNTED_FAILURE_CAUSE_CODES.has(resolveGatewayFailureCode(cause))) {
    return true;
  }
  const reason = resolveDominantFailoverReason(cause);
  return reason === "auth" || reason === "auth_permanent";
}

export function classifyReplyTurnOutcome(params: {
  result: ReplyOperationResult | null;
  operationAbortSignal: AbortSignal;
  upstreamAbortSignal?: AbortSignal;
  reply: ReplyPayload | ReplyPayload[] | undefined;
  runEvidence?: ReplyTurnRunEvidence;
}): ReplyTurnOutcome {
  const { result } = params;
  if (
    (result?.kind === "aborted" && result.code === "aborted_for_restart") ||
    (result?.kind === "failed" &&
      (result.code === "gateway_draining" || result.code === "command_lane_cleared"))
  ) {
    return "neutral";
  }
  const payloads = listReplyPayloads(params.reply);
  const deliveredVisibleOutput =
    params.runEvidence?.delivered === true || payloads.some(isVisibleAnswerPayload);
  // Visible output proves the session can still answer, so a failure after it does not count.
  const failed: ReplyTurnOutcome = deliveredVisibleOutput ? "neutral" : "failed";
  if (
    params.upstreamAbortSignal?.aborted === true &&
    isSignalTimeoutReason(params.upstreamAbortSignal.reason)
  ) {
    return failed;
  }
  if (isAgentRunStuckRecoveryAbortReason(params.operationAbortSignal.reason)) {
    return failed;
  }
  if (result?.kind === "aborted") {
    return "neutral";
  }
  if (result?.kind === "failed" && result.code === "turn_deadline") {
    return failed;
  }
  const failureCode = payloads
    .map((payload) => getReplyPayloadMetadata(payload)?.gatewayFailureCode)
    .find((code) => code !== undefined);
  if (failureCode) {
    return COUNTED_FAILURE_CODES.has(failureCode) ? failed : "neutral";
  }
  if (result?.kind === "failed") {
    if (result.code !== "run_failed") {
      return "neutral";
    }
    return isUncountedFailureCause(result.cause) ? "neutral" : failed;
  }
  if (deliveredVisibleOutput) {
    return "success";
  }
  const evidence = params.runEvidence;
  if (!evidence) {
    return "neutral";
  }
  return evidence.quiet ? "neutral" : "failed";
}

export async function recordReplyTurnOutcome(params: {
  sessionKey: string;
  storePath: string;
  sessionId: string;
  outcome: ReplyTurnOutcome;
}): Promise<void> {
  const { outcome } = params;
  if (outcome === "neutral") {
    return;
  }
  try {
    await updateSessionEntry(
      { storePath: params.storePath, sessionKey: params.sessionKey },
      (current) => {
        if (current.sessionId !== params.sessionId) {
          return null;
        }
        if (outcome === "failed") {
          return { consecutiveFailedTurns: (current.consecutiveFailedTurns ?? 0) + 1 };
        }
        return current.consecutiveFailedTurns ? { consecutiveFailedTurns: 0 } : null;
      },
      { skipMaintenance: true },
    );
  } catch (err) {
    logVerbose(`failed to record turn outcome for ${params.sessionKey}: ${String(err)}`);
  }
}

function resolveThresholdStreak(
  entry: SessionEntry | undefined,
  sessionId: string,
): number | undefined {
  const streak = entry?.sessionId === sessionId ? entry.consecutiveFailedTurns : undefined;
  return streak !== undefined && streak >= POISONED_SESSION_FAILED_TURN_THRESHOLD
    ? streak
    : undefined;
}

export function readPoisonedSessionStreak(params: {
  target: PoisonSessionBackstopTarget;
  sessionEntry: SessionEntry | undefined;
  sessionId: string;
}): number | undefined {
  if (resolveThresholdStreak(params.sessionEntry, params.sessionId) === undefined) {
    return undefined;
  }
  // The held entry can predate a success from an overlapping turn on this session;
  // confirm with the store before resetting so a recovered session is not reset.
  const latest = loadSessionEntry({ ...params.target, readConsistency: "latest" });
  return resolveThresholdStreak(latest, params.sessionId);
}

type PoisonedSessionResetOptions = {
  failureLabel: string;
  buildLogMessage: (nextSessionId: string) => string;
  cleanupTranscripts: boolean;
  replay: boolean;
  requirePersisted: boolean;
};

export async function resetPoisonedSessionIfNeeded(params: {
  target: PoisonSessionBackstopTarget;
  sessionEntry: SessionEntry | undefined;
  sessionId: string;
  resetSession: (options: PoisonedSessionResetOptions) => Promise<boolean>;
}): Promise<ReplyPayload | undefined> {
  const { sessionKey } = params.target;
  const streak = readPoisonedSessionStreak(params);
  if (streak === undefined) {
    return undefined;
  }
  const reset = await params.resetSession({
    failureLabel: "poisoned session",
    buildLogMessage: (nextSessionId) =>
      `Session ${sessionKey} failed ${streak} consecutive turns. Reset ${params.sessionId} -> ${nextSessionId} without replay.`,
    cleanupTranscripts: true,
    replay: false,
    requirePersisted: true,
  });
  if (!reset) {
    log.warn(
      `Session ${sessionKey} failed ${streak} consecutive turns but the reset was not persisted; running the turn.`,
    );
    return undefined;
  }
  return buildPoisonedSessionNoticePayload();
}

export function buildPoisonedSessionNoticePayload(): ReplyPayload {
  return setReplyPayloadMetadata(
    markReplyPayloadForSourceSuppressionDelivery({
      text: messageOriginCodeCopy(POISONED_SESSION_RESET_CODE),
    }),
    { gatewayFailureCode: POISONED_SESSION_RESET_CODE },
  );
}
