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

function lastMockMessageBody(source: MockCallSource, label: string) {
  return mockMessageBody(source, label, -1);
}

function expectSentTextMessage(
  source: MockCallSource,
  expected: {
    bodyIncludes: string | string[];
    mentionUserIds?: string[];
    roomId: string;
    callIndex?: number;
  },
) {
  const params = mockObjectArg(source, "sendTextMessage", expected.callIndex);
  const body = String(params.body);
  for (const needle of Array.isArray(expected.bodyIncludes)
    ? expected.bodyIncludes
    : [expected.bodyIncludes]) {
    expect(body.includes(needle), needle).toBe(true);
  }
  expect(params.roomId).toBe(expected.roomId);
  if (expected.mentionUserIds) {
    expect(params.mentionUserIds).toEqual(expected.mentionUserIds);
  }
  return params;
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
  it("accepts top-level Matrix tool-progress error replies after failed tool progress", async () => {
    const failedProgressEvent = matrixQaMessageEvent({
      kind: "message",
      eventId: "$tool-progress-error-failed-progress",
      body: "⚠️ 🛠️ show missing-matrix-tool-progress-target.txt (workspace) failed",
    });
    const { waitForRoomEvent } = mockMatrixQaRoomClient({
      driverEventId: "$tool-progress-error-top-level-trigger",
      events: [
        {
          event: ({ sendTextMessage }) =>
            matrixQaMessageEvent({
              kind: "message",
              eventId: "$tool-progress-error-top-level-final",
              body: readMatrixQaReplyDirective(
                mockMessageBody(sendTextMessage, "sendTextMessage"),
                "MATRIX_QA_TOOL_PROGRESS_ERROR_FIXED",
              ),
            }),
          since: "driver-sync-final",
        },
        {
          event: failedProgressEvent,
          since: "driver-sync-progress",
        },
      ],
    });

    const scenario = requireMatrixQaScenario("matrix-room-tool-progress-error");

    const result = await runMatrixQaScenario(scenario, matrixQaScenarioContext());
    const artifacts = result.artifacts as {
      previewBodyPreview?: unknown;
      previewEventId?: unknown;
      reply?: {
        eventId?: unknown;
        replacesEventId?: unknown;
        relatesTo?: {
          eventId?: unknown;
          relType?: unknown;
        };
      };
      token?: unknown;
    };
    expect(artifacts.previewBodyPreview).toBe(
      "⚠️ 🛠️ show missing-matrix-tool-progress-target.txt (workspace) failed",
    );
    expect(artifacts.previewEventId).toBe("$tool-progress-error-failed-progress");
    expect(artifacts.reply?.eventId).toBe("$tool-progress-error-top-level-final");
    expect(artifacts.reply?.relatesTo?.eventId).toBeUndefined();
    expect(artifacts.reply?.relatesTo?.relType).toBeUndefined();

    const finalWait = mockObjectArg(waitForRoomEvent, "waitForRoomEvent", 0);
    const progressWait = mockObjectArg(waitForRoomEvent, "waitForRoomEvent", 1);
    expect(
      (finalWait.predicate as (event: MatrixQaObservedEvent) => boolean)(
        matrixQaMessageEvent({
          kind: "message",
          eventId: "$tool-progress-error-top-level-final",
          body: String(artifacts.token),
        }),
      ),
    ).toBe(true);
    expect(
      (progressWait.predicate as (event: MatrixQaObservedEvent) => boolean)(failedProgressEvent),
    ).toBe(true);
    expect(waitForRoomEvent).toHaveBeenCalledTimes(2);
  });

  it("accepts final-first Matrix tool-progress errors with replacement drafts", async () => {
    const previewEventId = "$tool-progress-error-final-first-preview";
    const placeholderEvent = matrixQaMessageEvent({
      kind: "notice",
      eventId: previewEventId,
      body: "Working...",
    });
    const progressEvent = matrixQaMessageEvent({
      kind: "notice",
      eventId: "$tool-progress-error-final-first-progress",
      body: "Working...\n`📖 Read: from /tmp/qa/workspace/missing-matrix-tool-progress-target.txt`",
      replacesEventId: previewEventId,
    });
    const context = matrixQaScenarioContext();
    const primeRoom = vi.fn().mockResolvedValue("driver-sync-start");
    const sendTextMessage = vi.fn().mockResolvedValue("$tool-progress-error-final-first-trigger");
    const waitForRoomEvent = vi
      .fn()
      .mockImplementationOnce(async () => {
        const finalEvent = matrixQaMessageEvent({
          kind: "message",
          eventId: "$tool-progress-error-final-first-final",
          body: readMatrixQaReplyDirective(
            lastMockMessageBody(sendTextMessage, "sendTextMessage"),
            "MATRIX_QA_TOOL_PROGRESS_ERROR_FIXED",
          ),
        });
        context.observedEvents.push(finalEvent);
        return { event: finalEvent, since: "driver-sync-final" };
      })
      .mockImplementationOnce(async () => {
        context.observedEvents.push(placeholderEvent, progressEvent);
        return { event: progressEvent, since: "driver-sync-progress" };
      });
    createMatrixQaClient.mockReturnValue({
      primeRoom,
      sendTextMessage,
      waitForRoomEvent,
    });

    const scenario = requireMatrixQaScenario("matrix-room-tool-progress-error");

    const result = await runMatrixQaScenario(scenario, context);
    const artifacts = result.artifacts as {
      previewBodyPreview?: unknown;
      previewEventId?: unknown;
      reply?: {
        eventId?: unknown;
        replacesEventId?: unknown;
        relatesTo?: {
          eventId?: unknown;
          relType?: unknown;
        };
      };
    };
    expect(artifacts.previewBodyPreview).toBe(
      "Working...\n`📖 Read: from /tmp/qa/workspace/missing-matrix-tool-progress-target.txt`",
    );
    expect(artifacts.previewEventId).toBe(previewEventId);
    expect(artifacts.reply?.eventId).toBe("$tool-progress-error-final-first-final");
    expect(artifacts.reply?.relatesTo?.eventId).toBeUndefined();
    expect(artifacts.reply?.relatesTo?.relType).toBeUndefined();
    expect(waitForRoomEvent).toHaveBeenCalledTimes(2);
  });

  it("accepts top-level Matrix tool-progress error replies between preview and progress", async () => {
    const previewEventId = "$tool-progress-error-placeholder-preview";
    const progressEvent = matrixQaMessageEvent({
      kind: "notice",
      eventId: "$tool-progress-error-placeholder-progress",
      body: "Working...\n`📖 Read: from /tmp/qa/workspace/missing-matrix-tool-progress-target.txt`",
      replacesEventId: previewEventId,
    });
    const { waitForRoomEvent } = mockMatrixQaRoomClient({
      driverEventId: "$tool-progress-error-placeholder-trigger",
      events: [
        {
          event: matrixQaMessageEvent({
            kind: "notice",
            eventId: previewEventId,
            body: "Working...",
          }),
          since: "driver-sync-preview",
        },
        {
          event: ({ sendTextMessage }) =>
            matrixQaMessageEvent({
              kind: "message",
              eventId: "$tool-progress-error-placeholder-final",
              body: readMatrixQaReplyDirective(
                mockMessageBody(sendTextMessage, "sendTextMessage"),
                "MATRIX_QA_TOOL_PROGRESS_ERROR_FIXED",
              ),
            }),
          since: "driver-sync-final",
        },
        {
          event: progressEvent,
          since: "driver-sync-progress",
        },
      ],
    });

    const scenario = requireMatrixQaScenario("matrix-room-tool-progress-error");

    const result = await runMatrixQaScenario(scenario, matrixQaScenarioContext());
    const artifacts = result.artifacts as {
      previewBodyPreview?: unknown;
      previewEventId?: unknown;
      reply?: {
        eventId?: unknown;
        relatesTo?: {
          eventId?: unknown;
          relType?: unknown;
        };
      };
    };
    expect(artifacts.previewBodyPreview).toBe(
      "Working...\n`📖 Read: from /tmp/qa/workspace/missing-matrix-tool-progress-target.txt`",
    );
    expect(artifacts.previewEventId).toBe(previewEventId);
    expect(artifacts.reply?.eventId).toBe("$tool-progress-error-placeholder-final");
    expect(artifacts.reply?.relatesTo?.eventId).toBeUndefined();
    expect(artifacts.reply?.relatesTo?.relType).toBeUndefined();
    expect(waitForRoomEvent).toHaveBeenCalledTimes(3);
  });

  it("does not accept unrelated Matrix messages as tool-progress error proof", async () => {
    const unrelatedNotice = matrixQaMessageEvent({
      kind: "notice",
      eventId: "$tool-progress-error-unrelated-notice",
      body: "unrelated notice after the final marker",
    });
    const context = matrixQaScenarioContext();
    const primeRoom = vi.fn().mockResolvedValue("driver-sync-start");
    const sendTextMessage = vi.fn().mockResolvedValue("$tool-progress-error-unrelated-trigger");
    const waitForRoomEvent = vi
      .fn()
      .mockImplementationOnce(async () => {
        const finalEvent = matrixQaMessageEvent({
          kind: "message",
          eventId: "$tool-progress-error-unrelated-final",
          body: readMatrixQaReplyDirective(
            lastMockMessageBody(sendTextMessage, "sendTextMessage"),
            "MATRIX_QA_TOOL_PROGRESS_ERROR_FIXED",
          ),
        });
        context.observedEvents.push(finalEvent);
        return { event: finalEvent, since: "driver-sync-final" };
      })
      .mockImplementationOnce(async () => {
        context.observedEvents.push(unrelatedNotice);
        throw new Error("timed out after 8000ms waiting for Matrix room event");
      });
    createMatrixQaClient.mockReturnValue({
      primeRoom,
      sendTextMessage,
      waitForRoomEvent,
    });

    const scenario = requireMatrixQaScenario("matrix-room-tool-progress-error");

    await expect(runMatrixQaScenario(scenario, context)).rejects.toThrow(
      /observed preview candidates:[\s\S]*\$tool-progress-error-unrelated-notice/,
    );
    const progressWait = mockObjectArg(waitForRoomEvent, "waitForRoomEvent", 1);
    expect(
      (progressWait.predicate as (event: MatrixQaObservedEvent) => boolean)(unrelatedNotice),
    ).toBe(false);
    expect(waitForRoomEvent).toHaveBeenCalledTimes(2);
  });

  it("reports Matrix tool progress final candidates when finalization misses the token", async () => {
    const previewEvent = matrixQaMessageEvent({
      kind: "notice",
      eventId: "$tool-progress-final-timeout-preview",
      body: "Working...",
    });
    const progressEvent = matrixQaMessageEvent({
      kind: "notice",
      eventId: "$tool-progress-final-timeout-update",
      body: "Working...\n- `tool: read`",
      replacesEventId: previewEvent.eventId,
    });
    const finalCandidate = matrixQaMessageEvent({
      kind: "message",
      eventId: "$tool-progress-final-timeout-candidate",
      body: "I read the file, but missed the exact marker.",
      replacesEventId: previewEvent.eventId,
    });
    const context = matrixQaScenarioContext();
    const primeRoom = vi.fn().mockResolvedValue("driver-sync-start");
    const sendTextMessage = vi.fn().mockResolvedValue("$tool-progress-final-timeout-trigger");
    const waitForRoomEvent = vi
      .fn()
      .mockImplementationOnce(async () => {
        context.observedEvents.push(previewEvent);
        return { event: previewEvent, since: "driver-sync-preview" };
      })
      .mockImplementationOnce(async () => {
        context.observedEvents.push(progressEvent);
        return { event: progressEvent, since: "driver-sync-progress" };
      })
      .mockImplementationOnce(async () => {
        context.observedEvents.push(finalCandidate);
        throw new Error("timed out after 8000ms waiting for Matrix room event");
      });
    createMatrixQaClient.mockReturnValue({
      primeRoom,
      sendTextMessage,
      waitForRoomEvent,
    });

    const scenario = requireMatrixQaScenario("matrix-room-tool-progress-preview");

    await expect(runMatrixQaScenario(scenario, context)).rejects.toThrow(
      /observed final candidates:[\s\S]*\$tool-progress-final-timeout-candidate/,
    );
  });

  it("keeps Matrix tool progress opt-out from creating Working previews", async () => {
    const { waitForRoomEvent } = mockMatrixQaRoomClient({
      driverEventId: "$tool-progress-optout-trigger",
      events: [
        {
          event: ({ sendTextMessage }) =>
            matrixQaMessageEvent({
              kind: "message",
              eventId: "$tool-progress-optout-final",
              body: readMatrixQaReplyDirective(
                mockMessageBody(sendTextMessage, "sendTextMessage"),
                "MATRIX_QA_TOOL_PROGRESS_OPTOUT_FIXED",
              ),
            }),
          since: "driver-sync-next",
        },
      ],
    });

    const scenario = requireMatrixQaScenario("matrix-room-tool-progress-preview-opt-out");

    const result = await runMatrixQaScenario(scenario, matrixQaScenarioContext());
    const artifacts = result.artifacts as {
      driverEventId?: unknown;
      reply?: { eventId?: unknown };
    };
    expect(artifacts.driverEventId).toBe("$tool-progress-optout-trigger");
    expect(artifacts.reply?.eventId).toBe("$tool-progress-optout-final");

    expect(waitForRoomEvent).toHaveBeenCalledTimes(1);
  });

  it("finalizes Matrix tool progress previews after tool errors", async () => {
    const previewEventId = "$tool-progress-error-preview";
    const progressEvent = matrixQaMessageEvent({
      kind: "notice",
      eventId: "$tool-progress-error-progress",
      body: "Pearling...\n`📖 Read: from /tmp/qa/workspace/missing-matrix-tool-progress-target.txt`",
      replacesEventId: previewEventId,
    });
    const { sendTextMessage, waitForRoomEvent } = mockMatrixQaRoomClient({
      driverEventId: "$tool-progress-error-trigger",
      events: [
        {
          event: progressEvent,
          since: "driver-sync-preview",
        },
        {
          event: ({ sendTextMessage: sendTextMessageResult }) =>
            matrixQaMessageEvent({
              kind: "notice",
              eventId: "$tool-progress-error-final",
              body: readMatrixQaReplyDirective(
                mockMessageBody(sendTextMessageResult, "sendTextMessage"),
                "MATRIX_QA_TOOL_PROGRESS_ERROR_FIXED",
              ),
              replacesEventId: previewEventId,
            }),
          since: "driver-sync-next",
        },
      ],
    });

    const scenario = requireMatrixQaScenario("matrix-room-tool-progress-error");

    const result = await runMatrixQaScenario(scenario, matrixQaScenarioContext());
    const artifacts = result.artifacts as {
      driverEventId?: unknown;
      previewBodyPreview?: unknown;
      previewEventId?: unknown;
      reply?: {
        eventId?: unknown;
        replacesEventId?: unknown;
        relatesTo?: {
          eventId?: unknown;
          relType?: unknown;
        };
      };
    };
    expect(artifacts.driverEventId).toBe("$tool-progress-error-trigger");
    expect(artifacts.previewBodyPreview).toBe(
      "Pearling...\n`📖 Read: from /tmp/qa/workspace/missing-matrix-tool-progress-target.txt`",
    );
    expect(artifacts.previewEventId).toBe("$tool-progress-error-preview");
    expect(artifacts.reply?.eventId).toBe("$tool-progress-error-final");
    expect(artifacts.reply?.replacesEventId).toBe("$tool-progress-error-preview");
    expect(artifacts.reply?.relatesTo).toBeUndefined();

    const progressWait = mockObjectArg(waitForRoomEvent, "waitForRoomEvent");
    expect(
      (progressWait.predicate as (event: MatrixQaObservedEvent) => boolean)(progressEvent),
    ).toBe(true);
    expectSentTextMessage(sendTextMessage, {
      bodyIncludes: "Tool progress error QA check",
      mentionUserIds: ["@sut:matrix-qa.test"],
      roomId: "!main:matrix-qa.test",
    });
  });

  it("accepts shortened Matrix tool progress error preview lines", async () => {
    const previewEventId = "$tool-progress-error-short-preview";
    const previewEvent = matrixQaMessageEvent({
      kind: "notice",
      eventId: previewEventId,
      body: "Nautiling...\n`📖 Read: from…ng-matrix-tool-progress-target.txt`",
    });
    const { waitForRoomEvent } = mockMatrixQaRoomClient({
      driverEventId: "$tool-progress-error-short-trigger",
      events: [
        {
          event: previewEvent,
          since: "driver-sync-preview",
        },
        {
          event: ({ sendTextMessage }) =>
            matrixQaMessageEvent({
              kind: "notice",
              eventId: "$tool-progress-error-short-final",
              body: readMatrixQaReplyDirective(
                mockMessageBody(sendTextMessage, "sendTextMessage"),
                "MATRIX_QA_TOOL_PROGRESS_ERROR_SHORT_FIXED",
              ),
              replacesEventId: previewEventId,
            }),
          since: "driver-sync-next",
        },
      ],
    });

    const scenario = requireMatrixQaScenario("matrix-room-tool-progress-error");

    const result = await runMatrixQaScenario(scenario, matrixQaScenarioContext());
    const artifacts = result.artifacts as {
      previewBodyPreview?: unknown;
      previewEventId?: unknown;
      reply?: {
        eventId?: unknown;
        replacesEventId?: unknown;
        relatesTo?: {
          eventId?: unknown;
          relType?: unknown;
        };
      };
    };
    expect(artifacts.previewBodyPreview).toBe(
      "Nautiling...\n`📖 Read: from…ng-matrix-tool-progress-target.txt`",
    );
    expect(artifacts.previewEventId).toBe(previewEventId);
    expect(artifacts.reply?.eventId).toBe("$tool-progress-error-short-final");
    expect(artifacts.reply?.replacesEventId).toBe(previewEventId);
    expect(artifacts.reply?.relatesTo).toBeUndefined();

    expect(waitForRoomEvent).toHaveBeenCalledTimes(2);
  });
});
