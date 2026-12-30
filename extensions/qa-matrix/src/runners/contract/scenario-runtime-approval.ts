// Qa Matrix plugin module implements scenario runtime approval behavior.
import { randomUUID } from "node:crypto";
import {
  MATRIX_QA_APPROVAL_SHORT_WINDOW_MS,
  assertAcceptedApprovalRequest,
  assertApprovalDecisionResult,
  buildMatrixApprovalArtifact,
  listDriverDmApprovalCandidateRoomIds,
  reactToApproval,
  readAcceptedApprovalRequestId,
  requestExecApproval,
  requestPluginApproval,
  resolveApprovalDecision,
  runExecApprovalScenario,
  waitForApprovalDecision,
  waitForApprovalEvent,
  waitForObservedApprovalEvent,
} from "./scenario-runtime-approval.helpers.js";
import {
  advanceMatrixQaActorCursor,
  buildMatrixQaToken,
  primeMatrixQaDriverScenarioClient,
  type MatrixQaScenarioContext,
} from "./scenario-runtime-shared.js";
import type { MatrixQaScenarioExecution } from "./scenario-types.js";

export async function runApprovalExecMetadataSingleEventScenario(context: MatrixQaScenarioContext) {
  return await runExecApprovalScenario({
    context,
    decision: "allow-once",
    tokenPrefix: "MATRIX_QA_APPROVAL_EXEC",
  });
}

export async function runApprovalExecMetadataChunkedScenario(context: MatrixQaScenarioContext) {
  return await runExecApprovalScenario({
    context,
    decision: "allow-once",
    expectChunk: true,
    tokenPrefix: "MATRIX_QA_APPROVAL_CHUNKED",
  });
}

export async function runApprovalDenyReactionScenario(context: MatrixQaScenarioContext) {
  return await runExecApprovalScenario({
    context,
    decision: "deny",
    tokenPrefix: "MATRIX_QA_APPROVAL_DENY",
  });
}

export async function runApprovalThreadTargetScenario(context: MatrixQaScenarioContext) {
  const { client, startSince } = await primeMatrixQaDriverScenarioClient(context);
  const token = buildMatrixQaToken("MATRIX_QA_APPROVAL_THREAD_ROOT");
  const rootEventId = await client.sendTextMessage({
    body: `Matrix approval thread root ${token}`,
    roomId: context.roomId,
  });
  const result = await runExecApprovalScenario({
    context,
    decision: "allow-once",
    threadRootEventId: rootEventId,
    tokenPrefix: "MATRIX_QA_APPROVAL_THREAD",
  });
  advanceMatrixQaActorCursor({
    actorId: "driver",
    syncState: context.syncState,
    startSince,
  });
  return {
    artifacts: {
      ...result.artifacts,
      rootEventId,
    },
    details: [result.details, `thread root event: ${rootEventId}`].join("\n"),
  } satisfies MatrixQaScenarioExecution;
}

export async function runApprovalPluginMetadataSingleEventScenario(
  context: MatrixQaScenarioContext,
) {
  const { startSince } = await primeMatrixQaDriverScenarioClient(context);
  const token = buildMatrixQaToken("MATRIX_QA_PLUGIN_APPROVAL");
  const accepted = await requestPluginApproval({ context, token });
  const approvalId = readAcceptedApprovalRequestId(accepted);
  const approval = await waitForApprovalEvent({
    context,
    expectedApprovalId: approvalId,
    expectedKind: "plugin",
    roomId: context.roomId,
    since: startSince,
  });
  const approvalMetadata = approval.event.approval;
  if (
    approvalMetadata?.pluginId !== "qa-matrix-plugin" ||
    approvalMetadata.toolName !== "matrix_qa_tool" ||
    approvalMetadata.severity !== "warning" ||
    approvalMetadata.agentId !== "qa"
  ) {
    throw new Error(`plugin approval event ${approval.event.eventId} did not expose plugin fields`);
  }
  const reaction = await reactToApproval({
    context,
    decision: "allow-once",
    roomId: context.roomId,
    targetEventId: approval.event.eventId,
  });
  const result = await waitForApprovalDecision({
    approvalId,
    context,
    kind: "plugin",
  });
  assertApprovalDecisionResult({
    approvalId,
    decision: "allow-once",
    result,
  });
  return {
    artifacts: {
      approval: buildMatrixApprovalArtifact(approval.event),
      reactionEmoji: reaction.reaction?.key,
      reactionEventId: reaction.eventId,
      reactionTargetEventId: reaction.reaction?.eventId,
      token,
    },
    details: [
      `approval event: ${approval.event.eventId}`,
      `approval id: ${approvalMetadata.id}`,
      `plugin id: ${approvalMetadata.pluginId ?? "<missing>"}`,
      `tool name: ${approvalMetadata.toolName ?? "<missing>"}`,
      `decision: allow-once`,
    ].join("\n"),
  } satisfies MatrixQaScenarioExecution;
}

export async function runApprovalChannelTargetBothScenario(context: MatrixQaScenarioContext) {
  const { client, startSince } = await primeMatrixQaDriverScenarioClient(context);
  const dmRoomIds = listDriverDmApprovalCandidateRoomIds(context);
  const token = buildMatrixQaToken("MATRIX_QA_APPROVAL_BOTH");
  const approvalId = `qa-${token.toLowerCase()}-${randomUUID().slice(0, 8)}`;
  const accepted = await requestExecApproval({
    context,
    command: `printf ${token}`,
    id: approvalId,
  });
  assertAcceptedApprovalRequest({ approvalId, result: accepted });
  const channelApproval = await waitForApprovalEvent({
    context,
    expectedApprovalId: approvalId,
    expectedKind: "exec",
    roomId: context.roomId,
    since: startSince,
  });
  const dmApproval = await waitForObservedApprovalEvent({
    context,
    excludedRoomIds: [context.roomId],
    expectedApprovalId: approvalId,
    expectedKind: "exec",
    roomIds: dmRoomIds,
    timeoutMs: context.timeoutMs,
  });
  if (channelApproval.event.approval?.id !== dmApproval.event.approval?.id) {
    throw new Error("target=both delivered different approval ids to channel and DM");
  }
  await resolveApprovalDecision({
    approvalId,
    context,
    decision: "allow-once",
    kind: "exec",
  });
  const lateDuplicate = await client.waitForOptionalRoomEvent({
    observedEvents: context.observedEvents,
    predicate: (event) =>
      event.sender === context.sutUserId &&
      event.type === "m.room.message" &&
      event.approval?.id === approvalId &&
      event.eventId !== channelApproval.event.eventId &&
      event.eventId !== dmApproval.event.eventId,
    roomId: context.roomId,
    timeoutMs: MATRIX_QA_APPROVAL_SHORT_WINDOW_MS,
  });
  if (lateDuplicate.matched) {
    throw new Error(`approval ${approvalId} was re-delivered after resolution`);
  }
  return {
    artifacts: {
      approvals: [
        buildMatrixApprovalArtifact(channelApproval.event),
        buildMatrixApprovalArtifact(dmApproval.event),
      ],
      token,
    },
    details: [
      `channel approval event: ${channelApproval.event.eventId}`,
      `dm approval event: ${dmApproval.event.eventId}`,
      `approval id: ${approvalId}`,
      `cleanup decision: allow-once`,
    ].join("\n"),
  } satisfies MatrixQaScenarioExecution;
}
