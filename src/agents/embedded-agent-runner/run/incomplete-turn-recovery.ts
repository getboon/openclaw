/** Owns side-effect-sensitive retry and silent-reply recovery policy. */
import { asFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { isReplayUnsafeAssistantError } from "../../../llm/utils/retry.js";
import { hasAcceptedSessionSpawn } from "../../accepted-session-spawn.js";
import {
  isStrictAgenticSupportedProviderModel,
  stripProviderPrefix,
} from "../../execution-contract.js";
import { hasOnlyAssistantReasoningContent } from "../../replay-turn-classification.js";
import type { AgentMessage } from "../../runtime/index.js";
import {
  hasCommittedMessagingToolDeliveryEvidence,
  hasMessagingToolDeliveryEvidence,
} from "../delivery-evidence.js";
import { isZeroUsageEmptyStopAssistantTurn } from "../empty-assistant-turn.js";
import { assessLastAssistantMessage } from "../thinking.js";
import {
  hasAttemptTerminalState,
  hasOnlySilentAssistantReply,
  isEmptyResponseAssistantTurn,
  isIncompleteTerminalAssistantTurn,
  isReasoningOnlyAssistantTurn,
  joinAssistantTexts,
  resolveAttemptReplayMetadata,
  type IncompleteTurnAttempt,
} from "./incomplete-turn-classification.js";
import type { EmbeddedRunAttemptResult } from "./types.js";

function hasPositiveOutputTokenUsage(message: AgentMessage | null): boolean {
  if (!message || typeof message !== "object") {
    return false;
  }
  // SAFETY: provider usage payloads are a loosely-typed bag not modeled on AgentMessage; the typeof guard below rejects the rest.
  const usage = (message as { usage?: unknown }).usage;
  if (!usage || typeof usage !== "object") {
    return false;
  }
  // SAFETY: same provider-usage-bag narrowing as above, one level deeper.
  const output = asFiniteNumber((usage as { output?: unknown }).output);
  return output !== undefined && output > 0;
}

const GEMINI_INCOMPLETE_TURN_PROVIDER_IDS = new Set([
  "google",
  "google-vertex",
  "google-antigravity",
  "google-gemini-cli",
]);
const GEMINI_INCOMPLETE_TURN_MODEL_ID_PATTERN = /^gemini(?:[.-]|$)/;
// Ollama native `/api/chat` can finish with only thinking/internal blocks when constrained.
const OLLAMA_INCOMPLETE_TURN_PROVIDER_ID_PATTERN = /^ollama(?:-|$)/;
// Model APIs eligible for the non-visible turn retry guard.  OpenAI Responses
// family can produce reasoning-only turns where usage.output > 0 but no visible
// text is emitted; without the guard these pass through as successful. (#85364)
const RETRY_GUARD_MODEL_APIS = new Set([
  "openai-completions",
  "anthropic-messages",
  "bedrock-converse-stream",
  "openai-responses",
  "openai-chatgpt-responses",
  "azure-openai-responses",
  "openclaw-openai-responses-transport",
  "openclaw-azure-openai-responses-transport",
]);
// Allow one immediate continuation plus one follow-up continuation before
// surfacing the existing incomplete-turn error path.
export const DEFAULT_REASONING_ONLY_RETRY_LIMIT = 2;
export const DEFAULT_EMPTY_RESPONSE_RETRY_LIMIT = 1;
export const REASONING_ONLY_RETRY_INSTRUCTION =
  "The previous assistant turn recorded reasoning but did not produce a user-visible answer. Continue from that partial turn and produce the visible answer now. Do not restate the reasoning or restart from scratch.";
export const EMPTY_RESPONSE_RETRY_INSTRUCTION =
  "The previous attempt did not produce a user-visible answer. Continue from the current state and produce the visible answer now. Do not restart from scratch.";
export const SETTLED_TOOL_CONTINUATION_INSTRUCTION =
  "The previous assistant turn completed its tool calls but did not produce a user-visible answer. Continue from the current transcript and produce the final user-visible answer now. Do not repeat completed tool calls or restart from scratch. Tools are unavailable in this step: it is a text-only pass, so reply with plain text and do not attempt any tool call.";
// The forced continuation must land as a real sessions_yield tool call, not
// synthesized metadata, so downstream hooks and consumers that key off an
// actual yield see this the same way they'd see an explicit one.
export const IMPLICIT_YIELD_CONTINUATION_INSTRUCTION =
  "The previous turn spawned a sub-agent whose result this answer depends on, but ended with plain text instead of calling sessions_yield. That text was not delivered. Call sessions_yield now with a one-line progress message instead of answering — you will be resumed once the sub-agent completes.";

/**
 * Silently retries once more (same session, `/retry`'s own nudge text) when a
 * real reply landed but `payloads.ts` classified an unrecovered exec-class
 * tool failure as non-terminal — the same condition that would otherwise
 * surface "N steps didn't finish" plus a manual Retry button. Bounded by
 * `maxRetryAttempts` so a persistently-failing step can't loop forever.
 */
export function shouldRetryUnfinishedSteps(params: {
  aborted: boolean;
  externalAbort: boolean;
  timedOut: boolean;
  hasNonTerminalToolErrorWarning: boolean;
  /**
   * True only when a messaging-tool send, cron add, or session spawn already
   * committed this turn — re-prompting with "redo it" risks the model
   * replaying that specific mutation, with no human in the loop to catch the
   * duplicate (unlike a manual Retry click). Deliberately narrower than the
   * broad `hadPotentialSideEffects` flag the other sibling checks use: that
   * flag is also true for the mere PRESENCE of an unreplayable tool call
   * (every `exec`/`bash`/`process` invocation, replay-safe or not — see
   * `tool-replay-safety.ts`), which is unconditionally true for every attempt
   * this retry exists to handle (`isRecoverableExecClassToolName`) and would
   * make the guard fire 100% of the time, defeating the retry entirely.
   */
  hasCommittedMutation: boolean;
  retryAttempts: number;
  maxRetryAttempts: number;
}): boolean {
  if (params.aborted || params.externalAbort || params.timedOut) {
    return false;
  }
  if (params.hasCommittedMutation) {
    return false;
  }
  if (!params.hasNonTerminalToolErrorWarning) {
    return false;
  }
  return params.retryAttempts < params.maxRetryAttempts;
}

// Unsigned thinking blocks have no cryptographic signature; assessLastAssistantMessage
// returns "incomplete-thinking" for them. It also returns "incomplete-thinking" for empty
// content, and for an unsigned thinking block alongside real tool-call/text content, so both
// the content.length > 0 guard and the hasOnlyAssistantReasoningContent check below are
// required to confirm the turn is actually thinking-only, not merely thinking-containing.
function isUnsignedThinkingOnlyAssistantTurn(message: unknown): boolean {
  if (message == null || typeof message !== "object") {
    return false;
  }
  // SAFETY: message is structurally checked above; the array/length check below validates content's real shape.
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content) || content.length === 0) {
    return false;
  }
  // SAFETY: same structural guard as isReasoningOnlyAssistantTurn above.
  if (assessLastAssistantMessage(message as AgentMessage) !== "incomplete-thinking") {
    return false;
  }
  // SAFETY: same structural guard; hasOnlyAssistantReasoningContent re-validates role/content shape.
  return hasOnlyAssistantReasoningContent(message as { role?: unknown; content?: unknown });
}

