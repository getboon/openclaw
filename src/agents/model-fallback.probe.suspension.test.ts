// Covers runWithModelFallback rate-limited/cross-agent re-probe scoping,
// billing-cooldown probing, embedded-session suspension deferral (including
// deferred suspension restored after a later harness precheck fails), and
// the scrapeable failover metric events (next_fallback/succeeded,
// chain_exhausted). Cooldown-expiry probing, primary-metadata logging, and
// probe-throttle pruning/eviction live in model-fallback.probe.test.ts.
// Verifies fallback cooldown probe decisions and diagnostic records.
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import {
  type DiagnosticFailoverEvent,
  onInternalDiagnosticEvent,
} from "../infra/diagnostic-events.js";
import type { AuthProfileStore } from "./auth-profiles.js";
import type { FailoverReason } from "./failover/signal.js";
import { markFallbackCandidateSkipped } from "./fallback-skip-cache.js";
import { resetFallbackSkipCacheForTest } from "./fallback-skip-cache.test-support.js";
import type { SessionSuspensionParams } from "./session-suspension.js";
import { makeModelFallbackCfg } from "./test-helpers/model-fallback-config-fixture.js";

function routingProvenance(
  requestedProvider: string,
  requestedModel: string,
  stage: "initial" | "fallback",
  fallbackReason: FailoverReason | undefined,
) {
  return { requestedProvider, requestedModel, stage, fallbackReason };
}

// Mock auth-profile submodules before importing model-fallback so the module
// captures probe-specific auth behavior instead of real profile stores.
vi.mock("./auth-profiles/store.js", () => ({
  ensureAuthProfileStore: vi.fn(),
  loadAuthProfileStoreForRuntime: vi.fn(),
}));

vi.mock("./auth-profiles/usage.js", () => ({
  getSoonestCooldownExpiry: vi.fn(),
  isProfileInCooldown: vi.fn(),
  maybeReprobeWhamBlockedProfiles: vi.fn(),
  resolveProfilesUnavailableReason: vi.fn(),
}));

vi.mock("./auth-profiles/order.js", () => ({
  resolveAuthProfileOrder: vi.fn(),
}));

vi.mock("./provider-model-normalization.runtime.js", () => ({
  normalizeProviderModelIdWithRuntime: () => undefined,
}));

const sessionSuspensionMocks = vi.hoisted(() => ({
  suspendSession: vi.fn().mockResolvedValue(undefined),
  runWithDeferredSessionSuspension: vi.fn(
    (run: () => Promise<unknown>, onDeferred?: (params: SessionSuspensionParams) => void) => {
      onDeferred?.({
        cfg: {},
        sessionId: "test-session",
        reason: "quota_exhausted",
        failedProvider: "openai",
        failedModel: "gpt-4.1-mini",
      });
      return run();
    },
  ),
  resolveSessionSuspensionReason: vi.fn((reason: string) => {
    if (reason === "billing") {
      return "manual";
    }
    if (reason === "rate_limit") {
      return "quota_exhausted";
    }
    return "circuit_open";
  }),
}));

vi.mock("./session-suspension.js", () => sessionSuspensionMocks);

const emptyPluginMetadataSnapshot = vi.hoisted(() => ({
  policyHash: "model-fallback-probe-test-empty-plugin-policy",
  configFingerprint: "model-fallback-probe-test-empty-plugin-metadata",
  index: {
    hostContractVersion: "test",
    compatRegistryVersion: "test",
    migrationVersion: 1,
    policyHash: "model-fallback-probe-test-empty-plugin-policy",
    generatedAtMs: 0,
    installRecords: {},
    plugins: [],
    diagnostics: [],
  },
  registryDiagnostics: [],
  manifestRegistry: { plugins: [], diagnostics: [] },
  plugins: [],
  diagnostics: [],
  byPluginId: new Map(),
  normalizePluginId: (pluginId: string) => pluginId,
  owners: {
    channels: new Map(),
    channelConfigs: new Map(),
    providers: new Map(),
    modelCatalogProviders: new Map(),
    cliBackends: new Map(),
    setupProviders: new Map(),
    commandAliases: new Map(),
    contracts: new Map(),
    modelIdNormalizationPolicies: new Map(),
  },
  metrics: {
    registrySnapshotMs: 0,
    manifestRegistryMs: 0,
    ownerMapsMs: 0,
    totalMs: 0,
    indexPluginCount: 0,
    manifestPluginCount: 0,
  },
}));

