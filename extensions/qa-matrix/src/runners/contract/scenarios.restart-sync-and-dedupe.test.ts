// Qa Matrix tests cover scenarios plugin behavior.
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

import {
  MATRIX_QA_SCENARIOS,
  runMatrixQaScenario,
  type MatrixQaScenarioContext,
} from "./scenarios.js";

function matrixInboundDedupePluginStateKey(params: {
  accountId: string;
  eventId: string;
  roomId: string;
}): string {
  const accountId = params.accountId.trim() || "sut";
  const digest = createHash("sha256")
    .update(accountId)
    .update("\0")
    .update(params.roomId.trim())
    .update("\0")
    .update(params.eventId.trim())
    .digest("hex");
  return `${accountId}:${digest}`;
}

async function writeMatrixInboundDedupePluginStateEntry(params: {
  accountId: string;
  eventId: string;
  roomId: string;
  stateRoot: string;
}) {
  const sqlite = await import("node:sqlite");
  const databasePath = path.join(params.stateRoot, "state", "openclaw.sqlite");
  await mkdir(path.dirname(databasePath), { recursive: true });
  const db = new sqlite.DatabaseSync(databasePath);
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS plugin_state_entries (
        plugin_id TEXT NOT NULL,
        namespace TEXT NOT NULL,
        entry_key TEXT NOT NULL,
        value_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER,
        PRIMARY KEY (plugin_id, namespace, entry_key)
      );
    `);
    db.prepare(`
      INSERT INTO plugin_state_entries (
        plugin_id, namespace, entry_key, value_json, created_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(plugin_id, namespace, entry_key) DO UPDATE SET
        value_json = excluded.value_json,
        created_at = excluded.created_at,
        expires_at = excluded.expires_at
    `).run(
      "matrix",
      // The real namespace hashes the dedupe scope (extensions/matrix
      // monitor/inbound-dedupe.ts); the probe matches any suffix under this
      // prefix, so an arbitrary one here still proves the row is found.
      "matrix.inbound-dedupe.test",
      matrixInboundDedupePluginStateKey(params),
      JSON.stringify({
        key: `${params.accountId}\0${params.roomId}\0${params.eventId}`,
        seenAt: Date.now(),
      }),
      Date.now(),
      null,
    );
  } finally {
    db.close();
  }
}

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

function lastMockMessageBody(source: MockCallSource, label: string) {
  return mockMessageBody(source, label, -1);
}

async function writeTestJsonFile(pathname: string, value: unknown) {
  await writeFile(pathname, `${JSON.stringify(value, null, 2)}\n`);
}

function matrixSyncStoreFixture(nextBatch: string) {
  return {
    version: 1,
    cleanShutdown: true,
    savedSync: {
      nextBatch,
      accountData: [],
      roomsData: {
        join: {},
        invite: {},
        leave: {},
        knock: {},
      },
    },
  };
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
  it("queues a Matrix trigger during restart before proving incremental sync continues", async () => {
    const callOrder: string[] = [];
    const primeRoom = vi.fn().mockResolvedValue("driver-sync-start");
    const sendTextMessage = vi.fn().mockImplementation(async (params) => {
      callOrder.push(`send:${String(params.body).includes("CATCHUP") ? "catchup" : "incremental"}`);
      return String(params.body).includes("CATCHUP") ? "$catchup-trigger" : "$incremental-trigger";
    });
    const waitForRoomEvent = vi.fn().mockImplementation(async () => {
      const sentBody = lastMockMessageBody(sendTextMessage, "sendTextMessage");
      const token = sentBody.replace("@sut:matrix-qa.test reply with only this exact marker: ", "");
      callOrder.push(`wait:${token.includes("CATCHUP") ? "catchup" : "incremental"}`);
      return {
        event: {
          kind: "message",
          roomId: "!restart:matrix-qa.test",
          eventId: token.includes("CATCHUP") ? "$catchup-reply" : "$incremental-reply",
          sender: "@sut:matrix-qa.test",
          type: "m.room.message",
          body: token,
        },
        since: token.includes("CATCHUP")
          ? "driver-sync-after-catchup"
          : "driver-sync-after-incremental",
      };
    });

    createMatrixQaClient.mockReturnValue({
      primeRoom,
      sendTextMessage,
      waitForRoomEvent,
    });

    const scenario = requireMatrixQaScenario("matrix-initial-catchup-then-incremental");

    const result = await runMatrixQaScenario(scenario, {
      baseUrl: "http://127.0.0.1:28008/",
      canary: undefined,
      driverAccessToken: "driver-token",
      driverUserId: "@driver:matrix-qa.test",
      observedEvents: [],
      observerAccessToken: "observer-token",
      observerUserId: "@observer:matrix-qa.test",
      restartGatewayWithQueuedMessage: async (queueMessage) => {
        callOrder.push("restart");
        await queueMessage();
        callOrder.push("ready");
      },
      roomId: "!room:matrix-qa.test",
      syncState: {},
      sutAccessToken: "sut-token",
      sutUserId: "@sut:matrix-qa.test",
      timeoutMs: 8_000,
      topology: {
        defaultRoomId: "!room:matrix-qa.test",
        defaultRoomKey: "main",
        rooms: [
          {
            key: "restart",
            kind: "group",
            memberRoles: ["driver", "observer", "sut"],
            memberUserIds: [
              "@driver:matrix-qa.test",
              "@observer:matrix-qa.test",
              "@sut:matrix-qa.test",
            ],
            name: "Restart room",
            requireMention: true,
            roomId: "!restart:matrix-qa.test",
          },
        ],
      },
    });
    const artifacts = result.artifacts as {
      catchupDriverEventId?: unknown;
      catchupReply?: { eventId?: unknown; tokenMatched?: unknown };
      incrementalDriverEventId?: unknown;
      incrementalReply?: { eventId?: unknown; tokenMatched?: unknown };
    };
    expect(artifacts.catchupDriverEventId).toBe("$catchup-trigger");
    expect(artifacts.catchupReply?.eventId).toBe("$catchup-reply");
    expect(artifacts.catchupReply?.tokenMatched).toBe(true);
    expect(artifacts.incrementalDriverEventId).toBe("$incremental-trigger");
    expect(artifacts.incrementalReply?.eventId).toBe("$incremental-reply");
    expect(artifacts.incrementalReply?.tokenMatched).toBe(true);

    expect(callOrder).toEqual([
      "restart",
      "send:catchup",
      "ready",
      "wait:catchup",
      "send:incremental",
      "wait:incremental",
    ]);
  });

  it("forces a stale persisted Matrix sync cursor and expects inbound dedupe to absorb replay", async () => {
    const stateRoot = await mkdtemp(path.join(os.tmpdir(), "matrix-stale-sync-"));
    try {
      const accountDir = path.join(stateRoot, "matrix", "accounts", "sut", "server", "token");
      const staleSyncRoomId = "!stale-sync:matrix-qa.test";
      const syncStorePath = path.join(accountDir, "bot-storage.json");
      await mkdir(accountDir, { recursive: true });
      await writeTestJsonFile(path.join(accountDir, "storage-meta.json"), {
        accountId: "sut",
        userId: "@sut:matrix-qa.test",
      });
      await writeTestJsonFile(syncStorePath, matrixSyncStoreFixture("driver-sync-start"));

      const callOrder: string[] = [];
      const primeRoom = vi.fn().mockResolvedValue("driver-sync-start");
      const sendTextMessage = vi.fn().mockImplementation(async (params) => {
        const body = String(params.body);
        const kind = body.includes("STALE_SYNC_DEDUPE_FRESH") ? "fresh" : "first";
        callOrder.push(`send:${kind}`);
        return kind === "fresh" ? "$fresh-trigger" : "$first-trigger";
      });
      const waitForRoomEvent = vi.fn().mockImplementation(async () => {
        const sentBody = lastMockMessageBody(sendTextMessage, "sendTextMessage");
        const token = sentBody.replace(
          "@sut:matrix-qa.test reply with only this exact marker: ",
          "",
        );
        const kind = token.includes("STALE_SYNC_DEDUPE_FRESH") ? "fresh" : "first";
        callOrder.push(`wait:${kind}`);
        if (kind === "first") {
          await writeMatrixInboundDedupePluginStateEntry({
            accountId: "runtime-default",
            eventId: "$first-trigger",
            roomId: staleSyncRoomId,
            stateRoot: accountDir,
          });
        }
        return {
          event: {
            kind: "message",
            roomId: staleSyncRoomId,
            eventId: kind === "fresh" ? "$fresh-reply" : "$first-reply",
            sender: "@sut:matrix-qa.test",
            type: "m.room.message",
            body: token,
          },
          since: kind === "fresh" ? "driver-sync-after-fresh" : "driver-sync-after-first",
        };
      });
      const waitForOptionalRoomEvent = vi.fn().mockImplementation(async () => {
        callOrder.push("wait:no-duplicate");
        return {
          matched: false,
          since: "driver-sync-after-no-duplicate-window",
        };
      });

      createMatrixQaClient.mockReturnValue({
        primeRoom,
        sendTextMessage,
        waitForOptionalRoomEvent,
        waitForRoomEvent,
      });

      const scenario = requireMatrixQaScenario("matrix-stale-sync-replay-dedupe");

      const result = await runMatrixQaScenario(scenario, {
        ...matrixQaScenarioContext(),
        gatewayStateDir: stateRoot,
        restartGatewayAfterStateMutation: async (mutateState) => {
          callOrder.push("hard-restart");
          await writeTestJsonFile(syncStorePath, matrixSyncStoreFixture("driver-sync-after-first"));
          await mutateState({ stateDir: stateRoot });
          const persisted = JSON.parse(await readFile(syncStorePath, "utf8")) as {
            savedSync?: { nextBatch?: string };
          };
          expect(persisted.savedSync?.nextBatch).toBe("driver-sync-start");
        },
        roomId: "!room:matrix-qa.test",
        sutAccountId: "sut",
        topology: {
          defaultRoomId: "!room:matrix-qa.test",
          defaultRoomKey: "main",
          rooms: [
            {
              key: "stale-sync",
              kind: "group",
              memberRoles: ["driver", "observer", "sut"],
              memberUserIds: [
                "@driver:matrix-qa.test",
                "@observer:matrix-qa.test",
                "@sut:matrix-qa.test",
              ],
              name: "Stale sync room",
              requireMention: true,
              roomId: staleSyncRoomId,
            },
          ],
        },
      });
      const artifacts = result.artifacts as {
        dedupeCommitObserved?: unknown;
        duplicateWindowMs?: unknown;
        firstDriverEventId?: unknown;
        firstReply?: { eventId?: unknown; tokenMatched?: unknown };
        freshDriverEventId?: unknown;
        freshReply?: { eventId?: unknown; tokenMatched?: unknown };
        restartSignal?: unknown;
        staleSyncCursor?: unknown;
      };
      expect(artifacts.dedupeCommitObserved).toBe(true);
      expect(artifacts.duplicateWindowMs).toBe(8000);
      expect(artifacts.firstDriverEventId).toBe("$first-trigger");
      expect(artifacts.firstReply?.eventId).toBe("$first-reply");
      expect(artifacts.firstReply?.tokenMatched).toBe(true);
      expect(artifacts.freshDriverEventId).toBe("$fresh-trigger");
      expect(artifacts.freshReply?.eventId).toBe("$fresh-reply");
      expect(artifacts.freshReply?.tokenMatched).toBe(true);
      expect(artifacts.restartSignal).toBe("hard-restart");
      expect(artifacts.staleSyncCursor).toBe("driver-sync-start");

      expect(callOrder).toEqual([
        "send:first",
        "wait:first",
        "hard-restart",
        "wait:no-duplicate",
        "send:fresh",
        "wait:fresh",
      ]);
    } finally {
      await rm(stateRoot, { recursive: true, force: true });
    }
  });
});