export function shouldRetrySilentErrorAssistantTurn(params: {
  attempt: Pick<
    EmbeddedRunAttemptResult,
    | "assistantTexts"
    | "clientToolCalls"
    | "yieldDetected"
    | "didSendDeterministicApprovalPrompt"
    | "heartbeatToolResponse"
    | "lastToolError"
    | "toolMediaUrls"
    | "toolAudioAsVoice"
    | "toolTrustedLocalMedia"
    | "didDeliverSourceReplyViaMessageTool"
    | "messagingToolSourceReplyPayloads"
    | "replayMetadata"
    | "currentAttemptReplayMetadata"
  >;
  assistant: EmbeddedRunAttemptResult["lastAssistant"] | null | undefined;
}): boolean {
  if (joinAssistantTexts(params.attempt.assistantTexts).length > 0) {
    return false;
  }
  if (hasAttemptTerminalState(params.attempt)) {
    return false;
  }
  // Current-attempt evidence avoids blocking on prior committed effects; older
  // harnesses retain the cumulative, fail-closed behavior.
  const replayMetadata =
    params.attempt.currentAttemptReplayMetadata ?? params.attempt.replayMetadata;
  if (!replayMetadata.replaySafe || replayMetadata.hadPotentialSideEffects) {
    return false;
  }

  const assistant = params.assistant;
  if (!assistant || assistant.stopReason !== "error" || isReplayUnsafeAssistantError(assistant)) {
    return false;
  }

  // SAFETY: lastAssistant's type doesn't model content's shape; the array check below rejects anything else.
  const content = (assistant as { content?: unknown }).content;
  if (!Array.isArray(content)) {
    return false;
  }
  if (content.length === 0) {
    return !hasPositiveOutputTokenUsage(assistant);
  }

  return hasOnlyAssistantReasoningContent(assistant);
}

