/**
 * Gateway runtime service lifecycle tests: legacy-migration-once-with-clean-
 * ticks behavior, outbound delivery retry (conversation route reauth,
 * current-config retries, non-overlapping drains, lifecycle-bound timers,
 * admission-suspend skipping), post-ready maintenance scheduling/
 * cancellation, scheduled idle-task admission/retry/cancel, and
 * minimal/vitest-runtime scheduled-service gating. Channel-health/scheduled-
 * service startup gating, cron-disabled warnings, and startup-recovery/
 * shutdown ordering live in server-runtime-services.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getActiveGatewayRootWorkCount,
  resetGatewayWorkAdmission,
  tryBeginGatewaySuspendAdmission,
  tryBeginGatewayRootWorkAdmission,
} from "../process/gateway-work-admission.js";

function waitForFast<T>(
  callback: () => T | Promise<T>,
  options: { timeout?: number; interval?: number } = {},
) {
  return vi.waitFor(callback, { interval: 1, ...options });
}

type StartSessionDeliveryRuntime =
  typeof import("../infra/session-delivery-queue-runtime.js").startSessionDeliveryRuntime;
type StartHeartbeatRunner = typeof import("../infra/heartbeat-runner.js").startHeartbeatRunner;
type DrainPendingDeliveries =
  typeof import("../infra/outbound/delivery-queue-recovery.js").drainPendingDeliveriesCore;
type RecoverPendingDeliveries =
  typeof import("../infra/outbound/delivery-queue-recovery.js").recoverPendingDeliveries;
type MigrateLegacyPendingOutboundDeliveries =
  typeof import("../infra/outbound/delivery-queue-migration.js").migrateLegacyPendingOutboundDeliveries;

const hoisted = vi.hoisted(() => {
  const heartbeatRunner = {
    stop: vi.fn(),
    updateConfig: vi.fn(),
  };
  const progressNudgeRunner = {
    stop: vi.fn(),
    updateConfig: vi.fn(),
  };
  const sessionMaintenanceSweepRunner = {
    stop: vi.fn(),
    updateConfig: vi.fn(),
  };
  const stopSessionUpstreamMonitor = vi.fn();
  const stopSessionDeliveryRuntime = vi.fn();
  return {
    heartbeatRunner,
    progressNudgeRunner,
    sessionMaintenanceSweepRunner,
    startHeartbeatRunner: vi.fn<StartHeartbeatRunner>(() => heartbeatRunner),
    startProgressNudgeRunner: vi.fn(() => progressNudgeRunner),
    startSessionMaintenanceSweepRunner: vi.fn(() => sessionMaintenanceSweepRunner),
    runHeartbeatOnce: vi.fn(async () => ({ status: "ran" as const, durationMs: 1 })),
    startChannelHealthMonitor: vi.fn(() => ({
      stop: vi.fn(),
      shutdown: vi.fn(),
      waitForIdle: vi.fn(async () => {}),
    })),
    isVitestRuntimeEnv: vi.fn(() => false),
    recoverPendingFollowupReplays: vi.fn(async () => ({ notified: 0, retained: 0 })),
    stopSessionUpstreamMonitor,
    stopSessionDeliveryRuntime,
    startSessionDeliveryRuntime: vi.fn<StartSessionDeliveryRuntime>(
      () => stopSessionDeliveryRuntime,
    ),
    schedulePendingSessionDeliveries: vi.fn(async () => undefined),
    startSessionUpstreamMonitor: vi.fn(() => ({ stop: stopSessionUpstreamMonitor })),
    recoverPendingDeliveries: vi.fn<RecoverPendingDeliveries>(async () => ({
      recovered: 0,
      failed: 0,
      skippedMaxRetries: 0,
      deferredBackoff: 0,
    })),
    migrateLegacyPendingOutboundDeliveries: vi.fn<MigrateLegacyPendingOutboundDeliveries>(
      async () => ({ moved: 0, skipped: 0, remaining: 0 }),
    ),
    drainPendingDeliveries: vi.fn<DrainPendingDeliveries>(async () => undefined),
    recoverPendingRestartContinuationDeliveries: vi.fn(async () => undefined),
    deliverQueuedSessionDelivery: vi.fn(async () => undefined),
    settleQueuedSessionDelivery: vi.fn(async () => undefined),
    deliverOutboundPayloads: vi.fn(),
    assertQueuedConversationDeliveryAttemptAuthorized: vi.fn(),
  };
});

vi.mock("../infra/heartbeat-runner.js", () => ({
  resolveHeartbeatAgents: (cfg: { agents?: { defaults?: { heartbeat?: unknown } } }) => [
    { agentId: "main", heartbeat: cfg.agents?.defaults?.heartbeat },
  ],
  startHeartbeatRunner: hoisted.startHeartbeatRunner,
  runHeartbeatOnce: hoisted.runHeartbeatOnce,
}));

vi.mock("../infra/progress-nudge-runner.js", () => ({
  startProgressNudgeRunner: hoisted.startProgressNudgeRunner,
}));

vi.mock("../infra/session-maintenance-sweep-runner.js", () => ({
  startSessionMaintenanceSweepRunner: hoisted.startSessionMaintenanceSweepRunner,
}));

vi.mock("../infra/env.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/env.js")>()),
  isVitestRuntimeEnv: hoisted.isVitestRuntimeEnv,
}));

vi.mock("../sessions/session-upstream-monitor.js", () => ({
  startSessionUpstreamMonitor: hoisted.startSessionUpstreamMonitor,
}));

vi.mock("../infra/outbound/deliver.js", () => ({
  deliverOutboundPayloads: hoisted.deliverOutboundPayloads,
  deliverOutboundPayloadsInternal: hoisted.deliverOutboundPayloads,
}));

vi.mock("../infra/outbound/delivery-queue-recovery.js", () => ({
  recoverPendingDeliveries: hoisted.recoverPendingDeliveries,
  drainPendingDeliveriesCore: hoisted.drainPendingDeliveries,
}));

vi.mock("../infra/outbound/delivery-queue-migration.js", () => ({
  migrateLegacyPendingOutboundDeliveries: hoisted.migrateLegacyPendingOutboundDeliveries,
}));

vi.mock("./conversation-route-ownership.js", () => ({
  assertQueuedConversationDeliveryAttemptAuthorized:
    hoisted.assertQueuedConversationDeliveryAttemptAuthorized,
}));

vi.mock("../infra/session-delivery-queue-runtime.js", () => ({
  startSessionDeliveryRuntime: hoisted.startSessionDeliveryRuntime,
  schedulePendingSessionDeliveries: hoisted.schedulePendingSessionDeliveries,
}));

vi.mock("../infra/followup-replay-recovery.js", () => ({
  recoverPendingFollowupReplays: hoisted.recoverPendingFollowupReplays,
}));

vi.mock("./server-restart-sentinel.js", () => ({
  deliverQueuedSessionDelivery: hoisted.deliverQueuedSessionDelivery,
  recoverPendingRestartContinuationDeliveries: hoisted.recoverPendingRestartContinuationDeliveries,
  settleQueuedSessionDelivery: hoisted.settleQueuedSessionDelivery,
}));

vi.mock("./channel-health-monitor.js", () => ({
  startChannelHealthMonitor: hoisted.startChannelHealthMonitor,
}));

const {
  activateGatewayScheduledServices,
  scheduleGatewayIdleTask,
  scheduleGatewayPostReadyMaintenance,
} = await import("./server-runtime-services.js");

describe("server-runtime-services", () => {
  beforeEach(() => {
    vi.useRealTimers();
    // Gateway test helpers set these at module load. Stub them off so a shared
    // worker's import order cannot silently disable this suite's health monitor.
    vi.stubEnv("OPENCLAW_SKIP_CHANNELS", "");
    vi.stubEnv("OPENCLAW_SKIP_PROVIDERS", "");
    resetGatewayWorkAdmission();
    hoisted.heartbeatRunner.stop.mockClear();
    hoisted.heartbeatRunner.updateConfig.mockClear();
    hoisted.progressNudgeRunner.stop.mockClear();
    hoisted.progressNudgeRunner.updateConfig.mockClear();
    hoisted.sessionMaintenanceSweepRunner.stop.mockClear();
    hoisted.sessionMaintenanceSweepRunner.updateConfig.mockClear();
    hoisted.startHeartbeatRunner.mockClear();
    hoisted.startProgressNudgeRunner.mockClear();
    hoisted.startSessionMaintenanceSweepRunner.mockClear();
    hoisted.isVitestRuntimeEnv.mockReset().mockReturnValue(false);
    hoisted.recoverPendingFollowupReplays.mockClear();
    hoisted.runHeartbeatOnce.mockClear();
    hoisted.startChannelHealthMonitor.mockClear();
    hoisted.startSessionUpstreamMonitor.mockClear();
    hoisted.stopSessionUpstreamMonitor.mockClear();
    hoisted.stopSessionDeliveryRuntime.mockClear();
    hoisted.startSessionDeliveryRuntime.mockClear();
    hoisted.schedulePendingSessionDeliveries.mockClear();
    hoisted.recoverPendingDeliveries.mockReset();
    hoisted.recoverPendingDeliveries.mockResolvedValue({
      recovered: 0,
      failed: 0,
      skippedMaxRetries: 0,
      deferredBackoff: 0,
    });
    hoisted.migrateLegacyPendingOutboundDeliveries.mockReset();
    hoisted.migrateLegacyPendingOutboundDeliveries.mockResolvedValue({
      moved: 0,
      skipped: 0,
      remaining: 0,
    });
    hoisted.drainPendingDeliveries.mockReset();
    hoisted.drainPendingDeliveries.mockResolvedValue(undefined);
    hoisted.recoverPendingRestartContinuationDeliveries.mockClear();
    hoisted.deliverQueuedSessionDelivery.mockClear();
    hoisted.settleQueuedSessionDelivery.mockClear();
    hoisted.deliverOutboundPayloads.mockClear();
    hoisted.assertQueuedConversationDeliveryAttemptAuthorized.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    resetGatewayWorkAdmission();
  });

  it.each([
    {
      name: "the pass skipped work",
      firstPass: { moved: 0, skipped: 1, remaining: 0 },
    },
    {
      name: "retired work remains",
      firstPass: { moved: 0, skipped: 0, remaining: 1 },
    },
  ])("retries legacy migration when $name until a clean pass completes", async ({ firstPass }) => {
    vi.useFakeTimers();
    hoisted.migrateLegacyPendingOutboundDeliveries
      .mockResolvedValueOnce(firstPass)
      .mockResolvedValueOnce({ moved: 1, skipped: 0, remaining: 0 });
    const { services } = activateScheduledServicesForTest({ startCron: false });

    await vi.dynamicImportSettled();
    expect(hoisted.migrateLegacyPendingOutboundDeliveries).toHaveBeenCalledOnce();
    expect(hoisted.recoverPendingDeliveries).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(5_000);
    expect(hoisted.migrateLegacyPendingOutboundDeliveries).toHaveBeenCalledTimes(2);
    expect(hoisted.recoverPendingDeliveries).toHaveBeenCalledTimes(2);
    expect(hoisted.drainPendingDeliveries).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(5_000);
    expect(hoisted.migrateLegacyPendingOutboundDeliveries).toHaveBeenCalledTimes(2);
    expect(hoisted.drainPendingDeliveries).toHaveBeenCalledOnce();
    services.heartbeatRunner.stop();
  });

  it("resets legacy migration completion with the scheduled-service lifecycle", async () => {
    vi.useFakeTimers();
    const first = activateScheduledServicesForTest({ startCron: false });
    await vi.dynamicImportSettled();
    expect(hoisted.migrateLegacyPendingOutboundDeliveries).toHaveBeenCalledOnce();
    await first.services.stopOutboundDeliveryRecovery();

    const second = activateScheduledServicesForTest({ startCron: false });
    await vi.dynamicImportSettled();
    expect(hoisted.migrateLegacyPendingOutboundDeliveries).toHaveBeenCalledTimes(2);
    second.services.heartbeatRunner.stop();
  });

  it.each([
    {
      name: "startup recovery deferred an existing delivery for backoff",
      deferredBackoff: 1,
    },
    {
      name: "a new delivery failed after an empty startup scan",
      deferredBackoff: 0,
    },
  ])("retries outbound deliveries when $name", async ({ deferredBackoff }) => {
    vi.useFakeTimers();
    hoisted.recoverPendingDeliveries.mockResolvedValueOnce({
      recovered: 0,
      failed: 0,
      skippedMaxRetries: 0,
      deferredBackoff,
    });
    const { services } = activateScheduledServicesForTest({ startCron: false });

    await vi.advanceTimersByTimeAsync(4_999);
    expect(hoisted.recoverPendingDeliveries).toHaveBeenCalledOnce();
    expect(hoisted.drainPendingDeliveries).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);

    expect(hoisted.drainPendingDeliveries).toHaveBeenCalledOnce();
    const [drain] = hoisted.drainPendingDeliveries.mock.calls[0] ?? [];
    expect(drain).toMatchObject({
      drainKey: "gateway:outbound",
      deliver: expect.any(Function),
    });
    expect(drain?.selectEntry({ channel: "discord" } as never, Date.now())).toEqual({
      match: true,
      bypassBackoff: false,
    });
    services.heartbeatRunner.stop();
  });

  it("reconstructs conversation route authorization for a recovered delivery attempt", async () => {
    vi.useFakeTimers();
    const { services } = activateScheduledServicesForTest({ startCron: false });
    await vi.dynamicImportSettled();
    const recovery = hoisted.recoverPendingDeliveries.mock.calls[0]?.[0];
    if (!recovery) {
      throw new Error("Expected outbound recovery to start");
    }
    hoisted.deliverOutboundPayloads.mockImplementationOnce(async (params) => {
      await params.onDeliveryAttempt?.();
      return [];
    });
    const denial = new Error("conversation route reassigned");
    hoisted.assertQueuedConversationDeliveryAttemptAuthorized.mockImplementationOnce(() => {
      throw denial;
    });

    await expect(
      recovery.deliver({
        cfg: {},
        channel: "reef",
        to: "reef:molty",
        payloads: [{ text: "hello" }],
        conversationDeliveryAttemptAuthority: {
          agentId: "main",
          operationId: "operation-recovery",
          storePath: "/tmp/agent.sqlite",
          routeFingerprint: "route-recovery",
        },
      }),
    ).rejects.toBe(denial);

    expect(hoisted.assertQueuedConversationDeliveryAttemptAuthorized).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: "main",
        operationId: "operation-recovery",
        storePath: "/tmp/agent.sqlite",
        routeFingerprint: "route-recovery",
      }),
    );
    services.heartbeatRunner.stop();
  });

  it("uses the current runtime config when retrying queued outbound deliveries", async () => {
    vi.useFakeTimers();
    const configModule = await import("../config/config.js");
    const reloadedConfig = { channels: { discord: { enabled: false } } };
    const runtimeConfig = vi
      .spyOn(configModule, "getRuntimeConfig")
      .mockReturnValue(reloadedConfig as never);
    const { services } = activateScheduledServicesForTest({
      startCron: false,
      cfgAtStart: { channels: { discord: { enabled: true } } } as never,
    });

    try {
      await vi.advanceTimersByTimeAsync(5_000);

      expect(hoisted.drainPendingDeliveries).toHaveBeenCalledWith(
        expect.objectContaining({ cfg: reloadedConfig }),
      );
      expect(runtimeConfig).toHaveBeenCalledOnce();
    } finally {
      services.heartbeatRunner.stop();
      runtimeConfig.mockRestore();
    }
  });

  it("never overlaps outbound retry drains or admits work between timer firings", async () => {
    vi.useFakeTimers();
    let finishDrain: (() => void) | undefined;
    hoisted.drainPendingDeliveries.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishDrain = resolve;
        }),
    );
    const { services } = activateScheduledServicesForTest({ startCron: false });

    await vi.advanceTimersByTimeAsync(1_250);
    expect(getActiveGatewayRootWorkCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(3_750);
    expect(hoisted.drainPendingDeliveries).toHaveBeenCalledOnce();
    expect(getActiveGatewayRootWorkCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(hoisted.drainPendingDeliveries).toHaveBeenCalledOnce();
    expect(getActiveGatewayRootWorkCount()).toBe(1);

    if (!finishDrain) {
      throw new Error("Expected the outbound retry drain to be pending");
    }
    finishDrain();
    await vi.advanceTimersByTimeAsync(0);
    expect(getActiveGatewayRootWorkCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(hoisted.drainPendingDeliveries).toHaveBeenCalledTimes(2);
    services.heartbeatRunner.stop();
  });

  it("stops outbound delivery retry timers with the gateway lifecycle", async () => {
    vi.useFakeTimers();
    const { services } = activateScheduledServicesForTest({ startCron: false });

    await vi.advanceTimersByTimeAsync(5_000);
    expect(hoisted.drainPendingDeliveries).toHaveBeenCalledOnce();

    services.heartbeatRunner.stop();
    await vi.advanceTimersByTimeAsync(15_000);

    expect(hoisted.drainPendingDeliveries).toHaveBeenCalledOnce();
    expect(hoisted.heartbeatRunner.stop).toHaveBeenCalledOnce();
    expect(getActiveGatewayRootWorkCount()).toBe(0);
  });

  it("skips outbound retry ticks while gateway work admission is suspended", async () => {
    vi.useFakeTimers();
    const { services } = activateScheduledServicesForTest({ startCron: false });
    await vi.advanceTimersByTimeAsync(1_250);

    const suspension = tryBeginGatewaySuspendAdmission(() => {});
    if (!suspension?.commit()) {
      throw new Error("Expected gateway suspension admission to be acquired");
    }
    await vi.advanceTimersByTimeAsync(13_750);

    expect(hoisted.drainPendingDeliveries).not.toHaveBeenCalled();
    expect(getActiveGatewayRootWorkCount()).toBe(0);

    suspension.release();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(hoisted.drainPendingDeliveries).toHaveBeenCalledOnce();
    services.heartbeatRunner.stop();
  });

  it("starts cron and records memory when post-ready maintenance fails", async () => {
    vi.useFakeTimers();
    const cron = { start: vi.fn(async () => undefined) };
    const log = createLog();
    const recordPostReadyMemory = vi.fn();

    scheduleGatewayPostReadyMaintenance(
      createPostReadyMaintenanceScheduleParams({
        startMaintenance: vi.fn(async () => {
          throw new Error("timers unavailable");
        }),
        cronState: createTestCronState(cron),
        log,
        recordPostReadyMemory,
      }),
    );
    await vi.advanceTimersByTimeAsync(1);

    expect(log.warn).toHaveBeenCalledWith(
      "gateway post-ready maintenance startup failed: Error: timers unavailable",
    );
    expect(cron.start).toHaveBeenCalledTimes(1);
    expect(recordPostReadyMemory).toHaveBeenCalledTimes(1);
  });

  it("returns a cancellable post-ready maintenance timer", async () => {
    vi.useFakeTimers();
    const startMaintenance = vi.fn(async () => null);
    const onStarted = vi.fn();
    const handle = scheduleGatewayPostReadyMaintenance(
      createPostReadyMaintenanceScheduleParams({
        delayMs: 25,
        onStarted,
        startMaintenance,
      }),
    );

    clearTimeout(handle);
    await vi.advanceTimersByTimeAsync(25);

    expect(onStarted).not.toHaveBeenCalled();
    expect(startMaintenance).not.toHaveBeenCalled();
  });

  it("runs a scheduled idle task in an independent admitted root", async () => {
    vi.useFakeTimers();
    const activeRootCounts: number[] = [];
    const run = vi.fn(async () => {
      activeRootCounts.push(getActiveGatewayRootWorkCount());
    });

    scheduleGatewayIdleTask({
      delayMs: 25,
      retryDelayMs: 50,
      isClosing: () => false,
      isBusy: () => getActiveGatewayRootWorkCount({ excludeCurrent: true }) > 0,
      run,
      log: createLog(),
      errorMessage: "idle task failed",
    });

    await vi.advanceTimersByTimeAsync(25);
    await waitForFast(() => expect(run).toHaveBeenCalledOnce());
    expect(activeRootCounts).toEqual([1]);
    await waitForFast(() => expect(getActiveGatewayRootWorkCount()).toBe(0));
  });

  it("retries a scheduled idle task while request work is active", async () => {
    vi.useFakeTimers();
    const admission = tryBeginGatewayRootWorkAdmission();
    if (!admission) {
      throw new Error("Expected request work admission");
    }
    const run = vi.fn(async () => undefined);

    scheduleGatewayIdleTask({
      delayMs: 25,
      retryDelayMs: 50,
      isClosing: () => false,
      isBusy: () => getActiveGatewayRootWorkCount({ excludeCurrent: true }) > 0,
      run,
      log: createLog(),
      errorMessage: "idle task failed",
    });

    await vi.advanceTimersByTimeAsync(25);
    expect(run).not.toHaveBeenCalled();
    admission.release();
    await vi.advanceTimersByTimeAsync(49);
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await waitForFast(() => expect(run).toHaveBeenCalledOnce());
  });

  it("rechecks request work after joining the admitted root set", async () => {
    vi.useFakeTimers();
    const run = vi.fn(async () => undefined);
    const isBusy = vi
      .fn()
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true)
      .mockReturnValue(false);

    scheduleGatewayIdleTask({
      delayMs: 25,
      retryDelayMs: 50,
      isClosing: () => false,
      isBusy,
      run,
      log: createLog(),
      errorMessage: "idle task failed",
    });

    await vi.advanceTimersByTimeAsync(25);
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(49);
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await waitForFast(() => expect(run).toHaveBeenCalledOnce());
    expect(isBusy).toHaveBeenCalledTimes(4);
  });

  it("cancels a scheduled idle task before its delay elapses", async () => {
    vi.useFakeTimers();
    const run = vi.fn(async () => undefined);
    const handle = scheduleGatewayIdleTask({
      delayMs: 25,
      retryDelayMs: 50,
      isClosing: () => false,
      isBusy: () => false,
      run,
      log: createLog(),
      errorMessage: "idle task failed",
    });

    handle.stop();
    await vi.advanceTimersByTimeAsync(25);

    expect(run).not.toHaveBeenCalled();
  });

  it("clears delayed maintenance handles when close starts during maintenance startup", async () => {
    vi.useFakeTimers();
    let closing = false;
    let resolveMaintenance:
      | ((maintenance: ReturnType<typeof createMaintenanceHandles>) => void)
      | undefined;
    const startMaintenance = vi.fn(
      () =>
        new Promise<ReturnType<typeof createMaintenanceHandles>>((resolve) => {
          resolveMaintenance = resolve;
        }),
    );
    const applyMaintenance = vi.fn();
    const cron = { start: vi.fn(async () => undefined) };
    const recordPostReadyMemory = vi.fn();
    const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");

    scheduleGatewayPostReadyMaintenance(
      createPostReadyMaintenanceScheduleParams({
        delayMs: 25,
        isClosing: () => closing,
        startMaintenance,
        applyMaintenance,
        cronState: createTestCronState(cron),
        recordPostReadyMemory,
      }),
    );

    await vi.advanceTimersByTimeAsync(25);
    expect(startMaintenance).toHaveBeenCalledTimes(1);

    closing = true;
    if (!resolveMaintenance) {
      throw new Error("Expected gateway maintenance resolver to be initialized");
    }
    const maintenance = createMaintenanceHandles();
    resolveMaintenance(maintenance);
    await Promise.resolve();
    await Promise.resolve();

    expect(applyMaintenance).not.toHaveBeenCalled();
    expect(maintenance.startMediaCleanup).not.toHaveBeenCalled();
    expect(maintenance.stopMediaCleanup).toHaveBeenCalledTimes(1);
    expect(cron.start).not.toHaveBeenCalled();
    expect(recordPostReadyMemory).not.toHaveBeenCalled();
    expect(clearIntervalSpy).toHaveBeenCalledWith(maintenance.tickInterval);
    expect(clearIntervalSpy).toHaveBeenCalledWith(maintenance.healthInterval);
    expect(clearIntervalSpy).toHaveBeenCalledWith(maintenance.dedupeCleanup);
    expect(maintenance.stopMediaCleanup).toHaveBeenCalledTimes(1);
    expect(clearIntervalSpy).toHaveBeenCalledWith(maintenance.worktreeCleanup);
  });

  it("skips the session maintenance sweep under the vitest runtime", () => {
    hoisted.isVitestRuntimeEnv.mockReturnValue(true);

    const { services } = activateScheduledServicesForTest();

    // The sweep runs a real (dry-run) cleanup preview on start, so it stays off
    // under vitest; the composed handle must still delegate stop/updateConfig.
    expect(hoisted.startSessionMaintenanceSweepRunner).not.toHaveBeenCalled();
    expect(hoisted.startHeartbeatRunner).toHaveBeenCalledTimes(1);
    services.heartbeatRunner.stop();
    services.heartbeatRunner.updateConfig({} as never);
    expect(hoisted.sessionMaintenanceSweepRunner.stop).not.toHaveBeenCalled();
    expect(hoisted.sessionMaintenanceSweepRunner.updateConfig).not.toHaveBeenCalled();
    expect(hoisted.heartbeatRunner.stop).toHaveBeenCalledTimes(1);
    expect(hoisted.progressNudgeRunner.stop).toHaveBeenCalledTimes(1);
  });

  it("keeps scheduled services disabled for minimal test gateways", () => {
    const cron = { start: vi.fn(async () => undefined) };

    const services = activateGatewayScheduledServices({
      minimalTestGateway: true,
      cfgAtStart: {} as never,
      deps: {} as never,
      sessionDeliveryRecoveryMaxEnqueuedAt: 123,
      cronState: createTestCronState(cron),
      cronReconciliation: createTestCronReconciliation(),
      logCron: { error: vi.fn() },
      log: createLog(),
    });

    expect(hoisted.startHeartbeatRunner).not.toHaveBeenCalled();
    expect(hoisted.startSessionMaintenanceSweepRunner).not.toHaveBeenCalled();
    expect(cron.start).not.toHaveBeenCalled();
    expect(hoisted.recoverPendingDeliveries).not.toHaveBeenCalled();
    expect(hoisted.recoverPendingRestartContinuationDeliveries).not.toHaveBeenCalled();

    services.heartbeatRunner.stop();
    expect(hoisted.heartbeatRunner.stop).not.toHaveBeenCalled();
  });
});

function createLog() {
  return {
    // Typed label param so `mock.calls` entries are `[string]`; the recovery
    // helpers below look children up by their label argument.
    child: vi.fn((_label: string) => ({
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    })),
    warn: vi.fn(),
    error: vi.fn(),
  };
}

const createTestCron = () => ({ start: vi.fn<() => Promise<void>>(async () => {}) });

function createTestCronState(
  cron: { start: () => Promise<void> } = createTestCron(),
  cronEnabled = true,
) {
  return {
    cron,
    storePath: "/tmp/cron.json",
    cronEnabled,
  } as never;
}

function createTestCronReconciliation(complete: () => Promise<void> = async () => {}) {
  const completeMock = vi.fn<() => Promise<void>>(complete);
  return {
    arm: vi.fn<() => { complete: () => Promise<void> }>(() => ({ complete: completeMock })),
    complete: completeMock,
    invalidate: vi.fn(),
  };
}

function activateScheduledServicesForTest(
  overrides: Omit<
    Partial<Parameters<typeof activateGatewayScheduledServices>[0]>,
    "cronState"
  > = {},
) {
  const cron = createTestCron();
  const cronState = createTestCronState(cron);
  const cronStart = cron.start;
  const log = overrides.log ?? createLog();
  const cfgAtStart = overrides.cfgAtStart ?? ({} as never);
  const services = activateGatewayScheduledServices({
    minimalTestGateway: false,
    cfgAtStart,
    deps: {} as never,
    sessionDeliveryRecoveryMaxEnqueuedAt: 123,
    cronReconciliation: createTestCronReconciliation(),
    logCron: { error: vi.fn() },
    ...overrides,
    cronState,
    log,
  });
  return { cron, cronStart, log, services };
}

function createPostReadyMaintenanceScheduleParams(
  overrides: Partial<Parameters<typeof scheduleGatewayPostReadyMaintenance>[0]> = {},
): Parameters<typeof scheduleGatewayPostReadyMaintenance>[0] {
  return {
    delayMs: 1,
    isClosing: () => false,
    startMaintenance: vi.fn(async () => null),
    applyMaintenance: vi.fn(),
    shouldStartCron: () => true,
    markCronStartHandled: vi.fn(),
    cronState: createTestCronState(),
    cronReconciliation: createTestCronReconciliation(),
    cronConfig: {} as never,
    logCron: { error: vi.fn() },
    log: createLog(),
    recordPostReadyMemory: vi.fn(),
    ...overrides,
  };
}

function createMaintenanceHandles() {
  return {
    tickInterval: setInterval(() => undefined, 60_000),
    healthInterval: setInterval(() => undefined, 60_000),
    dedupeCleanup: setInterval(() => undefined, 60_000),
    startMediaCleanup: vi.fn(async () => undefined),
    stopMediaCleanup: vi.fn(async () => "drained" as const),
    worktreeCleanup: setInterval(() => undefined, 60_000),
    skillUsageCleanup: vi.fn(),
  };
}
