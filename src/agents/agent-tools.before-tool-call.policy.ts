/**
 * Ordered before_tool_call policy chain.
 *
 * Ordering is behavior: loop admission, owner probes, voice confirmation,
 * trusted policies, approvals, normal hooks, and final owner approval must
 * remain in this sequence.
 */
import { freezeDiagnosticTraceContext } from "../infra/diagnostic-trace-context.js";
import { getGlobalHookRunnerRegistry } from "../plugins/hook-runner-global-state.js";
import { getGlobalHookRunner } from "../plugins/hook-runner-global.js";
import { deriveToolParams } from "../plugins/host-tool-param-parsers.js";
import {
  getTrustedToolPolicyDiagnosticEntries,
  hasTrustedToolPolicies,
  runTrustedToolPolicies,
} from "../plugins/trusted-tool-policy.js";
import type {
  PluginApprovalResolution,
  PluginHookToolInputKind,
  PluginHookToolKind,
} from "../plugins/types.js";
import { resolveSkillWorkshopToolApproval } from "../skills/workshop/policy.js";
import {
  checkClientVoiceToolConfirmationPolicy,
  consumeClientVoiceToolConfirmationPolicy,
} from "../talk/client-voice-confirmation.js";
import {
  isClientVoiceSessionConfirmable,
  resolveClientVoiceRunBinding,
} from "../talk/client-voice-session.js";
import { isPlainObject, truncateUtf16Safe } from "../utils.js";
import {
  mergeParamsWithApprovalOverrides,
  resolveBeforeToolCallApprovalOutcome,
  resolveSkillWorkshopApprovalForFinalParams,
} from "./agent-tools.before-tool-call.approval.js";
import {
  beforeToolCallLog as log,
  loadBeforeToolCallRuntime,
  recordLoopOutcome,
  resolveToolErrorDiagnostic,
  unwrapErrorCause,
} from "./agent-tools.before-tool-call.diagnostics.js";
import {
  consumeBatchAdmittedToolCall,
  recordPreExecutionBlockedToolCall,
} from "./agent-tools.before-tool-call.state.js";
import type {
  BeforeToolCallPolicyDiagnosticState,
  HookContext,
  HookOutcome,
} from "./agent-tools.before-tool-call.types.js";
import {
  getCodeModeExecBeforeHookMetadataForToolKind,
  reconcileCodeModeExecBeforeHookParams,
} from "./code-mode-control-tools.js";
import { admitSingleToolCallLoop } from "./tool-loop-admission.js";
import { normalizeToolPolicyName } from "./tool-policy.js";
import { getGatewayToolCallerIdentity } from "./tools/gateway-caller-context.js";

const BEFORE_TOOL_CALL_HOOK_FAILURE_REASON =
  "Tool call blocked because before_tool_call hook failed";
const MAX_RECORDED_BLOCK_DETAIL_CHARS = 1024;

/** Keep receipt routing private without widening observable hook outcomes. */
function markPrivateDecision(
  outcome: HookOutcome,
  marker: "genericDecision" | "ownerDecision",
): void {
  Object.defineProperty(outcome, marker, { value: true });
}

export function getBeforeToolCallPolicyDiagnosticState(): BeforeToolCallPolicyDiagnosticState {
  const policyRegistry = getGlobalHookRunnerRegistry() ?? undefined;
  return {
    hasBeforeToolCallHook: getGlobalHookRunner()?.hasHooks("before_tool_call") === true,
    trustedToolPolicies: getTrustedToolPolicyDiagnosticEntries(policyRegistry),
  };
}

/** Return true when any before_tool_call policy could affect tool execution. */
export function hasBeforeToolCallPolicy(): boolean {
  const state = getBeforeToolCallPolicyDiagnosticState();
  return state.hasBeforeToolCallHook || state.trustedToolPolicies.length > 0;
}

