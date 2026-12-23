// Coverage for buffered claim release/dead-letter outcomes after deferred processing failures, adoption-timing settlement, and crash-replay before/after adoption.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ChannelAccountSnapshot } from "openclaw/plugin-sdk/channel-contract";
import {
  closeOpenClawStateDatabaseForTest,
  createChannelIngressQueueForTests as createChannelIngressQueue,
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  openOpenClawStateDatabase,
  type OpenClawStateKyselyDatabaseForTests,
} from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { clearTelegramRuntime, setTelegramRuntime } from "./runtime.js";
import type { TelegramRuntime } from "./runtime.types.js";

const runMock = vi.hoisted(() => vi.fn());
const createTelegramBotMock = vi.hoisted(() => vi.fn());
const isRecoverableTelegramNetworkErrorMock = vi.hoisted(() => vi.fn(() => true));
const computeBackoffMock = vi.hoisted(() =>
  vi.fn((_policy: { initialMs: number }, _attempt: number) => 0),
);
const sleepWithAbortMock = vi.hoisted(() => vi.fn(async () => undefined));
const drainPendingDeliveriesMock = vi.hoisted(() => vi.fn(async (_opts: unknown) => undefined));

vi.mock("@grammyjs/runner", () => ({
  run: runMock,
}));

vi.mock("./bot.js", () => ({
  createTelegramBot: createTelegramBotMock,
}));

vi.mock("./network-errors.js", () => ({
  isRecoverableTelegramNetworkError: isRecoverableTelegramNetworkErrorMock,
}));

vi.mock("openclaw/plugin-sdk/delivery-queue-runtime", () => ({
  drainPendingDeliveries: drainPendingDeliveriesMock,
}));

vi.mock("./api-logging.js", () => ({
  withTelegramApiErrorLogging: async ({ fn }: { fn: () => Promise<unknown> }) => await fn(),
}));

vi.mock("openclaw/plugin-sdk/runtime-env", () => ({
  computeBackoff: computeBackoffMock,
  createSubsystemLogger: vi.fn(() => {
    const logger = {
      trace: vi.fn(),
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      fatal: vi.fn(),
      isEnabled: vi.fn(() => false),
      child: vi.fn(() => logger),
    };
    return logger;
  }),
  formatDurationPrecise: vi.fn((ms: number) => `${ms}ms`),
  sleepWithAbort: sleepWithAbortMock,
}));

let TelegramPollingSession: typeof import("./polling-session.js").TelegramPollingSession;
let pollingSessionTesting: typeof import("./polling-session.js").testing;
let listTelegramSpooledUpdateClaims: typeof import("./telegram-ingress-spool.js").listTelegramSpooledUpdateClaims;
let listTelegramSpooledUpdates: typeof import("./telegram-ingress-spool.js").listTelegramSpooledUpdates;
let recoverStaleTelegramSpooledUpdateClaims: typeof import("./telegram-ingress-spool.js").recoverStaleTelegramSpooledUpdateClaims;
let writeTelegramSpooledUpdate: typeof import("./telegram-ingress-spool.js").writeTelegramSpooledUpdate;
let createTelegramSpooledReplayDeferredParticipant: typeof import("./bot-processing-outcome.js").createTelegramSpooledReplayDeferredParticipant;
let commitTelegramMessageDispatchReplay: typeof import("./message-dispatch-dedupe.js").commitTelegramMessageDispatchReplay;
let resetTelegramReplyFenceForTests: typeof import("./telegram-reply-fence.js").resetTelegramReplyFenceForTests;
type TelegramSpooledReplayDeferredParticipant =
  import("./bot-processing-outcome.js").TelegramSpooledReplayDeferredParticipant;
type TelegramSpooledReplaySettlementHold =
  import("./bot-processing-outcome.js").TelegramSpooledReplaySettlementHold;

type MockCallSource = { mock: { calls: Array<Array<unknown>> } };

type TelegramPollingTestDatabase = Pick<
  OpenClawStateKyselyDatabaseForTests,
  "channel_ingress_events"
>;

