import { asOptionalRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import {
  consumeTrackedToolExecutionStarted,
  peekAdjustedParamsForToolCall,
  peekPreExecutionBlockedToolCall,
} from "./agent-tools.before-tool-call.state.js";
import type { EmbeddedRunAttemptParams } from "./embedded-agent-runner/run/types.js";
import { isBenignHousekeepingShellCommand } from "./tool-display-exec-benign-housekeeping.js";
import { buildToolEffectReceipt } from "./tool-effect-receipt.js";
import { createToolErrorState } from "./tool-error-state.js";
import { isExecLikeToolName, type ToolErrorSummary } from "./tool-error-summary.js";
import { buildToolMutationState } from "./tool-mutation.js";

/** Build one attempt-scoped facts-in/state-out terminal observer for every harness. */
export function createToolTerminalObserver(
  runId: string,
): NonNullable<EmbeddedRunAttemptParams["observeToolTerminal"]> {
  const errors = createToolErrorState();

  return (observation) => {
    const trackedExecutionStarted = observation.toolCallId
      ? consumeTrackedToolExecutionStarted(observation.toolCallId, runId)
      : undefined;
    const trackedArguments = observation.toolCallId
      ? peekAdjustedParamsForToolCall(observation.toolCallId, runId)
      : undefined;
    const executionPrevented = observation.toolCallId
      ? peekPreExecutionBlockedToolCall(observation.toolCallId, runId)
      : false;
    const executionStarted =
      (trackedExecutionStarted ?? observation.executionStarted ?? true) && !executionPrevented;
    const executedArguments = asRecord(trackedArguments) ?? asRecord(observation.arguments);
    const mutation = observation.ownerMutation
      ? buildToolMutationState(observation.toolName, executedArguments, {
          ownerKey: observation.ownerMutation.ownerKey,
        })
      : (observation.nativeMutation ??
        buildToolMutationState(observation.toolName, executedArguments));
    const replaySafe = observation.replaySafe ?? mutation.replaySafe;
    let lastToolError: ToolErrorSummary | undefined;
    if (observation.outcome === "failure") {
      const mutatingAction = executionStarted && mutation.mutatingAction;
      // A fused shell chain (e.g. `mkdir -p scratch && find / -name "x*"`)
      // reports one exit code for every stage; if every stage is benign
      // housekeeping, the recovered-error note shouldn't blame the task for
      // bookkeeping noise like a permission-denied `find`.
      const execCommand =
        typeof executedArguments?.command === "string" ? executedArguments.command : undefined;
      const benignHousekeepingError =
        executionStarted &&
        isExecLikeToolName(observation.toolName) &&
        isBenignHousekeepingShellCommand(execCommand);
      const failure: ToolErrorSummary = {
        toolName: observation.toolName,
        ...(observation.meta ? { meta: observation.meta } : {}),
        ...observation.failure,
        executionStarted,
        mutatingAction,
        ...(benignHousekeepingError ? { benignHousekeepingError } : {}),
      };
      lastToolError = errors.recordFailure(failure).lastToolError;
    } else {
      lastToolError = errors.recordSuccess(observation.toolName).lastToolError;
    }

    return {
      ...(lastToolError ? { lastToolError } : {}),
      executionStarted,
      ...(executedArguments ? { executedArguments } : {}),
      sideEffectEvidence: executionStarted && !replaySafe,
      effectReceipt: buildToolEffectReceipt({
        executionStarted,
        mutatingAction: mutation.mutatingAction,
        replaySafe,
        outcome: observation.outcome,
      }),
    };
  };
}
