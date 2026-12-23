// Qa Matrix tests cover scenarios plugin behavior.
import { describe, expect, it, beforeEach, vi } from "vitest";
const { createMatrixQaClient } = vi.hoisted(() => ({
  createMatrixQaClient: vi.fn(),
}));
const {
  createMatrixQaE2eeScenarioClient,
  loadMatrixQaE2eeRuntime,
  runMatrixQaE2eeBootstrap,
  startMatrixQaFaultProxy,
} = vi.hoisted(() => ({
  createMatrixQaE2eeScenarioClient: vi.fn(),
  loadMatrixQaE2eeRuntime: vi.fn(),
  runMatrixQaE2eeBootstrap: vi.fn(),
  startMatrixQaFaultProxy: vi.fn(),
}));
const {
  formatMatrixQaCliCommand,
  redactMatrixQaCliOutput,
  resolveMatrixQaOpenClawCliEntryPath,
  runMatrixQaOpenClawCli,
  startMatrixQaOpenClawCli,
} = vi.hoisted(() => ({
  formatMatrixQaCliCommand: (args: string[]) => `openclaw ${args.join(" ")}`,
  redactMatrixQaCliOutput: (text: string) => text,
  resolveMatrixQaOpenClawCliEntryPath: (cwd: string) => `${cwd}/dist/index.js`,
  runMatrixQaOpenClawCli: vi.fn(),
  startMatrixQaOpenClawCli: vi.fn(),
}));

vi.mock("../../substrate/client.js", () => ({
  createMatrixQaClient,
}));
vi.mock("../../substrate/e2ee-client.js", () => ({
  createMatrixQaE2eeScenarioClient,
  loadMatrixQaE2eeRuntime,
  runMatrixQaE2eeBootstrap,
}));
vi.mock("../../substrate/fault-proxy.js", () => ({
  startMatrixQaFaultProxy,
}));
vi.mock("./scenario-runtime-cli.js", () => ({
  formatMatrixQaCliCommand,
  redactMatrixQaCliOutput,
  resolveMatrixQaOpenClawCliEntryPath,
  runMatrixQaOpenClawCli,
  startMatrixQaOpenClawCli,
}));

import type { MatrixQaObservedEvent } from "../../substrate/events.js";
import {
  testing as scenarioTesting,
  MATRIX_QA_SCENARIOS,
  runMatrixQaScenario,
  type MatrixQaScenarioContext,
} from "./scenarios.js";

function requireMatrixQaScenario(id: string): (typeof MATRIX_QA_SCENARIOS)[number] {
  const scenario = MATRIX_QA_SCENARIOS.find((entry) => entry.id === id);
  if (!scenario) {
    throw new Error(`Expected Matrix QA scenario "${id}"`);
  }
  return scenario;
}

function matrixQaScenarioContext(): MatrixQaScenarioContext {
  return {
    baseUrl: "http://127.0.0.1:28008/",
    canary: undefined,
    driverAccessToken: "driver-token",
    driverUserId: "@driver:matrix-qa.test",
    observedEvents: [],
    observerAccessToken: "observer-token",
    observerUserId: "@observer:matrix-qa.test",
    registrationToken: "registration-token",
    roomId: "!main:matrix-qa.test",
    restartGateway: undefined,
    syncState: {},
    sutAccessToken: "sut-token",
    sutUserId: "@sut:matrix-qa.test",
    timeoutMs: 8_000,
    topology: {
      defaultRoomId: "!main:matrix-qa.test",
      defaultRoomKey: "main",
      rooms: [
        {
          key: "main",
          kind: "group",
          memberRoles: ["driver", "observer", "sut"],
          memberUserIds: [
            "@driver:matrix-qa.test",
            "@observer:matrix-qa.test",
            "@sut:matrix-qa.test",
          ],
          name: "Main",
          requireMention: true,
          roomId: "!main:matrix-qa.test",
        },
      ],
    },
  };
}

function matrixQaMessageEvent(
  overrides: Partial<MatrixQaObservedEvent> &
    Pick<MatrixQaObservedEvent, "body" | "eventId" | "kind">,
): MatrixQaObservedEvent {
  return {
    roomId: "!main:matrix-qa.test",
    sender: "@sut:matrix-qa.test",
    type: "m.room.message",
    ...overrides,
  };
}

type MockCallSource = {
  mock: {
    calls: ArrayLike<ReadonlyArray<unknown>>;
  };
};