function installTelegramIngressQueueRuntime(resolveStateDir: () => string): void {
  setTelegramRuntime({
    state: {
      resolveStateDir,
      openChannelIngressQueue: (
        options?: Omit<Parameters<typeof createChannelIngressQueue>[0], "channelId">,
      ) => createChannelIngressQueue({ ...options, channelId: "telegram" }),
    },
  } as TelegramRuntime);
}

function logContains(source: MockCallSource, text: string): boolean {
  return source.mock.calls.some((call) => String(call[0]).includes(text));
}

function expectLogIncludes(source: MockCallSource, text: string): void {
  expect(logContains(source, text), `Expected log to include ${text}`).toBe(true);
}

function expectLogExcludes(source: MockCallSource, text: string): void {
  expect(logContains(source, text), `Expected log not to include ${text}`).toBe(false);
}

function makeTelegramTransport() {
  return {
    fetch: globalThis.fetch,
    sourceFetch: globalThis.fetch,
    close: vi.fn(async () => undefined),
  };
}

function createPollingSession(params: {
  abortSignal: AbortSignal;
  log?: (message: string) => void;
  telegramTransport?: ReturnType<typeof makeTelegramTransport>;
  createTelegramTransport?: () => ReturnType<typeof makeTelegramTransport>;
  getAcceptedUpdateId?: () => number | null;
  getCommittedUpdateId?: () => number | null;
  stallThresholdMs?: number;
  setStatus?: (patch: Omit<ChannelAccountSnapshot, "accountId">) => void;
  isolatedIngress?: ConstructorParameters<typeof TelegramPollingSession>[0]["isolatedIngress"];
}) {
  return new TelegramPollingSession({
    token: "tok",
    config: {},
    accountId: "default",
    runtime: undefined,
    proxyFetch: undefined,
    abortSignal: params.abortSignal,
    runnerOptions: {},
    getAcceptedUpdateId: params.getAcceptedUpdateId ?? params.getCommittedUpdateId ?? (() => null),
    getCommittedUpdateId: params.getCommittedUpdateId ?? (() => null),
    persistUpdateId: async () => undefined,
    log: params.log ?? (() => undefined),
    telegramTransport: params.telegramTransport,
    stallThresholdMs: params.stallThresholdMs,
    setStatus: params.setStatus,
    isolatedIngress: params.isolatedIngress,
    ...(params.createTelegramTransport
      ? { createTelegramTransport: params.createTelegramTransport }
      : {}),
  });
}

type TestTelegramUpdate = {
  update_id: number;
  message: {
    text: string;
    chat: { id: number; type: "private" | "supergroup" };
    message_thread_id?: number;
    is_topic_message?: boolean;
  };
};

function topicUpdate(updateId: number, threadId: number, text: string): TestTelegramUpdate {
  return {
    update_id: updateId,
    message: {
      text,
      message_thread_id: threadId,
      is_topic_message: true,
      chat: { id: -100, type: "supergroup" },
    },
  };
}

async function writeSpooledTestUpdates(
  spoolDir: string,
  updates: readonly TestTelegramUpdate[],
  options?: { now?: number },
): Promise<void> {
  for (const update of updates) {
    await writeTelegramSpooledUpdate({ spoolDir, update, now: options?.now });
  }
}

async function pendingUpdateIds(spoolDir: string, limit: number | "all" = 100): Promise<number[]> {
  return (await listTelegramSpooledUpdates({ spoolDir, limit })).map((update) => update.updateId);
}

async function claimedAtForUpdate(spoolDir: string, updateId: number): Promise<number> {
  const claim = (await listTelegramSpooledUpdateClaims({ spoolDir })).find(
    (entry) => entry.updateId === updateId,
  );
  if (!claim?.claim) {
    throw new Error(`Expected claimed spooled update ${updateId}`);
  }
  return claim.claim.claimedAt;
}

