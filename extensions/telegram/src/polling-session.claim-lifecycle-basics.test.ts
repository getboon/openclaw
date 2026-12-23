// Coverage for spooled claim lease refresh while a handler runs or the drain loop stalls, and buffered/deferred claim hand-off ownership.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ChannelAccountSnapshot } from "openclaw/plugin-sdk/channel-contract";
import {
  closeOpenClawStateDatabaseForTest,
  createChannelIngressQueueForTests as createChannelIngressQueue,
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
let writeTelegramSpooledUpdate: typeof import("./telegram-ingress-spool.js").writeTelegramSpooledUpdate;
let createTelegramSpooledReplayDeferredParticipant: typeof import("./bot-processing-outcome.js").createTelegramSpooledReplayDeferredParticipant;
let beginTelegramReplyFence: typeof import("./telegram-reply-fence.js").beginTelegramReplyFence;
let buildTelegramReplyFenceLaneKey: typeof import("./telegram-reply-fence.js").buildTelegramReplyFenceLaneKey;
let endTelegramReplyFence: typeof import("./telegram-reply-fence.js").endTelegramReplyFence;
let resetTelegramReplyFenceForTests: typeof import("./telegram-reply-fence.js").resetTelegramReplyFenceForTests;
type TelegramMessageProcessingResult =
  import("./bot-processing-outcome.js").TelegramMessageProcessingResult;
type TelegramSpooledReplayDeferredParticipant =
  import("./bot-processing-outcome.js").TelegramSpooledReplayDeferredParticipant;

type MockCallSource = { mock: { calls: Array<Array<unknown>> } };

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
    ({ listTelegramSpooledUpdateClaims, listTelegramSpooledUpdates, writeTelegramSpooledUpdate } =
      await import("./telegram-ingress-spool.js"));
    ({ createTelegramSpooledReplayDeferredParticipant } =
      await import("./bot-processing-outcome.js"));
    ({
      beginTelegramReplyFence,
      buildTelegramReplyFenceLaneKey,
      endTelegramReplyFence,
      resetTelegramReplyFenceForTests,
    } = await import("./telegram-reply-fence.js"));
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

  it("keeps failed lanes blocked for the rest of the drain pass", async () => {
    await withTempSpool(async (tempDir) => {
      const abort = new AbortController();
      const log = vi.fn();
      const events: string[] = [];
      await writeSpooledTestUpdates(tempDir, [
        topicUpdate(42, 10, "first topic 10 turn"),
        topicUpdate(43, 11, "topic 11 turn"),
        topicUpdate(44, 10, "second topic 10 turn"),
      ]);

      const { runPromise, stopWorker } = startIsolatedIngressSession({
        abort,
        spoolDir: tempDir,
        log,
        drainIntervalMs: 500,
        handleUpdate: async (update) => {
          if (update.update_id === 42) {
            events.push("topic10:first");
            throw new Error("handler boom");
          }
          if (update.update_id === 43) {
            events.push("topic11");
            return;
          }
          if (update.update_id === 44) {
            events.push("topic10:second");
          }
        },
      });

      await vi.waitFor(() => expect(events).toEqual(["topic10:first", "topic11"]));
      expect(await pendingUpdateIds(tempDir, "all")).toEqual([42, 44]);
      expectLogIncludes(log, "spooled update 42 failed; keeping for retry");
      abort.abort();
      stopWorker();
      await runPromise;
    });
  });

  it("does not re-dispatch refetched updates after spooled completion", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await withTempSpool(async (tempDir) => {
        const abort = new AbortController();
        const events: number[] = [];
        await writeSpooledTestUpdates(tempDir, [topicUpdate(42, 10, "first delivery")]);

        const { runPromise, stopWorker } = startIsolatedIngressSession({
          abort,
          spoolDir: tempDir,
          drainIntervalMs: 10,
          handleUpdate: async (update) => {
            events.push(Number(update.update_id));
          },
        });

        await vi.waitFor(() => expect(events).toEqual([42]));
        expect(await pendingUpdateIds(tempDir, "all")).toEqual([]);

        await writeSpooledTestUpdates(tempDir, [topicUpdate(42, 10, "telegram refetch")]);
        await vi.advanceTimersByTimeAsync(50);

        expect(events).toEqual([42]);
        expect(await pendingUpdateIds(tempDir, "all")).toEqual([]);

        abort.abort();
        stopWorker();
        await runPromise;
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("refreshes active spooled claims while the handler is still running", async () => {
    const refreshHarness = installSpooledClaimRefreshHarness();
    await withTempSpool(async (tempDir) => {
      const abort = new AbortController();
      const events: string[] = [];
      let releaseHandler: (() => void) | undefined;
      const handlerDone = new Promise<void>((resolve) => {
        releaseHandler = resolve;
      });
      await writeSpooledTestUpdates(tempDir, [topicUpdate(42, 10, "long topic 10 turn")]);

      const { runPromise, stopWorker } = startIsolatedIngressSession({
        abort,
        spoolDir: tempDir,
        handleUpdate: async (update) => {
          events.push(`topic10:${update.update_id}`);
          await handlerDone;
        },
      });

      try {
        await vi.waitFor(() => expect(events).toEqual(["topic10:42"]));
        const before = await claimedAtForUpdate(tempDir, 42);

        await new Promise((resolve) => {
          setTimeout(resolve, 2);
        });
        refreshHarness.triggerRefresh();
        await vi.waitFor(async () =>
          expect(await claimedAtForUpdate(tempDir, 42)).toBeGreaterThan(before),
        );

        releaseHandler?.();
        await vi.waitFor(async () =>
          expect(await listTelegramSpooledUpdateClaims({ spoolDir: tempDir })).toEqual([]),
        );
      } finally {
        releaseHandler?.();
        abort.abort();
        stopWorker();
        refreshHarness.restore();
        await runPromise;
      }
    });
  });

  it("stops refreshing a claim when the drain loop is stalled", async () => {
    vi.useFakeTimers({ now: 1_000 });
    const refreshHarness = installSpooledClaimRefreshHarness();
    await withTempSpool(async (tempDir) => {
      let blockedSecondClaim = false;
      let releaseSecondClaim: (() => void) | undefined;
      const secondClaimStarted = new Promise<void>((resolve) => {
        const gate = new Promise<void>((release) => {
          releaseSecondClaim = release;
        });
        setTelegramRuntime({
          state: {
            resolveStateDir: () => tempDir,
            openChannelIngressQueue: (
              options?: Omit<Parameters<typeof createChannelIngressQueue>[0], "channelId">,
            ) => {
              const queue = createChannelIngressQueue({ ...options, channelId: "telegram" });
              return {
                ...queue,
                claimNext: async (...args: Parameters<typeof queue.claimNext>) => {
                  const claimOptions = args[0];
                  const blockedLaneKeys = claimOptions?.blockedLaneKeys
                    ? Array.from(claimOptions.blockedLaneKeys)
                    : [];
                  const candidateIds = claimOptions?.candidateIds
                    ? Array.from(claimOptions.candidateIds)
                    : [];
                  if (
                    candidateIds.includes("0000000000000043") &&
                    blockedLaneKeys.length > 0 &&
                    !blockedSecondClaim
                  ) {
                    blockedSecondClaim = true;
                    resolve();
                    await gate;
                  }
                  return queue.claimNext(...args);
                },
              };
            },
          },
        } as TelegramRuntime);
      });
      const abort = new AbortController();
      let releaseHandler: (() => void) | undefined;
      const handlerDone = new Promise<void>((resolve) => {
        releaseHandler = resolve;
      });
      await writeSpooledTestUpdates(tempDir, [
        topicUpdate(42, 10, "first topic 10 turn"),
        topicUpdate(43, 11, "blocked topic 11 turn"),
      ]);

      const { runPromise, stopWorker } = startIsolatedIngressSession({
        abort,
        spoolDir: tempDir,
        handleUpdate: async () => {
          await handlerDone;
        },
      });

      try {
        await secondClaimStarted;
        const before = await claimedAtForUpdate(tempDir, 42);
        vi.setSystemTime(1_000 + pollingSessionTesting.spooledClaimRefreshIntervalMs * 2 + 1);
        refreshHarness.triggerRefresh();
        await Promise.resolve();
        expect(await claimedAtForUpdate(tempDir, 42)).toBe(before);
      } finally {
        releaseSecondClaim?.();
        releaseHandler?.();
        abort.abort();
        stopWorker();
        refreshHarness.restore();
        vi.useRealTimers();
        await runPromise;
      }
    });
  });

  it("holds buffered spooled claims until deferred processing settles without blocking same-lane buffering", async () => {
    await withTempSpool(async (tempDir) => {
      const abort = new AbortController();
      const participants: TelegramSpooledReplayDeferredParticipant[] = [];
      const events: string[] = [];
      await writeSpooledTestUpdates(tempDir, [
        topicUpdate(42, 10, "first buffered topic 10 turn"),
        topicUpdate(43, 10, "second buffered topic 10 turn"),
      ]);

      const { runPromise, stopWorker } = startIsolatedIngressSession({
        abort,
        spoolDir: tempDir,
        drainIntervalMs: 10,
        handleUpdate: async (update) => {
          events.push(`topic10:${update.update_id}`);
          const participant = createTelegramSpooledReplayDeferredParticipant(
            `test-buffer:${update.update_id}`,
          );
          if (!participant) {
            throw new Error("expected spooled replay participant");
          }
          participants.push(participant);
        },
      });

      await vi.waitFor(() => expect(events).toEqual(["topic10:42", "topic10:43"]));
      await vi.waitFor(async () =>
        expect(
          (await listTelegramSpooledUpdateClaims({ spoolDir: tempDir })).map(
            (claim) => claim.updateId,
          ),
        ).toEqual([42, 43]),
      );
      expect(await pendingUpdateIds(tempDir, "all")).toEqual([]);

      const completed: TelegramMessageProcessingResult = { kind: "completed" };
      for (const participant of participants) {
        participant.settle(completed);
      }
      await vi.waitFor(async () =>
        expect(await listTelegramSpooledUpdateClaims({ spoolDir: tempDir })).toEqual([]),
      );
      expect(await pendingUpdateIds(tempDir, "all")).toEqual([]);
      abort.abort();
      stopWorker();
      await runPromise;
    });
  });

  it("refreshes deferred spooled claims after the active handler hands off", async () => {
    const refreshHarness = installSpooledClaimRefreshHarness();
    await withTempSpool(async (tempDir) => {
      const abort = new AbortController();
      const participants: TelegramSpooledReplayDeferredParticipant[] = [];
      await writeSpooledTestUpdates(tempDir, [topicUpdate(42, 10, "buffered topic 10 turn")]);

      const { runPromise, stopWorker } = startIsolatedIngressSession({
        abort,
        spoolDir: tempDir,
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

      try {
        await vi.waitFor(() => expect(participants).toHaveLength(1));
        const before = await claimedAtForUpdate(tempDir, 42);

        refreshHarness.triggerRefresh();
        await vi.waitFor(async () =>
          expect(await claimedAtForUpdate(tempDir, 42)).toBeGreaterThan(before),
        );

        participants[0]?.settle({ kind: "completed" });
        await vi.waitFor(async () =>
          expect(await listTelegramSpooledUpdateClaims({ spoolDir: tempDir })).toEqual([]),
        );
      } finally {
        participants[0]?.settle({ kind: "completed" });
        abort.abort();
        stopWorker();
        refreshHarness.restore();
        await runPromise;
      }
    });
  });

  it("keeps a deferred claim owned while adopted completion retries", async () => {
    const refreshHarness = installSpooledClaimRefreshHarness();
    await withTempSpool(async (tempDir) => {
      let completeAttempts = 0;
      let refreshAttempts = 0;
      let failRefreshAfterAdoption = false;
      let releaseCompletion: (() => void) | undefined;
      let markCompletionRetryStarted: (() => void) | undefined;
      const completionGate = new Promise<void>((resolve) => {
        releaseCompletion = resolve;
      });
      const completionRetryStarted = new Promise<void>((resolve) => {
        markCompletionRetryStarted = resolve;
      });
      setTelegramRuntime({
        state: {
          resolveStateDir: () => tempDir,
          openChannelIngressQueue: (
            options?: Omit<Parameters<typeof createChannelIngressQueue>[0], "channelId">,
          ) => {
            const queue = createChannelIngressQueue({ ...options, channelId: "telegram" });
            return {
              ...queue,
              refreshClaim: async (...args: Parameters<NonNullable<typeof queue.refreshClaim>>) => {
                refreshAttempts += 1;
                if (failRefreshAfterAdoption) {
                  return false;
                }
                return (await queue.refreshClaim?.(...args)) ?? false;
              },
              complete: async (...args: Parameters<typeof queue.complete>) => {
                completeAttempts += 1;
                if (completeAttempts === 1) {
                  throw new Error("transient completion write failure");
                }
                if (completeAttempts === 2) {
                  markCompletionRetryStarted?.();
                  await completionGate;
                }
                return await queue.complete(...args);
              },
            };
          },
        },
      } as TelegramRuntime);
      const abort = new AbortController();
      const log = vi.fn();
      const events: number[] = [];
      const participants: TelegramSpooledReplayDeferredParticipant[] = [];
      const replyFenceKey = "test-completion-retry:topic-10";
      const replyFenceAbortController = new AbortController();
      beginTelegramReplyFence({
        key: replyFenceKey,
        laneKey: buildTelegramReplyFenceLaneKey({
          accountId: "default",
          sequentialKey: "telegram:-100:topic:10",
        }),
        supersede: false,
        abortController: replyFenceAbortController,
      });
      await writeSpooledTestUpdates(tempDir, [topicUpdate(42, 10, "buffered topic 10 turn")]);

      const { runPromise, stopWorker } = startIsolatedIngressSession({
        abort,
        spoolDir: tempDir,
        log,
        handleUpdate: async (update) => {
          events.push(Number(update.update_id));
          const participant = createTelegramSpooledReplayDeferredParticipant(
            `test-completion-retry:${update.update_id}`,
          );
          if (!participant) {
            throw new Error("expected spooled replay participant");
          }
          participants.push(participant);
        },
      });

      try {
        await vi.waitFor(() => expect(participants).toHaveLength(1));
        participants[0]?.settle({ kind: "completed" });
        await completionRetryStarted;

        expect(events).toEqual([42]);
        expect(
          (await listTelegramSpooledUpdateClaims({ spoolDir: tempDir })).map(
            (claim) => claim.updateId,
          ),
        ).toEqual([42]);
        expect(await pendingUpdateIds(tempDir, "all")).toEqual([]);
        expectLogIncludes(log, "buffered completion retry 1 scheduled");

        failRefreshAfterAdoption = true;
        refreshHarness.triggerRefresh();
        await vi.waitFor(() => expect(refreshAttempts).toBe(1));
        expect(replyFenceAbortController.signal.aborted).toBe(false);

        releaseCompletion?.();
        await vi.waitFor(async () =>
          expect(await listTelegramSpooledUpdateClaims({ spoolDir: tempDir })).toEqual([]),
        );
        await writeSpooledTestUpdates(tempDir, [topicUpdate(42, 10, "telegram refetch")]);
        await new Promise((resolve) => {
          setTimeout(resolve, 20);
        });
        expect(events).toEqual([42]);
        expect(await pendingUpdateIds(tempDir, "all")).toEqual([]);
      } finally {
        releaseCompletion?.();
        abort.abort();
        stopWorker();
        endTelegramReplyFence(replyFenceKey, replyFenceAbortController);
        refreshHarness.restore();
        await runPromise;
      }
    });
  });
});