/** Consume voice approval only after tool-owned finalization produces execution params. */
export function consumeFinalClientVoiceToolConfirmation(args: {
  toolName: string;
  params: unknown;
  ctx?: HookContext;
}) {
  const voiceRun = resolveClientVoiceRunBinding(args.ctx?.runId);
  return consumeClientVoiceToolConfirmationPolicy({
    agentId: voiceRun?.agentId,
    voiceSessionId: voiceRun?.voiceSessionId,
    runId: args.ctx?.runId,
    toolName: normalizeToolPolicyName(args.toolName || "tool"),
    toolParams: args.params,
    ...(voiceRun ? { isConfirmable: () => isClientVoiceSessionConfirmable(voiceRun) } : {}),
  });
}

export async function runBeforeToolCallHook(args: {
  toolName: string;
  params: unknown;
  toolKind?: PluginHookToolKind;
  toolInputKind?: PluginHookToolInputKind;
  toolCallId?: string;
  ctx?: HookContext;
  signal?: AbortSignal;
  approvalMode?: "request" | "report" | "deny" | "defer";
}): Promise<HookOutcome> {
  const toolName = normalizeToolPolicyName(args.toolName || "tool");
  const params = args.params;
  let releaseArgumentChurnPolicyWait: (() => void) | undefined;
  const hookRunner = getGlobalHookRunner();
  // Only a throw from runBeforeToolCall itself is a handler failure; a
  // policy/approval/skill-workshop throw stays blocked but must not fire the
  // before_tool_call_hook_failed signal (gated on this flag in the catch below).
  // Declared here, before the try, because the catch block below reads both
  // hookRunner and hookInvocationThrew; a `let`/`const` declared inside the
  // try is not visible in the matching catch.
  let hookInvocationThrew = false;

  try {
    if (args.ctx?.sessionKey) {
      if (args.ctx.loopDetection?.enabled === true) {
        const { markDiagnosticArgumentChurnObservation } = await loadBeforeToolCallRuntime();
        // Each concurrent policy/approval wait owns a token. Releasing one call
        // must not expose the churn clock while a sibling is still pending.
        const policyWaitToken = Symbol("before-tool-call-policy-wait");
        const policyWaitRef = {
          sessionKey: args.ctx.sessionKey,
          sessionId: args.ctx.sessionId,
          runId: args.ctx.runId,
          policyWaitToken,
        };
        markDiagnosticArgumentChurnObservation({
          ...policyWaitRef,
          policyWait: "enter",
        });
        releaseArgumentChurnPolicyWait = () =>
          markDiagnosticArgumentChurnObservation({
            ...policyWaitRef,
            policyWait: "exit",
          });
      }
      const batchAdmitted =
        args.toolCallId !== undefined &&
        consumeBatchAdmittedToolCall(args.toolCallId, args.ctx.runId);
      if (!batchAdmitted) {
        const intervention = await admitSingleToolCallLoop(
          { toolName, params, toolCallId: args.toolCallId },
          args.ctx,
        );
        if (intervention) {
          const outcome: HookOutcome = {
            blocked: true,
            kind: "veto",
            deniedReason: "tool-loop",
            reason: intervention.reason,
            params,
          };
          markPrivateDecision(outcome, "genericDecision");
          return outcome;
        }
      }
    }

    const hasBeforeToolCallHooks = hookRunner?.hasHooks("before_tool_call") === true;
    const policyRegistry = getGlobalHookRunnerRegistry() ?? undefined;
    const shouldRunTrustedPolicies = hasTrustedToolPolicies(policyRegistry);
    const normalizedParams = isPlainObject(params) ? params : {};
    const initialCorePolicyResult = await resolveSkillWorkshopToolApproval({
      toolName,
      toolParams: normalizedParams,
      ...(args.ctx?.config ? { config: args.ctx.config } : {}),
      ...(args.ctx?.workspaceDir ? { workspaceDir: args.ctx.workspaceDir } : {}),
    });
    const voiceRun = resolveClientVoiceRunBinding(args.ctx?.runId);
    const voiceConfirmation = checkClientVoiceToolConfirmationPolicy({
      agentId: voiceRun?.agentId,
      voiceSessionId: voiceRun?.voiceSessionId,
      runId: args.ctx?.runId,
      toolName,
      toolParams: normalizedParams,
      ...(voiceRun ? { isConfirmable: () => isClientVoiceSessionConfirmable(voiceRun) } : {}),
    });
    if (!voiceConfirmation.allowed) {
      return {
        blocked: true,
        kind: "veto",
        deniedReason: "client-voice-confirmation",
        reason: voiceConfirmation.reason,
        params,
      };
    }
    if (!initialCorePolicyResult && !shouldRunTrustedPolicies && !hasBeforeToolCallHooks) {
      return { blocked: false, params };
    }
    const deriveOptions =
      args.ctx?.cwd || args.ctx?.sandbox
        ? {
            ...(args.ctx.cwd ? { cwd: args.ctx.cwd } : {}),
            ...(args.ctx.sandbox ? { sandbox: args.ctx.sandbox } : {}),
            ...(args.signal ? { signal: args.signal } : {}),
          }
        : undefined;
    const derivedToolParams = await deriveToolParams(toolName, normalizedParams, deriveOptions);
    const deriveToolEventParams = async (candidateParams: Record<string, unknown>) => {
      const derived = await deriveToolParams(toolName, candidateParams, deriveOptions);
      return derived.derivedPaths ? { derivedPaths: derived.derivedPaths } : {};
    };
    const toolIdentity = {
      ...(args.toolKind && { toolKind: args.toolKind }),
      ...(args.toolInputKind && { toolInputKind: args.toolInputKind }),
    };
    const buildToolContext = (identity: typeof toolIdentity) => ({
      toolName,
      ...identity,
      ...(args.ctx?.agentId && { agentId: args.ctx.agentId }),
      ...(args.ctx?.sessionKey && { sessionKey: args.ctx.sessionKey }),
      ...(args.ctx?.sessionId && { sessionId: args.ctx.sessionId }),
      ...(args.ctx?.runId && { runId: args.ctx.runId }),
      ...(args.signal ? { abortSignal: args.signal } : {}),
      ...(args.ctx?.trace && { trace: freezeDiagnosticTraceContext(args.ctx.trace) }),
      ...(args.toolCallId && { toolCallId: args.toolCallId }),
      ...(args.ctx?.channelId && { channelId: args.ctx.channelId }),
      ...(args.ctx?.requester ? { requester: args.ctx.requester } : {}),
    });
    const toolContext = buildToolContext(toolIdentity);
    // Policies form a mutation chain. Reconcile each decision against the prior
    // alias pair so an explicit blank rewrite remains fail-closed.
    let trustedPolicyParams = normalizedParams;
    const trustedPolicyResult = shouldRunTrustedPolicies
      ? await runTrustedToolPolicies(
          {
            toolName,
            params: normalizedParams,
            ...toolIdentity,
            ...(args.ctx?.runId && { runId: args.ctx.runId }),
            ...(args.toolCallId && { toolCallId: args.toolCallId }),
            ...(derivedToolParams.derivedPaths
              ? { derivedPaths: derivedToolParams.derivedPaths }
              : {}),
          },
          toolContext,
          {
            ...(policyRegistry ? { registry: policyRegistry } : {}),
            ...(args.ctx?.config ? { config: args.ctx.config } : {}),
            deriveEvent: deriveToolEventParams,
            normalizeEvent(eventValue) {
              const normalizedEventParams = reconcileCodeModeExecBeforeHookParams({
                owner: { toolKind: eventValue.toolKind },
                originalParams: trustedPolicyParams,
                hookParams: trustedPolicyParams,
                adjustedParams: eventValue.params,
              });
              if (!isPlainObject(normalizedEventParams)) {
                return undefined;
              }
              trustedPolicyParams = normalizedEventParams;
              const normalizedEventIdentity = getCodeModeExecBeforeHookMetadataForToolKind({
                toolKind: eventValue.toolKind,
                params: normalizedEventParams,
              });
              return {
                params: normalizedEventParams,
                ...(normalizedEventIdentity
                  ? { event: normalizedEventIdentity, ctx: normalizedEventIdentity }
                  : {}),
              };
            },
          },
        )
      : undefined;
    if (trustedPolicyResult?.block) {
      const outcome: HookOutcome = {
        blocked: true,
        kind: "veto",
        deniedReason: "plugin-before-tool-call",
        reason: trustedPolicyResult.blockReason || "Tool call blocked by trusted plugin policy",
        params,
      };
      markPrivateDecision(outcome, "genericDecision");
      return outcome;
    }
    let trustedApprovalParams: unknown;
    let trustedApprovalResolution: PluginApprovalResolution | undefined;
    if (trustedPolicyResult?.requireApproval) {
      const approvalOutcome = await resolveBeforeToolCallApprovalOutcome({
        result: trustedPolicyResult,
        approvalMode: args.approvalMode,
        toolName,
        ...(args.toolCallId ? { toolCallId: args.toolCallId } : {}),
        ...(args.ctx ? { ctx: args.ctx } : {}),
        signal: args.signal,
        baseParams: params,
      });
      if (approvalOutcome) {
        if (approvalOutcome.blocked) {
          return approvalOutcome;
        }
        if (approvalOutcome.deferredApproval) {
          return approvalOutcome;
        }
        trustedApprovalParams = approvalOutcome.params;
        trustedApprovalResolution = approvalOutcome.approvalResolution;
      }
    }
    const policyAdjustedParams = trustedApprovalParams ?? trustedPolicyResult?.params ?? params;
    const policyAdjustedToolIdentity =
      getCodeModeExecBeforeHookMetadataForToolKind({
        toolKind: args.toolKind,
        params: policyAdjustedParams,
      }) ?? toolIdentity;
    const policyAdjustedToolContext = buildToolContext(policyAdjustedToolIdentity);
    const policyAdjustedDerivedToolParams =
      trustedPolicyResult?.params && isPlainObject(policyAdjustedParams)
        ? await deriveToolParams(toolName, policyAdjustedParams, deriveOptions)
        : derivedToolParams;
    if (!hasBeforeToolCallHooks) {
      const finalApprovalOutcome = await resolveSkillWorkshopApprovalForFinalParams({
        toolName,
        params: policyAdjustedParams,
        approvalMode: args.approvalMode,
        ...(args.toolCallId ? { toolCallId: args.toolCallId } : {}),
        ...(args.ctx ? { ctx: args.ctx } : {}),
        signal: args.signal,
      });
      if (finalApprovalOutcome) {
        return finalApprovalOutcome;
      }
      const allowed: HookOutcome = {
        blocked: false as const,
        params: policyAdjustedParams,
      };
      if (trustedApprovalResolution) {
        markPrivateDecision(allowed, "ownerDecision");
        allowed.approvalResolution = trustedApprovalResolution;
      }
      return allowed;
    }
    const hookEventParams = isPlainObject(policyAdjustedParams) ? policyAdjustedParams : {};
    const callerIdentity = getGatewayToolCallerIdentity();
    let ownerDecisionMarked = false;
    const receipt =
      callerIdentity?.executionIdentityToken && callerIdentity.receiptAuthority
        ? {
            token: callerIdentity.executionIdentityToken,
            assertAuthority: callerIdentity.receiptAuthority,
            markOwnerDecision: () => {
              ownerDecisionMarked = true;
            },
          }
        : undefined;
    let hookResult: Awaited<ReturnType<typeof hookRunner.runBeforeToolCall>>;
    try {
      hookResult = await hookRunner.runBeforeToolCall(
        {
          toolName,
          params: hookEventParams,
          ...policyAdjustedToolIdentity,
          ...(args.ctx?.runId && { runId: args.ctx.runId }),
          ...(args.toolCallId && { toolCallId: args.toolCallId }),
          ...(policyAdjustedDerivedToolParams.derivedPaths
            ? { derivedPaths: policyAdjustedDerivedToolParams.derivedPaths }
            : {}),
        },
        policyAdjustedToolContext,
        receipt,
      );
    } catch (hookErr) {
      // The handler invocation itself threw: flag it so the outer catch fires
      // the hook-failed signal, then rethrow so the block/record path (which
      // stays shared with pipeline failures) is unchanged.
      hookInvocationThrew = true;
      throw hookErr;
    }

    if (hookResult?.block) {
      return {
        blocked: true,
        kind: "veto",
        deniedReason: "plugin-before-tool-call",
        reason: hookResult.blockReason || "Tool call blocked by plugin hook",
        params: policyAdjustedParams,
      };
    }

    let finalParams = policyAdjustedParams;
    let finalApprovalResolution = trustedApprovalResolution;
    if (hookResult?.requireApproval) {
      const approvalOutcome = await resolveBeforeToolCallApprovalOutcome({
        result: hookResult,
        approvalMode: args.approvalMode,
        toolName,
        ...(args.toolCallId ? { toolCallId: args.toolCallId } : {}),
        ...(args.ctx ? { ctx: args.ctx } : {}),
        signal: args.signal,
        baseParams: policyAdjustedParams,
      });
      if (approvalOutcome) {
        if (approvalOutcome.blocked) {
          return approvalOutcome;
        }
        if (approvalOutcome.deferredApproval) {
          return approvalOutcome;
        }
        finalParams = approvalOutcome.params;
        finalApprovalResolution = approvalOutcome.approvalResolution ?? finalApprovalResolution;
      }
    }

    if (hookResult?.params) {
      finalParams = reconcileCodeModeExecBeforeHookParams({
        owner: { toolKind: args.toolKind },
        originalParams: policyAdjustedParams,
        hookParams: policyAdjustedParams,
        adjustedParams: mergeParamsWithApprovalOverrides(finalParams, hookResult.params),
      });
    }
    const finalApprovalOutcome = await resolveSkillWorkshopApprovalForFinalParams({
      toolName,
      params: finalParams,
      approvalMode: args.approvalMode,
      ...(args.toolCallId ? { toolCallId: args.toolCallId } : {}),
      ...(args.ctx ? { ctx: args.ctx } : {}),
      signal: args.signal,
    });
    if (finalApprovalOutcome) {
      return finalApprovalOutcome;
    }
    const allowed: HookOutcome = {
      blocked: false as const,
      params: finalParams,
    };
    if (ownerDecisionMarked || finalApprovalResolution) {
      markPrivateDecision(allowed, "ownerDecision");
    }
    if (finalApprovalResolution) {
      allowed.approvalResolution = finalApprovalResolution;
    }
    return allowed;
  } catch (err) {
    const toolCallIdLog = args.toolCallId ? ` toolCallId=${args.toolCallId}` : "";
    const cause = unwrapErrorCause(err);
    const causeText = String(cause);
    // Name the fault class: a thrown before_tool_call HANDLER vs. a throw from
    // the surrounding pipeline (trusted policy / approval / skill-workshop).
    // Both still block the tool; only the former is a plugin-hook defect.
    const faultClass = hookInvocationThrew ? "hook" : "pipeline";
    log.error(
      `before_tool_call ${faultClass} failed: tool=${toolName}${toolCallIdLog} error=${causeText}`,
    );
    // Record the detail so it reaches toolMetas -> audit trace whether the
    // caller returns or throws this block. Recorded for BOTH fault classes —
    // the detail is a generic "why blocked", useful regardless of source.
    recordPreExecutionBlockedToolCall(
      args.toolCallId,
      args.ctx?.runId,
      truncateUtf16Safe(causeText, MAX_RECORDED_BLOCK_DETAIL_CHARS),
    );
    // Fire the before_tool_call_hook_failed observability signal ONLY for a real
    // handler failure — never for a policy/approval/skill-workshop throw, which
    // would mis-attribute a different fault class into this Sentry bucket.
    // Fire-and-forget so it never blocks the block outcome; the try/catch +
    // .catch cover sync and async failures.
    if (hookInvocationThrew) {
      try {
        void Promise.resolve(
          hookRunner?.runBeforeToolCallHookFailed(
            {
              toolName,
              ...(args.toolCallId && { toolCallId: args.toolCallId }),
              ...(args.ctx?.runId && { runId: args.ctx.runId }),
              ...(args.ctx?.sessionId && { sessionId: args.ctx.sessionId }),
              ...(args.ctx?.sessionKey && { sessionKey: args.ctx.sessionKey }),
              error: causeText,
            },
            {
              toolName,
              ...(args.ctx?.agentId && { agentId: args.ctx.agentId }),
              ...(args.ctx?.sessionKey && { sessionKey: args.ctx.sessionKey }),
              ...(args.ctx?.sessionId && { sessionId: args.ctx.sessionId }),
              ...(args.ctx?.runId && { runId: args.ctx.runId }),
              ...(args.toolCallId && { toolCallId: args.toolCallId }),
              ...(args.ctx?.channelId && { channelId: args.ctx.channelId }),
            },
          ),
        ).catch((emitErr: unknown) => {
          log.warn(`before_tool_call_hook_failed emission failed: ${String(emitErr)}`);
        });
      } catch (emitErr) {
        log.warn(`before_tool_call_hook_failed emission failed: ${String(emitErr)}`);
      }
    }
    return {
      blocked: true,
      kind: "failure",
      deniedReason: "plugin-before-tool-call",
      disposition: resolveToolErrorDiagnostic(cause, args.signal).terminalReason,
      reason: BEFORE_TOOL_CALL_HOOK_FAILURE_REASON,
      detail: causeText,
      params,
    };
  } finally {
    try {
      releaseArgumentChurnPolicyWait?.();
    } catch (err) {
      log.warn(
        `before_tool_call policy-wait release failed: tool=${toolName} error=${String(err)}`,
      );
    }
  }
}