async function createTelegramMessageDispatchReplayForgetError(): Promise<unknown> {
  type ReplayGuard = Parameters<typeof commitTelegramMessageDispatchReplay>[0]["guard"];
  type ReplayClaim = import("./message-dispatch-dedupe.js").TelegramMessageDispatchReplayClaim;
  const diskError = new Error("dedupe disk write failed");
  const guard: ReplayGuard = {
    claim: async () => ({ kind: "invalid" }),
    forget: async (event) => !("keys" in event && event.keys?.[0] === "first"),
    warmup: async () => 0,
  };
  const claims: ReplayClaim[] = ["first", "second"].map((key) => ({
    keys: [key],
    commit: async (options) => {
      if (key === "second") {
        options?.onDiskError?.(diskError);
      }
      return true;
    },
    release: () => undefined,
  }));
  try {
    await commitTelegramMessageDispatchReplay({
      guard,
      claims,
      requirePersistent: true,
    });
  } catch (error) {
    return error;
  }
  throw new Error("expected Telegram dispatch rollback failure");
}

function installSpooledClaimRefreshHarness(): {
  restore: () => void;
  triggerRefresh: () => void;
} {
  let refresh: (() => void) | undefined;
  const realSetInterval = globalThis.setInterval.bind(globalThis);
  const setIntervalSpy = vi.spyOn(globalThis, "setInterval").mockImplementation(((
    handler: Parameters<typeof setInterval>[0],
    timeout?: number,
  ) => {
    if (timeout === pollingSessionTesting.spooledClaimRefreshIntervalMs) {
      refresh = () => {
        if (typeof handler === "function") {
          handler();
        }
      };
      const timer = realSetInterval(() => undefined, 2_147_483_647);
      timer.unref?.();
      return timer;
    }
    return realSetInterval(handler, timeout);
  }) as typeof setInterval);
  return {
    restore: () => setIntervalSpy.mockRestore(),
    triggerRefresh: () => {
      if (!refresh) {
        throw new Error("Expected spooled claim refresh interval to be registered");
      }
      refresh();
    },
  };
}

function normalizeTelegramTestAccountId(spoolDir: string): string {
  const trimmed = path.basename(spoolDir).trim();
  return trimmed ? trimmed.replace(/[^a-z0-9._-]+/gi, "_") : "default";
}

function telegramTestQueueName(spoolDir: string): string {
  return JSON.stringify(["telegram", normalizeTelegramTestAccountId(spoolDir)]);
}

function openTelegramSpoolTestKysely(spoolDir: string) {
  const database = openOpenClawStateDatabase({
    env: { ...process.env, OPENCLAW_STATE_DIR: spoolDir },
  });
  return {
    database,
    kysely: getNodeSqliteKysely<TelegramPollingTestDatabase>(database.db),
  };
}

async function failedUpdateIds(spoolDir: string): Promise<number[]> {
  const { database, kysely } = openTelegramSpoolTestKysely(spoolDir);
  const rows = executeSqliteQuerySync(
    database.db,
    kysely
      .selectFrom("channel_ingress_events")
      .select("event_id")
      .where("queue_name", "=", telegramTestQueueName(spoolDir))
      .where("status", "=", "failed")
      .orderBy("event_id", "asc"),
  ).rows;
  return rows.map((row) => Number(row.event_id));
}

async function failedUpdateReasons(
  spoolDir: string,
): Promise<Array<{ id: number; reason: string }>> {
  const { database, kysely } = openTelegramSpoolTestKysely(spoolDir);
  const rows = executeSqliteQuerySync(
    database.db,
    kysely
      .selectFrom("channel_ingress_events")
      .select(["event_id", "failed_reason"])
      .where("queue_name", "=", telegramTestQueueName(spoolDir))
      .where("status", "=", "failed")
      .orderBy("event_id", "asc"),
  ).rows;
  return rows.map((row) => ({ id: Number(row.event_id), reason: String(row.failed_reason) }));
}

async function withTempSpool<T>(fn: (spoolDir: string) => Promise<T>): Promise<T> {
  const spoolDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-telegram-spool-"));
  try {
    return await fn(spoolDir);
  } finally {
    closeOpenClawStateDatabaseForTest();
    await fs.rm(spoolDir, { recursive: true, force: true });
  }
}