function isNonVisibleAssistantTurnEligibleForSilentReply(params: {
  payloadCount: number;
  attempt: Pick<
    IncompleteTurnAttempt,
    "assistantTexts" | "currentAttemptAssistant" | "lastAssistant"
  >;
}): boolean {
  if (isEmptyResponseAssistantTurn(params)) {
    return true;
  }
  if (params.payloadCount !== 0) {
    return false;
  }
  if (joinAssistantTexts(params.attempt.assistantTexts).length > 0) {
    return false;
  }
  const assistant = params.attempt.currentAttemptAssistant ?? params.attempt.lastAssistant;
  if (!assistant || assistant.stopReason === "error") {
    return false;
  }
  if (
    isIncompleteTerminalAssistantTurn({
      hasAssistantVisibleText: false,
      lastAssistant: assistant,
    })
  ) {
    return false;
  }
  return isReasoningOnlyAssistantTurn(assistant);
}

function shouldSkipNonVisibleTurnRetry(params: {
  aborted: boolean;
  timedOut: boolean;
  attempt: IncompleteTurnAttempt;
  /** Reply-optional silent classification tolerates committed side effects; retries never can. */
  tolerateSideEffects?: boolean;
}): boolean {
  return Boolean(
    params.aborted ||
    params.timedOut ||
    params.attempt.terminal.kind === "failed" ||
    params.attempt.clientToolCalls ||
    params.attempt.yieldDetected ||
    params.attempt.didSendDeterministicApprovalPrompt ||
    params.attempt.lastToolError ||
    hasAcceptedSessionSpawn(params.attempt.acceptedSessionSpawns) ||
    (params.tolerateSideEffects !== true &&
      resolveAttemptReplayMetadata(params.attempt).hadPotentialSideEffects),
  );
}

/** Allows configured silent handling for replay-safe empty, reasoning-only, or explicit silent turns. */
export function shouldTreatEmptyAssistantReplyAsSilent(params: {
  allowEmptyAssistantReplyAsSilent?: boolean;
  onlyExplicitSilentReply?: boolean;
  terminalReplyExpectation?: "required" | "optional";
  payloadCount: number;
  aborted: boolean;
  timedOut: boolean;
  attempt: IncompleteTurnAttempt;
}): boolean {
  // "optional" is the run consumer's declaration that no user-facing reply is
  // owed (e.g. cron without a delivery route). Silence after side-effecting
  // tools is intentional there; retry is replay-unsafe, so erroring would mark
  // successful tool-only runs as failures.
  const terminalReplyOptional = params.terminalReplyExpectation === "optional";
  if (
    !params.allowEmptyAssistantReplyAsSilent ||
    shouldSkipNonVisibleTurnRetry({ ...params, tolerateSideEffects: terminalReplyOptional })
  ) {
    return false;
  }
  if (hasCommittedMessagingToolDeliveryEvidence(params.attempt)) {
    return false;
  }
  const assistant = params.attempt.currentAttemptAssistant ?? params.attempt.lastAssistant;
  if (
    params.payloadCount === 0 &&
    assistant?.stopReason !== "error" &&
    hasOnlySilentAssistantReply(params.attempt.assistantTexts)
  ) {
    return true;
  }
  // A visible turn owes a reply unless the model explicitly chose NO_REPLY.
  // Bare empty and reasoning-only stops are provider failures, even when the
  // conversation policy permits deliberate silence.
  if (params.onlyExplicitSilentReply || !terminalReplyOptional) {
    return false;
  }
  return isNonVisibleAssistantTurnEligibleForSilentReply({
    payloadCount: params.payloadCount,
    attempt: params.attempt,
  });
}