vi.mock("../plugins/current-plugin-metadata-snapshot.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/current-plugin-metadata-snapshot.js")>()),
  getCurrentPluginMetadataSnapshot: () => emptyPluginMetadataSnapshot,
}));

vi.mock("./auth-profiles/source-check.js", () => ({
  hasAnyAuthProfileStoreSource: vi.fn(() => true),
}));

type AuthProfilesStoreModule = typeof import("./auth-profiles/store.js");
type AuthProfilesSourceCheckModule = typeof import("./auth-profiles/source-check.js");
type AuthProfilesUsageModule = typeof import("./auth-profiles/usage.js");
type AuthProfilesOrderModule = typeof import("./auth-profiles/order.js");
type ModelFallbackCooldownModule = typeof import("./model-fallback-cooldown.js");
type ModelFallbackModule = typeof import("./model-fallback-runner.js");
type LoggerModule = typeof import("../logging/logger.js");

let mockedEnsureAuthProfileStore: ReturnType<
  typeof vi.mocked<AuthProfilesStoreModule["ensureAuthProfileStore"]>
>;
let mockedHasAnyAuthProfileStoreSource: ReturnType<
  typeof vi.mocked<AuthProfilesSourceCheckModule["hasAnyAuthProfileStoreSource"]>
>;
let mockedGetSoonestCooldownExpiry: ReturnType<
  typeof vi.mocked<AuthProfilesUsageModule["getSoonestCooldownExpiry"]>
>;
let mockedIsProfileInCooldown: ReturnType<
  typeof vi.mocked<AuthProfilesUsageModule["isProfileInCooldown"]>
>;
let mockedResolveProfilesUnavailableReason: ReturnType<
  typeof vi.mocked<AuthProfilesUsageModule["resolveProfilesUnavailableReason"]>
>;
let mockedResolveAuthProfileOrder: ReturnType<
  typeof vi.mocked<AuthProfilesOrderModule["resolveAuthProfileOrder"]>
>;
let runWithModelFallback: ModelFallbackModule["runWithModelFallback"];
let resolveCooldownDecision: (typeof import("./model-fallback.test-support.js"))["resolveCooldownDecision"];
let probeThrottleInternals: ModelFallbackCooldownModule["probeThrottleInternals"];
let resetLogger: LoggerModule["resetLogger"];
let setLoggerOverride: LoggerModule["setLoggerOverride"];

const makeCfg = makeModelFallbackCfg;
let cleanupLogCapture: (() => void) | undefined;
const OPENAI_PROBE_CANDIDATE = { provider: "openai", model: "gpt-4.1-mini" } as const;