function createIdleIngressWorker() {
  let stopWorker: (() => void) | undefined;
  const workerDone = new Promise<void>((resolve) => {
    stopWorker = resolve;
  });
  const createWorker = vi.fn(() => ({
    onMessage: vi.fn(() => () => undefined),
    stop: vi.fn(async () => {
      stopWorker?.();
    }),
    task: vi.fn(async () => {
      await workerDone;
    }),
  }));
  return {
    createWorker,
    stop: () => stopWorker?.(),
  };
}

function startIsolatedIngressSession(params: {
  abort: AbortController;
  spoolDir: string;
  handleUpdate: (update: { update_id?: number }) => Promise<void>;
  drainIntervalMs?: number;
  log?: (message: string) => void;
  stop?: () => Promise<void>;
  spooledUpdateHandlerTimeoutMs?: number;
  spooledUpdateHandlerAbortGraceMs?: number;
}) {
  const worker = createIdleIngressWorker();
  const bot = {
    api: {
      deleteWebhook: vi.fn(async () => true),
      config: { use: vi.fn() },
    },
    init: vi.fn(async () => undefined),
    handleUpdate: vi.fn(params.handleUpdate),
    stop: vi.fn(params.stop ?? (async () => undefined)),
  };
  createTelegramBotMock.mockReturnValueOnce(bot);
  const session = createPollingSession({
    abortSignal: params.abort.signal,
    log: params.log,
    isolatedIngress: {
      enabled: true,
      spoolDir: params.spoolDir,
      createWorker: worker.createWorker,
      drainIntervalMs: params.drainIntervalMs ?? 10,
      ...(params.spooledUpdateHandlerTimeoutMs !== undefined
        ? { spooledUpdateHandlerTimeoutMs: params.spooledUpdateHandlerTimeoutMs }
        : {}),
      ...(params.spooledUpdateHandlerAbortGraceMs !== undefined
        ? { spooledUpdateHandlerAbortGraceMs: params.spooledUpdateHandlerAbortGraceMs }
        : {}),
    },
  });
  return {
    bot,
    createWorker: worker.createWorker,
    runPromise: session.runUntilAbort(),
    stopWorker: worker.stop,
  };
}

