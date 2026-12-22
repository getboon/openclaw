// Qa Matrix tests cover scenarios plugin behavior.
import { expectDefined } from "openclaw/plugin-sdk/expect-runtime";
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
  MATRIX_QA_MEDIA_TYPE_COVERAGE_CASES,
  MATRIX_QA_VOICE_PREFLIGHT_FILENAME,
  MATRIX_QA_VOICE_PREFLIGHT_MENTION,
  MATRIX_QA_VOICE_PREFLIGHT_REPLY_MARKER,
} from "./scenario-media-fixtures.js";
import {
  testing as scenarioTesting,
  MATRIX_QA_SCENARIOS,
  runMatrixQaScenario,
} from "./scenarios.js";

function requireMatrixQaScenario(id: string): (typeof MATRIX_QA_SCENARIOS)[number] {
  const scenario = MATRIX_QA_SCENARIOS.find((entry) => entry.id === id);
  if (!scenario) {
    throw new Error(`Expected Matrix QA scenario "${id}"`);
  }
  return scenario;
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
  it("preserves separate finalized block events when Matrix block streaming is enabled", async () => {
    const primeRoom = vi.fn().mockResolvedValue("driver-sync-start");
    const sendTextMessage = vi.fn().mockResolvedValue("$block-stream-trigger");
    const readBlockText = (label: "ONE" | "TWO") => {
      const match = mockMessageBody(sendTextMessage, "sendTextMessage").match(
        new RegExp(`MATRIX_QA_BLOCK_${label}_[A-F0-9]{8}`),
      );
      return match?.[0] ?? `MATRIX_QA_BLOCK_${label}_FIXED`;
    };
    const waitForRoomEvent = vi
      .fn()
      .mockImplementationOnce(async () => ({
        event: {
          kind: "notice",
          roomId: "!main:matrix-qa.test",
          eventId: "$block-one",
          sender: "@sut:matrix-qa.test",
          type: "m.room.message",
          body: readBlockText("ONE"),
        },
        since: "driver-sync-block-one",
      }))
      .mockImplementationOnce(async () => ({
        event: {
          kind: "notice",
          roomId: "!main:matrix-qa.test",
          eventId: "$block-two",
          sender: "@sut:matrix-qa.test",
          type: "m.room.message",
          body: readBlockText("TWO"),
        },
        since: "driver-sync-next",
      }));

    createMatrixQaClient.mockReturnValue({
      primeRoom,
      sendTextMessage,
      waitForRoomEvent,
    });

    const scenario = requireMatrixQaScenario("matrix-room-block-streaming");

    const result = await runMatrixQaScenario(scenario, {
      baseUrl: "http://127.0.0.1:28008/",
      canary: undefined,
      driverAccessToken: "driver-token",
      driverUserId: "@driver:matrix-qa.test",
      observedEvents: [],
      observerAccessToken: "observer-token",
      observerUserId: "@observer:matrix-qa.test",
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
            key: "block",
            kind: "group",
            memberRoles: ["driver", "observer", "sut"],
            memberUserIds: [
              "@driver:matrix-qa.test",
              "@observer:matrix-qa.test",
              "@sut:matrix-qa.test",
            ],
            name: "Block",
            requireMention: true,
            roomId: "!block:matrix-qa.test",
          },
        ],
      },
    });
    const artifacts = result.artifacts as {
      blockEventIds?: unknown;
      driverEventId?: unknown;
    };
    expect(artifacts.blockEventIds).toEqual(["$block-one", "$block-two"]);
    expect(artifacts.driverEventId).toBe("$block-stream-trigger");

    expectSentTextMessage(sendTextMessage, {
      bodyIncludes: "Block streaming QA check",
      mentionUserIds: ["@sut:matrix-qa.test"],
      roomId: "!block:matrix-qa.test",
    });
    const body = mockMessageBody(sendTextMessage, "sendTextMessage");
    expect(body).toMatch(
      /Step 1: send an assistant text block containing only this exact marker: `MATRIX_QA_BLOCK_ONE_[A-F0-9]{8}`/,
    );
    expect(body).toContain("That first marker block must be emitted before any tool call.");
    expect(body).toContain(
      "Step 2: after the first marker block, use the read tool exactly once on `QA_KICKOFF_TASK.md`.",
    );
    expect(body).toMatch(
      /Step 3: after that read completes, send a final assistant text block containing only this exact marker: `MATRIX_QA_BLOCK_TWO_[A-F0-9]{8}`/,
    );
    expect(body).toContain("Never put both markers in the same assistant text block.");
    expect(scenario.configOverrides?.toolProfile).toBe("coding");
    expect(scenario.providerMode).toBe("mock-openai");
    expect(mockObjectArg(waitForRoomEvent, "waitForRoomEvent", 1).since).toBe(
      "driver-sync-block-one",
    );
  });

  it("sends a real Matrix image attachment for image-understanding prompts", async () => {
    const primeRoom = vi.fn().mockResolvedValue("driver-sync-start");
    const sendMediaMessage = vi.fn().mockResolvedValue("$image-understanding-trigger");
    const waitForRoomEvent = vi
      .fn()
      .mockImplementationOnce(async () => ({
        event: {
          kind: "message",
          roomId: "!media:matrix-qa.test",
          eventId: "$image-understanding-trigger",
          sender: "@driver:matrix-qa.test",
          type: "m.room.message",
          attachment: {
            kind: "image",
            filename: "red-top-blue-bottom.png",
            caption:
              "@sut:matrix-qa.test Image understanding check: describe the top and bottom colors in the attached image in one short sentence.",
          },
        },
        since: "driver-sync-attachment",
      }))
      .mockImplementationOnce(async () => ({
        event: {
          kind: "message",
          roomId: "!media:matrix-qa.test",
          eventId: "$sut-image-reply",
          sender: "@sut:matrix-qa.test",
          type: "m.room.message",
          body: "Protocol note: the attached image is split horizontally, with red on top and blue on the bottom.",
        },
        since: "driver-sync-next",
      }));

    createMatrixQaClient.mockReturnValue({
      primeRoom,
      sendMediaMessage,
      waitForRoomEvent,
    });

    const scenario = requireMatrixQaScenario("matrix-room-image-understanding-attachment");

    const result = await runMatrixQaScenario(scenario, {
      baseUrl: "http://127.0.0.1:28008/",
      canary: undefined,
      driverAccessToken: "driver-token",
      driverUserId: "@driver:matrix-qa.test",
      observedEvents: [],
      observerAccessToken: "observer-token",
      observerUserId: "@observer:matrix-qa.test",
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
            key: scenarioTesting.MATRIX_QA_MEDIA_ROOM_KEY,
            kind: "group",
            memberRoles: ["driver", "observer", "sut"],
            memberUserIds: [
              "@driver:matrix-qa.test",
              "@observer:matrix-qa.test",
              "@sut:matrix-qa.test",
            ],
            name: "Media",
            requireMention: true,
            roomId: "!media:matrix-qa.test",
          },
        ],
      },
    });
    const artifacts = result.artifacts as {
      attachmentFilename?: unknown;
      driverEventId?: unknown;
      reply?: { eventId?: unknown };
    };
    expect(artifacts.attachmentFilename).toBe("red-top-blue-bottom.png");
    expect(artifacts.driverEventId).toBe("$image-understanding-trigger");
    expect(artifacts.reply?.eventId).toBe("$sut-image-reply");

    const mediaMessage = mockObjectArg(sendMediaMessage, "sendMediaMessage");
    expect(String(mediaMessage.body)).toContain("Image understanding check");
    expect(mediaMessage.contentType).toBe("image/png");
    expect(mediaMessage.fileName).toBe("red-top-blue-bottom.png");
    expect(mediaMessage.kind).toBe("image");
    expect(mediaMessage.mentionUserIds).toEqual(["@sut:matrix-qa.test"]);
    expect(mediaMessage.roomId).toBe("!media:matrix-qa.test");
    expect(mockObjectArg(waitForRoomEvent, "waitForRoomEvent", 1).since).toBe(
      "driver-sync-attachment",
    );
  });

  it("waits for a real Matrix image attachment after image generation", async () => {
    const primeRoom = vi.fn().mockResolvedValue("driver-sync-start");
    const sendTextMessage = vi.fn().mockResolvedValue("$image-generate-trigger");
    const waitForOptionalRoomEvent = vi.fn().mockResolvedValueOnce({
      event: {
        kind: "message",
        roomId: "!media:matrix-qa.test",
        eventId: "$sut-image",
        sender: "@sut:matrix-qa.test",
        type: "m.room.message",
        body: "Protocol note: generated the QA lighthouse image successfully.",
        originServerTs: Date.now() + 1_000,
        msgtype: "m.image",
        attachment: {
          kind: "image",
          filename: "qa-lighthouse.png",
        },
      },
      matched: true,
      since: "driver-sync-next",
    });

    createMatrixQaClient.mockReturnValue({
      primeRoom,
      sendTextMessage,
      waitForOptionalRoomEvent,
    });

    const scenario = requireMatrixQaScenario("matrix-room-generated-image-delivery");

    const result = await runMatrixQaScenario(scenario, {
      baseUrl: "http://127.0.0.1:28008/",
      canary: undefined,
      driverAccessToken: "driver-token",
      driverUserId: "@driver:matrix-qa.test",
      observedEvents: [],
      observerAccessToken: "observer-token",
      observerUserId: "@observer:matrix-qa.test",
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
            key: scenarioTesting.MATRIX_QA_MEDIA_ROOM_KEY,
            kind: "group",
            memberRoles: ["driver", "observer", "sut"],
            memberUserIds: [
              "@driver:matrix-qa.test",
              "@observer:matrix-qa.test",
              "@sut:matrix-qa.test",
            ],
            name: "Media",
            requireMention: true,
            roomId: "!media:matrix-qa.test",
          },
        ],
      },
    });
    const artifacts = result.artifacts as {
      attachmentEventId?: unknown;
      attachmentFilename?: unknown;
      attachmentKind?: unknown;
      attachmentMsgtype?: unknown;
      driverEventId?: unknown;
    };
    expect(artifacts.attachmentEventId).toBe("$sut-image");
    expect(artifacts.attachmentFilename).toBe("qa-lighthouse.png");
    expect(artifacts.attachmentKind).toBe("image");
    expect(artifacts.attachmentMsgtype).toBe("m.image");
    expect(artifacts.driverEventId).toBe("$image-generate-trigger");
    expect(waitForOptionalRoomEvent).toHaveBeenCalledTimes(1);

    expectSentTextMessage(sendTextMessage, {
      bodyIncludes: "/tool image_generate action=generate",
      mentionUserIds: ["@sut:matrix-qa.test"],
      roomId: "!media:matrix-qa.test",
    });
  });

  it("covers every Matrix media msgtype with caption-triggered replies", async () => {
    const primeRoom = vi.fn().mockResolvedValue("driver-sync-start");
    const mediaCases = MATRIX_QA_MEDIA_TYPE_COVERAGE_CASES.map((mediaCase) => ({
      ...mediaCase,
      eventId: `$media-${mediaCase.fileName}`,
    }));
    const sendMediaMessage = vi.fn().mockImplementation(async (opts: { fileName: string }) => {
      const mediaCase = mediaCases.find((entry) => entry.fileName === opts.fileName);
      return mediaCase?.eventId ?? "$unknown-media";
    });
    const waitForRoomEvent = vi.fn().mockImplementation(async () => {
      const callIndex = waitForRoomEvent.mock.calls.length - 1;
      const mediaCaseIndex = Math.floor(callIndex / 2);
      const mediaCase = expectDefined(mediaCases[mediaCaseIndex], "matrix QA media case");
      const sendOpts = sendMediaMessage.mock.calls[mediaCaseIndex]?.[0];
      if (callIndex % 2 === 0) {
        return {
          event: {
            kind: "message",
            roomId: "!media:matrix-qa.test",
            eventId: mediaCase.eventId,
            sender: "@driver:matrix-qa.test",
            type: "m.room.message",
            msgtype: mediaCase.expectedMsgtype,
            attachment: {
              kind: mediaCase.expectedAttachmentKind,
              filename: mediaCase.fileName,
              caption: sendOpts?.body,
            },
          },
          since: `driver-sync-attachment-${callIndex}`,
        };
      }
      const token = String(sendOpts?.body).match(/MATRIX_QA_MEDIA_[A-Z]+_[A-Z0-9]+/)?.[0] ?? "";
      return {
        event: {
          kind: "message",
          roomId: "!media:matrix-qa.test",
          eventId: `$reply-${mediaCase.fileName}`,
          sender: "@sut:matrix-qa.test",
          type: "m.room.message",
          body: token,
        },
        since: `driver-sync-reply-${callIndex}`,
      };
    });

    createMatrixQaClient.mockReturnValue({
      primeRoom,
      sendMediaMessage,
      waitForRoomEvent,
    });

    const scenario = requireMatrixQaScenario("matrix-media-type-coverage");

    const result = await runMatrixQaScenario(scenario, {
      baseUrl: "http://127.0.0.1:28008/",
      canary: undefined,
      driverAccessToken: "driver-token",
      driverUserId: "@driver:matrix-qa.test",
      observedEvents: [],
      observerAccessToken: "observer-token",
      observerUserId: "@observer:matrix-qa.test",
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
            key: scenarioTesting.MATRIX_QA_MEDIA_ROOM_KEY,
            kind: "group",
            memberRoles: ["driver", "observer", "sut"],
            memberUserIds: [
              "@driver:matrix-qa.test",
              "@observer:matrix-qa.test",
              "@sut:matrix-qa.test",
            ],
            name: "Media",
            requireMention: true,
            roomId: "!media:matrix-qa.test",
          },
        ],
      },
    });
    const artifacts = result.artifacts as {
      attachments?: Array<{
        eventId?: unknown;
        filename?: unknown;
        kind?: unknown;
        msgtype?: unknown;
      }>;
      roomId?: unknown;
    };
    expect(artifacts.attachments).toHaveLength(mediaCases.length);
    for (const [index, mediaCase] of mediaCases.entries()) {
      expect(artifacts.attachments?.[index]?.eventId).toBe(mediaCase.eventId);
      expect(artifacts.attachments?.[index]?.filename).toBe(mediaCase.fileName);
      expect(artifacts.attachments?.[index]?.kind).toBe(mediaCase.expectedAttachmentKind);
      expect(artifacts.attachments?.[index]?.msgtype).toBe(mediaCase.expectedMsgtype);
    }
    expect(artifacts.roomId).toBe("!media:matrix-qa.test");

    expect(sendMediaMessage).toHaveBeenCalledTimes(mediaCases.length);
    for (const [index, mediaCase] of MATRIX_QA_MEDIA_TYPE_COVERAGE_CASES.entries()) {
      const mediaMessage = sendMediaMessage.mock.calls[index]?.[0];
      expect(mediaMessage?.contentType).toBe(mediaCase.contentType);
      expect(mediaMessage?.fileName).toBe(mediaCase.fileName);
      expect(mediaMessage?.kind).toBe(mediaCase.kind);
      expect(mediaMessage?.mentionUserIds).toEqual(["@sut:matrix-qa.test"]);
    }
    const firstReplyWait = mockObjectArg(waitForRoomEvent, "waitForRoomEvent", 1) as {
      predicate: (event: MatrixQaObservedEvent) => boolean;
    };
    const firstToken =
      mockMessageBody(sendMediaMessage, "sendMediaMessage").match(
        /MATRIX_QA_MEDIA_[A-Z]+_[A-Z0-9]+/,
      )?.[0] ?? "";
    expect(
      firstReplyWait.predicate({
        kind: "message",
        roomId: "!media:matrix-qa.test",
        eventId: "$verbose-reply",
        sender: "@sut:matrix-qa.test",
        type: "m.room.message",
        body: `Sure, ${firstToken}`,
      }),
    ).toBe(false);
    expect(
      firstReplyWait.predicate({
        kind: "message",
        roomId: "!media:matrix-qa.test",
        eventId: "$exact-reply",
        sender: "@sut:matrix-qa.test",
        type: "m.room.message",
        body: ` ${firstToken}\n`,
      }),
    ).toBe(true);
  });

  it("sends voice preflight audio without a text mention and waits for the transcribed reply", async () => {
    const primeRoom = vi.fn().mockResolvedValue("driver-sync-start");
    const sendMediaMessage = vi.fn().mockResolvedValue("$voice-preflight");
    const waitForRoomEvent = vi.fn().mockImplementation(async () => {
      const callIndex = waitForRoomEvent.mock.calls.length - 1;
      if (callIndex === 0) {
        return {
          event: {
            kind: "message",
            roomId: "!media:matrix-qa.test",
            eventId: "$voice-preflight",
            sender: "@driver:matrix-qa.test",
            type: "m.room.message",
            msgtype: "m.audio",
            attachment: {
              kind: "audio",
              filename: MATRIX_QA_VOICE_PREFLIGHT_FILENAME,
            },
          },
          since: "driver-sync-attachment",
        };
      }
      return {
        event: {
          kind: "message",
          roomId: "!media:matrix-qa.test",
          eventId: "$voice-reply",
          sender: "@sut:matrix-qa.test",
          type: "m.room.message",
          body: '📝 "C3PLQA reply with only these words Matrix QA voice pre-flight OK."',
        },
        since: "driver-sync-reply",
      };
    });

    createMatrixQaClient.mockReturnValue({
      primeRoom,
      sendMediaMessage,
      waitForRoomEvent,
    });

    const scenario = requireMatrixQaScenario("matrix-voice-preflight-mention");
    expect(scenario.providerMode).toBe("mock-openai");
    expect(scenario.timeoutMs).toBe(90_000);
    expect(scenario.configOverrides).toMatchObject({
      audio: {
        enabled: true,
        echoTranscript: true,
        prompt: "MATRIX_QA_VOICE_PREFLIGHT_TRIGGER",
      },
      mediaModels: [{ provider: "openai", model: "gpt-4o-transcribe", capabilities: ["audio"] }],
      groupMentionPatterns: [MATRIX_QA_VOICE_PREFLIGHT_MENTION],
      requiredPluginIds: ["openai"],
    });

    const result = await runMatrixQaScenario(scenario, {
      baseUrl: "http://127.0.0.1:28008/",
      canary: undefined,
      driverAccessToken: "driver-token",
      driverUserId: "@driver:matrix-qa.test",
      observedEvents: [],
      observerAccessToken: "observer-token",
      observerUserId: "@observer:matrix-qa.test",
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
            key: scenarioTesting.MATRIX_QA_MEDIA_ROOM_KEY,
            kind: "group",
            memberRoles: ["driver", "observer", "sut"],
            memberUserIds: [
              "@driver:matrix-qa.test",
              "@observer:matrix-qa.test",
              "@sut:matrix-qa.test",
            ],
            name: "Media",
            requireMention: true,
            roomId: "!media:matrix-qa.test",
          },
        ],
      },
    });

    const mediaMessage = mockObjectArg(sendMediaMessage, "sendMediaMessage") as {
      body?: unknown;
      buffer?: Buffer;
      contentType?: unknown;
      fileName?: unknown;
      kind?: unknown;
      mentionUserIds?: unknown;
      roomId?: unknown;
    };
    expect(mediaMessage.body).toBeUndefined();
    expect(mediaMessage.buffer?.byteLength).toBeGreaterThan(1_000);
    expect(mediaMessage.contentType).toBe("audio/wav");
    expect(mediaMessage.fileName).toBe(MATRIX_QA_VOICE_PREFLIGHT_FILENAME);
    expect(mediaMessage.kind).toBe("audio");
    expect(mediaMessage.mentionUserIds).toBeUndefined();
    expect(mediaMessage.roomId).toBe("!media:matrix-qa.test");

    const replyWait = mockObjectArg(waitForRoomEvent, "waitForRoomEvent", 1) as {
      predicate: (event: MatrixQaObservedEvent) => boolean;
    };
    expect(
      replyWait.predicate({
        kind: "message",
        roomId: "!media:matrix-qa.test",
        eventId: "$voice-reply",
        sender: "@sut:matrix-qa.test",
        type: "m.room.message",
        body: '📝 "C3PLQA reply with only these words Matrix QA voice pre-flight OK."',
      }),
    ).toBe(true);

    const artifacts = result.artifacts as {
      attachmentFilename?: unknown;
      driverEventId?: unknown;
      expectedMarker?: unknown;
      reply?: { eventId?: unknown };
    };
    expect(artifacts.attachmentFilename).toBe(MATRIX_QA_VOICE_PREFLIGHT_FILENAME);
    expect(artifacts.driverEventId).toBe("$voice-preflight");
    expect(artifacts.expectedMarker).toBe(MATRIX_QA_VOICE_PREFLIGHT_REPLY_MARKER);
    expect(artifacts.reply?.eventId).toBe("$voice-reply");
  });
});