/**
 * Report a tool call the agent loop rejected BEFORE execution (unknown tool
 * name, argument-validation failure, resolver error) to the loop detector.
 * Those never reach the wrapped `tool.execute`, so no other hook observes them.
 *
 * Detection is forced on here for the same reason the provider-stream
 * unknown-tool guard is (see `resolveUnknownToolGuardThreshold`): a call that
 * never executed made objectively zero progress, so there is no false-positive
 * surface and containment must not depend on the opt-in `loopDetection.enabled`.
 */
export async function runNotExecutedToolCallHook(args: {
  toolName: string;
  params: unknown;
  toolCallId?: string;
  error: unknown;
  ctx?: HookContext;
}): Promise<{ blocked: boolean; reason?: string }> {
  if (!args.ctx?.sessionKey && !args.ctx?.sessionId) {
    return { blocked: false };
  }
  const toolName = normalizeToolPolicyName(args.toolName || "tool");
  const ctx: HookContext = {
    ...args.ctx,
    loopDetection: { ...args.ctx.loopDetection, enabled: true },
  };
  try {
    const { getDiagnosticSessionState, logToolLoopAction, detectToolCallLoop } =
      await loadBeforeToolCallRuntime();
    const sessionState = getDiagnosticSessionState({
      sessionKey: ctx.sessionKey,
      sessionId: ctx.sessionId,
    });
    const loopResult = detectToolCallLoop(
      sessionState,
      toolName,
      args.params,
      ctx.loopDetection,
      ctx.runId ? { runId: ctx.runId } : undefined,
    );
    if (loopResult.stuck && loopResult.level === "critical") {
      log.error(`Blocking ${toolName} due to critical loop: ${loopResult.message}`);
      logToolLoopAction({
        sessionKey: ctx.sessionKey,
        sessionId: ctx.sessionId,
        toolName,
        level: "critical",
        action: "block",
        detector: loopResult.detector,
        count: loopResult.count,
        message: loopResult.message,
        pairedToolName: loopResult.pairedToolName,
      });
      // Deliberately not recorded: a block is not progress, so the streak must
      // stay at the threshold rather than reset (mirrors `isLoopVetoResult`).
      return { blocked: true, reason: loopResult.message };
    }
  } catch (err) {
    log.warn(`not-executed tool loop detection failed: tool=${toolName} error=${String(err)}`);
  }
  await recordLoopOutcome({
    ctx,
    toolName,
    toolParams: args.params,
    toolCallId: args.toolCallId,
    error: args.error,
  });
  return { blocked: false };
}