describe("TelegramPollingSession", () => {
  beforeAll(async () => {
    ({ TelegramPollingSession, testing: pollingSessionTesting } =
      await import("./polling-session.js"));
    ({
      listTelegramSpooledUpdateClaims,
      listTelegramSpooledUpdates,
      recoverStaleTelegramSpooledUpdateClaims,
      writeTelegramSpooledUpdate,
    } = await import("./telegram-ingress-spool.js"));
    ({ createTelegramSpooledReplayDeferredParticipant } =
      await import("./bot-processing-outcome.js"));
    ({ commitTelegramMessageDispatchReplay } = await import("./message-dispatch-dedupe.js"));
    ({ resetTelegramReplyFenceForTests } = await import("./telegram-reply-fence.js"));
  });

  beforeEach(() => {
    runMock.mockReset();
    createTelegramBotMock.mockReset();
    isRecoverableTelegramNetworkErrorMock.mockReset().mockReturnValue(true);
    computeBackoffMock.mockReset().mockReturnValue(0);
    sleepWithAbortMock.mockReset().mockResolvedValue(undefined);
    drainPendingDeliveriesMock.mockReset().mockResolvedValue(undefined);
    resetTelegramReplyFenceForTests();
    installTelegramIngressQueueRuntime(() =>
      path.join(os.tmpdir(), "openclaw-telegram-test-state"),
    );
  });

  afterEach(() => {
    pollingSessionTesting.resetActiveSpooledUpdateHandlersForTests();
    clearTelegramRuntime();
    closeOpenClawStateDatabaseForTest();
  });

  it("releases buffered spooled claims for retry when deferred processing fails", async () => {
    await withTempSpool(async (tempDir) => {
      const abort = new AbortController();
      const log = vi.fn();
      const participants: TelegramSpooledReplayDeferredParticipant[] = [];
      await writeSpooledTestUpdates(tempDir, [topicUpdate(42, 10, "buffered failure")]);

      const { runPromise, stopWorker } = startIsolatedIngressSession({
        abort,
        spoolDir: tempDir,
        log,
        drainIntervalMs: 10,
        handleUpdate: async (update) => {
          const participant = createTelegramSpooledReplayDeferredParticipant(
            `test-buffer:${update.update_id}`,
          );
          if (!participant) {
            throw new Error("expected spooled replay participant");
          }
          participants.push(participant);
        },
      });

      await vi.waitFor(() => expect(participants).toHaveLength(1));
      await vi.waitFor(async () =>
        expect(
          (await listTelegramSpooledUpdateClaims({ spoolDir: tempDir })).map(
            (claim) => claim.updateId,
          ),
        ).toEqual([42]),
      );

      abort.abort();
      participants[0]?.settle({
        kind: "failed-retryable",
        error: new Error("buffered dispatch failed"),
      });
      await vi.waitFor(async () => expect(await pendingUpdateIds(tempDir, "all")).toEqual([42]));
      expect(await listTelegramSpooledUpdateClaims({ spoolDir: tempDir })).toEqual([]);
      expectLogIncludes(log, "spooled update 42 failed; keeping for retry");
      stopWorker();
      await runPromise;
    });
  });

  it("dead-letters buffered spooled claims when dispatch dedupe rollback fails", async () => {
    await withTempSpool(async (tempDir) => {
      const abort = new AbortController();
      const log = vi.fn();
      const participants: TelegramSpooledReplayDeferredParticipant[] = [];
      const events: string[] = [];
      let attempts = 0;
      await writeSpooledTestUpdates(tempDir, [topicUpdate(42, 10, "buffered rollback failure")]);

      const { runPromise, stopWorker } = startIsolatedIngressSession({
        abort,
        spoolDir: tempDir,
        log,
        drainIntervalMs: 10,
        handleUpdate: async (update) => {
          attempts += 1;
          if (attempts === 1) {
            events.push(`dispatch:${update.update_id}`);
            const participant = createTelegramSpooledReplayDeferredParticipant(
              `test-buffer:${update.update_id}`,
            );
            if (!participant) {
              throw new Error("expected spooled replay participant");
            }
            participants.push(participant);
            return;
          }
          events.push(`duplicate-skip:${update.update_id}`);
        },
      });

      await vi.waitFor(() => expect(participants).toHaveLength(1));
      participants[0]?.settle({
        kind: "failed-retryable",
        error: await createTelegramMessageDispatchReplayForgetError(),
      });

      await vi.waitFor(async () => expect(await failedUpdateIds(tempDir)).toEqual([42]));
      expect(events).toEqual(["dispatch:42"]);
      expect(await pendingUpdateIds(tempDir, "all")).toEqual([]);
      expect(await listTelegramSpooledUpdateClaims({ spoolDir: tempDir })).toEqual([]);
      expectLogIncludes(log, "non-retryable dispatch-dedupe-rollback-failed");
      expectLogExcludes(log, "spooled update 42 failed; keeping for retry");

      abort.abort();
      stopWorker();
      await runPromise;
    });
  });

  it("fails buffered spooled claims instead of requeueing when deferred processing times out", async () => {
    await withTempSpool(async (tempDir) => {
      const abort = new AbortController();
      const log = vi.fn();
      const participants: TelegramSpooledReplayDeferredParticipant[] = [];
      await writeSpooledTestUpdates(tempDir, [topicUpdate(42, 10, "buffered timeout")]);

      const { runPromise, stopWorker } = startIsolatedIngressSession({
        abort,
        spoolDir: tempDir,
        log,
        drainIntervalMs: 10,
        spooledUpdateHandlerTimeoutMs: 20,
        handleUpdate: async (update) => {
          const participant = createTelegramSpooledReplayDeferredParticipant(
            `test-buffer:${update.update_id}`,
          );
          if (!participant) {
            throw new Error("expected spooled replay participant");
          }
          participants.push(participant);
        },
      });

      await vi.waitFor(() => expect(participants).toHaveLength(1));
      await vi.waitFor(async () => expect(await failedUpdateIds(tempDir)).toEqual([42]));
      expect(await pendingUpdateIds(tempDir, "all")).toEqual([]);
      expect(await listTelegramSpooledUpdateClaims({ spoolDir: tempDir })).toEqual([]);
      expectLogIncludes(log, "pre-adoption timed out behind update 42");
      expectLogExcludes(log, "spooled update 42 failed; keeping for retry");
      expect(await failedUpdateReasons(tempDir)).toEqual([{ id: 42, reason: "handler-timeout" }]);
      abort.abort();
      stopWorker();
      await runPromise;
    });
  });

  it("keeps refreshing a buffered claim while timeout settlement waits for adoption", async () => {
    const refreshHarness = installSpooledClaimRefreshHarness();
    await withTempSpool(async (tempDir) => {
      const abort = new AbortController();
      const log = vi.fn();
      let participant: TelegramSpooledReplayDeferredParticipant | undefined;
      let settlementHold: TelegramSpooledReplaySettlementHold | undefined;
      await writeSpooledTestUpdates(tempDir, [topicUpdate(42, 10, "held adoption")]);

      const { runPromise, stopWorker } = startIsolatedIngressSession({
        abort,
        spoolDir: tempDir,
        log,
        drainIntervalMs: 10,
        spooledUpdateHandlerTimeoutMs: 20,
        handleUpdate: async (update) => {
          const createdParticipant = createTelegramSpooledReplayDeferredParticipant(
            `test-held-adoption:${update.update_id}`,
          );
          if (!createdParticipant) {
            throw new Error("expected spooled replay participant");
          }
          participant = createdParticipant;
          settlementHold = createdParticipant.beginSettlementHold();
          if (!settlementHold) {
            throw new Error("expected spooled replay settlement hold");
          }
        },
      });

      try {
        await vi.waitFor(() => expect(participant).toBeDefined());
        const before = await claimedAtForUpdate(tempDir, 42);
        await new Promise((resolve) => {
          setTimeout(resolve, 50);
        });

        expect(participant?.abortSignal.aborted).toBe(false);
        expect(
          (await listTelegramSpooledUpdateClaims({ spoolDir: tempDir })).map(
            (claim) => claim.updateId,
          ),
        ).toEqual([42]);

        refreshHarness.triggerRefresh();
        await vi.waitFor(async () =>
          expect(await claimedAtForUpdate(tempDir, 42)).toBeGreaterThan(before),
        );

        settlementHold?.release("discard-pending");
        participant?.settle({ kind: "completed" });
        await vi.waitFor(async () =>
          expect(await listTelegramSpooledUpdateClaims({ spoolDir: tempDir })).toEqual([]),
        );
        expect(await failedUpdateIds(tempDir)).toEqual([]);
        expectLogExcludes(log, "pre-adoption timed out behind update 42");
      } finally {
        settlementHold?.release("replay-pending");
        participant?.settle({ kind: "skipped" });
        abort.abort();
        stopWorker();
        refreshHarness.restore();
        await runPromise;
      }
    });
  });

  it("completes spooled row at adoption while a long turn is still settling (healthy long turn)", async () => {
    await withTempSpool(async (tempDir) => {
      const abort = new AbortController();
      const log = vi.fn();
      const participants: TelegramSpooledReplayDeferredParticipant[] = [];
      await writeSpooledTestUpdates(tempDir, [topicUpdate(42, 10, "healthy long turn")]);

      const { runPromise, stopWorker } = startIsolatedIngressSession({
        abort,
        spoolDir: tempDir,
        log,
        drainIntervalMs: 10,
        spooledUpdateHandlerTimeoutMs: 80,
        handleUpdate: async (update) => {
          const participant = createTelegramSpooledReplayDeferredParticipant(
            `test-adopt:${update.update_id}`,
          );
          if (!participant) {
            throw new Error("expected spooled replay participant");
          }
          participants.push(participant);
          // Return immediately (deferred registered). Adoption settles the
          // spool row; the agent turn would continue under run lifecycle.
          queueMicrotask(() => {
            participant.settle({ kind: "completed" });
          });
        },
      });

      await vi.waitFor(() => expect(participants).toHaveLength(1));
      await vi.waitFor(async () =>
        expect(await listTelegramSpooledUpdateClaims({ spoolDir: tempDir })).toEqual([]),
      );
      expect(await pendingUpdateIds(tempDir, "all")).toEqual([]);
      expect(await failedUpdateIds(tempDir)).toEqual([]);

      // Past the handler/adoption timeout after adoption: no dead-letter.
      await new Promise((resolve) => {
        setTimeout(resolve, 150);
      });
      expect(await failedUpdateIds(tempDir)).toEqual([]);
      expectLogExcludes(log, "timed out");
      expectLogExcludes(log, "handler-timeout");

      abort.abort();
      stopWorker();
      await runPromise;
    });
  });

  it("replays claimed spooled updates after a crash before adoption", async () => {
    await withTempSpool(async (tempDir) => {
      const abort = new AbortController();
      const participants: TelegramSpooledReplayDeferredParticipant[] = [];
      await writeSpooledTestUpdates(tempDir, [topicUpdate(42, 10, "pre-adoption crash")]);

      const { runPromise, stopWorker } = startIsolatedIngressSession({
        abort,
        spoolDir: tempDir,
        drainIntervalMs: 10,
        handleUpdate: async (update) => {
          const participant = createTelegramSpooledReplayDeferredParticipant(
            `test-pre-crash:${update.update_id}`,
          );
          if (!participant) {
            throw new Error("expected spooled replay participant");
          }
          participants.push(participant);
          // Never adopt: process dies with claim held.
        },
      });

      await vi.waitFor(() => expect(participants).toHaveLength(1));
      await vi.waitFor(async () =>
        expect(
          (await listTelegramSpooledUpdateClaims({ spoolDir: tempDir })).map((c) => c.updateId),
        ).toEqual([42]),
      );

      abort.abort();
      stopWorker();
      await runPromise;

      // Stale-claim recovery after crash: row is still claimed → replayable.
      const recovered = await recoverStaleTelegramSpooledUpdateClaims({
        spoolDir: tempDir,
        staleMs: 0,
      });
      expect(recovered).toBeGreaterThanOrEqual(1);
      expect(await pendingUpdateIds(tempDir, "all")).toEqual([42]);
      expect(await failedUpdateIds(tempDir)).toEqual([]);
    });
  });

  it("does not replay spooled updates after crash post-adoption (row already tombstoned)", async () => {
    await withTempSpool(async (tempDir) => {
      const abort = new AbortController();
      const participants: TelegramSpooledReplayDeferredParticipant[] = [];
      await writeSpooledTestUpdates(tempDir, [topicUpdate(42, 10, "post-adoption crash")]);

      const { runPromise, stopWorker } = startIsolatedIngressSession({
        abort,
        spoolDir: tempDir,
        drainIntervalMs: 10,
        handleUpdate: async (update) => {
          const participant = createTelegramSpooledReplayDeferredParticipant(
            `test-post-crash:${update.update_id}`,
          );
          if (!participant) {
            throw new Error("expected spooled replay participant");
          }
          participants.push(participant);
          participant.settle({ kind: "completed" });
          // Turn would continue under run lifecycle; process crash after this is fine.
        },
      });

      await vi.waitFor(() => expect(participants).toHaveLength(1));
      await vi.waitFor(async () =>
        expect(await listTelegramSpooledUpdateClaims({ spoolDir: tempDir })).toEqual([]),
      );
      expect(await pendingUpdateIds(tempDir, "all")).toEqual([]);

      abort.abort();
      stopWorker();
      await runPromise;

      const recovered = await recoverStaleTelegramSpooledUpdateClaims({
        spoolDir: tempDir,
        staleMs: 0,
      });
      expect(recovered).toBe(0);
      expect(await pendingUpdateIds(tempDir, "all")).toEqual([]);
      expect(await failedUpdateIds(tempDir)).toEqual([]);
    });
  });
});
