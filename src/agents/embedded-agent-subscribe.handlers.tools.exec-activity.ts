import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import {
  emitAgentActivityEvent,
  type AgentCommandOutputEventData,
} from "../infra/agent-activity-events.js";
import type { AgentApprovalEventData } from "../infra/agent-events.js";
import {
  extractExecOutput,
  extractLiveExecOutput,
  readExecToolDetails,
} from "./embedded-agent-subscribe.handlers.tools.results.js";
import {
  buildCommandItemId,
  buildCommandItemTitle,
  emitAgentEventCallbackBestEffort,
  emitTrackedItemEvent,
} from "./embedded-agent-subscribe.handlers.tools.start.js";
import type { ToolHandlerContext } from "./embedded-agent-subscribe.handlers.types.js";
import { extractToolErrorMessage } from "./embedded-agent-tool-results.js";
import { parseExecApprovalResultText } from "./exec-approval-result.js";

/** Emits approval and command-output activity events for a finished exec tool call. */
export function emitExecToolActivityEvents(params: {
  ctx: ToolHandlerContext;
  toolName: string;
  toolCallId: string;
  meta: string | undefined;
  startedAt: number | undefined;
  endedAt: number;
  eventResult: unknown;
  sanitizedResult: unknown;
  isToolError: boolean;
  terminalErrorStatus: "failed" | "blocked";
}): void {
  const {
    ctx,
    toolName,
    toolCallId,
    meta,
    startedAt,
    endedAt,
    eventResult,
    sanitizedResult,
    isToolError,
    terminalErrorStatus,
  } = params;
  // Use sanitizedResult so `aggregated` is redacted before reaching command_output.
  const execDetails = readExecToolDetails(sanitizedResult);
  const commandItemId = buildCommandItemId(toolCallId);
  if (
    execDetails?.status === "approval-pending" ||
    execDetails?.status === "approval-unavailable"
  ) {
    const approvalStatus = execDetails.status === "approval-pending" ? "pending" : "unavailable";
    const approvalData: AgentApprovalEventData = {
      phase: "requested",
      kind: "exec",
      status: approvalStatus,
      title:
        approvalStatus === "pending"
          ? "Command approval requested"
          : "Command approval unavailable",
      itemId: commandItemId,
      toolCallId,
      ...(execDetails.status === "approval-pending"
        ? {
            approvalId: execDetails.approvalId,
            approvalSlug: execDetails.approvalSlug,
          }
        : {}),
      command: execDetails.command,
      host: execDetails.host,
      ...(execDetails.status === "approval-unavailable" ? { reason: execDetails.reason } : {}),
      message: execDetails.warningText,
    };
    emitAgentActivityEvent({
      runId: ctx.params.runId,
      ...(ctx.params.sessionKey ? { sessionKey: ctx.params.sessionKey } : {}),
      stream: "approval",
      data: approvalData,
    });
    emitAgentEventCallbackBestEffort(ctx, {
      stream: "approval",
      data: approvalData,
    });
    emitTrackedItemEvent(ctx, {
      itemId: commandItemId,
      phase: "end",
      kind: "command",
      title: buildCommandItemTitle(toolName, meta),
      status: "blocked",
      name: toolName,
      meta,
      toolCallId,
      startedAt,
      endedAt,
      ...(execDetails.status === "approval-pending"
        ? {
            approvalId: execDetails.approvalId,
            approvalSlug: execDetails.approvalSlug,
            summary: "Awaiting approval before command can run.",
          }
        : {
            summary: "Command is blocked because no interactive approval route is available.",
          }),
    });
  } else {
    const output = extractLiveExecOutput(eventResult);
    const rawOutput = extractExecOutput(sanitizedResult);
    const commandStatus =
      execDetails?.status === "failed" || isToolError ? terminalErrorStatus : "completed";
    emitTrackedItemEvent(ctx, {
      itemId: commandItemId,
      phase: "end",
      kind: "command",
      title: buildCommandItemTitle(toolName, meta),
      status: commandStatus,
      name: toolName,
      meta,
      toolCallId,
      startedAt,
      endedAt,
      ...(output ? { summary: output } : {}),
      ...(isToolError && extractToolErrorMessage(sanitizedResult)
        ? { error: extractToolErrorMessage(sanitizedResult) }
        : {}),
    });
    const outputData: AgentCommandOutputEventData = {
      itemId: commandItemId,
      phase: "end",
      title: buildCommandItemTitle(toolName, meta),
      toolCallId,
      name: toolName,
      ...(output ? { output } : {}),
      status: commandStatus,
      ...(execDetails && "exitCode" in execDetails ? { exitCode: execDetails.exitCode } : {}),
      ...(execDetails &&
      "durationMs" in execDetails &&
      typeof execDetails.durationMs === "number" &&
      Number.isFinite(execDetails.durationMs) &&
      execDetails.durationMs >= 0
        ? { durationMs: execDetails.durationMs }
        : {}),
      ...(execDetails && "cwd" in execDetails && typeof execDetails.cwd === "string"
        ? { cwd: execDetails.cwd }
        : {}),
    };
    emitAgentActivityEvent({
      runId: ctx.params.runId,
      ...(ctx.params.sessionKey ? { sessionKey: ctx.params.sessionKey } : {}),
      stream: "command_output",
      data: outputData,
    });
    emitAgentEventCallbackBestEffort(ctx, {
      stream: "command_output",
      data: outputData,
    });

    if (typeof rawOutput === "string") {
      const parsedApprovalResult = parseExecApprovalResultText(rawOutput);
      if (parsedApprovalResult.kind === "denied") {
        const approvalData: AgentApprovalEventData = {
          phase: "resolved",
          kind: "exec",
          status: normalizeOptionalLowercaseString(parsedApprovalResult.metadata)?.includes(
            "approval-request-failed",
          )
            ? "failed"
            : "denied",
          title: "Command approval resolved",
          itemId: commandItemId,
          toolCallId,
          message: parsedApprovalResult.body || parsedApprovalResult.raw,
        };
        emitAgentActivityEvent({
          runId: ctx.params.runId,
          ...(ctx.params.sessionKey ? { sessionKey: ctx.params.sessionKey } : {}),
          stream: "approval",
          data: approvalData,
        });
        emitAgentEventCallbackBestEffort(ctx, {
          stream: "approval",
          data: approvalData,
        });
      }
    }
  }
}