/**
 * Builds the retry instruction for reasoning-only turns that consumed provider
 * output budget but produced no visible assistant text.
 */
export function resolveReasoningOnlyRetryInstruction(params: {
  provider?: string;
  modelId?: string;
  modelApi?: string;
  executionContract?: string;
  aborted: boolean;
  timedOut: boolean;
  attempt: IncompleteTurnAttempt;
}): string | null {
  if (shouldSkipNonVisibleTurnRetry(params)) {
    return null;
  }

  if (
    !shouldApplyNonVisibleTurnRetryGuard({
      provider: params.provider,
      modelId: params.modelId,
      modelApi: params.modelApi,
      executionContract: params.executionContract,
    })
  ) {
    return null;
  }

  const assistant = params.attempt.currentAttemptAssistant ?? params.attempt.lastAssistant;
  if (joinAssistantTexts(params.attempt.assistantTexts).length > 0) {
    return null;
  }
  if (assistant?.stopReason === "error") {
    return null;
  }
  if (!isReasoningOnlyAssistantTurn(assistant) && !isUnsignedThinkingOnlyAssistantTurn(assistant)) {
    return null;
  }

  return REASONING_ONLY_RETRY_INSTRUCTION;
}

/** Continues once after a side-effecting tool batch is proven complete. */
export function resolveSettledToolContinuationInstruction(params: {
  provider?: string;
  modelId?: string;
  modelApi?: string;
  executionContract?: string;
  payloadCount: number;
  aborted: boolean;
  timedOut: boolean;
  attempt: IncompleteTurnAttempt;
}): string | null {
  const assistant = params.attempt.currentAttemptAssistant;
  if (
    params.payloadCount !== 0 ||
    params.aborted ||
    params.timedOut ||
    assistant?.stopReason !== "stop" ||
    params.attempt.toolMetas.length === 0 ||
    params.attempt.toolMetas.some((tool) => tool.asyncStarted === true) ||
    !resolveAttemptReplayMetadata(params.attempt).hadPotentialSideEffects ||
    params.attempt.itemLifecycle.startedCount === 0 ||
    params.attempt.itemLifecycle.completedCount !== params.attempt.itemLifecycle.startedCount ||
    params.attempt.itemLifecycle.activeCount !== 0 ||
    params.attempt.lastToolError ||
    params.attempt.clientToolCalls ||
    params.attempt.yieldDetected ||
    params.attempt.didSendDeterministicApprovalPrompt ||
    hasAcceptedSessionSpawn(params.attempt.acceptedSessionSpawns) ||
    hasMessagingToolDeliveryEvidence(params.attempt) ||
    !isEmptyResponseAssistantTurn({ payloadCount: params.payloadCount, attempt: params.attempt }) ||
    !shouldApplyNonVisibleTurnRetryGuard(params)
  ) {
    return null;
  }
  return SETTLED_TOOL_CONTINUATION_INSTRUCTION;
}

