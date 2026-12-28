import type { OpenClawConfig } from "../config/types.openclaw.js";
import { emitFailoverEvent } from "../infra/diagnostic-events.js";
import { resolveSubscriptionAuthModeForProfiles } from "./auth-profiles/profile-list.js";
/** Evaluates whether a cooldowned fallback candidate should be skipped, probed, or suspended. */
import type { AuthProfileStore } from "./auth-profiles/types.js";
import {
  shouldAllowCooldownProbeForReason,
  shouldUseTransientCooldownProbeSlot,
} from "./failover-policy.js";
import type { FailoverReason } from "./failover/signal.js";
import type {
  ModelFallbackAuthRuntime,
  ModelFallbackRunOptions,
} from "./model-fallback-attempt.js";
import {
  markProbeAttempt,
  resolveCooldownDecision,
  resolveProbeThrottleKey,
} from "./model-fallback-cooldown.js";
import type { ModelFallbackDecisionParams } from "./model-fallback-observation.js";
import type { FallbackAttempt, ModelFallbackCandidate } from "./model-fallback.types.js";
import {
  resolveSessionSuspensionReason,
  suspendSession,
  type SessionSuspensionParams,
} from "./session-suspension.js";

export type FallbackCandidateCooldownOutcome =
  | { action: "skip" }
  | {
      action: "proceed";
      runOptions: Pick<ModelFallbackRunOptions, "allowTransientCooldownProbe"> | undefined;
      attemptedDuringCooldown: boolean;
      transientProbeProviderForAttempt: string | null;
    };

export async function evaluateFallbackCandidateCooldown(params: {
  authRuntime: ModelFallbackAuthRuntime | null;
  authStore: AuthProfileStore | null;
  candidateAuthProfileIds: string[] | undefined;
  skipsProviderAuthCooldown: boolean;
  candidate: ModelFallbackCandidate;
  isPrimary: boolean;
  requestedModel: boolean;
  hasFallbackCandidates: boolean;
  hasRemainingCandidate: boolean;
  agentDir?: string;
  sessionId?: string;
  lane?: string;
  cfg?: OpenClawConfig;
  agentId?: string;
  cooldownProbeUsedProviders: ReadonlySet<string>;
  deferredSuspension: { pending?: SessionSuspensionParams };
  pushAttempt: (
    error: string,
    reason: FailoverReason,
    auth?: Pick<FallbackAttempt, "authMode">,
  ) => void;
  observeCandidateDecision: (
    decision: ModelFallbackDecisionParams["decision"],
    extra?: Partial<ModelFallbackDecisionParams>,
  ) => Promise<void>;
}): Promise<FallbackCandidateCooldownOutcome> {
  const {
    authRuntime,
    authStore,
    candidateAuthProfileIds,
    candidate,
    isPrimary,
    requestedModel,
    hasFallbackCandidates,
    hasRemainingCandidate,
    cooldownProbeUsedProviders,
    deferredSuspension,
    pushAttempt,
    observeCandidateDecision,
  } = params;
  const noCooldownEvaluation: FallbackCandidateCooldownOutcome = {
    action: "proceed",
    runOptions: undefined,
    attemptedDuringCooldown: false,
    transientProbeProviderForAttempt: null,
  };
  if (!authRuntime || !authStore || !candidateAuthProfileIds || params.skipsProviderAuthCooldown) {
    return noCooldownEvaluation;
  }

  const profileIds = candidateAuthProfileIds;
  const isAnyProfileAvailable = profileIds.some(
    (id) => !authRuntime.isProfileInCooldown(authStore, id, undefined, candidate.model),
  );
  if (profileIds.length === 0 || isAnyProfileAvailable) {
    return noCooldownEvaluation;
  }

  // All profiles for this provider are in cooldown.
  const now = Date.now();
  const probeThrottleKey = resolveProbeThrottleKey(candidate.provider, params.agentDir);
  const decision = resolveCooldownDecision({
    candidate,
    isPrimary,
    requestedModel,
    hasFallbackCandidates,
    now,
    probeThrottleKey,
    authRuntime,
    authStore,
    profileIds,
  });
  const authMode =
    decision.reason === "billing" ||
    decision.reason === "auth" ||
    decision.reason === "auth_permanent" ||
    decision.reason === "session_expired"
      ? resolveSubscriptionAuthModeForProfiles({ store: authStore, profileIds })
      : undefined;

  if (decision.type === "suspend_session") {
    const error = `Provider ${candidate.provider} is in cooldown`;
    pushAttempt(error, decision.reason, { authMode });

    // Only record terminal session suspension when no remaining candidate
    // can serve the turn. Provider cooldown state prevents repeat probes.
    if (params.sessionId) {
      emitFailoverEvent({
        sessionId: params.sessionId,
        lane: params.lane,
        fromProvider: candidate.provider,
        fromModel: candidate.model,
        reason: decision.reason,
        suspended: !hasRemainingCandidate,
      });
      if (!hasRemainingCandidate) {
        deferredSuspension.pending = undefined;
        void suspendSession({
          cfg: params.cfg,
          agentId: params.agentId,
          agentDir: params.agentDir,
          sessionId: params.sessionId,
          reason: resolveSessionSuspensionReason(decision.reason),
          failedProvider: candidate.provider,
          failedModel: candidate.model,
        });
      }
    }

    await observeCandidateDecision("skip_candidate", {
      reason: decision.reason,
      error,
      profileCount: profileIds.length,
    });
    return { action: "skip" };
  }

  if (decision.type === "skip") {
    pushAttempt(decision.error, decision.reason, { authMode });
    await observeCandidateDecision("skip_candidate", {
      reason: decision.reason,
      error: decision.error,
      profileCount: profileIds.length,
    });
    return { action: "skip" };
  }

  if (decision.markProbe) {
    markProbeAttempt(now, probeThrottleKey);
  }
  let runOptions: Pick<ModelFallbackRunOptions, "allowTransientCooldownProbe"> | undefined;
  let transientProbeProviderForAttempt: string | null = null;
  if (shouldAllowCooldownProbeForReason(decision.reason)) {
    // Probe at most once per provider per fallback run when all profiles
    // are cooldowned. Re-probing every same-provider candidate can stall
    // cross-provider fallback on providers with long internal retries.
    const isTransientCooldownReason = shouldUseTransientCooldownProbeSlot(decision.reason);
    if (isTransientCooldownReason && cooldownProbeUsedProviders.has(candidate.provider)) {
      const error = `Provider ${candidate.provider} is in cooldown (probe already attempted this run)`;
      pushAttempt(error, decision.reason, { authMode });
      await observeCandidateDecision("skip_candidate", {
        reason: decision.reason,
        error,
        profileCount: profileIds.length,
      });
      return { action: "skip" };
    }
    runOptions = { allowTransientCooldownProbe: true };
    if (isTransientCooldownReason) {
      transientProbeProviderForAttempt = candidate.provider;
    }
  }
  await observeCandidateDecision("probe_cooldown_candidate", {
    reason: decision.reason,
    allowTransientCooldownProbe: runOptions?.allowTransientCooldownProbe,
    profileCount: profileIds.length,
  });
  return {
    action: "proceed",
    runOptions,
    attemptedDuringCooldown: true,
    transientProbeProviderForAttempt,
  };
}
