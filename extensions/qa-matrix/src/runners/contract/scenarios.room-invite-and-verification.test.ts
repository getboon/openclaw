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

function matrixQaE2eeRoomKey(
  scenarioId: Parameters<typeof scenarioTesting.buildMatrixQaE2eeScenarioRoomKey>[0],
) {
  return scenarioTesting.buildMatrixQaE2eeScenarioRoomKey(scenarioId);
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
  it("auto-joins a freshly invited Matrix group room before replying", async () => {
    const primeRoom = vi.fn().mockResolvedValue("driver-sync-start");
    const createPrivateRoom = vi.fn().mockResolvedValue("!autojoin:matrix-qa.test");
    const sendTextMessage = vi.fn().mockResolvedValue("$autojoin-trigger");
    const waitForRoomEvent = vi
      .fn()
      .mockImplementationOnce(async () => ({
        event: {
          kind: "membership",
          roomId: "!autojoin:matrix-qa.test",
          eventId: "$autojoin-join",
          sender: "@sut:matrix-qa.test",
          stateKey: "@sut:matrix-qa.test",
          type: "m.room.member",
          membership: "join",
        },
        since: "driver-sync-join",
      }))
      .mockImplementationOnce(async () => ({
        event: {
          kind: "message",
          roomId: "!autojoin:matrix-qa.test",
          eventId: "$sut-autojoin-reply",
          sender: "@sut:matrix-qa.test",
          type: "m.room.message",
          body: mockMessageBody(sendTextMessage, "sendTextMessage").replace(
            "@sut:matrix-qa.test reply with only this exact marker: ",
            "",
          ),
        },
        since: "driver-sync-next",
      }));

    createMatrixQaClient.mockReturnValue({
      primeRoom,
      createPrivateRoom,
      sendTextMessage,
      waitForRoomEvent,
    });

    const scenario = requireMatrixQaScenario("matrix-room-autojoin-invite");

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
        rooms: [],
      },
    });
    const artifacts = result.artifacts as {
      joinedRoomId?: unknown;
      membershipJoinEventId?: unknown;
    };
    expect(artifacts.joinedRoomId).toBe("!autojoin:matrix-qa.test");
    expect(artifacts.membershipJoinEventId).toBe("$autojoin-join");

    const privateRoomParams = mockObjectArg(createPrivateRoom, "createPrivateRoom");
    expect(privateRoomParams.inviteUserIds).toEqual([
      "@observer:matrix-qa.test",
      "@sut:matrix-qa.test",
    ]);
    expect(String(privateRoomParams.name)).toContain("Matrix QA AutoJoin");
    expectSentTextMessage(sendTextMessage, {
      bodyIncludes: "@sut:matrix-qa.test reply with only this exact marker:",
      mentionUserIds: ["@sut:matrix-qa.test"],
      roomId: "!autojoin:matrix-qa.test",
    });
  });

  it("ignores stale E2EE replies when checking a verification notice", async () => {
    let noticeToken = "";
    const sendNoticeMessage = vi.fn().mockImplementation(async ({ body }) => {
      noticeToken = body.match(/MATRIX_QA_E2EE_VERIFY_NOTICE_[A-Z0-9]+/)?.[0] ?? "";
      return "$verification-notice";
    });
    const waitForOptionalRoomEvent = vi.fn().mockImplementation(async (params) => {
      expect(
        params.predicate({
          body: "MATRIX_QA_E2EE_AFTER_RESTART_STALE",
          eventId: "$stale-reply",
          originServerTs: Date.now() - 60_000,
          roomId: "!e2ee:matrix-qa.test",
          sender: "@sut:matrix-qa.test",
          type: "m.room.message",
        }),
      ).toBe(false);
      expect(
        params.predicate({
          body: noticeToken,
          eventId: "$token-reply",
          roomId: "!e2ee:matrix-qa.test",
          sender: "@sut:matrix-qa.test",
          type: "m.room.message",
        }),
      ).toBe(true);
      expect(
        params.predicate({
          eventId: "$related-reply",
          relatesTo: {
            inReplyToId: "$verification-notice",
          },
          roomId: "!e2ee:matrix-qa.test",
          sender: "@sut:matrix-qa.test",
          type: "m.room.message",
        }),
      ).toBe(true);
      expect(
        params.predicate({
          eventId: "$new-unrelated-reply",
          originServerTs: Date.now() + 1_000,
          roomId: "!e2ee:matrix-qa.test",
          sender: "@sut:matrix-qa.test",
          type: "m.room.message",
        }),
      ).toBe(true);
      return {
        matched: false,
        since: "e2ee:next",
      };
    });

    createMatrixQaE2eeScenarioClient.mockResolvedValue({
      prime: vi.fn().mockResolvedValue("e2ee:start"),
      sendNoticeMessage,
      stop: vi.fn().mockResolvedValue(undefined),
      waitForOptionalRoomEvent,
    });

    const scenario = requireMatrixQaScenario("matrix-e2ee-verification-notice-no-trigger");

    const result = await runMatrixQaScenario(scenario, {
      baseUrl: "http://127.0.0.1:28008/",
      canary: undefined,
      driverAccessToken: "driver-token",
      driverDeviceId: "DRIVERDEVICE",
      driverUserId: "@driver:matrix-qa.test",
      observedEvents: [],
      observerAccessToken: "observer-token",
      observerUserId: "@observer:matrix-qa.test",
      outputDir: "/tmp/matrix-qa",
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
            key: matrixQaE2eeRoomKey("matrix-e2ee-verification-notice-no-trigger"),
            kind: "group",
            memberRoles: ["driver", "observer", "sut"],
            memberUserIds: [
              "@driver:matrix-qa.test",
              "@observer:matrix-qa.test",
              "@sut:matrix-qa.test",
            ],
            name: "E2EE",
            requireMention: true,
            roomId: "!e2ee:matrix-qa.test",
          },
        ],
      },
    });
    const artifacts = result.artifacts as {
      noticeEventId?: unknown;
      roomId?: unknown;
    };
    expect(artifacts.noticeEventId).toBe("$verification-notice");
    expect(artifacts.roomId).toBe("!e2ee:matrix-qa.test");

    expect(noticeToken).toMatch(/^MATRIX_QA_E2EE_VERIFY_NOTICE_[A-Z0-9]+$/);
    expect(mockObjectArg(waitForOptionalRoomEvent, "waitForOptionalRoomEvent").roomId).toBe(
      "!e2ee:matrix-qa.test",
    );
  });

  it("waits for Matrix SAS device trust after verification completes", async () => {
    const initiated = {
      id: "driver-request",
      transactionId: "tx-sas",
    };
    const incoming = {
      canAccept: true,
      id: "observer-request",
      initiatedByMe: false,
      pending: true,
      transactionId: "tx-sas",
    };
    const ready = {
      id: "driver-request",
      phaseName: "ready",
      transactionId: "tx-sas",
    };
    const sas = {
      emoji: [["🐶", "Dog"]],
    };
    const initiatorSas = {
      hasSas: true,
      id: "driver-request",
      sas,
      transactionId: "tx-sas",
    };
    const recipientSas = {
      hasSas: true,
      id: "observer-request",
      sas,
      transactionId: "tx-sas",
    };
    const completedInitiator = {
      completed: true,
      id: "driver-request",
      transactionId: "tx-sas",
    };
    const completedRecipient = {
      completed: true,
      id: "observer-request",
      transactionId: "tx-sas",
    };
    const driverGetDeviceVerificationStatus = vi
      .fn()
      .mockResolvedValueOnce({ verified: false })
      .mockResolvedValueOnce({ verified: true });
    const observerGetDeviceVerificationStatus = vi.fn().mockResolvedValue({ verified: true });
    const driverStop = vi.fn().mockResolvedValue(undefined);
    const observerStop = vi.fn().mockResolvedValue(undefined);

    createMatrixQaE2eeScenarioClient
      .mockResolvedValueOnce({
        bootstrapOwnDeviceVerification: vi.fn().mockResolvedValue({
          crossSigning: { published: true },
          success: true,
          verification: {
            backupVersion: "1",
            crossSigningVerified: true,
            recoveryKeyStored: true,
            signedByOwner: true,
            verified: true,
          },
        }),
        confirmVerificationSas: vi.fn().mockResolvedValue(completedInitiator),
        getDeviceVerificationStatus: driverGetDeviceVerificationStatus,
        getRecoveryKey: vi.fn().mockResolvedValue({ encodedPrivateKey: "driver-key" }),
        listVerifications: vi
          .fn()
          .mockResolvedValueOnce([ready])
          .mockResolvedValueOnce([initiatorSas])
          .mockResolvedValueOnce([completedInitiator]),
        requestVerification: vi.fn().mockResolvedValue(initiated),
        resetRoomKeyBackup: vi.fn().mockResolvedValue({ success: true }),
        startVerification: vi.fn().mockResolvedValue(initiatorSas),
        stop: driverStop,
      })
      .mockResolvedValueOnce({
        acceptVerification: vi.fn().mockResolvedValue(ready),
        bootstrapOwnDeviceVerification: vi.fn().mockResolvedValue({
          crossSigning: { published: true },
          success: true,
          verification: {
            backupVersion: "1",
            crossSigningVerified: true,
            recoveryKeyStored: true,
            signedByOwner: true,
            verified: true,
          },
        }),
        confirmVerificationSas: vi.fn().mockResolvedValue(completedRecipient),
        getDeviceVerificationStatus: observerGetDeviceVerificationStatus,
        getRecoveryKey: vi.fn().mockResolvedValue({ encodedPrivateKey: "observer-key" }),
        listVerifications: vi
          .fn()
          .mockResolvedValueOnce([incoming])
          .mockResolvedValueOnce([recipientSas])
          .mockResolvedValueOnce([completedRecipient]),
        resetRoomKeyBackup: vi.fn().mockResolvedValue({ success: true }),
        stop: observerStop,
      });

    const scenario = requireMatrixQaScenario("matrix-e2ee-device-sas-verification");

    const result = await runMatrixQaScenario(scenario, {
      ...matrixQaScenarioContext(),
      driverDeviceId: "DRIVERDEVICE",
      driverPassword: "driver-password",
      observerDeviceId: "OBSERVERDEVICE",
      observerPassword: "observer-password",
      outputDir: "/tmp/matrix-qa",
      timeoutMs: 80,
    });
    const artifacts = result.artifacts as Record<string, unknown>;
    expect(artifacts.driverTrustsObserverDevice).toBe(true);
    expect(artifacts.observerTrustsDriverDevice).toBe(true);

    expect(driverGetDeviceVerificationStatus).toHaveBeenCalledTimes(2);
    expect(driverStop).toHaveBeenCalledTimes(1);
    expect(observerStop).toHaveBeenCalledTimes(1);
  });
});