/** Forces one real `sessions_yield` call when a turn narrated over a sub-agent it spawned instead of pausing for it. */
export function resolveImplicitYieldContinuationInstruction(params: {
  aborted: boolean;
  timedOut: boolean;
  hasPendingAcceptedSessionSpawn: boolean;
  attempt: IncompleteTurnAttempt & Partial<Pick<EmbeddedRunAttemptResult, "visibleToolNames">>;
}): string | null {
  const assistant = params.attempt.currentAttemptAssistant;
  if (
    params.aborted ||
    params.timedOut ||
    !params.hasPendingAcceptedSessionSpawn ||
    !hasAcceptedSessionSpawn(params.attempt.acceptedSessionSpawns) ||
    // Forcing the instruction is pointless if the turn's own tool set never
    // exposed sessions_yield — the model has no way to comply.
    params.attempt.visibleToolNames?.includes("sessions_yield") !== true ||
    assistant?.stopReason !== "stop" ||
    params.attempt.lastToolError ||
    params.attempt.clientToolCalls ||
    params.attempt.yieldDetected ||
    params.attempt.didSendDeterministicApprovalPrompt ||
    joinAssistantTexts(params.attempt.assistantTexts).length === 0 ||
    hasMessagingToolDeliveryEvidence(params.attempt) ||
    hasCommittedMessagingToolDeliveryEvidence(params.attempt)
  ) {
    return null;
  }
  return IMPLICIT_YIELD_CONTINUATION_INSTRUCTION;
}

/**
 * Builds the retry instruction for empty assistant turns when the provider/model
 * is eligible for non-visible turn recovery.
 */
export function resolveEmptyResponseRetryInstruction(params: {
  provider?: string;
  modelId?: string;
  modelApi?: string;
  executionContract?: string;
  payloadCount: number;
  aborted: boolean;
  timedOut: boolean;
  attempt: IncompleteTurnAttempt;
}): string | null {
  if (shouldSkipNonVisibleTurnRetry(params)) {
    return null;
  }

  if (
    !isEmptyResponseAssistantTurn({
      payloadCount: params.payloadCount,
      attempt: params.attempt,
    })
  ) {
    return null;
  }

  const assistant = params.attempt.currentAttemptAssistant ?? params.attempt.lastAssistant ?? null;
  if (
    assistant?.stopReason === "stop" &&
    OLLAMA_INCOMPLETE_TURN_PROVIDER_ID_PATTERN.test(
      normalizeLowercaseStringOrEmpty(params.provider ?? ""),
    ) &&
    !hasPositiveOutputTokenUsage(assistant)
  ) {
    return null;
  }

  if (
    shouldApplyNonVisibleTurnRetryGuard({
      provider: params.provider,
      modelId: params.modelId,
      modelApi: params.modelApi,
      executionContract: params.executionContract,
    }) ||
    // Keep the generic zero-usage stop retry for providers that expose a
    // provider-neutral "nothing was generated" signal, even outside the
    // provider allowlist above.
    isZeroUsageEmptyStopAssistantTurn(assistant)
  ) {
    return EMPTY_RESPONSE_RETRY_INSTRUCTION;
  }

  return null;
}

function shouldApplyNonVisibleTurnRetryGuard(params: {
  provider?: string;
  modelId?: string;
  modelApi?: string;
  executionContract?: string;
}): boolean {
  if (
    params.executionContract === "strict-agentic" ||
    isIncompleteTurnRecoverySupportedProviderModel({
      provider: params.provider,
      modelId: params.modelId,
    })
  ) {
    return true;
  }
  if (RETRY_GUARD_MODEL_APIS.has(normalizeLowercaseStringOrEmpty(params.modelApi ?? ""))) {
    return true;
  }
  // This path uses provider output structure only: no user or assistant prose classification.
  return OLLAMA_INCOMPLETE_TURN_PROVIDER_ID_PATTERN.test(
    normalizeLowercaseStringOrEmpty(params.provider ?? ""),
  );
}

function isIncompleteTurnRecoverySupportedProviderModel(params: {
  provider?: string;
  modelId?: string;
}): boolean {
  if (
    isStrictAgenticSupportedProviderModel({
      provider: params.provider,
      modelId: params.modelId,
    })
  ) {
    return true;
  }
  const provider = normalizeLowercaseStringOrEmpty(params.provider ?? "");
  if (!GEMINI_INCOMPLETE_TURN_PROVIDER_IDS.has(provider)) {
    return false;
  }
  const modelId = typeof params.modelId === "string" ? params.modelId : "";
  return GEMINI_INCOMPLETE_TURN_MODEL_ID_PATTERN.test(stripProviderPrefix(modelId));
}
