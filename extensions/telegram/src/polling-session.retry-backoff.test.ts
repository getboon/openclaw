// Coverage for backoff-helper usage, restart backoff resets, and generic retryable-failure dead-letter aging.
import os from "node:os";
import path from "node:path";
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
let resetTelegramReplyFenceForTests: typeof import("./telegram-reply-fence.js").resetTelegramReplyFenceForTests;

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

function mockObjectArg(
  source: MockCallSource,
  label: string,
  callIndex = 0,
  argIndex = 0,
): Record<string, unknown> {
  const call = source.mock.calls[callIndex];
  if (!call) {
    throw new Error(`Expected ${label} call ${callIndex} to exist`);
  }
  const value = call[argIndex];
  if (!value || typeof value !== "object") {
    throw new Error(`Expected ${label} call ${callIndex} argument ${argIndex} to be an object`);
  }
  return value as Record<string, unknown>;
}

describe("TelegramPollingSession", () => {
  beforeAll(async () => {
    ({ TelegramPollingSession, testing: pollingSessionTesting } =
      await import("./polling-session.js"));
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

  it("uses backoff helpers for recoverable polling retries", async () => {
    const abort = new AbortController();
    const recoverableError = new Error("recoverable polling error");
    const botStop = vi.fn(async () => undefined);
    const runnerStop = vi.fn(async () => undefined);
    const bot = {
      api: {
        deleteWebhook: vi.fn(async () => true),
        getUpdates: vi.fn(async () => []),
        config: { use: vi.fn() },
      },
      stop: botStop,
    };
    createTelegramBotMock.mockReturnValue(bot);

    let firstCycle = true;
    runMock.mockImplementation(() => {
      if (firstCycle) {
        firstCycle = false;
        return {
          task: async () => {
            throw recoverableError;
          },
          stop: runnerStop,
          isRunning: () => false,
        };
      }
      return {
        task: async () => {
          abort.abort();
        },
        stop: runnerStop,
        isRunning: () => false,
      };
    });

    const session = new TelegramPollingSession({
      token: "tok",
      config: {},
      accountId: "default",
      runtime: undefined,
      proxyFetch: undefined,
      abortSignal: abort.signal,
      runnerOptions: {},
      getAcceptedUpdateId: () => null,
      getCommittedUpdateId: () => null,
      persistUpdateId: async () => undefined,
      log: () => undefined,
      telegramTransport: undefined,
    });

    await session.runUntilAbort();

    expect(runMock).toHaveBeenCalledTimes(2);
    expect(
      mockObjectArg(createTelegramBotMock, "createTelegramBot").minimumClientTimeoutSeconds,
    ).toBe(45);
    expect(computeBackoffMock).toHaveBeenCalledTimes(1);
    expect(computeBackoffMock).toHaveBeenCalledWith(
      {
        initialMs: 30_000,
        maxMs: 600_000,
        factor: 2,
        jitter: 0.2,
      },
      1,
    );
    expect(sleepWithAbortMock).toHaveBeenCalledTimes(1);
  });

  it("resets restart backoff after a healthy polling cycle", () => {
    const state = pollingSessionTesting.createTelegramRestartBackoffState();
    pollingSessionTesting.resolveTelegramRestartDelayMs(state, { stopTimedOut: true });
    pollingSessionTesting.resolveTelegramRestartDelayMs(state, { stopTimedOut: true });
    pollingSessionTesting.resetTelegramRestartBackoffState(state);
    pollingSessionTesting.resolveTelegramRestartDelayMs(state);

    expect(computeBackoffMock.mock.calls.map((call) => call[1])).toEqual([1, 2, 1, 1]);
    expect(
      computeBackoffMock.mock.calls.map((call) => (call[0] as { initialMs: number }).initialMs),
    ).toEqual([30_000, 30_000, 120_000, 30_000]);
  });

  it("backs off every retryable spooled handler failure with an error marker", () => {
    expect(
      pollingSessionTesting.resolveSpooledUpdateRetryDelayMs(
        {
          updateId: 42,
          path: "/tmp/42.json",
          update: { update_id: 42 },
          receivedAt: 0,
          attempts: 1,
          lastAttemptAt: 1_000,
          lastError: "plain TypeError from handler",
        },
        1_999,
      ),
    ).toBe(1);
    expect(
      pollingSessionTesting.resolveSpooledUpdateRetryDelayMs(
        {
          updateId: 43,
          path: "/tmp/43.json",
          update: { update_id: 43 },
          receivedAt: 0,
          attempts: 1,
          lastAttemptAt: 1_000,
        },
        1_999,
      ),
    ).toBe(0);
    expect(
      pollingSessionTesting.resolveSpooledUpdateRetryDelayMs(
        {
          updateId: 44,
          path: "/tmp/44.json",
          update: { update_id: 44 },
          receivedAt: 0,
          attempts: pollingSessionTesting.spooledRetryMaxAttempts,
          lastAttemptAt: 1_000,
          lastError: "state store outage",
        },
        1_999,
      ),
    ).toBeGreaterThan(0);
  });

  it("keeps generic retryable failures pending until they are old enough to dead-letter", () => {
    const update = {
      updateId: 42,
      path: "/tmp/42.json",
      update: { update_id: 42 },
      receivedAt: 1_000,
      attempts: pollingSessionTesting.spooledRetryMaxAttempts - 1,
      lastAttemptAt: 2_000,
      lastError: "state store outage",
    };

    expect(
      pollingSessionTesting.shouldDeadLetterRetryableSpooledUpdate(
        update,
        pollingSessionTesting.spooledRetryMaxAttempts,
        1_000 + pollingSessionTesting.spooledRetryDeadLetterMinAgeMs - 1,
      ),
    ).toBe(false);
    expect(
      pollingSessionTesting.shouldDeadLetterRetryableSpooledUpdate(
        update,
        pollingSessionTesting.spooledRetryMaxAttempts,
        1_000 + pollingSessionTesting.spooledRetryDeadLetterMinAgeMs,
      ),
    ).toBe(true);
  });
});
