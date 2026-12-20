import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import {
  hasSessionAutoModelFallbackProvenance,
  markAutoFallbackPrimaryProbe,
} from "../../agents/agent-scope.js";
import { resolveCliBackendConfig } from "../../agents/cli-backends.js";
import { runEmbeddedAgentEntry } from "../../agents/embedded-agent-runner/run-entry.js";
import type { FastModeAutoProgressState } from "../../agents/fast-mode.js";
import { resolveCliRuntimeExecutionProvider } from "../../agents/model-runtime-aliases.js";
import { isCliProvider } from "../../agents/model-selection.js";
import { resolveOpenAIRuntimeProvider } from "../../agents/openai-routing.js";
import { resolveSessionRuntimeOverrideForProvider } from "../../agents/session-runtime-compat.js";
import { resolveCandidateThinkingLevel } from "../../agents/thinking-runtime.js";
import type { SessionEntry } from "../../config/sessions.js";
import { updateSessionEntry } from "../../config/sessions/session-accessor.js";
import { buildGenericCliContextEngineHostSupport } from "../../context-engine/host-compat.js";
import { prepareGitHubPublicationAvailability } from "../../gateway/github-publication-availability.js";
import { logVerbose } from "../../globals.js";
import { CommandLane } from "../../process/lanes.js";
import { shouldPreserveUserFacingSessionStateForInputProvenance } from "../../sessions/input-provenance.js";
import type { AgentLifecycleTerminalBackstop } from "./agent-lifecycle-terminal.js";
import { resolveFallbackCandidateRun, resolveRunAuthProfile } from "./agent-runner-auth-profile.js";
import {
  applyFallbackCandidateSelectionToEntry,
  applyFallbackSelectionState,
  buildFallbackSelectionStatePatch,
  rollbackFallbackSelectionStateIfUnchanged,
  snapshotFallbackSelectionState,
} from "./agent-runner-auto-fallback.js";
import { runCliFallbackCandidate } from "./agent-runner-cli-candidate.js";
import {
  invalidateTurnCompactionContext,
  recordTurnCompaction,
} from "./agent-runner-compaction-accounting.js";
import { runEmbeddedFallbackCandidate } from "./agent-runner-embedded-candidate.js";
import type { MessageToolDeliveryState } from "./agent-runner-event-handler.js";
import type { EmbeddedAgentRunResult } from "./agent-runner-execution.types.js";
import type {
  AgentFallbackCandidateCommonParams,
  AgentFallbackCycleParams,
} from "./agent-runner-fallback-cycle.types.js";
import { emitModelFallbackStepLifecycle } from "./agent-runner-model-fallback-lifecycle.js";
import {
  resolveModelFallbackOptions,
  resolveRunFastModeForFallbackCandidate,
} from "./agent-runner-utils.js";
import type { FollowupRun } from "./queue.js";
import {
  bindSourceReplyDeliveryRuntime,
  createSourceReplyDeliveryRuntime,
  readSourceReplyDeliveryRuntime,
  type SourceReplyDeliveryRuntimeOptions,
} from "./source-reply-delivery-runtime.js";