async function loadModelFallbackProbeModules() {
  const authProfilesStoreModule = await import("./auth-profiles/store.js");
  const authProfilesSourceCheckModule = await import("./auth-profiles/source-check.js");
  const authProfilesUsageModule = await import("./auth-profiles/usage.js");
  const authProfilesOrderModule = await import("./auth-profiles/order.js");
  const loggerModule = await import("../logging/logger.js");
  const modelFallbackCooldownModule = await import("./model-fallback-cooldown.js");
  const modelFallbackModule = await import("./model-fallback-runner.js");
  const modelFallbackTestSupport = await import("./model-fallback.test-support.js");
  mockedEnsureAuthProfileStore = vi.mocked(authProfilesStoreModule.ensureAuthProfileStore);
  mockedHasAnyAuthProfileStoreSource = vi.mocked(
    authProfilesSourceCheckModule.hasAnyAuthProfileStoreSource,
  );
  mockedGetSoonestCooldownExpiry = vi.mocked(authProfilesUsageModule.getSoonestCooldownExpiry);
  mockedIsProfileInCooldown = vi.mocked(authProfilesUsageModule.isProfileInCooldown);
  mockedResolveProfilesUnavailableReason = vi.mocked(
    authProfilesUsageModule.resolveProfilesUnavailableReason,
  );
  mockedResolveAuthProfileOrder = vi.mocked(authProfilesOrderModule.resolveAuthProfileOrder);
  runWithModelFallback = modelFallbackModule.runWithModelFallback;
  resolveCooldownDecision = modelFallbackTestSupport.resolveCooldownDecision;
  probeThrottleInternals = modelFallbackCooldownModule.probeThrottleInternals;
  resetLogger = loggerModule.resetLogger;
  setLoggerOverride = loggerModule.setLoggerOverride;
}

beforeAll(loadModelFallbackProbeModules);