function mockCall(source: MockCallSource, label: string, callIndex = 0) {
  const calls = source.mock.calls;
  const resolvedIndex = callIndex < 0 ? calls.length + callIndex : callIndex;
  const call = calls[resolvedIndex];
  if (!call) {
    throw new Error(`expected ${label} call ${callIndex}`);
  }
  return call;
}

describe("matrix live qa scenarios", () => {
  beforeEach(() => {
    createMatrixQaClient.mockReset();
    createMatrixQaE2eeScenarioClient.mockReset();
    loadMatrixQaE2eeRuntime.mockReset().mockResolvedValue({
      openMatrixInboundDedupeStoreOptions: ({ stateDir }: { stateDir?: string }) => ({
        namespace: "inbound-dedupe",
        maxEntries: 20_000,
        env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      }),
    });
    runMatrixQaE2eeBootstrap.mockReset();
    runMatrixQaOpenClawCli.mockReset();
    startMatrixQaOpenClawCli.mockReset();
    startMatrixQaFaultProxy.mockReset();
  });
  it("waits for the driver Matrix approval reaction echo before awaiting the decision", async () => {
    const context = matrixQaScenarioContext();
    let approvalId = "";
    const gatewayCall = vi.fn().mockImplementation(async (method: string, ...args: unknown[]) => {
      if (method === "exec.approval.request") {
        const params = args.find(
          (arg): arg is { id?: unknown } => typeof arg === "object" && arg !== null && "id" in arg,
        );
        const payload =
          typeof params === "object" && params !== null ? (params as { id?: unknown }) : undefined;
        if (typeof payload?.id !== "string") {
          throw new Error("approval request missing id");
        }
        approvalId = payload.id;
        return { id: approvalId, status: "accepted" };
      }
      if (method === "exec.approval.waitDecision") {
        return { decision: "allow-once", id: approvalId };
      }
      throw new Error(`unexpected gateway method ${method}`);
    });
    context.gatewayCall = gatewayCall;
    const rootEventId = "$approval-thread-root";
    const approvalEventId = "$approval-thread-event";
    const sendReaction = vi.fn().mockResolvedValue("$driver-approval-reaction");
    const waitForRoomEvent = vi
      .fn()
      .mockImplementationOnce(async () => ({
        event: matrixQaMessageEvent({
          approval: {
            allowedDecisions: ["allow-once", "deny"],
            hasCommandText: true,
            id: approvalId,
            kind: "exec",
            state: "pending",
            type: "approval.request",
            version: 1,
          },
          body: "approval requested",
          eventId: approvalEventId,
          kind: "message",
          relatesTo: {
            eventId: rootEventId,
            inReplyToId: rootEventId,
            isFallingBack: true,
            relType: "m.thread",
          },
        }),
        since: "driver-sync-approval",
      }))
      .mockImplementationOnce(async () => ({
        event: {
          eventId: "$bot-approval-option",
          kind: "reaction",
          reaction: {
            eventId: approvalEventId,
            key: "✅",
          },
          roomId: "!main:matrix-qa.test",
          sender: "@sut:matrix-qa.test",
          type: "m.reaction",
        } satisfies MatrixQaObservedEvent,
        since: "driver-sync-option",
      }))
      .mockImplementationOnce(async () => ({
        event: {
          eventId: "$driver-approval-reaction",
          kind: "reaction",
          reaction: {
            eventId: approvalEventId,
            key: "✅",
          },
          roomId: "!main:matrix-qa.test",
          sender: "@driver:matrix-qa.test",
          type: "m.reaction",
        } satisfies MatrixQaObservedEvent,
        since: "driver-sync-driver-reaction",
      }));
    createMatrixQaClient.mockReturnValue({
      primeRoom: vi.fn().mockResolvedValue("driver-sync-start"),
      sendReaction,
      sendTextMessage: vi.fn().mockResolvedValue(rootEventId),
      waitForRoomEvent,
    });

    const scenario = requireMatrixQaScenario("matrix-approval-thread-target");

    const result = await runMatrixQaScenario(scenario, context);
    const artifacts = result.artifacts as Record<string, unknown>;
    expect(artifacts.reactionEventId).toBe("$driver-approval-reaction");
    expect(artifacts.reactionTargetEventId).toBe(approvalEventId);
    expect(waitForRoomEvent).toHaveBeenCalledTimes(3);
    expect(mockCall(gatewayCall, "gatewayCall", -1)[0]).toBe("exec.approval.waitDecision");
  });

  it("reuses observed Matrix approval events across channel and DM target=both waits", async () => {
    const context = matrixQaScenarioContext();
    context.topology.rooms.push(
      {
        key: scenarioTesting.MATRIX_QA_DRIVER_DM_ROOM_KEY,
        kind: "dm",
        memberRoles: ["driver", "sut"],
        memberUserIds: ["@driver:matrix-qa.test", "@sut:matrix-qa.test"],
        name: "Driver DM",
        requireMention: false,
        roomId: "!driver-dm:matrix-qa.test",
      },
      {
        key: scenarioTesting.MATRIX_QA_DRIVER_DM_SHARED_ROOM_KEY,
        kind: "dm",
        memberRoles: ["driver", "sut"],
        memberUserIds: ["@driver:matrix-qa.test", "@sut:matrix-qa.test"],
        name: "Driver shared DM",
        requireMention: false,
        roomId: "!driver-shared-dm:matrix-qa.test",
      },
    );
    let approvalId = "";
    const gatewayCall = vi.fn().mockImplementation(async (method: string, ...args: unknown[]) => {
      if (method === "exec.approval.request") {
        const payload = args.find(
          (arg): arg is { id?: string } => typeof arg === "object" && arg !== null && "id" in arg,
        );
        approvalId = payload?.id ?? "";
        return { id: approvalId, status: "accepted" };
      }
      if (method === "exec.approval.resolve") {
        return { ok: true };
      }
      throw new Error(`unexpected gateway method ${method}`);
    });
    context.gatewayCall = gatewayCall;

    const buildApprovalEvent = (eventId: string, roomId: string) =>
      matrixQaMessageEvent({
        approval: {
          allowedDecisions: ["allow-once", "deny"],
          hasCommandText: true,
          id: approvalId,
          kind: "exec",
          state: "pending",
          type: "approval.request",
          version: 1,
        },
        body: "approval requested",
        eventId,
        kind: "message",
        roomId,
      });
    const waitForRoomEvent = vi.fn().mockImplementation(async () => {
      const channelApproval = buildApprovalEvent("$approval-both-channel", "!main:matrix-qa.test");
      const dmApproval = buildApprovalEvent(
        "$approval-both-dm",
        "!driver-runtime-dm:matrix-qa.test",
      );
      context.observedEvents.push(channelApproval, dmApproval, {
        eventId: "$approval-both-option",
        kind: "reaction",
        reaction: {
          eventId: "$approval-both-channel",
          key: "✅",
        },
        roomId: "!main:matrix-qa.test",
        sender: "@sut:matrix-qa.test",
        type: "m.reaction",
      });
      return { event: channelApproval, since: "driver-sync-approval" };
    });
    const waitForOptionalRoomEvent = vi.fn().mockResolvedValue({
      matched: false,
      since: "driver-sync-late-window",
    });
    createMatrixQaClient
      .mockReturnValueOnce({
        primeRoom: vi.fn().mockResolvedValue("driver-sync-start"),
        waitForOptionalRoomEvent,
      })
      .mockReturnValueOnce({
        waitForRoomEvent,
      });

    const scenario = requireMatrixQaScenario("matrix-approval-channel-target-both");

    const result = await runMatrixQaScenario(scenario, context);
    const artifacts = result.artifacts as {
      approvals?: Array<{ eventId?: string; roomId?: string }>;
    };
    expect(artifacts.approvals?.[0]?.eventId).toBe("$approval-both-channel");
    expect(artifacts.approvals?.[0]?.roomId).toBe("!main:matrix-qa.test");
    expect(artifacts.approvals?.[1]?.eventId).toBe("$approval-both-dm");
    expect(artifacts.approvals?.[1]?.roomId).toBe("!driver-runtime-dm:matrix-qa.test");

    expect(waitForRoomEvent).toHaveBeenCalledTimes(1);
    const finalGatewayCall = mockCall(gatewayCall, "gatewayCall", -1);
    expect(finalGatewayCall[0]).toBe("exec.approval.resolve");
    expect((finalGatewayCall[2] as { expectFinal?: unknown }).expectFinal).toBe(false);
    expect(createMatrixQaClient).toHaveBeenCalledTimes(3);
  });
});