/** Runs the provider/model fallback candidates while preserving cross-candidate delivery state. */
export async function runAgentFallbackCandidates(params: AgentFallbackCycleParams) {
  const turn = params.turn;
  const sourceReplyDeliveryRuntimeOptions = turn.opts as
    | SourceReplyDeliveryRuntimeOptions
    | undefined;
  const sourceReplyDeliveryRuntime =
    readSourceReplyDeliveryRuntime(turn.followupRun.run) ??
    createSourceReplyDeliveryRuntime({
      origin: sourceReplyDeliveryRuntimeOptions?.sourceReplyDeliveryModeOrigin ?? "stable_policy",
      initialMode: turn.followupRun.run.sourceReplyDeliveryMode ?? "automatic",
      projections: [turn.followupRun.run, ...(turn.opts ? [turn.opts] : [])],
      promptComponentByMode: { automatic: "", message_tool_only: "" },
      promptComponentOffset: undefined,
      onModeResolved: sourceReplyDeliveryRuntimeOptions?.onSourceReplyDeliveryModeResolved,
    });
  sourceReplyDeliveryRuntime.track(turn.followupRun.run);
  if (turn.opts) {
    sourceReplyDeliveryRuntime.track(turn.opts);
  }
  bindSourceReplyDeliveryRuntime(turn.followupRun.run, sourceReplyDeliveryRuntime);
  const sourceReplyDeliveryModeOrigin = sourceReplyDeliveryRuntime.origin;
  const preserveProgressCallbackStartOrder = turn.opts?.preserveProgressCallbackStartOrder === true;
  const runLane = turn.isHeartbeat ? CommandLane.CronNested : CommandLane.Main;
  let queuedUserMessagePersistedAcrossFallback = false;
  let assistantErrorPersistedAcrossFallback = false;
  const messageToolDeliveryState: MessageToolDeliveryState = {
    toolCallIds: new Set(),
    completed: false,
  };
  const userTurnTranscriptRecorder =
    turn.followupRun.userTurnTranscriptRecorder ?? turn.opts?.userTurnTranscriptRecorder;
  const fastModeStartedAtMs = Date.now();
  const fastModeAutoProgressState: FastModeAutoProgressState = {
    offAnnounced: false,
    resetAnnounced: false,
  };
  const bootstrapContextRunKind = turn.opts?.isHeartbeat
    ? ("heartbeat" as const)
    : ("default" as const);
  let githubPublicationAvailability: Promise<boolean> | undefined;
  const preserveUserFacingSessionState = shouldPreserveUserFacingSessionStateForInputProvenance(
    params.effectiveRun.inputProvenance,
  );
  let pendingFallbackCandidateRollback:
    | { provider: string; model: string; rollback: () => Promise<void> }
    | undefined;
  const rollbackClassifiedFallbackCandidateSelection = async (provider: string, model: string) => {
    const pending = pendingFallbackCandidateRollback;
    if (!pending || pending.provider !== provider || pending.model !== model) {
      return;
    }
    pendingFallbackCandidateRollback = undefined;
    try {
      await pending.rollback();
    } catch (rollbackError) {
      logVerbose(
        `failed to roll back classified fallback candidate selection (non-fatal): ${String(rollbackError)}`,
      );
    }
  };
  // Optimistically persists a fallback candidate's provider/model onto the
  // session entry so a subsequent turn targets the same (working) model
  // instead of re-attempting the known-failing primary. `classifyResult`
  // (via `onCandidateRejected` below) rolls this back if the candidate is
  // later rejected and the fallback chain continues to the next one.
  //
  // Gated on an already-established `autoFallbackPrimaryProbe`: that probe is
  // what marks the primary as a known-recurring failure worth remembering
  // (resolved in get-reply.ts from the session's own stored override before
  // a primary is ever attempted). Without one, this is a first-time/cold
  // divergence from the run's own requested provider/model, and must stay
  // turn-local rather than silently retarget the user's next message.
  const persistFallbackCandidateSelection = async (
    provider: string,
    model: string,
    candidateRun: FollowupRun["run"],
  ): Promise<(() => Promise<void>) | undefined> => {
    if (
      !turn.sessionKey ||
      !turn.activeSessionStore ||
      preserveUserFacingSessionState ||
      !params.effectiveRun.autoFallbackPrimaryProbe ||
      (provider === params.effectiveRun.provider && model === params.effectiveRun.model)
    ) {
      return undefined;
    }
    const sessionKey = turn.sessionKey;
    const activeSessionStore = turn.activeSessionStore;
    const activeSessionEntry = activeSessionStore[sessionKey] ?? turn.getActiveSessionEntry();
    if (!activeSessionEntry) {
      return undefined;
    }

    // Don't overwrite a user-initiated model override (e.g. from /models or
    // /model) with the fallback model. The user's explicit selection should
    // survive transient primary-model failures so subsequent messages still
    // target the model the user chose. Fallback persistence is only
    // appropriate when the override was itself set by a previous fallback
    // ("auto") or when there is no override yet.
    //
    // `modelOverrideSource` was added later, so older persisted sessions can
    // carry a user-selected override without the source field. Treat any
    // entry with a `modelOverride` but missing `modelOverrideSource` as legacy
    // user state, matching the backward-compat treatment in
    // session-reset-service.
    const isUserModelOverride =
      activeSessionEntry.modelOverrideSource === "user" ||
      (activeSessionEntry.modelOverrideSource === undefined &&
        Boolean(normalizeOptionalString(activeSessionEntry.modelOverride)) &&
        !hasSessionAutoModelFallbackProvenance(activeSessionEntry));
    if (isUserModelOverride) {
      return undefined;
    }

    const previousState = snapshotFallbackSelectionState(activeSessionEntry);
    const selectionRun =
      candidateRun !== params.effectiveRun && params.effectiveRun.autoFallbackPrimaryProbe
        ? { ...candidateRun, provider: candidateRun.provider, model: params.effectiveRun.model }
        : candidateRun;
    const persistedProvider = resolveOpenAIRuntimeProvider({
      provider,
      config: params.runtimeConfig,
      workspaceDir: turn.followupRun.run.workspaceDir,
    });
    const applied = applyFallbackCandidateSelectionToEntry({
      entry: activeSessionEntry,
      run: selectionRun,
      provider: persistedProvider,
      model,
      force:
        candidateRun !== params.effectiveRun &&
        Boolean(params.effectiveRun.autoFallbackPrimaryProbe),
      ...(params.effectiveRun.autoFallbackPrimaryProbe
        ? {
            origin: {
              provider: params.effectiveRun.autoFallbackPrimaryProbe.provider,
              model: params.effectiveRun.autoFallbackPrimaryProbe.model,
            },
          }
        : {}),
    });
    const nextState = applied.nextState;
    if (!applied.updated || !nextState) {
      return undefined;
    }
    activeSessionStore[sessionKey] = activeSessionEntry;

    try {
      if (turn.storePath) {
        await updateSessionEntry(
          { storePath: turn.storePath, sessionKey },
          (persistedEntry: SessionEntry) => {
            applyFallbackSelectionState(persistedEntry, nextState);
            return buildFallbackSelectionStatePatch(persistedEntry);
          },
        );
      }
    } catch (error) {
      rollbackFallbackSelectionStateIfUnchanged(activeSessionEntry, nextState, previousState);
      activeSessionStore[sessionKey] = activeSessionEntry;
      throw error;
    }

    return async () => {
      const rolledBackInMemory = rollbackFallbackSelectionStateIfUnchanged(
        activeSessionEntry,
        nextState,
        previousState,
      );
      if (rolledBackInMemory) {
        activeSessionStore[sessionKey] = activeSessionEntry;
      }
      if (!turn.storePath) {
        return;
      }
      await updateSessionEntry(
        { storePath: turn.storePath, sessionKey },
        (persistedEntry: SessionEntry) => {
          if (rollbackFallbackSelectionStateIfUnchanged(persistedEntry, nextState, previousState)) {
            return buildFallbackSelectionStatePatch(persistedEntry);
          }
          return null;
        },
      );
    };
  };

  params.timing.logMilestoneIfSlow({
    runId: params.runId,
    sessionId: turn.followupRun.run.sessionId,
    sessionKey: turn.sessionKey,
    milestone: "before_model_fallback",
  });
  const selection = resolveModelFallbackOptions(params.effectiveRun, params.runtimeConfig);
  const resolveCandidateRuntime = (provider: string, model: string) => {
    const candidateRun = resolveFallbackCandidateRun(params.effectiveRun, provider, model);
    const activeEntry = params.liveModelSwitchRuntimeEntry ?? turn.getActiveSessionEntry();
    const sessionRuntimeOverride = resolveSessionRuntimeOverrideForProvider({
      provider,
      entry: activeEntry,
      cfg: params.runtimeConfig,
    });
    const locksPersistedHarness =
      activeEntry?.modelSelectionLocked === true &&
      normalizeLowercaseStringOrEmpty(activeEntry.agentHarnessId) === sessionRuntimeOverride;
    const selectedAuthProfile = resolveRunAuthProfile(candidateRun, provider, {
      config: params.runtimeConfig,
    });
    const pinnedCliRuntime =
      !locksPersistedHarness &&
      sessionRuntimeOverride &&
      isCliProvider(sessionRuntimeOverride, params.runtimeConfig)
        ? sessionRuntimeOverride
        : undefined;
    const cliExecutionProvider =
      pinnedCliRuntime ??
      (sessionRuntimeOverride
        ? provider
        : (resolveCliRuntimeExecutionProvider({
            provider,
            cfg: params.runtimeConfig,
            agentId: turn.followupRun.run.agentId,
            modelId: model,
            authProfileId: selectedAuthProfile.authProfileId,
          }) ?? provider));
    const useCliExecution =
      pinnedCliRuntime !== undefined ||
      (!sessionRuntimeOverride && isCliProvider(cliExecutionProvider, params.runtimeConfig));
    return {
      candidateRun,
      sessionRuntimeOverride,
      cliExecutionProvider,
      useCliExecution,
    };
  };
  return params.timing.measure("model_fallback", () =>
    runEmbeddedAgentEntry<EmbeddedAgentRunResult>({
      selection: {
        cfg: selection.cfg,
        provider: selection.provider,
        model: selection.model,
        requestedRouteResolution: selection.requestedRouteResolution,
        agentDir: selection.agentDir,
        fallbacksOverride: selection.fallbacksOverride,
        userLockedAuthProfileId:
          turn.followupRun.run.authProfileIdSource === "user"
            ? turn.followupRun.run.authProfileId
            : undefined,
      },
      identity: {
        runId: params.runId,
        agentId: turn.followupRun.run.agentId,
        sessionId: turn.followupRun.run.sessionId,
        sessionKey: selection.sessionKey,
        lane: runLane,
      },
      harness: {
        workspaceDir: turn.followupRun.run.workspaceDir,
        sessionKey: turn.followupRun.run.runtimePolicySessionKey ?? turn.sessionKey,
        preparation: {
          kind: "measured",
          run: (prepare) => params.timing.measure("fallback_prepare_harness", prepare),
        },
        resolveRuntimeOverride: (provider) =>
          resolveSessionRuntimeOverrideForProvider({
            provider,
            entry: params.liveModelSwitchRuntimeEntry ?? turn.getActiveSessionEntry(),
            cfg: params.runtimeConfig,
          }),
        resolveContextEngineHost: (provider, model) => {
          const runtime = resolveCandidateRuntime(provider, model);
          if (!runtime.useCliExecution) {
            return undefined;
          }
          const backend = resolveCliBackendConfig(
            runtime.cliExecutionProvider,
            params.runtimeConfig,
            { agentId: turn.followupRun.run.agentId },
          );
          return buildGenericCliContextEngineHostSupport({
            backendId: backend?.id ?? runtime.cliExecutionProvider,
            ...(backend?.contextEngineHostCapabilities
              ? { capabilities: backend.contextEngineHostCapabilities }
              : {}),
          });
        },
      },
      behavior: {
        kind: "channel-delivery",
        readDeliveryEvidence: () => ({
          hasDirectlySentBlockReply: params.directlySentBlockKeys.size > 0,
          hasBlockReplyPipelineOutput: Boolean(
            turn.blockReplyPipeline?.hasBuffered() || turn.blockReplyPipeline?.didStream(),
          ),
        }),
        onCandidateRejected: rollbackClassifiedFallbackCandidateSelection,
      },
      sessionOverride: {
        kind: "reconcile-completed",
        reconcile: params.clearRecoveredAutoFallbackPrimaryProbe,
      },
      abortSignal: params.runAbortSignal,
      onFallbackStep: (step) => {
        emitModelFallbackStepLifecycle({ runId: params.runId, sessionKey: turn.sessionKey, step });
      },
      runCandidate: async (provider, model, runOptions) => {
        invalidateTurnCompactionContext(params.state.compaction);
        params.state.attemptedRuntimeProvider = provider;
        params.state.attemptedRuntimeModel = model;
        const runtime = params.timing.measureSync("fallback_resolve_runtime", () =>
          resolveCandidateRuntime(provider, model),
        );
        const candidateRun = runtime.candidateRun;
        bindSourceReplyDeliveryRuntime(candidateRun, sourceReplyDeliveryRuntime);
        // CLI prompts are fixed to their session binding, so dispatch must publish that
        // same stable mode or a valid assistant reply can be silently suppressed.
        const candidateSourceReplyDeliveryMode =
          sourceReplyDeliveryModeOrigin === "runtime_default" && runtime.useCliExecution
            ? (candidateRun.cliSessionBindingFacts?.sourceReplyDeliveryMode ?? "automatic")
            : sourceReplyDeliveryRuntime.currentMode;
        const applySourceReplyDeliveryModeBeforeInvocation =
          sourceReplyDeliveryModeOrigin !== "runtime_default" || runtime.useCliExecution;
        if (candidateSourceReplyDeliveryMode && applySourceReplyDeliveryModeBeforeInvocation) {
          sourceReplyDeliveryRuntime.applyMode(candidateRun, candidateSourceReplyDeliveryMode);
        }
        const candidateThinkLevel = resolveCandidateThinkingLevel({
          cfg: params.runtimeConfig,
          provider,
          modelId: model,
          level: turn.followupRun.run.thinkLevel,
          catalog: turn.followupRun.run.thinkingCatalog,
          agentId: turn.followupRun.run.agentId,
          sessionKey: turn.followupRun.run.runtimePolicySessionKey ?? turn.sessionKey,
          sessionEntry: turn.getActiveSessionEntry(),
        });
        const candidateFastMode = resolveRunFastModeForFallbackCandidate({
          run: candidateRun,
          config: params.runtimeConfig,
          provider,
          model,
          sessionEntry: turn.getActiveSessionEntry(),
        });
        const activeProbe = params.effectiveRun.autoFallbackPrimaryProbe;
        if (activeProbe && provider === activeProbe.provider && model === activeProbe.model) {
          markAutoFallbackPrimaryProbe({ probe: activeProbe, sessionKey: turn.sessionKey });
        }
        turn.opts?.onModelSelected?.({ provider, model, thinkLevel: candidateThinkLevel });
        try {
          const rollbackFallbackCandidateSelection = await params.timing.measure(
            "fallback_persist_selection",
            () => persistFallbackCandidateSelection(provider, model, candidateRun),
          );
          if (rollbackFallbackCandidateSelection) {
            pendingFallbackCandidateRollback = {
              provider,
              model,
              rollback: rollbackFallbackCandidateSelection,
            };
          }
        } catch (error) {
          logVerbose(
            `failed to persist fallback candidate selection (non-fatal): ${String(error)}`,
          );
        }
        const signalExecutionPhaseForCandidate: AgentFallbackCandidateCommonParams["signalExecutionPhaseForTyping"] =
          (info) => {
            if (
              params.state.compaction.count > 0 &&
              (info.phase === "model_call_started" || info.phase === "process_spawned")
            ) {
              params.state.postCompactionModelAttempted = true;
            }
            params.signalExecutionPhaseForTyping(info);
          };
        const common = {
          preparedRunAdmission: params.preparedRunAdmission,
          turn,
          candidateRun,
          runtimeConfig: params.runtimeConfig,
          provider,
          model,
          candidateThinkLevel,
          candidateFastMode,
          runId: params.runId,
          runAbortSignal: params.runAbortSignal,
          runLane,
          isFinalFallbackAttempt: runOptions?.isFinalFallbackAttempt,
          suppressQueuedUserPersistenceForCandidate:
            (turn.followupRun.run.suppressNextUserMessagePersistence ?? false) ||
            queuedUserMessagePersistedAcrossFallback,
          userTurnTranscriptRecorder,
          contextEngineLogicalTurnLease: runOptions.contextEngineLogicalTurnLease,
          onContextEngineTurnCandidate: runOptions.onContextEngineTurnCandidate,
          notifyUserMessagePersisted: () => {
            queuedUserMessagePersistedAcrossFallback = true;
          },
          fastModeStartedAtMs,
          fastModeAutoProgressState,
          bootstrapContextRunKind,
          bootstrapPromptWarningSignaturesSeen: params.state.bootstrapPromptWarningSignaturesSeen,
          currentTurnImages: params.currentTurnImages,
          signalExecutionPhaseForTyping: signalExecutionPhaseForCandidate,
          notifyAgentRunStart: params.notifyAgentRunStart,
          preserveProgressCallbackStartOrder,
          presentation: params.presentation,
          timing: params.timing,
          onLifecycleBackstop: (backstop: AgentLifecycleTerminalBackstop) => {
            params.state.pendingLifecycleTerminal = { provider, model, backstop };
          },
          deferredLifecycle: params.state.deferredLifecycle,
        } satisfies AgentFallbackCandidateCommonParams;
        if (runtime.useCliExecution) {
          params.state.deferredLifecycle.handoffToCli();
          const candidate = await runCliFallbackCandidate({
            ...common,
            cliExecutionProvider: runtime.cliExecutionProvider,
            lifecycleGeneration: params.state.lifecycleGeneration,
          });
          params.state.bootstrapPromptWarningSignaturesSeen =
            candidate.bootstrapPromptWarningSignaturesSeen;
          return candidate.result;
        }
        const candidate = await runEmbeddedFallbackCandidate({
          ...common,
          githubPublicationAvailable: await (githubPublicationAvailability ??=
            turn.sessionKey && params.effectiveRun.agentId
              ? prepareGitHubPublicationAvailability({
                  sessionId: turn.followupRun.run.sessionId,
                  sessionKey: turn.sessionKey,
                  agentId: params.effectiveRun.agentId,
                })
              : Promise.resolve(false)),
          effectiveRun: params.effectiveRun,
          sessionRuntimeOverride: runtime.sessionRuntimeOverride,
          getLifecycleGeneration: () => params.state.lifecycleGeneration,
          onLifecycleGeneration: (generation) => {
            params.state.lifecycleGeneration = generation;
          },
          allowTransientCooldownProbe: runOptions?.allowTransientCooldownProbe,
          suppressAssistantErrorPersistenceForCandidate: assistantErrorPersistedAcrossFallback,
          onAssistantErrorMessagePersisted: () => {
            assistantErrorPersistedAcrossFallback = true;
          },
          notifyUserAboutCompaction: params.notifyUserAboutCompaction,
          messageToolDeliveryState,
          onCompactionFacts: ({ accounting, postCompactionModelAttempted }) => {
            if (accounting) {
              recordTurnCompaction(params.state.compaction, accounting);
            }
            params.state.postCompactionModelAttempted ||= postCompactionModelAttempted;
          },
        });
        params.state.bootstrapPromptWarningSignaturesSeen =
          candidate.bootstrapPromptWarningSignaturesSeen;
        return candidate.result;
      },
    }),
  );
}

export type AgentFallbackCandidatesResult = Awaited<ReturnType<typeof runAgentFallbackCandidates>>;