describe("runWithModelFallback – probe logic", () => {
  let realDateNow: () => number;
  const NOW = 1_700_000_000_000;

  function resolveOpenAiCooldownDecision(params: {
    reason: "rate_limit" | "overloaded" | "timeout" | "auth" | "billing";
    soonest: number | null;
    isPrimary?: boolean;
    hasFallbackCandidates?: boolean;
    requestedModel?: boolean;
    throttleKey?: string;
    usageStats?: AuthProfileStore["usageStats"];
  }) {
    mockedGetSoonestCooldownExpiry.mockReturnValue(params.soonest);
    mockedResolveProfilesUnavailableReason.mockReturnValue(params.reason);
    const authStore: AuthProfileStore = { version: 1, profiles: {} };
    if (params.usageStats) {
      authStore.usageStats = params.usageStats;
    }
    return resolveCooldownDecision({
      candidate: OPENAI_PROBE_CANDIDATE,
      isPrimary: params.isPrimary ?? true,
      requestedModel: params.requestedModel ?? true,
      hasFallbackCandidates: params.hasFallbackCandidates ?? true,
      now: NOW,
      probeThrottleKey: params.throttleKey ?? "openai",
      authRuntime: {
        getSoonestCooldownExpiry: mockedGetSoonestCooldownExpiry,
        resolveProfilesUnavailableReason: mockedResolveProfilesUnavailableReason,
      } as unknown as Parameters<typeof resolveCooldownDecision>[0]["authRuntime"],
      authStore,
      profileIds: ["openai-profile-1"],
    });
  }

  function expectOpenAiProbeSuspension(
    decision: ReturnType<typeof resolveCooldownDecision>,
    reason: "rate_limit" | "billing",
  ) {
    expect(decision).toEqual({
      type: "suspend_session",
      reason,
      leaderCandidate: OPENAI_PROBE_CANDIDATE,
    });
  }

  beforeEach(() => {
    realDateNow = Date.now;
    Date.now = vi.fn(() => NOW);
    setLoggerOverride({ level: "silent", consoleLevel: "silent" });

    // Clear throttle state between tests
    probeThrottleInternals.lastProbeAttempt.clear();

    // Default: ensureAuthProfileStore returns a fake store
    const fakeStore: AuthProfileStore = {
      version: 1,
      profiles: {},
    };
    mockedHasAnyAuthProfileStoreSource.mockReturnValue(true);
    mockedEnsureAuthProfileStore.mockReturnValue(fakeStore);

    // Default: resolveAuthProfileOrder returns profiles only for "openai" provider
    mockedResolveAuthProfileOrder.mockImplementation(({ provider }: { provider: string }) => {
      if (provider === "openai") {
        return ["openai-profile-1"];
      }
      if (provider === "anthropic") {
        return ["anthropic-profile-1"];
      }
      if (provider === "google") {
        return ["google-profile-1"];
      }
      return [];
    });
    // Default: only openai profiles are in cooldown; fallback providers are available
    mockedIsProfileInCooldown.mockImplementation((_store: AuthProfileStore, profileId: string) => {
      return profileId.startsWith("openai");
    });
    mockedResolveProfilesUnavailableReason.mockReturnValue("rate_limit");
  });

  afterEach(() => {
    Date.now = realDateNow;
    cleanupLogCapture?.();
    cleanupLogCapture = undefined;
    setLoggerOverride(null);
    resetLogger();
    sessionSuspensionMocks.suspendSession.mockClear();
    sessionSuspensionMocks.runWithDeferredSessionSuspension.mockClear();
    vi.restoreAllMocks();
  });

  it("re-probes a single-provider rate-limited primary instead of suspending", async () => {
    const cfg = makeCfg({
      agents: {
        defaults: {
          model: {
            primary: "openai/gpt-4.1-mini",
            fallbacks: [],
          },
        },
      },
    } as Partial<OpenClawConfig>);

    // Far-future cooldown with no fallback chain: the primary must still be
    // probed so a recovered rolling cap resumes work instead of staying silent
    // until blockedUntil arrives. See #90702.
    mockedGetSoonestCooldownExpiry.mockReturnValue(NOW + 6 * 24 * 60 * 60 * 1000);

    const run = vi.fn().mockResolvedValue("probed-ok");

    const result = await runWithModelFallback({
      cfg,
      provider: "openai",
      model: "gpt-4.1-mini",
      fallbacksOverride: [],
      run,
    });

    expect(result.result).toBe("probed-ok");
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith("openai", "gpt-4.1-mini", {
      allowTransientCooldownProbe: true,
      isFinalFallbackAttempt: true,
      modelRoutingProvenance: routingProvenance("openai", "gpt-4.1-mini", "initial", undefined),
    });
  });

  it("scopes probe throttling by agentDir to avoid cross-agent suppression", () => {
    const agentAKey = probeThrottleInternals.resolveProbeThrottleKey("openai", "/tmp/agent-a");
    const agentBKey = probeThrottleInternals.resolveProbeThrottleKey("openai", "/tmp/agent-b");
    probeThrottleInternals.lastProbeAttempt.set(agentAKey, NOW - 10_000);

    expectOpenAiProbeSuspension(
      resolveOpenAiCooldownDecision({
        reason: "rate_limit",
        soonest: NOW + 30 * 1000,
        throttleKey: agentAKey,
      }),
      "rate_limit",
    );
    expect(
      resolveOpenAiCooldownDecision({
        reason: "rate_limit",
        soonest: NOW + 30 * 1000,
        throttleKey: agentBKey,
      }),
    ).toEqual({ type: "attempt", reason: "rate_limit", markProbe: true });
  });

  it("decides when billing cooldowns should probe", () => {
    // Single-provider setups need periodic probes even when the billing
    // cooldown is far from expiry, otherwise topping up credits never recovers
    // without a restart.
    expect(
      resolveOpenAiCooldownDecision({
        reason: "billing",
        soonest: NOW + 30 * 60 * 1000,
        hasFallbackCandidates: false,
      }),
    ).toEqual({ type: "attempt", reason: "billing", markProbe: true });
    expect(
      resolveOpenAiCooldownDecision({
        reason: "billing",
        soonest: NOW + 60 * 1000,
      }),
    ).toEqual({ type: "attempt", reason: "billing", markProbe: true });
    expectOpenAiProbeSuspension(
      resolveOpenAiCooldownDecision({
        reason: "billing",
        soonest: NOW + 30 * 60 * 1000,
      }),
      "billing",
    );
  });

  it("does not suspend the session when fallback candidates remain", async () => {
    const cfg = makeCfg({
      agents: {
        defaults: {
          model: {
            primary: "openai/gpt-4.1-mini",
            fallbacks: ["anthropic/claude-haiku-3-5"],
          },
        },
      },
    } as Partial<OpenClawConfig>);

    // Put only OpenAI into cooldown; Anthropic is available
    mockedIsProfileInCooldown.mockImplementation((_store: AuthProfileStore, profileId: string) =>
      profileId.startsWith("openai"),
    );
    mockedGetSoonestCooldownExpiry.mockReturnValue(NOW + 30 * 60 * 1000);
    mockedResolveProfilesUnavailableReason.mockReturnValue("billing");

    const run = vi.fn().mockResolvedValue("fallback-ok");

    await runWithModelFallback({
      cfg,
      provider: "openai",
      model: "gpt-4.1-mini",
      run,
      sessionId: "test-session",
      lane: "main",
    });

    expect(sessionSuspensionMocks.suspendSession).not.toHaveBeenCalled();
  });

  it("defers embedded session suspension only while another candidate remains", async () => {
    const cfg = makeCfg({
      agents: {
        defaults: {
          model: {
            primary: "openai/gpt-4.1-mini",
            fallbacks: ["anthropic/claude-haiku-3-5"],
          },
        },
      },
    } as Partial<OpenClawConfig>);
    mockedIsProfileInCooldown.mockReturnValue(false);
    const run = vi
      .fn()
      .mockRejectedValueOnce(new Error("primary failed"))
      .mockResolvedValueOnce("fallback-ok");

    const result = await runWithModelFallback({
      cfg,
      provider: "openai",
      model: "gpt-4.1-mini",
      run,
      sessionId: "test-session",
      lane: "main",
    });

    expect(result.result).toBe("fallback-ok");
    expect(run).toHaveBeenCalledTimes(2);
    expect(sessionSuspensionMocks.runWithDeferredSessionSuspension).toHaveBeenCalledOnce();
  });

  it.each(["caller abort", "terminal throw", "terminal classified result"])(
    "settles deferred suspension for %s",
    async (mode) => {
      const { FailoverError } = await import("./failover-error.js");
      const cfg = makeCfg();
      mockedIsProfileInCooldown.mockReturnValue(false);
      const controller = new AbortController();
      const disconnect = new Error("client disconnected");
      disconnect.name = "ClientDisconnectError";
      const error =
        mode === "caller abort"
          ? disconnect
          : new AggregateError(
              [
                new FailoverError("recorded terminal stop", {
                  reason: "unknown",
                  code: "cli_max_turns",
                }),
              ],
              "wrapper",
            );
      const run = vi.fn(async () => {
        if (mode === "caller abort") {
          controller.abort(disconnect);
        }
        if (mode === "terminal classified result") {
          return "partial result";
        }
        throw error;
      });
      await expect(
        runWithModelFallback({
          cfg,
          provider: "openai",
          model: "gpt-4.1-mini",
          run,
          classifyResult: () => ({ error }),
          sessionId: "test-session",
          lane: "main",
          abortSignal: controller.signal,
        }),
      ).rejects.toBe(error);
      expect(run).toHaveBeenCalledOnce();
      expect(sessionSuspensionMocks.runWithDeferredSessionSuspension).toHaveBeenCalledOnce();
      if (mode === "caller abort") {
        expect(sessionSuspensionMocks.suspendSession).not.toHaveBeenCalled();
      } else {
        expect(sessionSuspensionMocks.suspendSession).toHaveBeenCalledExactlyOnceWith({
          cfg: {},
          sessionId: "test-session",
          reason: "quota_exhausted",
          failedProvider: "openai",
          failedModel: "gpt-4.1-mini",
        });
      }
    },
  );

  it("keeps generic no-lane terminal suspension unbound", async () => {
    const cfg = makeCfg({
      agents: {
        defaults: {
          model: {
            primary: "openai/gpt-4.1-mini",
            fallbacks: ["anthropic/claude-haiku-3-5"],
          },
        },
      },
    } as Partial<OpenClawConfig>);

    // Both providers in cooldown
    mockedIsProfileInCooldown.mockReturnValue(true);
    mockedGetSoonestCooldownExpiry.mockReturnValue(NOW + 30 * 60 * 1000);
    mockedResolveProfilesUnavailableReason.mockReturnValue("billing");
    mockedResolveAuthProfileOrder.mockImplementation(({ provider }: { provider: string }) => {
      if (provider === "openai") {
        return ["openai-profile-1"];
      }
      if (provider === "anthropic") {
        return ["anthropic-profile-1"];
      }
      return [];
    });

    // Throttle primary probe so billing records terminal session suspension.
    probeThrottleInternals.lastProbeAttempt.set("openai", NOW - 10_000);

    const run = vi.fn().mockResolvedValue("should-not-run");

    await expect(
      runWithModelFallback({
        cfg,
        provider: "openai",
        model: "gpt-4.1-mini",
        run,
        sessionId: "test-session",
      }),
    ).rejects.toThrow();

    expect(sessionSuspensionMocks.suspendSession).toHaveBeenCalledWith(
      expect.objectContaining({
        failedProvider: "anthropic",
      }),
    );
    expect(sessionSuspensionMocks.suspendSession).not.toHaveBeenCalledWith(
      expect.objectContaining({ failedProvider: "openai" }),
    );
    expect(sessionSuspensionMocks.suspendSession.mock.calls[0]?.[0]).not.toHaveProperty("laneId");
  });

  it("records the final candidate when later candidates cannot run", async () => {
    const cfg = makeCfg({
      agents: {
        defaults: {
          model: {
            primary: "openai/gpt-4.1-mini",
            fallbacks: ["anthropic/claude-haiku-3-5"],
          },
        },
      },
    } as Partial<OpenClawConfig>);
    mockedIsProfileInCooldown.mockImplementation((_store: AuthProfileStore, profileId: string) =>
      profileId.startsWith("anthropic"),
    );
    mockedGetSoonestCooldownExpiry.mockReturnValue(NOW + 30 * 60 * 1000);
    mockedResolveProfilesUnavailableReason.mockReturnValue("billing");
    mockedResolveAuthProfileOrder.mockImplementation(({ provider }: { provider: string }) => [
      `${provider}-profile-1`,
    ]);
    const run = vi.fn().mockRejectedValueOnce(new Error("primary failed"));

    await expect(
      runWithModelFallback({
        cfg,
        provider: "openai",
        model: "gpt-4.1-mini",
        run,
        sessionId: "test-session",
      }),
    ).rejects.toThrow();

    expect(run).toHaveBeenCalledOnce();
    expect(sessionSuspensionMocks.suspendSession).toHaveBeenCalledWith(
      expect.objectContaining({
        failedProvider: "anthropic",
      }),
    );
    expect(sessionSuspensionMocks.suspendSession.mock.calls.at(-1)?.[0]).not.toHaveProperty(
      "laneId",
    );
  });

  it("restores deferred suspension when a later harness precheck fails", async () => {
    const cfg = makeCfg({
      agents: {
        defaults: {
          model: {
            primary: "openai/gpt-4.1-mini",
            fallbacks: ["anthropic/claude-haiku-3-5"],
          },
        },
      },
    } as Partial<OpenClawConfig>);
    mockedIsProfileInCooldown.mockReturnValue(false);
    const run = vi.fn().mockRejectedValueOnce(new Error("primary failed"));

    await expect(
      runWithModelFallback({
        cfg,
        provider: "openai",
        model: "gpt-4.1-mini",
        sessionId: "test-session",
        resolveAgentHarnessRuntimeOverride: (provider) =>
          provider === "anthropic" ? "missing-strict-harness" : undefined,
        prepareAgentHarnessRuntime: () => undefined,
        run,
      }),
    ).rejects.toThrow('Requested agent harness "missing-strict-harness" is not registered.');

    expect(run).toHaveBeenCalledOnce();
    expect(sessionSuspensionMocks.suspendSession).toHaveBeenCalledWith(
      expect.objectContaining({
        failedProvider: "openai",
      }),
    );
    expect(sessionSuspensionMocks.suspendSession.mock.calls.at(-1)?.[0]).not.toHaveProperty(
      "laneId",
    );
  });
});

