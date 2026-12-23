// Qa Matrix tests cover scenarios plugin behavior.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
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

async function writeTestJsonFile(pathname: string, value: unknown) {
  await writeFile(pathname, `${JSON.stringify(value, null, 2)}\n`);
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
  it("merges default and scenario-requested Matrix topology once per run", () => {
    expect(
      scenarioTesting.buildMatrixQaTopologyForScenarios({
        defaultRoomName: "OpenClaw Matrix QA run",
        scenarios: [
          expectDefined(MATRIX_QA_SCENARIOS[0], "first matrix QA scenario"),
          {
            id: "matrix-secondary-room-open-trigger",
            standardId: "canary",
            timeoutMs: 60_000,
            title: "Matrix secondary topology",
            topology: {
              defaultRoomKey: "main",
              rooms: [
                {
                  key: "driver-dm",
                  kind: "dm",
                  members: ["driver", "sut"],
                  name: "Driver/SUT DM",
                },
                {
                  key: "ops",
                  kind: "group",
                  members: ["driver", "observer", "sut"],
                  name: "Ops room",
                  requireMention: false,
                },
              ],
            },
          },
        ],
      }),
    ).toEqual({
      defaultRoomKey: "main",
      rooms: [
        {
          encrypted: false,
          key: "main",
          kind: "group",
          members: ["driver", "observer", "sut"],
          name: "OpenClaw Matrix QA run",
          requireMention: true,
        },
        {
          key: "driver-dm",
          kind: "dm",
          members: ["driver", "sut"],
          name: "Driver/SUT DM",
        },
        {
          key: "ops",
          kind: "group",
          members: ["driver", "observer", "sut"],
          name: "Ops room",
          requireMention: false,
        },
      ],
    });
  });

  it("rejects conflicting Matrix topology room definitions", () => {
    expect(() =>
      scenarioTesting.buildMatrixQaTopologyForScenarios({
        defaultRoomName: "OpenClaw Matrix QA run",
        scenarios: [
          {
            id: "matrix-thread-root-preservation",
            timeoutMs: 60_000,
            title: "A",
            topology: {
              defaultRoomKey: "main",
              rooms: [
                {
                  key: "ops",
                  kind: "group",
                  members: ["driver", "observer", "sut"],
                  name: "Ops room",
                  requireMention: true,
                },
              ],
            },
          },
          {
            id: "matrix-reaction-notification",
            timeoutMs: 60_000,
            title: "B",
            topology: {
              defaultRoomKey: "main",
              rooms: [
                {
                  key: "ops",
                  kind: "group",
                  members: ["driver", "sut"],
                  name: "Ops room",
                  requireMention: true,
                },
              ],
            },
          },
        ],
      }),
    ).toThrow('Matrix QA topology room "ops" has conflicting definitions');
  });

  it("provisions isolated encrypted rooms for each E2EE scenario", () => {
    const topology = scenarioTesting.buildMatrixQaTopologyForScenarios({
      defaultRoomName: "OpenClaw Matrix QA run",
      scenarios: [
        requireMatrixQaScenario("matrix-e2ee-basic-reply"),
        requireMatrixQaScenario("matrix-e2ee-thread-follow-up"),
      ],
    });

    expect(topology.rooms).toEqual([
      {
        encrypted: false,
        key: "main",
        kind: "group",
        members: ["driver", "observer", "sut"],
        name: "OpenClaw Matrix QA run",
        requireMention: true,
      },
      {
        encrypted: true,
        key: "e2ee-basic-reply",
        kind: "group",
        members: ["driver", "observer", "sut"],
        name: "Matrix QA E2EE Basic Reply Room",
        requireMention: true,
      },
      {
        encrypted: true,
        key: "e2ee-thread-follow-up",
        kind: "group",
        members: ["driver", "observer", "sut"],
        name: "Matrix QA E2EE Thread Follow-up Room",
        requireMention: true,
      },
    ]);
  });

  it("runs the Matrix E2EE state_after regression scenario through the gateway fault proxy", async () => {
    const outputDir = await mkdtemp(path.join(os.tmpdir(), "matrix-e2ee-state-after-"));
    const gatewayConfigPath = path.join(outputDir, "gateway-config.json");
    try {
      await writeTestJsonFile(gatewayConfigPath, {
        channels: {
          matrix: {
            defaultAccount: "sut",
            accounts: {
              sut: {
                accessToken: "sut-token",
                enabled: true,
                homeserver: "http://127.0.0.1:28008/",
                network: {
                  existing: true,
                },
                userId: "@sut:matrix-qa.test",
              },
            },
          },
        },
      });
      const faultRuleRemove = vi.fn();
      const faultRuleHits = vi.fn().mockReturnValue([]);
      const installFaultRule = vi.fn((_rule: unknown) => ({
        hits: faultRuleHits,
        remove: faultRuleRemove,
      }));
      let replyToken = "";
      const driverStop = vi.fn().mockResolvedValue(undefined);
      const driverClient = {
        prime: vi.fn().mockResolvedValue("s1"),
        sendTextMessage: vi.fn(async ({ body }) => {
          replyToken = String(body).match(/MATRIX_QA_E2EE_STATE_AFTER_[A-Z0-9]+/)?.[0] ?? "";
          return "$state-after-trigger";
        }),
        stop: driverStop,
        waitForRoomEvent: vi.fn(async ({ predicate }) => {
          const event = {
            body: replyToken,
            eventId: "$state-after-reply",
            kind: "message",
            roomId: "!state-after:matrix-qa.test",
            sender: "@sut:matrix-qa.test",
            type: "m.room.message",
          };
          expect(predicate(event)).toBe(true);
          return { event, since: "s2" };
        }),
      };
      createMatrixQaE2eeScenarioClient.mockResolvedValueOnce(driverClient);
      const restartGatewayAfterStateMutation = vi.fn(async (mutateState) => {
        await mutateState({ stateDir: path.join(outputDir, "state") });
      });

      const scenario = requireMatrixQaScenario("matrix-e2ee-state-after-missing-encryption");

      const result = await runMatrixQaScenario(scenario, {
        ...matrixQaScenarioContext(),
        driverDeviceId: "DRIVERDEVICE",
        gatewayRuntimeEnv: {
          OPENCLAW_CONFIG_PATH: gatewayConfigPath,
          PATH: process.env.PATH,
        },
        installFaultRule,
        outputDir,
        restartGatewayAfterStateMutation,
        sutAccountId: "sut",
        topology: {
          defaultRoomId: "!main:matrix-qa.test",
          defaultRoomKey: "main",
          rooms: [
            {
              encrypted: true,
              key: matrixQaE2eeRoomKey("matrix-e2ee-state-after-missing-encryption"),
              kind: "group",
              memberRoles: ["driver", "observer", "sut"],
              memberUserIds: [
                "@driver:matrix-qa.test",
                "@observer:matrix-qa.test",
                "@sut:matrix-qa.test",
              ],
              name: "E2EE",
              requireMention: true,
              roomId: "!state-after:matrix-qa.test",
            },
          ],
        },
      });
      const artifacts = result.artifacts as {
        reply?: { eventId?: unknown; tokenMatched?: unknown };
        roomId?: unknown;
        stateAfterFaultHitCount?: unknown;
        stateAfterFaultRuleId?: unknown;
        strippedSyncStateAfterParam?: unknown;
      };
      expect(artifacts.reply?.eventId).toBe("$state-after-reply");
      expect(artifacts.reply?.tokenMatched).toBe(true);
      expect(artifacts.roomId).toBe("!state-after:matrix-qa.test");
      expect(artifacts.stateAfterFaultHitCount).toBe(0);
      expect(artifacts.stateAfterFaultRuleId).toBe("sync-state-after-missing-encryption");
      expect(artifacts.strippedSyncStateAfterParam).toBe(true);

      const restoredConfig = JSON.parse(await readFile(gatewayConfigPath, "utf8")) as {
        channels: {
          matrix: {
            accounts: {
              sut: {
                homeserver?: string;
                network?: Record<string, unknown>;
              };
            };
          };
        };
      };
      expect(restoredConfig.channels.matrix.accounts.sut.homeserver).toBe(
        "http://127.0.0.1:28008/",
      );
      expect(restoredConfig.channels.matrix.accounts.sut.network).toEqual({ existing: true });
      expect(restartGatewayAfterStateMutation).toHaveBeenCalledTimes(1);
      expect(startMatrixQaFaultProxy).not.toHaveBeenCalled();
      expect(installFaultRule).toHaveBeenCalledTimes(1);
      expect(faultRuleRemove).toHaveBeenCalledTimes(1);

      const faultRule = installFaultRule.mock.calls[0]?.[0] as {
        match: (params: {
          bearerToken?: string;
          headers: Record<string, string>;
          method: string;
          path: string;
          search: string;
        }) => boolean;
        mutateResponse: (params: {
          request: unknown;
          response: {
            body: Buffer;
            headers: Headers;
            status: number;
          };
        }) =>
          | {
              body: Buffer;
              headers: Headers;
              status: number;
            }
          | Promise<{
              body: Buffer;
              headers: Headers;
              status: number;
            }>;
      };
      if (!faultRule) {
        throw new Error("expected Matrix QA fault proxy rule");
      }
      expect(
        faultRule.match({
          bearerToken: "sut-token",
          headers: {},
          method: "GET",
          path: "/_matrix/client/v3/sync",
          search: "?timeout=30000&org.matrix.msc4222.use_state_after=true",
        }),
      ).toBe(true);
      expect(
        faultRule.match({
          bearerToken: "sut-token",
          headers: {},
          method: "GET",
          path: "/_matrix/client/v3/sync",
          search: "?timeout=30000",
        }),
      ).toBe(false);
      const mutated = await faultRule.mutateResponse({
        request: {},
        response: {
          body: Buffer.from(
            JSON.stringify({
              rooms: {
                join: {
                  "!state-after:matrix-qa.test": {
                    "org.matrix.msc4222.state_after": {
                      events: [{ type: "m.room.encryption" }, { type: "m.room.name" }],
                    },
                  },
                },
              },
            }),
          ),
          headers: new Headers({ "content-type": "application/json" }),
          status: 200,
        },
      });
      expect(JSON.parse(mutated.body.toString("utf8"))).toEqual({
        rooms: {
          join: {
            "!state-after:matrix-qa.test": {
              "org.matrix.msc4222.state_after": {
                events: [{ type: "m.room.name" }],
              },
            },
          },
        },
      });

      const e2eeClientOptions = mockObjectArg(
        createMatrixQaE2eeScenarioClient,
        "createMatrixQaE2eeScenarioClient",
      );
      expect(e2eeClientOptions.baseUrl).toBe("http://127.0.0.1:28008/");
      expect(mockObjectArg(driverClient.sendTextMessage, "sendTextMessage").roomId).toBe(
        "!state-after:matrix-qa.test",
      );
    } finally {
      await rm(outputDir, { force: true, recursive: true });
    }
  });

  it("resolves scenario room ids from provisioned topology keys", () => {
    expect(
      scenarioTesting.resolveMatrixQaScenarioRoomId(
        {
          roomId: "!main:matrix-qa.test",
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
              {
                key: "driver-dm",
                kind: "dm",
                memberRoles: ["driver", "sut"],
                memberUserIds: ["@driver:matrix-qa.test", "@sut:matrix-qa.test"],
                name: "Driver DM",
                requireMention: false,
                roomId: "!dm:matrix-qa.test",
              },
            ],
          },
        },
        "driver-dm",
      ),
    ).toBe("!dm:matrix-qa.test");
    expect(
      scenarioTesting.resolveMatrixQaScenarioRoomId({
        roomId: "!main:matrix-qa.test",
        topology: {
          defaultRoomId: "!main:matrix-qa.test",
          defaultRoomKey: "main",
          rooms: [],
        },
      }),
    ).toBe("!main:matrix-qa.test");
  });
});
