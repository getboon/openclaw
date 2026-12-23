// Command queue tests cover lane timeout release/renewal/abort-grace
// behavior, stuck-lane reset draining, gateway draining/closing fencing
// (including admitted-root enqueue reversibility), legacy queue-state
// migration, and cross-module-instance lane sharing. FIFO/priority
// ordering, async-context capture, paused-queue growth, and capacity/wait
// diagnostics live in command-queue.test.ts.
import { AsyncLocalStorage } from "node:async_hooks";
import { importFreshModule } from "openclaw/plugin-sdk/test-fixtures";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { resetCommandQueueStateForTest } from "./command-queue.test-support.js";
import {
  tryBeginGatewayRootWorkAdmission,
  tryBeginGatewaySuspendAdmission,
} from "./gateway-work-admission.js";
import { CommandLane } from "./lanes.js";

const diagnosticMocks = vi.hoisted(() => ({
  logLaneEnqueue: vi.fn(),
  logLaneDequeue: vi.fn(),
  diag: {
    debug: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock("../logging/diagnostic-runtime.js", () => ({
  logLaneEnqueue: diagnosticMocks.logLaneEnqueue,
  logLaneDequeue: diagnosticMocks.logLaneDequeue,
  diagnosticLogger: diagnosticMocks.diag,
}));

type CommandQueueModule = typeof import("./command-queue.js");

let clearCommandLane: CommandQueueModule["clearCommandLane"];
let CommandLaneClearedError: CommandQueueModule["CommandLaneClearedError"];
let enqueueCommandInLane: CommandQueueModule["enqueueCommandInLane"];
let GatewayDrainingError: CommandQueueModule["GatewayDrainingError"];
let getCommandLaneSnapshot: CommandQueueModule["getCommandLaneSnapshot"];
let getQueueSize: CommandQueueModule["getQueueSize"];
let isGatewayClosing: CommandQueueModule["isGatewayClosing"];
let markGatewayClosing: CommandQueueModule["markGatewayClosing"];
let markGatewayDraining: CommandQueueModule["markGatewayDraining"];
let resetAllLanes: CommandQueueModule["resetAllLanes"];
let setCommandLaneConcurrency: CommandQueueModule["setCommandLaneConcurrency"];
let waitForActiveTasks: CommandQueueModule["waitForActiveTasks"];

function enqueueBlockedMainTask<T = void>(
  onRelease?: () => Promise<T> | T,
): {
  task: Promise<T>;
  release: () => void;
} {
  const deferred = createDeferred();
  const task = enqueueCommandInLane(CommandLane.Main, async () => {
    await deferred.promise;
    return (await onRelease?.()) as T;
  });
  return { task, release: deferred.resolve };
}

function expectLaneSnapshotFields(
  lane: string,
  fields: Partial<ReturnType<CommandQueueModule["getCommandLaneSnapshot"]>>,
): void {
  const snapshot = getCommandLaneSnapshot(lane);
  for (const [key, value] of Object.entries(fields)) {
    expect(snapshot[key as keyof typeof snapshot]).toBe(value);
  }
}

describe("command queue", () => {
  beforeAll(async () => {
    ({
      clearCommandLane,
      CommandLaneClearedError,
      enqueueCommandInLane,
      GatewayDrainingError,
      getCommandLaneSnapshot,
      getQueueSize,
      isGatewayClosing,
      markGatewayClosing,
      markGatewayDraining,
      resetAllLanes,
      setCommandLaneConcurrency,
      waitForActiveTasks,
    } = await import("./command-queue.js"));
  });

  beforeEach(() => {
    vi.useRealTimers();
    resetCommandQueueStateForTest();
    // Queue state is global across module instances, so reset main lane
    // concurrency explicitly to avoid cross-file leakage.
    setCommandLaneConcurrency(CommandLane.Main, 1);
    diagnosticMocks.logLaneEnqueue.mockClear();
    diagnosticMocks.logLaneDequeue.mockClear();
    diagnosticMocks.diag.debug.mockClear();
    diagnosticMocks.diag.warn.mockClear();
    diagnosticMocks.diag.error.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("task timeout renews from progress timestamps", async () => {
    const lane = `timeout-progress-lane-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    setCommandLaneConcurrency(lane, 1);

    vi.useFakeTimers();
    try {
      let progressAtMs = Date.now();
      const blocker = createDeferred();
      const first = enqueueCommandInLane(
        lane,
        async () => {
          await blocker.promise;
          return "first";
        },
        {
          taskTimeoutMs: 25,
          taskTimeoutProgressAtMs: () => progressAtMs,
        },
      );
      let secondRan = false;
      const second = enqueueCommandInLane(lane, async () => {
        secondRan = true;
        return "second";
      });

      await vi.advanceTimersByTimeAsync(20);
      progressAtMs = Date.now();
      await vi.advanceTimersByTimeAsync(20);
      expect(secondRan).toBe(false);

      blocker.resolve();
      await expect(first).resolves.toBe("first");
      await expect(second).resolves.toBe("second");
      expect(secondRan).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("task timeout switches to a short abort grace period", async () => {
    const lane = `timeout-abort-lane-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    setCommandLaneConcurrency(lane, 1);

    vi.useFakeTimers();
    try {
      const abortController = new AbortController();
      const first = enqueueCommandInLane(lane, async () => new Promise<never>(() => {}), {
        taskTimeoutMs: 48 * 60 * 60 * 1000,
        taskTimeoutAbortSignal: abortController.signal,
        taskTimeoutAbortGraceMs: 25,
      });
      const firstRejected = expect(first).rejects.toMatchObject({
        name: "CommandLaneTaskTimeoutError",
        message: expect.stringContaining(
          "abort grace 25ms elapsed (task budget 172800000ms, elapsed 25ms)",
        ),
      });
      let secondRan = false;
      const second = enqueueCommandInLane(lane, async () => {
        secondRan = true;
        return "second";
      });

      abortController.abort();
      await vi.advanceTimersByTimeAsync(24);
      expect(secondRan).toBe(false);
      await vi.advanceTimersByTimeAsync(1);

      await firstRejected;
      await expect(second).resolves.toBe("second");
      expect(secondRan).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("task timeout release signal skips the abort grace period", async () => {
    const lane = `timeout-release-lane-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    setCommandLaneConcurrency(lane, 1);

    vi.useFakeTimers();
    try {
      const releaseController = new AbortController();
      const first = enqueueCommandInLane(lane, async () => new Promise<never>(() => {}), {
        taskTimeoutMs: 48 * 60 * 60 * 1000,
        taskTimeoutProgressAtMs: () => Date.now(),
        taskTimeoutAbortGraceMs: 25,
        taskTimeoutReleaseSignal: releaseController.signal,
      });
      const firstRejected = expect(first).rejects.toMatchObject({
        name: "CommandLaneTaskTimeoutError",
        message: expect.stringContaining(
          "lane release requested after 0ms (task budget 172800000ms)",
        ),
      });
      let secondRan = false;
      const second = enqueueCommandInLane(lane, async () => {
        secondRan = true;
        return "second";
      });

      releaseController.abort();
      await vi.advanceTimersByTimeAsync(0);

      await firstRejected;
      await expect(second).resolves.toBe("second");
      expect(secondRan).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("task timeout falls back when progress timestamp callback throws", async () => {
    const lane = `timeout-progress-throw-lane-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    setCommandLaneConcurrency(lane, 1);

    vi.useFakeTimers();
    try {
      const first = enqueueCommandInLane(lane, async () => new Promise<never>(() => {}), {
        taskTimeoutMs: 25,
        taskTimeoutProgressAtMs: () => {
          throw new Error("progress failed");
        },
      });
      const firstRejected = expect(first).rejects.toMatchObject({
        name: "CommandLaneTaskTimeoutError",
        message: expect.stringContaining("no progress for 25ms (task budget 25ms"),
      });

      await vi.advanceTimersByTimeAsync(25);
      await firstRejected;

      expect(
        diagnosticMocks.diag.warn.mock.calls.some(([message]) =>
          String(message).includes("lane task timeout progress callback failed"),
        ),
      ).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps work queued while a lane has zero concurrency and drains after resume", async () => {
    const lane = `suspended-lane-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    setCommandLaneConcurrency(lane, 0);

    let ran = false;
    const task = enqueueCommandInLane(lane, async () => {
      ran = true;
      return "resumed";
    });

    await Promise.resolve();
    expect(ran).toBe(false);
    expectLaneSnapshotFields(lane, {
      activeCount: 0,
      queuedCount: 1,
      maxConcurrent: 0,
    });

    setCommandLaneConcurrency(lane, 1);

    await expect(task).resolves.toBe("resumed");
    expect(ran).toBe(true);
    expectLaneSnapshotFields(lane, {
      activeCount: 0,
      queuedCount: 0,
      maxConcurrent: 1,
    });
  });

  it("getCommandLaneSnapshot reports active and queued work for one lane", async () => {
    const lane = `snapshot-lane-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    setCommandLaneConcurrency(lane, 1);

    const blocker = createDeferred();
    const first = enqueueCommandInLane(lane, async () => {
      await blocker.promise;
      return "first";
    });
    const second = enqueueCommandInLane(lane, async () => "second");

    expectLaneSnapshotFields(lane, {
      lane,
      activeCount: 1,
      queuedCount: 1,
      maxConcurrent: 1,
      draining: false,
      generation: 0,
    });

    blocker.resolve();
    await expect(first).resolves.toBe("first");
    await expect(second).resolves.toBe("second");
  });

  it("clearCommandLane rejects pending promises at every priority", async () => {
    // First task blocks the lane.
    const { task: first, release } = enqueueBlockedMainTask(async () => "first");

    const background = enqueueCommandInLane(CommandLane.Main, async () => "background", {
      priority: "background",
    });
    const normal = enqueueCommandInLane(CommandLane.Main, async () => "normal");
    const foreground = enqueueCommandInLane(CommandLane.Main, async () => "foreground", {
      priority: "foreground",
    });
    const rejectionChecks = [background, normal, foreground].map((task) =>
      expect(task).rejects.toBeInstanceOf(CommandLaneClearedError),
    );

    const removed = clearCommandLane();
    expect(removed).toBe(3); // only the queued (not active) entries

    await Promise.all(rejectionChecks);

    // Let the active task finish normally.
    release();
    await expect(first).resolves.toBe("first");
  });

  it("keeps draining functional after synchronous onWait failure", async () => {
    const lane = `drain-sync-throw-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    setCommandLaneConcurrency(lane, 1);

    const deferred = createDeferred();
    const first = enqueueCommandInLane(lane, async () => {
      await deferred.promise;
      return "first";
    });
    const second = enqueueCommandInLane(lane, async () => "second", {
      warnAfterMs: 0,
      onWait: () => {
        throw new Error("onWait exploded");
      },
    });
    await Promise.resolve();
    expect(getQueueSize(lane)).toBeGreaterThanOrEqual(2);

    deferred.resolve();
    await expect(first).resolves.toBe("first");
    await expect(second).resolves.toBe("second");
  });

  it("rejects new enqueues with GatewayDrainingError after markGatewayDraining", async () => {
    markGatewayDraining();
    await expect(
      enqueueCommandInLane(CommandLane.Main, async () => "blocked"),
    ).rejects.toBeInstanceOf(GatewayDrainingError);
  });

  it("does not affect already-active tasks after markGatewayDraining", async () => {
    const { task, release } = enqueueBlockedMainTask(async () => "ok");
    markGatewayDraining();
    release();
    await expect(task).resolves.toBe("ok");
  });

  it("reversibly fences new enqueues without disturbing an active task", async () => {
    const { task, release } = enqueueBlockedMainTask(async () => "active-finished");
    const suspension = tryBeginGatewaySuspendAdmission(() => {});
    expect(suspension?.commit()).toBe(true);
    await expect(
      enqueueCommandInLane(CommandLane.Main, async () => "blocked"),
    ).rejects.toBeInstanceOf(GatewayDrainingError);

    release();
    await expect(task).resolves.toBe("active-finished");
    expect(suspension?.release()).toBe(true);
    await expect(enqueueCommandInLane(CommandLane.Main, async () => "resumed")).resolves.toBe(
      "resumed",
    );
  });

  it("lets an admitted root enqueue while suspension preparation refuses new work", async () => {
    const continueRoot = createDeferred();
    const root = tryBeginGatewayRootWorkAdmission();
    expect(root).not.toBeNull();
    const result = root?.run(async () => {
      await continueRoot.promise;
      return await enqueueCommandInLane(CommandLane.Main, async () => "continued");
    });
    const suspension = tryBeginGatewaySuspendAdmission(() => {});

    try {
      continueRoot.resolve();
      await expect(result).resolves.toBe("continued");
      await expect(
        enqueueCommandInLane(CommandLane.Main, async () => "blocked"),
      ).rejects.toBeInstanceOf(GatewayDrainingError);
    } finally {
      suspension?.rollback();
      root?.release();
    }
  });

  it("rejects subordinate enqueues from an admitted root after restart drain", async () => {
    const continueRoot = createDeferred();
    const root = tryBeginGatewayRootWorkAdmission();
    expect(root).not.toBeNull();
    const result = root?.run(async () => {
      await continueRoot.promise;
      return await enqueueCommandInLane(CommandLane.Main, async () => "blocked");
    });

    try {
      markGatewayDraining();
      continueRoot.resolve();
      await expect(result).rejects.toBeInstanceOf(GatewayDrainingError);
    } finally {
      root?.release();
    }
  });

  it("resetAllLanes clears gateway draining flag and re-allows enqueue", async () => {
    markGatewayDraining();
    resetAllLanes();
    await expect(enqueueCommandInLane(CommandLane.Main, async () => "ok")).resolves.toBe("ok");
  });

  it("tracks gateway closing separately from draining and clears it on lane reset", async () => {
    expect(isGatewayClosing()).toBe(false);
    markGatewayClosing();
    expect(isGatewayClosing()).toBe(true);
    await expect(enqueueCommandInLane(CommandLane.Main, async () => "ok")).resolves.toBe("ok");
    resetAllLanes();
    expect(isGatewayClosing()).toBe(false);
    markGatewayClosing();
    resetCommandQueueStateForTest();
    expect(isGatewayClosing()).toBe(false);
  });

  it("reports not closing for a legacy queue state without the closing flag", () => {
    const key = Symbol.for("openclaw.commandQueueState");
    const globalStore = globalThis as Record<PropertyKey, unknown>;
    const original = globalStore[key];

    try {
      globalStore[key] = {
        gatewayDraining: false,
        lanes: new Map(),
        activeTaskWaiters: new Set(),
        nextTaskId: 1,
        nextQueueSequence: 1,
      };

      expect(isGatewayClosing()).toBe(false);
    } finally {
      if (original !== undefined) {
        globalStore[key] = original;
      } else {
        delete globalStore[key];
      }
      resetCommandQueueStateForTest();
    }
  });

  it("migrates legacy queue state missing activeTaskWaiters without crashing", async () => {
    // Simulate a SIGUSR1 in-process restart where the globalThis singleton was
    // created by an older code version (e.g. v2026.4.2) that did not include
    // the `activeTaskWaiters` field.  The schema migration in getQueueState()
    // must patch the missing field so resetAllLanes() and
    // notifyActiveTaskWaiters() do not throw.
    const key = Symbol.for("openclaw.commandQueueState");
    const globalStore = globalThis as Record<PropertyKey, unknown>;
    const original = globalStore[key];

    try {
      // Plant a legacy-shaped state object (no activeTaskWaiters).
      globalStore[key] = {
        gatewayDraining: false,
        lanes: new Map(),
        nextTaskId: 1,
      };

      // resetAllLanes calls notifyActiveTaskWaiters → Array.from(state.activeTaskWaiters).
      // Without the migration this would throw:
      //   TypeError: undefined is not iterable
      resetAllLanes();

      // waitForActiveTasks also accesses activeTaskWaiters.
      await expect(waitForActiveTasks(0)).resolves.toEqual({ drained: true });
    } finally {
      // Restore original state so subsequent tests are not affected.
      if (original !== undefined) {
        globalStore[key] = original;
      } else {
        delete globalStore[key];
      }
      resetCommandQueueStateForTest();
    }
  });

  it("re-admits preserved queued work after reset retires its captured root", async () => {
    const outerLane = `restart-outer-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const innerLane = `restart-inner-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    setCommandLaneConcurrency(outerLane, 0);
    const root = tryBeginGatewayRootWorkAdmission();
    expect(root).not.toBeNull();
    let task: Promise<string> | undefined;
    await root?.run(async () => {
      task = enqueueCommandInLane(outerLane, async () =>
        enqueueCommandInLane(innerLane, async () => "continued"),
      );
    });

    markGatewayDraining();
    resetAllLanes();
    setCommandLaneConcurrency(outerLane, 1);

    await expect(task).resolves.toBe("continued");
    root?.release();
  });

  it("does not re-admit queued work after its root is released normally", async () => {
    const outerLane = `released-outer-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const innerLane = `released-inner-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    setCommandLaneConcurrency(outerLane, 0);
    const root = tryBeginGatewayRootWorkAdmission();
    expect(root).not.toBeNull();
    let task: Promise<string> | undefined;
    await root?.run(async () => {
      task = enqueueCommandInLane(outerLane, async () =>
        enqueueCommandInLane(innerLane, async () => "unexpected"),
      );
    });

    root?.release();
    setCommandLaneConcurrency(outerLane, 1);

    await expect(task).rejects.toBeInstanceOf(GatewayDrainingError);
  });

  it("migrates legacy queued entries missing priority and wait diagnostics", async () => {
    const key = Symbol.for("openclaw.commandQueueState");
    const globalStore = globalThis as Record<PropertyKey, unknown>;
    const original = globalStore[key];
    let queuedAhead: number | null = null;
    const legacyTask = new Promise<string>((resolve, reject) => {
      globalStore[key] = {
        gatewayDraining: false,
        lanes: new Map([
          [
            CommandLane.Main,
            {
              lane: CommandLane.Main,
              queue: [
                {
                  task: async () => "done",
                  resolve,
                  reject,
                  enqueuedAt: Date.now() - 10,
                  warnAfterMs: 0,
                  onWait: (_ms: number, ahead: number) => {
                    queuedAhead = ahead;
                  },
                },
              ],
              activeTaskIds: new Set(),
              maxConcurrent: 1,
              draining: false,
              generation: 0,
            },
          ],
        ]),
        activeTaskWaiters: new Set(),
        nextTaskId: 1,
        nextQueueSequence: 1,
      };
    });

    try {
      resetAllLanes();

      await expect(legacyTask).resolves.toBe("done");
      expect(queuedAhead).toBe(0);
      const waitWarning = diagnosticMocks.diag.warn.mock.calls.find(
        ([message]) =>
          typeof message === "string" && message.includes("lane wait exceeded: lane=main"),
      );
      expect(waitWarning?.[0]).toContain("queueAhead=0 activeAhead=0");
    } finally {
      if (original !== undefined) {
        globalStore[key] = original;
      } else {
        delete globalStore[key];
      }
      resetCommandQueueStateForTest();
    }
  });

  it("shares lane state across distinct module instances", async () => {
    const commandQueueA = await importFreshModule<typeof import("./command-queue.js")>(
      import.meta.url,
      "./command-queue.js?scope=shared-a",
    );
    const commandQueueB = await importFreshModule<typeof import("./command-queue.js")>(
      import.meta.url,
      "./command-queue.js?scope=shared-b",
    );
    const lane = `shared-state-${Date.now()}-${Math.random().toString(16).slice(2)}`;

    const blocker = createDeferred();

    commandQueueA.resetAllLanes();

    try {
      const task = commandQueueA.enqueueCommandInLane(lane, async () => {
        await blocker.promise;
        return "done";
      });

      expect(commandQueueB.getQueueSize(lane)).toBe(1);
      expect(commandQueueB.getTotalQueueSize()).toBe(1);

      blocker.resolve();
      await expect(task).resolves.toBe("done");
      expect(commandQueueB.getQueueSize(lane)).toBe(0);
    } finally {
      blocker.resolve();
      commandQueueA.resetAllLanes();
    }
  });

  it("runs a queued task in the async context captured at enqueue", async () => {
    const lane = `context-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const store = new AsyncLocalStorage<string>();
    const blocker = createDeferred();
    const first = store.run("first", () =>
      enqueueCommandInLane(lane, async () => {
        await blocker.promise;
        return store.getStore();
      }),
    );
    // Enqueued while the lane is busy, so it is dequeued from the first task's continuation.
    const second = store.run("second", () =>
      enqueueCommandInLane(lane, async () => store.getStore()),
    );
    blocker.resolve();
    await expect(first).resolves.toBe("first");
    await expect(second).resolves.toBe("second");
  });
});