describe("runWithModelFallback – scrapeable failover metric", () => {
  const NOW = 1_700_000_000_000;
  let realDateNow: () => number;
  let failoverEvents: DiagnosticFailoverEvent[];
  let unsubscribe: (() => void) | undefined;

  beforeEach(() => {
    realDateNow = Date.now;
    Date.now = vi.fn(() => NOW);
    // Silent logger proves the metric fires independent of the decision-log
    // gate: the fleet runs client-owned fallback, so the series must not depend
    // on warn-level logging being enabled.
    setLoggerOverride({ level: "silent", consoleLevel: "silent" });
    probeThrottleInternals.lastProbeAttempt.clear();

    mockedHasAnyAuthProfileStoreSource.mockReturnValue(true);
    mockedEnsureAuthProfileStore.mockReturnValue({ version: 1, profiles: {} });
    mockedResolveAuthProfileOrder.mockImplementation(({ provider }: { provider: string }) =>
      provider === "openai" ? ["openai-profile-1"] : [`${provider}-profile-1`],
    );
    // No provider in cooldown: force real run() failures to drive the chain.
    mockedIsProfileInCooldown.mockReturnValue(false);
    mockedResolveProfilesUnavailableReason.mockReturnValue("rate_limit");

    resetFallbackSkipCacheForTest();
    failoverEvents = [];
    unsubscribe = onInternalDiagnosticEvent((event) => {
      if (event.type === "model.failover") {
        failoverEvents.push(event);
      }
    });
  });

  afterEach(() => {
    Date.now = realDateNow;
    unsubscribe?.();
    unsubscribe = undefined;
    resetFallbackSkipCacheForTest();
    setLoggerOverride(null);
    resetLogger();
    vi.restoreAllMocks();
  });

  const crossBackendCfg = () =>
    makeCfg({
      agents: {
        defaults: {
          model: {
            primary: "openai/gpt-4.1-mini",
            fallbacks: ["anthropic/claude-haiku-3-5"],
          },
        },
      },
    } as Partial<OpenClawConfig>);

  it("emits a next_fallback then succeeded event when a fallback recovers", async () => {
    const run = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error("primary 429"), { status: 429 }))
      .mockResolvedValue("fallback-ok");

    const result = await runWithModelFallback({
      cfg: crossBackendCfg(),
      provider: "openai",
      model: "gpt-4.1-mini",
      sessionId: "test-session",
      lane: "main",
      run,
    });

    expect(result.result).toBe("fallback-ok");
    const outcomes = failoverEvents.map((event) => event.outcome);
    expect(outcomes).toEqual(["next_fallback", "succeeded"]);

    const nextFallback = expectDefined(failoverEvents[0], "next_fallback event");
    expect(nextFallback.fromProvider).toBe("openai");
    expect(nextFallback.toProvider).toBe("anthropic");
    expect(nextFallback.cascadeDepth).toBe(1);

    const succeeded = expectDefined(failoverEvents[1], "succeeded event");
    expect(succeeded.fromProvider).toBe("openai");
    expect(succeeded.toProvider).toBe("anthropic");
    expect(succeeded.cascadeDepth).toBe(2);
  });

  it("emits a chain_exhausted event when every candidate fails (even with logging off)", async () => {
    const run = vi.fn().mockRejectedValue(Object.assign(new Error("all down"), { status: 429 }));

    await expect(
      runWithModelFallback({
        cfg: crossBackendCfg(),
        provider: "openai",
        model: "gpt-4.1-mini",
        sessionId: "test-session",
        lane: "main",
        run,
      }),
    ).rejects.toThrow();

    const exhausted = failoverEvents.find((event) => event.outcome === "chain_exhausted");
    expect(exhausted).toBeDefined();
    expect(exhausted?.fromProvider).toBe("anthropic");
    expect(exhausted?.toModel).toBeUndefined();
    expect(exhausted?.cascadeDepth).toBe(2);
    // The last candidate has no next candidate, so exactly one exhaustion event.
    expect(failoverEvents.filter((event) => event.outcome === "chain_exhausted")).toHaveLength(1);
  });

  it("emits no failover metric when the primary succeeds without any prior failure", async () => {
    const run = vi.fn().mockResolvedValue("primary-ok");

    const result = await runWithModelFallback({
      cfg: crossBackendCfg(),
      provider: "openai",
      model: "gpt-4.1-mini",
      sessionId: "test-session",
      lane: "main",
      run,
    });

    expect(result.result).toBe("primary-ok");
    // A clean first-attempt success is not a failover/recovery — no series.
    expect(failoverEvents).toHaveLength(0);
  });

  it("emits a terminal chain_exhausted event when the final candidate is skipped, not hard-failed", async () => {
    // Primary hard-fails (emits next_fallback), then the sole fallback is in the
    // session skip cache and is `continue`d past with no hard failure. Without
    // the post-loop terminal emit the `exhausted` alert would miss this
    // unavailable-chain outcome, so exactly one chain_exhausted must fire.
    mockedIsProfileInCooldown.mockReturnValue(false);
    markFallbackCandidateSkipped({
      sessionId: "test-session",
      provider: "anthropic",
      model: "claude-haiku-3-5",
      // Must match what resolveAuthProfileOrder resolves for anthropic below
      // (mocked to `${provider}-profile-1`), or the skip-cache lookup's scope
      // check misses and the fallback runs instead of being skipped.
      authScope: "anthropic-profile-1",
      reason: "auth",
      now: NOW,
      ttlMs: 60_000,
    });

    const run = vi.fn().mockRejectedValue(Object.assign(new Error("primary 429"), { status: 429 }));

    await expect(
      runWithModelFallback({
        cfg: crossBackendCfg(),
        provider: "openai",
        model: "gpt-4.1-mini",
        sessionId: "test-session",
        lane: "main",
        run,
      }),
    ).rejects.toThrow();

    // Primary hard-failed and advanced; the skipped fallback was never invoked.
    expect(run).toHaveBeenCalledTimes(1);
    const outcomes = failoverEvents.map((event) => event.outcome);
    expect(outcomes).toContain("next_fallback");
    const exhausted = failoverEvents.filter((event) => event.outcome === "chain_exhausted");
    expect(exhausted).toHaveLength(1);
    expect(exhausted[0]?.cascadeDepth).toBe(2);
  });

  it("emits a terminal chain_exhausted event when the final candidate throws an unclassified error", async () => {
    // A non-failover error on the last candidate rethrows before the post-loop
    // emit, so that early-throw exit must record its own terminal series or the
    // `exhausted` alert misses it. Single-candidate chain keeps it the last.
    mockedIsProfileInCooldown.mockReturnValue(false);

    const run = vi.fn().mockRejectedValue(new Error("totally unclassified boom"));

    await expect(
      runWithModelFallback({
        cfg: makeCfg({
          agents: { defaults: { model: { primary: "openai/gpt-4.1-mini" } } },
        } as Partial<OpenClawConfig>),
        provider: "openai",
        model: "gpt-4.1-mini",
        sessionId: "test-session",
        lane: "main",
        run,
      }),
    ).rejects.toThrow("totally unclassified boom");

    const exhausted = failoverEvents.filter((event) => event.outcome === "chain_exhausted");
    expect(exhausted).toHaveLength(1);
    expect(exhausted[0]?.fromProvider).toBe("openai");
    expect(exhausted[0]?.cascadeDepth).toBe(1);
  });
});
