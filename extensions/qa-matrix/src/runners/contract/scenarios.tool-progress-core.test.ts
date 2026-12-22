// Qa Matrix tests cover scenarios plugin behavior.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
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

function readMatrixQaReplyDirective(body: unknown, fallback: string) {
  return /reply exactly `([^`]+)`/.exec(String(body))?.[1] ?? fallback;
}

function mockMatrixQaRoomClient(params: {
  driverEventId: string;
  events: Array<{
    event:
      | MatrixQaObservedEvent
      | ((client: {
          sendTextMessage: ReturnType<typeof vi.fn>;
        }) => MatrixQaObservedEvent | Promise<MatrixQaObservedEvent>);
    since: string;
  }>;
}) {
  const primeRoom = vi.fn().mockResolvedValue("driver-sync-start");
  const sendTextMessage = vi.fn().mockResolvedValue(params.driverEventId);
  const waitForRoomEvent = vi.fn();
  for (const entry of params.events) {
    waitForRoomEvent.mockImplementationOnce(async () => {
      const event =
        typeof entry.event === "function" ? await entry.event({ sendTextMessage }) : entry.event;
      return {
        event,
        since: entry.since,
      };
    });
  }
  createMatrixQaClient.mockReturnValue({
    primeRoom,
    sendTextMessage,
    waitForRoomEvent,
  });
  return { primeRoom, sendTextMessage, waitForRoomEvent };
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

function mockObjectArg(source: MockCallSource, label: string, callIndex = 0, argIndex = 0) {
  const arg = mockCall(source, label, callIndex)[argIndex];
  if (!arg || typeof arg !== "object") {
    throw new Error(`expected ${label} object arg`);
  }
  return arg as Record<string, unknown>;
}

function mockMessageBody(source: MockCallSource, label: string, callIndex = 0) {
  return String(mockObjectArg(source, label, callIndex).body);
}

function lastMockMessageBody(source: MockCallSource, label: string) {
  return mockMessageBody(source, label, -1);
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
  it("captures Matrix tool progress inside the quiet preview before finalizing", async () => {
    const previewEventId = "$tool-progress-preview";
    const gatewayWorkspaceDir = await mkdtemp(path.join(os.tmpdir(), "matrix-qa-workspace-"));
    try {
      const { sendTextMessage } = mockMatrixQaRoomClient({
        driverEventId: "$tool-progress-trigger",
        events: [
          {
            event: matrixQaMessageEvent({
              kind: "notice",
              eventId: previewEventId,
              body: "Barnacling...\n`📖 Read: from /tmp/qa/workspace/QA_KICKOFF_TASK.md`",
            }),
            since: "driver-sync-preview",
          },
          {
            event: async () => {
              const task = await readFile(
                path.join(gatewayWorkspaceDir, "QA_KICKOFF_TASK.md"),
                "utf8",
              );
              const token = task.trim().split("\n").at(-1) ?? "";
              return matrixQaMessageEvent({
                kind: "notice",
                eventId: "$tool-progress-final",
                body: token,
                replacesEventId: previewEventId,
              });
            },
            since: "driver-sync-next",
          },
        ],
      });

      const scenario = requireMatrixQaScenario("matrix-room-tool-progress-preview");

      const result = await runMatrixQaScenario(scenario, {
        ...matrixQaScenarioContext(),
        gatewayWorkspaceDir,
      });
      const artifacts = result.artifacts as {
        driverEventId?: unknown;
        previewBodyPreview?: unknown;
        previewEventId?: unknown;
        reply?: { eventId?: unknown; tokenMatched?: unknown };
        token?: string;
      };
      expect(artifacts.driverEventId).toBe("$tool-progress-trigger");
      expect(artifacts.previewBodyPreview).toBe(
        "Barnacling...\n`📖 Read: from /tmp/qa/workspace/QA_KICKOFF_TASK.md`",
      );
      expect(artifacts.previewEventId).toBe("$tool-progress-preview");
      expect(artifacts.reply?.eventId).toBe("$tool-progress-final");
      expect(artifacts.reply?.tokenMatched).toBe(true);
      const prompt = mockMessageBody(sendTextMessage, "sendTextMessage");
      expect(prompt).toContain("call the read tool exactly once on `QA_KICKOFF_TASK.md`");
      expect(prompt).toContain("the only valid final marker is inside that file");
      expect(prompt).toContain("Do not read `HEARTBEAT.md`");
      expect(prompt).toContain("reply with only the exact marker from the file");
      expect(prompt).not.toContain(String(artifacts.token));
      await expect(
        readFile(path.join(gatewayWorkspaceDir, "QA_KICKOFF_TASK.md"), "utf8"),
      ).resolves.toContain(String(artifacts.token));
    } finally {
      await rm(gatewayWorkspaceDir, { force: true, recursive: true });
    }
  });

  it("accepts non-read Matrix tool progress lines in quiet previews", async () => {
    const previewEventId = "$tool-progress-generic-preview";
    mockMatrixQaRoomClient({
      driverEventId: "$tool-progress-generic-trigger",
      events: [
        {
          event: matrixQaMessageEvent({
            kind: "notice",
            eventId: previewEventId,
            body: "One moment.",
          }),
          since: "driver-sync-preview",
        },
        {
          event: matrixQaMessageEvent({
            kind: "notice",
            eventId: "$tool-progress-generic-update",
            body: "- `tool: exec_command`",
            replacesEventId: previewEventId,
          }),
          since: "driver-sync-progress",
        },
        {
          event: ({ sendTextMessage }) =>
            matrixQaMessageEvent({
              kind: "notice",
              eventId: "$tool-progress-generic-final",
              body: readMatrixQaReplyDirective(
                mockMessageBody(sendTextMessage, "sendTextMessage"),
                "MATRIX_QA_TOOL_PROGRESS_FIXED",
              ),
              replacesEventId: previewEventId,
            }),
          since: "driver-sync-next",
        },
      ],
    });

    const scenario = requireMatrixQaScenario("matrix-room-tool-progress-preview");

    const result = await runMatrixQaScenario(scenario, matrixQaScenarioContext());
    const artifacts = result.artifacts as {
      driverEventId?: unknown;
      previewBodyPreview?: unknown;
      previewEventId?: unknown;
      reply?: { eventId?: unknown };
    };
    expect(artifacts.driverEventId).toBe("$tool-progress-generic-trigger");
    expect(artifacts.previewBodyPreview).toBe("- `tool: exec_command`");
    expect(artifacts.previewEventId).toBe("$tool-progress-generic-preview");
    expect(artifacts.reply?.eventId).toBe("$tool-progress-generic-final");
  });

  it("rejects stale Matrix command text after command progress completes", async () => {
    const previewEventId = "$tool-progress-command-preview";
    mockMatrixQaRoomClient({
      driverEventId: "$tool-progress-command-trigger",
      events: [
        {
          event: matrixQaMessageEvent({
            kind: "notice",
            eventId: previewEventId,
            body: "Working\n`🔧 Exec: matrix-command-progress-start`",
          }),
          since: "driver-sync-preview",
        },
        {
          event: matrixQaMessageEvent({
            kind: "notice",
            eventId: "$tool-progress-command-update",
            body: "Working\n`🔧 Exec: matrix-command-progress-start`\n`🔧 Exec: completed`",
            replacesEventId: previewEventId,
          }),
          since: "driver-sync-progress",
        },
      ],
    });

    const scenario = requireMatrixQaScenario("matrix-room-tool-progress-command-preview");

    await expect(runMatrixQaScenario(scenario, matrixQaScenarioContext())).rejects.toThrow(
      "Matrix command progress kept stale command text after completion",
    );
  });

  it("accepts completed Matrix command progress when the stale command line is gone", async () => {
    const previewEventId = "$tool-progress-command-clean-preview";
    mockMatrixQaRoomClient({
      driverEventId: "$tool-progress-command-clean-trigger",
      events: [
        {
          event: matrixQaMessageEvent({
            kind: "notice",
            eventId: previewEventId,
            body: "Working\n`🔧 Exec: matrix-command-progress-start`",
          }),
          since: "driver-sync-preview",
        },
        {
          event: matrixQaMessageEvent({
            kind: "notice",
            eventId: "$tool-progress-command-clean-update",
            body: "Working\n`🔧 Exec: completed`",
            replacesEventId: previewEventId,
          }),
          since: "driver-sync-progress",
        },
        {
          event: ({ sendTextMessage }) =>
            matrixQaMessageEvent({
              kind: "notice",
              eventId: "$tool-progress-command-clean-final",
              body: readMatrixQaReplyDirective(
                mockMessageBody(sendTextMessage, "sendTextMessage"),
                "MATRIX_QA_TOOL_PROGRESS_COMMAND",
              ),
              replacesEventId: previewEventId,
            }),
          since: "driver-sync-final",
        },
      ],
    });

    const scenario = requireMatrixQaScenario("matrix-room-tool-progress-command-preview");

    const result = await runMatrixQaScenario(scenario, matrixQaScenarioContext());
    const artifacts = result.artifacts as {
      previewBodyPreview?: unknown;
      previewEventId?: unknown;
      reply?: { eventId?: unknown; tokenMatched?: unknown };
    };
    expect(artifacts.previewBodyPreview).toBe("Working\n`🔧 Exec: completed`");
    expect(artifacts.previewEventId).toBe(previewEventId);
    expect(artifacts.reply?.eventId).toBe("$tool-progress-command-clean-final");
    expect(artifacts.reply?.tokenMatched).toBe(true);
  });

  it("accepts a final replacement as Matrix command completion", async () => {
    const previewEventId = "$tool-progress-command-final-replacement-preview";
    mockMatrixQaRoomClient({
      driverEventId: "$tool-progress-command-final-replacement-trigger",
      events: [
        {
          event: matrixQaMessageEvent({
            kind: "notice",
            eventId: previewEventId,
            body: "Working\n`🛠️ print text → run sleep 2`",
          }),
          since: "driver-sync-preview",
        },
        {
          event: ({ sendTextMessage }) =>
            matrixQaMessageEvent({
              kind: "notice",
              eventId: "$tool-progress-command-final-replacement",
              body: readMatrixQaReplyDirective(
                mockMessageBody(sendTextMessage, "sendTextMessage"),
                "MATRIX_QA_TOOL_PROGRESS_COMMAND",
              ),
              replacesEventId: previewEventId,
            }),
          since: "driver-sync-final",
        },
      ],
    });

    const scenario = requireMatrixQaScenario("matrix-room-tool-progress-command-preview");

    const result = await runMatrixQaScenario(scenario, matrixQaScenarioContext());
    const artifacts = result.artifacts as {
      previewBodyPreview?: unknown;
      previewEventId?: unknown;
      reply?: { eventId?: unknown; tokenMatched?: unknown };
    };
    expect(artifacts.previewBodyPreview).toMatch(/^MATRIX_QA_TOOL_PROGRESS_COMMAND_/);
    expect(artifacts.previewEventId).toBe(previewEventId);
    expect(artifacts.reply?.eventId).toBe("$tool-progress-command-final-replacement");
    expect(artifacts.reply?.tokenMatched).toBe(true);
  });

  it("reports Matrix tool progress preview candidates when the progress wait times out", async () => {
    const previewEvent = matrixQaMessageEvent({
      kind: "notice",
      eventId: "$tool-progress-timeout-preview",
      body: "Working...",
    });
    const updateEvent = matrixQaMessageEvent({
      kind: "notice",
      eventId: "$tool-progress-timeout-update",
      body: "Working...\nstill deciding",
      replacesEventId: previewEvent.eventId,
    });
    const context = matrixQaScenarioContext();
    const primeRoom = vi.fn().mockResolvedValue("driver-sync-start");
    const sendTextMessage = vi.fn().mockResolvedValue("$tool-progress-timeout-trigger");
    const waitForRoomEvent = vi
      .fn()
      .mockImplementationOnce(async () => {
        context.observedEvents.push(previewEvent);
        return { event: previewEvent, since: "driver-sync-preview" };
      })
      .mockImplementationOnce(async () => {
        context.observedEvents.push(updateEvent);
        throw new Error("timed out after 8000ms waiting for Matrix room event");
      });
    createMatrixQaClient.mockReturnValue({
      primeRoom,
      sendTextMessage,
      waitForRoomEvent,
    });

    const scenario = requireMatrixQaScenario("matrix-room-tool-progress-preview");

    await expect(runMatrixQaScenario(scenario, context)).rejects.toThrow(
      /observed preview candidates:[\s\S]*\$tool-progress-timeout-update/,
    );
  });

  it("accepts a final-only Matrix tool-progress reply when the read completes before a preview", async () => {
    const finalCandidate = matrixQaMessageEvent({
      kind: "message",
      eventId: "$tool-progress-final-only-candidate",
    });
    const gatewayWorkspaceDir = await mkdtemp(path.join(os.tmpdir(), "matrix-qa-workspace-"));
    const context = matrixQaScenarioContext();
    const primeRoom = vi.fn().mockResolvedValue("driver-sync-start");
    const sendTextMessage = vi.fn().mockResolvedValue("$tool-progress-final-only-trigger");
    const waitForRoomEvent = vi.fn().mockImplementationOnce(async () => {
      const task = await readFile(path.join(gatewayWorkspaceDir, "QA_KICKOFF_TASK.md"), "utf8");
      const token = task.trim().split("\n").at(-1) ?? "";
      const finalEvent = {
        ...finalCandidate,
        body: token,
      };
      context.observedEvents.push(finalEvent);
      return { event: finalEvent, since: "driver-sync-final-only" };
    });
    createMatrixQaClient.mockReturnValue({
      primeRoom,
      sendTextMessage,
      waitForRoomEvent,
    });

    const scenario = requireMatrixQaScenario("matrix-room-tool-progress-preview");

    try {
      const result = await runMatrixQaScenario(scenario, {
        ...context,
        gatewayWorkspaceDir,
      });
      const artifacts = result.artifacts as {
        previewEventId?: unknown;
        reply?: { eventId?: unknown; tokenMatched?: unknown };
      };
      expect(artifacts.previewEventId).toBeUndefined();
      expect(artifacts.reply?.eventId).toBe("$tool-progress-final-only-candidate");
      expect(artifacts.reply?.tokenMatched).toBe(true);
      expect(result.details).toContain("final delivered before observable tool-progress preview");
      expect(waitForRoomEvent).toHaveBeenCalledTimes(1);
    } finally {
      await rm(gatewayWorkspaceDir, { force: true, recursive: true });
    }
  });

  it("does not accept final-only replies for strict Matrix tool-progress checks", async () => {
    const previewEvent = matrixQaMessageEvent({
      kind: "notice",
      eventId: "$tool-progress-strict-final-only",
      body: "MATRIX_QA_TOOL_PROGRESS_ERROR_FIXED",
    });
    const context = matrixQaScenarioContext();
    const primeRoom = vi.fn().mockResolvedValue("driver-sync-start");
    const sendTextMessage = vi.fn().mockResolvedValue("$tool-progress-strict-trigger");
    const waitForRoomEvent = vi
      .fn()
      .mockImplementationOnce(async () => {
        context.observedEvents.push(previewEvent);
        return { event: previewEvent, since: "driver-sync-preview" };
      })
      .mockImplementationOnce(async () => {
        throw new Error("timed out after 8000ms waiting for Matrix room event");
      });
    createMatrixQaClient.mockReturnValue({
      primeRoom,
      sendTextMessage,
      waitForRoomEvent,
    });

    const scenario = requireMatrixQaScenario("matrix-room-tool-progress-error");

    await expect(runMatrixQaScenario(scenario, context)).rejects.toThrow(
      /observed preview candidates:[\s\S]*\$tool-progress-strict-final-only/,
    );
    expect(waitForRoomEvent).toHaveBeenCalledTimes(2);
  });

  it("does not accept final-only replies for Matrix mention-safety tool-progress checks", async () => {
    const context = matrixQaScenarioContext();
    const primeRoom = vi.fn().mockResolvedValue("driver-sync-start");
    const sendTextMessage = vi.fn().mockResolvedValue("$tool-progress-mention-final-only-trigger");
    const waitForRoomEvent = vi
      .fn()
      .mockImplementationOnce(async () => {
        const finalEvent = matrixQaMessageEvent({
          kind: "message",
          eventId: "$tool-progress-mention-final-only",
          body: readMatrixQaReplyDirective(
            lastMockMessageBody(sendTextMessage, "sendTextMessage"),
            "MATRIX_QA_TOOL_PROGRESS_MENTION_SAFE_FIXED",
          ),
        });
        context.observedEvents.push(finalEvent);
        return { event: finalEvent, since: "driver-sync-final" };
      })
      .mockImplementationOnce(async () => {
        throw new Error("timed out after 8000ms waiting for Matrix room event");
      });
    createMatrixQaClient.mockReturnValue({
      primeRoom,
      sendTextMessage,
      waitForRoomEvent,
    });

    const scenario = requireMatrixQaScenario("matrix-room-tool-progress-mention-safety");

    await expect(runMatrixQaScenario(scenario, context)).rejects.toThrow(
      /observed preview candidates:[\s\S]*\$tool-progress-mention-final-only/,
    );
    expect(waitForRoomEvent).toHaveBeenCalledTimes(2);
  });

  it("does not accept non-SUT Matrix tool-progress final markers", async () => {
    const context = matrixQaScenarioContext();
    const primeRoom = vi.fn().mockResolvedValue("driver-sync-start");
    const sendTextMessage = vi.fn().mockResolvedValue("$tool-progress-driver-final-trigger");
    const waitForRoomEvent = vi
      .fn()
      .mockImplementationOnce(
        async (params: { predicate: (event: MatrixQaObservedEvent) => boolean }) => {
          const driverFinalEvent = matrixQaMessageEvent({
            kind: "message",
            eventId: "$tool-progress-driver-final",
            sender: context.driverUserId,
            body: readMatrixQaReplyDirective(
              lastMockMessageBody(sendTextMessage, "sendTextMessage"),
              "MATRIX_QA_TOOL_PROGRESS_ERROR_FIXED",
            ),
          });
          expect(params.predicate(driverFinalEvent)).toBe(false);
          context.observedEvents.push(driverFinalEvent);
          throw new Error("timed out after 8000ms waiting for Matrix room event");
        },
      );
    createMatrixQaClient.mockReturnValue({
      primeRoom,
      sendTextMessage,
      waitForRoomEvent,
    });

    const scenario = requireMatrixQaScenario("matrix-room-tool-progress-error");

    await expect(runMatrixQaScenario(scenario, context)).rejects.toThrow(
      /observed preview candidates: <none>/,
    );
    expect(waitForRoomEvent).toHaveBeenCalledTimes(1);
  });
});
