/**
 * Gateway runtime service lifecycle tests: channel-health/scheduled-service
 * startup gating, cron-disabled warnings, scheduler/exit-watcher
 * reconciliation failure handling, heartbeat/cron/delivery-recovery
 * activation, standalone heartbeat context, and startup-recovery/shutdown
 * ordering. Outbound retry-timer scheduling, legacy migration, post-ready
 * maintenance, and scheduled idle-task admission live in
 * server-runtime-services.outbound-retry.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getActiveGatewayRootWorkCount,
  resetGatewayWorkAdmission,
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

import {
  bindGatewayContextResolver,
  getGatewayContextResolver,
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimeGatewayRequestScope,
} from "../plugins/runtime/gateway-request-scope.js";

const {
  activateGatewayScheduledServices,
  startGatewayChannelHealthMonitor,
  startGatewayCronWithLogging,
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

  it("starts channel health without activating scheduled services", () => {
    startGatewayChannelHealthMonitor({
      channelManager: {
        getRuntimeSnapshot: vi.fn(),
        isHealthMonitorEnabled: vi.fn(),
        isManuallyStopped: vi.fn(),
      } as never,
    });

    expect(hoisted.startChannelHealthMonitor).toHaveBeenCalledTimes(1);
    expect(hoisted.startHeartbeatRunner).not.toHaveBeenCalled();
    expect(hoisted.startSessionUpstreamMonitor).not.toHaveBeenCalled();
    expect(hoisted.recoverPendingDeliveries).not.toHaveBeenCalled();
    expect(hoisted.recoverPendingFollowupReplays).not.toHaveBeenCalled();
  });

  it.each(["OPENCLAW_SKIP_CHANNELS", "OPENCLAW_SKIP_PROVIDERS"])(
    "keeps channel health recovery disabled when %s suppresses startup",
    (envKey) => {
      const monitor = startGatewayChannelHealthMonitor({
        channelManager: {} as never,
        env: { [envKey]: "1" },
      });

      expect(monitor).toBeNull();
      expect(hoisted.startChannelHealthMonitor).not.toHaveBeenCalled();
    },
  );

  function activateCronOff(
    cfgAtStart: Parameters<typeof activateGatewayScheduledServices>[0]["cfgAtStart"],
  ) {
    vi.useFakeTimers();
    const warn = vi.fn();
    activateGatewayScheduledServices({
      minimalTestGateway: false,
      cfgAtStart,
      deps: {} as never,
      sessionDeliveryRecoveryMaxEnqueuedAt: 123,
      cronState: createTestCronState(createTestCron(), false),
      cronReconciliation: createTestCronReconciliation(),
      logCron: { error: vi.fn() },
      log: {
        child: vi.fn(() => ({ info: vi.fn(), warn, error: vi.fn() })),
        error: vi.fn(),
      },
    });
    return warn;
  }

  it("warns when cron is disabled but scheduled heartbeats remain enabled", () => {
    const warn = activateCronOff({ skills: { workshop: { autonomous: { mode: "off" } } } });

    expect(warn).toHaveBeenCalledWith(expect.stringContaining("cron scheduler is disabled"));
  });

  it("does not warn about disabled cron when heartbeat cadence is disabled", () => {
    const warn = activateCronOff({
      agents: { defaults: { heartbeat: { every: "0m" } } },
      skills: { workshop: { autonomous: { mode: "off" } } },
    });

    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ["auto", true],
    ["off", false],
    ["propose", false],
  ] as const)(
    "reports cron-disabled automatic skill collection reviews for mode %s",
    (mode, shouldWarn) => {
      const warn = activateCronOff({
        agents: { defaults: { heartbeat: { every: "0m" } } },
        skills: { workshop: { autonomous: { mode } } },
      });

      if (shouldWarn) {
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining("scheduled skill collection reviews are disabled"),
        );
      } else {
        expect(warn).not.toHaveBeenCalled();
      }
    },
  );

  it("does not complete cron reconciliation when scheduler startup rejects", async () => {
    const cron = {
      start: vi.fn(async () => {
        throw new Error("store unavailable");
      }),
    };
    const cronReconciliation = createTestCronReconciliation();
    const logCron = { error: vi.fn() };
    const onStartError = vi.fn(() => {
      expect(getActiveGatewayRootWorkCount()).toBe(1);
    });

    startGatewayCronWithLogging({
      cronState: createTestCronState(cron),
      cronReconciliation,
      reason: "startup",
      config: {} as never,
      onStartError,
      logCron,
    });

    await waitForFast(() =>
      expect(logCron.error).toHaveBeenCalledWith("failed to start: Error: store unavailable"),
    );
    expect(onStartError).toHaveBeenCalledOnce();
    expect(cronReconciliation.complete).not.toHaveBeenCalled();
    expect(getActiveGatewayRootWorkCount()).toBe(0);
  });

  it("does not complete cron reconciliation when exit-watcher reconciliation rejects", async () => {
    const cronReconciliation = createTestCronReconciliation();
    const logCron = { error: vi.fn() };

    startGatewayCronWithLogging({
      cronState: createTestCronState(),
      cronReconciliation,
      reason: "reload",
      config: {} as never,
      afterStart: async () => {
        throw new Error("watcher unavailable");
      },
      logCron,
    });

    await waitForFast(() =>
      expect(logCron.error).toHaveBeenCalledWith("failed to start: Error: watcher unavailable"),
    );
    expect(cronReconciliation.complete).not.toHaveBeenCalled();
    expect(getActiveGatewayRootWorkCount()).toBe(0);
  });

  it("keeps one independent root admitted until the reconciliation hook settles", async () => {
    let releaseHook: (() => void) | undefined;
    const cronReconciliation = createTestCronReconciliation(
      () =>
        new Promise<void>((resolve) => {
          releaseHook = resolve;
        }),
    );

    startGatewayCronWithLogging({
      cronState: createTestCronState(),
      cronReconciliation,
      reason: "startup",
      config: {} as never,
      logCron: { error: vi.fn() },
    });

    await waitForFast(() => expect(cronReconciliation.complete).toHaveBeenCalledTimes(1));
    expect(getActiveGatewayRootWorkCount()).toBe(1);
    if (!releaseHook) {
      throw new Error("Expected cron reconciliation hook to be pending");
    }
    releaseHook();
    await waitForFast(() => expect(getActiveGatewayRootWorkCount()).toBe(0));
  });

  it("activates heartbeat, cron, and delivery recovery after sidecars are ready", async () => {
    vi.useFakeTimers();
    const log = createLog();
    const resolveGatewayContext = () => undefined;
    const { cronStart, services } = activateScheduledServicesForTest({
      log,
      resolveGatewayContext,
    });

    expect(hoisted.startHeartbeatRunner).toHaveBeenCalledTimes(1);
    expect(hoisted.startProgressNudgeRunner).toHaveBeenCalledTimes(1);
    expect(hoisted.startSessionMaintenanceSweepRunner).toHaveBeenCalledTimes(1);
    expect(cronStart).toHaveBeenCalledTimes(1);
    // The returned handle composes the heartbeat + progress-nudge + session-maintenance-sweep
    // runners so the existing stop/updateConfig plumbing drives all three. Assert it delegates.
    services.heartbeatRunner.updateConfig({} as never);
    expect(hoisted.heartbeatRunner.updateConfig).toHaveBeenCalledTimes(1);
    expect(hoisted.progressNudgeRunner.updateConfig).toHaveBeenCalledTimes(1);
    expect(hoisted.sessionMaintenanceSweepRunner.updateConfig).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_250);
    await vi.dynamicImportSettled();
    // Outbound and followup recovery both fire immediately; their dynamic
    // imports can settle in either order, so match log children by label
    // rather than by call index. Session recovery is timer-delayed.
    const childByLabel = (label: string) => {
      const idx = log.child.mock.calls.findIndex((call) => call[0] === label);
      return idx >= 0 ? log.child.mock.results[idx]?.value : undefined;
    };
    const deliveryLog = childByLabel("delivery-recovery");
    const followupLog = childByLabel("followup-recovery");
    const sessionDeliveryLog = childByLabel("session-delivery-recovery");
    if (!deliveryLog || !followupLog || !sessionDeliveryLog) {
      throw new Error("Expected delivery recovery log children");
    }
    expect(hoisted.recoverPendingDeliveries).toHaveBeenCalledWith({
      deliver: expect.any(Function),
      cfg: {},
      log: deliveryLog,
      shouldContinue: expect.any(Function),
    });
    expect(hoisted.recoverPendingFollowupReplays).toHaveBeenCalledWith({
      cfg: {},
      log: followupLog,
    });
    expect(hoisted.recoverPendingRestartContinuationDeliveries).toHaveBeenCalledWith({
      deps: {},
      maxEnqueuedAt: 123,
      log: sessionDeliveryLog,
      resolveGatewayContext,
    });
    const runtimeParams = hoisted.startSessionDeliveryRuntime.mock.calls[0]?.[0] as
      | {
          onSettled?: (
            entry: { id: string; sessionKey: string },
            outcome: "recovered",
          ) => Promise<void>;
        }
      | undefined;
    expect(runtimeParams?.onSettled).toBe(hoisted.settleQueuedSessionDelivery);
    await runtimeParams?.onSettled?.(
      {
        id: "settled-delivery-1",
        sessionKey: "agent:main:cron:job:run:run-1",
      },
      "recovered",
    );
    expect(hoisted.settleQueuedSessionDelivery).toHaveBeenCalledWith(
      { id: "settled-delivery-1", sessionKey: "agent:main:cron:job:run:run-1" },
      "recovered",
    );
    expect(hoisted.schedulePendingSessionDeliveries).toHaveBeenCalledTimes(1);
  });

  it("gives standalone scheduled heartbeats a resolvable gateway context", async () => {
    vi.useFakeTimers();
    const gatewayContext = {
      terminalSessions: {},
      resolveGatewayContext: () => gatewayContext,
    } as never;
    const resolveGatewayContext = () => gatewayContext;
    const admittedOwner = {};
    let observed: unknown = "never-ran";
    let observedClient: unknown = "never-ran";
    hoisted.runHeartbeatOnce.mockImplementationOnce(async () => {
      const scope = getPluginRuntimeGatewayRequestScope();
      bindGatewayContextResolver(admittedOwner, scope?.resolveGatewayContext);
      observed = scope?.resolveGatewayContext?.();
      observedClient = scope?.client;
      return { status: "ran", durationMs: 1 };
    });
    const { services } = activateScheduledServicesForTest({ resolveGatewayContext });
    const runnerParams = hoisted.startHeartbeatRunner.mock.calls[0]?.[0] as
      | { runOnce?: (opts: never) => Promise<unknown> }
      | undefined;

    await withPluginRuntimeGatewayRequestScope({ client: { id: "retired-request" } } as never, () =>
      runnerParams?.runOnce?.({} as never),
    );

    expect(observed).toBe(gatewayContext);
    expect(observedClient).toBeUndefined();
    const scheduledOwner = getGatewayContextResolver(admittedOwner);
    expect(scheduledOwner).toBeTypeOf("function");
    expect(getGatewayContextResolver(scheduledOwner!)).toBe(resolveGatewayContext);
    services.heartbeatRunner.stop();
  });

  it("waits for active startup recovery before its stop handle settles", async () => {
    vi.useFakeTimers();
    let resolveRecovery: (() => void) | undefined;
    hoisted.recoverPendingDeliveries.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        resolveRecovery = resolve;
      });
      return {
        recovered: 0,
        failed: 0,
        skippedMaxRetries: 0,
        deferredBackoff: 0,
      };
    });

    const { services } = activateScheduledServicesForTest();
    await vi.dynamicImportSettled();
    expect(hoisted.recoverPendingDeliveries).toHaveBeenCalledOnce();
    expect(hoisted.drainPendingDeliveries).not.toHaveBeenCalled();

    let stopped = false;
    const stopPromise = services.stopOutboundDeliveryRecovery().then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);
    expect(getActiveGatewayRootWorkCount()).toBe(1);

    if (!resolveRecovery) {
      throw new Error("Expected outbound startup recovery resolver to be initialized");
    }
    resolveRecovery();
    await stopPromise;
    expect(stopped).toBe(true);
    expect(getActiveGatewayRootWorkCount()).toBe(0);
    services.heartbeatRunner.stop();
  });

  it("warns but holds shutdown until outbound recovery settles", async () => {
    vi.useFakeTimers();
    let resolveDrain: (() => void) | undefined;
    hoisted.drainPendingDeliveries.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveDrain = resolve;
        }),
    );
    const log = createLog();
    const { services } = activateScheduledServicesForTest({ log });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(hoisted.recoverPendingDeliveries).toHaveBeenCalledOnce();
    expect(hoisted.drainPendingDeliveries).toHaveBeenCalledOnce();

    let firstStopped = false;
    let secondStopped = false;
    const firstStop = services.stopOutboundDeliveryRecovery().then(() => {
      firstStopped = true;
    });
    const secondStop = services.stopOutboundDeliveryRecovery().then(() => {
      secondStopped = true;
    });

    await vi.advanceTimersByTimeAsync(5_000);
    expect(firstStopped).toBe(false);
    expect(secondStopped).toBe(false);
    expect(getActiveGatewayRootWorkCount()).toBe(1);
    // Other recovery subsystems (followup, session-delivery) also child off
    // params.log during activation, so find the delivery-recovery child by
    // label rather than assuming it is the first log.child call.
    const deliveryLogIdx = log.child.mock.calls.findIndex(
      (call) => call[0] === "delivery-recovery",
    );
    const deliveryLog = log.child.mock.results[deliveryLogIdx]?.value;
    if (!deliveryLog) {
      throw new Error("Expected delivery-recovery log child");
    }
    expect(deliveryLog.warn).toHaveBeenCalledOnce();
    expect(deliveryLog.warn).toHaveBeenCalledWith(
      "delivery recovery is still pending after 5000ms; waiting before runtime teardown",
    );

    await vi.advanceTimersByTimeAsync(15_000);
    expect(hoisted.recoverPendingDeliveries).toHaveBeenCalledOnce();
    expect(hoisted.drainPendingDeliveries).toHaveBeenCalledOnce();
    expect(firstStopped).toBe(false);
    expect(secondStopped).toBe(false);
    expect(deliveryLog.warn).toHaveBeenCalledOnce();

    if (!resolveDrain) {
      throw new Error("Expected outbound retry drain resolver to be initialized");
    }
    resolveDrain();
    await Promise.all([firstStop, secondStop]);
    expect(firstStopped).toBe(true);
    expect(secondStopped).toBe(true);
    expect(getActiveGatewayRootWorkCount()).toBe(0);
    services.heartbeatRunner.stop();
  });

  it("schedules pending session deliveries when startup recovery fails", async () => {
    vi.useFakeTimers();
    hoisted.recoverPendingRestartContinuationDeliveries.mockRejectedValueOnce(
      new Error("database busy"),
    );
    const log = createLog();
    activateScheduledServicesForTest({ log });

    await vi.advanceTimersByTimeAsync(1_250);
    await vi.dynamicImportSettled();

    expect(hoisted.schedulePendingSessionDeliveries).toHaveBeenCalledTimes(1);
    await waitForFast(() =>
      expect(log.error).toHaveBeenCalledWith(
        "Session delivery recovery failed: Error: database busy",
      ),
    );
  });

  it("can defer cron startup while activating other scheduled services", async () => {
    vi.useFakeTimers();
    const cron = { start: vi.fn(async () => undefined) };
    const log = createLog();

    activateGatewayScheduledServices({
      minimalTestGateway: false,
      cfgAtStart: {} as never,
      deps: {} as never,
      sessionDeliveryRecoveryMaxEnqueuedAt: 123,
      cronState: createTestCronState(cron),
      cronReconciliation: createTestCronReconciliation(),
      startCron: false,
      logCron: { error: vi.fn() },
      log,
    });

    expect(hoisted.startHeartbeatRunner).toHaveBeenCalledTimes(1);
    expect(cron.start).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_250);
    await vi.dynamicImportSettled();
    expect(hoisted.recoverPendingDeliveries).toHaveBeenCalledTimes(1);
  });

  it("runs legacy migration once while clean periodic ticks keep draining canonical work", async () => {
    vi.useFakeTimers();
    const { services } = activateScheduledServicesForTest({ startCron: false });

    await vi.dynamicImportSettled();
    expect(hoisted.migrateLegacyPendingOutboundDeliveries).toHaveBeenCalledOnce();
    expect(hoisted.recoverPendingDeliveries).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(15_000);

    expect(hoisted.migrateLegacyPendingOutboundDeliveries).toHaveBeenCalledOnce();
    expect(hoisted.recoverPendingDeliveries).toHaveBeenCalledOnce();
    expect(hoisted.drainPendingDeliveries).toHaveBeenCalledTimes(3);
    services.heartbeatRunner.stop();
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
