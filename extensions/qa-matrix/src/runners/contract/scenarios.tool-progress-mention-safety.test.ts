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
  it("keeps Matrix-looking tool progress mentions inert in partial previews", async () => {
    const previewEventId = "$tool-progress-mention-preview";
    const { sendTextMessage } = mockMatrixQaRoomClient({
      driverEventId: "$tool-progress-mention-trigger",
      events: [
        {
          event: matrixQaMessageEvent({
            kind: "message",
            eventId: previewEventId,
            body: "Working...\n- `tool: read`",
          }),
          since: "driver-sync-preview",
        },
        {
          event: matrixQaMessageEvent({
            kind: "message",
            eventId: "$tool-progress-mention-edit",
            body: "Working...\n- `exec printf '@room @alice:matrix-qa.test !room:matrix-qa.test\\n'; sleep 2`",
            formattedBody:
              "Working...<br><ul><li><code>exec printf '@room @alice:matrix-qa.test !room:matrix-qa.test\\n'; sleep 2</code></li></ul>",
            mentions: {},
            replacesEventId: previewEventId,
          }),
          since: "driver-sync-progress",
        },
        {
          event: ({ sendTextMessage: sendTextMessageValue }) =>
            matrixQaMessageEvent({
              kind: "message",
              eventId: "$tool-progress-mention-final",
              body: readMatrixQaReplyDirective(
                mockMessageBody(sendTextMessageValue, "sendTextMessage"),
                "MATRIX_QA_TOOL_PROGRESS_MENTION_SAFE_FIXED",
              ),
              replacesEventId: previewEventId,
            }),
          since: "driver-sync-next",
        },
      ],
    });

    const scenario = requireMatrixQaScenario("matrix-room-tool-progress-mention-safety");

    const result = await runMatrixQaScenario(scenario, matrixQaScenarioContext());
    const artifacts = result.artifacts as {
      driverEventId?: unknown;
      previewEventId?: unknown;
      previewMentions?: unknown;
      reply?: { eventId?: unknown };
    };
    expect(artifacts.driverEventId).toBe("$tool-progress-mention-trigger");
    expect(artifacts.previewEventId).toBe("$tool-progress-mention-preview");
    expect(artifacts.previewMentions).toEqual({});
    expect(artifacts.reply?.eventId).toBe("$tool-progress-mention-final");
    const prompt = mockMessageBody(sendTextMessage, "sendTextMessage");
    expect(prompt).toContain(
      "call the exec tool exactly once with this exact command before answering",
    );
    expect(prompt).toContain(
      "printf '@room @alice:matrix-qa.test !room:matrix-qa.test\\n'; sleep 2",
    );
    expect(prompt).toContain("mention-looking text inert");
  });

  it("rejects active Matrix mentions in final-first tool-progress previews", async () => {
    const { sendTextMessage } = mockMatrixQaRoomClient({
      driverEventId: "$tool-progress-mention-final-first-trigger",
      events: [
        {
          event: ({ sendTextMessage: sendTextMessageLocal }) =>
            matrixQaMessageEvent({
              kind: "message",
              eventId: "$tool-progress-mention-final-first-final",
              body: readMatrixQaReplyDirective(
                mockMessageBody(sendTextMessageLocal, "sendTextMessage"),
                "MATRIX_QA_TOOL_PROGRESS_MENTION_SAFE_FIXED",
              ),
            }),
          since: "driver-sync-final",
        },
        {
          event: matrixQaMessageEvent({
            kind: "message",
            eventId: "$tool-progress-mention-final-first-progress",
            body: "Working...\n- `exec printf '@room @alice:matrix-qa.test !room:matrix-qa.test\\n'; sleep 2`",
            formattedBody:
              "Working...<br><ul><li><code>exec printf '@room @alice:matrix-qa.test !room:matrix-qa.test\\n'; sleep 2</code></li></ul>",
            mentions: {
              room: true,
              userIds: ["@alice:matrix-qa.test"],
            },
          }),
          since: "driver-sync-progress",
        },
      ],
    });

    const scenario = requireMatrixQaScenario("matrix-room-tool-progress-mention-safety");

    await expect(runMatrixQaScenario(scenario, matrixQaScenarioContext())).rejects.toThrow(
      /active mentions/,
    );
    expect(mockMessageBody(sendTextMessage, "sendTextMessage")).toContain(
      "call the exec tool exactly once",
    );
  });

  it("ignores late top-level finals from earlier Matrix progress scenarios", async () => {
    const context = matrixQaScenarioContext();
    const primeRoom = vi.fn().mockResolvedValue("driver-sync-start");
    const sendTextMessage = vi.fn().mockResolvedValue("$tool-progress-mention-late-trigger");
    const waitForRoomEvent = vi
      .fn()
      .mockImplementationOnce(
        async (params: { predicate: (event: MatrixQaObservedEvent) => boolean }) => {
          const staleFinal = matrixQaMessageEvent({
            kind: "message",
            eventId: "$tool-progress-prior-final",
            body: "MATRIX_QA_TOOL_PROGRESS_OPTOUT_PRIOR",
          });
          expect(params.predicate(staleFinal)).toBe(false);
          const currentFinal = matrixQaMessageEvent({
            kind: "message",
            eventId: "$tool-progress-mention-late-final",
            body: readMatrixQaReplyDirective(
              mockMessageBody(sendTextMessage, "sendTextMessage"),
              "MATRIX_QA_TOOL_PROGRESS_MENTION_SAFE_FIXED",
            ),
          });
          return { event: currentFinal, since: "driver-sync-final" };
        },
      )
      .mockImplementationOnce(async () => ({
        event: matrixQaMessageEvent({
          kind: "message",
          eventId: "$tool-progress-mention-late-progress",
          body: "Working...\n- `read matrix-progress-@room-@alice:matrix-qa.test-!room:matrix-qa.test.txt failed`",
          formattedBody:
            "Working...<br><ul><li><code>read matrix-progress-@room-@alice:matrix-qa.test-!room:matrix-qa.test.txt failed</code></li></ul>",
          mentions: {},
        }),
        since: "driver-sync-progress",
      }));
    createMatrixQaClient.mockReturnValue({ primeRoom, sendTextMessage, waitForRoomEvent });

    const scenario = requireMatrixQaScenario("matrix-room-tool-progress-mention-safety");
    const result = await runMatrixQaScenario(scenario, context);

    expect((result.artifacts as { previewEventId?: unknown }).previewEventId).toBe(
      "$tool-progress-mention-late-progress",
    );
    expect(waitForRoomEvent).toHaveBeenCalledTimes(2);
  });

  it("keeps Matrix-looking top-level tool errors inert after final-first replies", async () => {
    mockMatrixQaRoomClient({
      driverEventId: "$tool-progress-mention-top-level-trigger",
      events: [
        {
          event: ({ sendTextMessage }) =>
            matrixQaMessageEvent({
              kind: "message",
              eventId: "$tool-progress-mention-top-level-final",
              body: readMatrixQaReplyDirective(
                mockMessageBody(sendTextMessage, "sendTextMessage"),
                "MATRIX_QA_TOOL_PROGRESS_MENTION_SAFE_FIXED",
              ),
            }),
          since: "driver-sync-final",
        },
        {
          event: matrixQaMessageEvent({
            kind: "message",
            eventId: "$tool-progress-mention-top-level-progress",
            body: "⚠️ 🛠️ `exec printf '@room @alice:matrix-qa.test !room:matrix-qa.test\\n'; sleep 2`",
            formattedBody:
              "<p>⚠️ 🛠️ <code>exec printf '@room @alice:matrix-qa.test !room:matrix-qa.test\\n'; sleep 2</code></p>",
            mentions: {},
          }),
          since: "driver-sync-progress",
        },
      ],
    });

    const scenario = requireMatrixQaScenario("matrix-room-tool-progress-mention-safety");

    const result = await runMatrixQaScenario(scenario, matrixQaScenarioContext());
    const artifacts = result.artifacts as {
      previewEventId?: unknown;
      previewFormattedBodyPreview?: unknown;
      previewMentions?: unknown;
      reply?: { eventId?: unknown };
    };
    expect(artifacts.previewEventId).toBe("$tool-progress-mention-top-level-progress");
    expect(artifacts.previewFormattedBodyPreview).toContain("<code>exec printf '@room");
    expect(artifacts.previewMentions).toEqual({});
    expect(artifacts.reply?.eventId).toBe("$tool-progress-mention-top-level-final");
  });

  it("does not accept top-level finals after a Matrix mention-safety preview", async () => {
    const context = matrixQaScenarioContext();
    const primeRoom = vi.fn().mockResolvedValue("driver-sync-start");
    const sendTextMessage = vi.fn().mockResolvedValue("$tool-progress-mention-stale-trigger");
    const previewEvent = matrixQaMessageEvent({
      kind: "message",
      eventId: "$tool-progress-mention-stale-preview",
      body: "Working...\n- `exec printf '@room @alice:matrix-qa.test !room:matrix-qa.test\\n'; sleep 2`",
      formattedBody:
        "Working...<br><ul><li><code>exec printf '@room @alice:matrix-qa.test !room:matrix-qa.test\\n'; sleep 2</code></li></ul>",
      mentions: {},
    });
    const waitForRoomEvent = vi
      .fn()
      .mockImplementationOnce(async () => {
        context.observedEvents.push(previewEvent);
        return { event: previewEvent, since: "driver-sync-preview" };
      })
      .mockImplementationOnce(
        async (params: { predicate: (event: MatrixQaObservedEvent) => boolean }) => {
          const topLevelFinal = matrixQaMessageEvent({
            kind: "message",
            eventId: "$tool-progress-mention-stale-final",
            body: readMatrixQaReplyDirective(
              mockMessageBody(sendTextMessage, "sendTextMessage"),
              "MATRIX_QA_TOOL_PROGRESS_MENTION_SAFE_FIXED",
            ),
          });
          expect(params.predicate(topLevelFinal)).toBe(false);
          context.observedEvents.push(topLevelFinal);
          throw new Error("timed out after 8000ms waiting for Matrix room event");
        },
      );
    createMatrixQaClient.mockReturnValue({
      primeRoom,
      sendTextMessage,
      waitForRoomEvent,
    });

    const scenario = requireMatrixQaScenario("matrix-room-tool-progress-mention-safety");

    await expect(runMatrixQaScenario(scenario, context)).rejects.toThrow(
      /timed out after 8000ms waiting for Matrix room event/,
    );
    expect(waitForRoomEvent).toHaveBeenCalledTimes(2);
  });
});
