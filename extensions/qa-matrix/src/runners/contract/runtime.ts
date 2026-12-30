// Qa Matrix plugin module implements runtime behavior.
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { appendQaLiveLaneIssue as appendLiveLaneIssue } from "openclaw/plugin-sdk/qa-runtime";
import type { QaProviderModeInput } from "../../run-config.js";
import {
  buildMatrixQaConfig,
  buildMatrixQaConfigSnapshot,
  summarizeMatrixQaConfigSnapshot,
} from "../../substrate/config.js";
import { resolveMatrixQaModels } from "./model-selection.js";
import {
  buildMatrixQaGatewayConfigKey,
  getMatrixQaScenarioRestartReadyTimeoutMs,
  isMatrixAccountReady,
  patchMatrixQaGatewayConfig,
  resolveMatrixQaGatewayModels,
  resolveMatrixQaOutputDir,
  scheduleMatrixQaScenariosInCatalogOrder,
  selectMatrixQaCanaryProviderMode,
  startMatrixQaFaultProxyForHarness,
  startMatrixQaLiveLaneGateway,
  waitForMatrixChannelReady,
  type MatrixQaGatewaySelection,
} from "./runtime.gateway-lifecycle.js";
import { prepareMatrixQaLiveRun, finalizeMatrixQaLiveRun } from "./runtime.live-run-lifecycle.js";
import {
  cleanupMatrixQaResource,
  createMatrixQaRunDeadline,
  formatMatrixQaDurationMs,
  measureMatrixQaStep,
  remainingMatrixQaRunMs,
  resolveMatrixQaCanaryTimeoutMs,
  shouldWriteMatrixQaProgress,
  summarizeMatrixQaGatewayStderrLog,
  withMatrixQaRunDeadline,
  writeMatrixQaProgress,
} from "./runtime.progress-and-timeouts.js";
import {
  buildMatrixQaScenarioConfigEntry,
  buildMatrixQaScenarioResult,
  buildMatrixQaSummary,
  type MatrixQaRunResult,
} from "./runtime.summary.js";
import {
  MATRIX_QA_SCENARIOS,
  buildMatrixReplyDetails,
  findMatrixQaScenarios,
  runMatrixQaCanary,
  runMatrixQaScenario,
} from "./scenarios.js";

export async function runMatrixQaLive(params: {
  fastMode?: boolean;
  failFast?: boolean;
  outputDir?: string;
  primaryModel?: string;
  profile?: string;
  providerMode?: QaProviderModeInput;
  repoRoot?: string;
  scenarioIds?: string[];
  sutAccountId?: string;
  alternateModel?: string;
}): Promise<MatrixQaRunResult> {
  const prepared = await prepareMatrixQaLiveRun(params);
  const {
    repoRoot,
    outputDir,
    defaultModels,
    sutAccountId,
    observedEvents,
    includeObservedEventContent,
    startedAtDate,
    startedAt,
    runStartedAtMs,
    runDeadline,
    harnessBootMs,
    harness,
    faultProxy,
    provisioningMs,
    provisioning,
    checks,
    differentialProbe,
    scenarioResults,
    cleanupErrors,
    syncState,
    syncStreams,
    scenarioTimings,
    gatewayConfigParams,
    defaultConfigSnapshot,
    scenarioConfigSnapshots,
    scheduledScenarios,
  } = prepared;
  let {
    canaryArtifact,
    gatewayHarness,
    gatewayHarnessKey,
    preservedGatewayDebugDirPath,
    canaryFailed,
    canaryMs,
    initialGatewayBootMs,
    scenarioGatewayBootMs,
    scenarioRestartGatewayMs,
    scenarioTransportInterruptMs,
  } = prepared;

  matrixQaExecution: try {
    if (params.failFast && !differentialProbe) {
      writeMatrixQaProgress("fail-fast stop");
      break matrixQaExecution;
    }
    harness.recording.setScenarioId("canary");
    const ensureGatewayHarness = async (selection: MatrixQaGatewaySelection = {}) => {
      const models = resolveMatrixQaGatewayModels({
        defaultModels,
        providerMode: selection.providerMode,
      });
      const overrides = selection.overrides;
      const nextKey = buildMatrixQaGatewayConfigKey({
        models,
        overrides,
      });
      if (gatewayHarness && gatewayHarnessKey === nextKey) {
        return {
          durationMs: 0,
          harness: gatewayHarness,
        };
      }
      if (gatewayHarness) {
        await cleanupMatrixQaResource({
          label: "Matrix live gateway cleanup before config switch",
          action: () => gatewayHarness!.stop(),
        });
        gatewayHarness = null;
        gatewayHarnessKey = nextKey;
      }
      writeMatrixQaProgress("gateway boot start");
      const { durationMs, result: started } = await measureMatrixQaStep(() =>
        withMatrixQaRunDeadline(runDeadline, "Matrix gateway boot", async () => {
          const nextHarness = await startMatrixQaLiveLaneGateway({
            repoRoot,
            transport: {
              requiredPluginIds: [],
              createGatewayConfig: () => ({}),
            },
            transportBaseUrl: "http://127.0.0.1:43123",
            providerMode: models.providerMode,
            primaryModel: models.primaryModel,
            alternateModel: models.alternateModel,
            // Mock model routing still uses OpenAI's image and audio capability contracts.
            enabledPluginIds: models.providerMode === "mock-openai" ? ["openai"] : undefined,
            fastMode: params.fastMode,
            controlUiEnabled: false,
            mutateConfig: (cfg) => {
              const matrixConfig = buildMatrixQaConfig(cfg, {
                ...gatewayConfigParams,
                overrides,
              });
              if (models.providerMode !== "mock-openai") {
                return matrixConfig;
              }
              return {
                ...matrixConfig,
                agents: {
                  ...matrixConfig.agents,
                  defaults: {
                    ...matrixConfig.agents?.defaults,
                    imageGenerationModel: { primary: "openai/gpt-image-1" },
                  },
                },
              };
            },
          });
          await waitForMatrixChannelReady(nextHarness.gateway, sutAccountId);
          return nextHarness;
        }),
      );
      writeMatrixQaProgress(`gateway boot done ${formatMatrixQaDurationMs(durationMs)}`);
      gatewayHarness = started;
      gatewayHarnessKey = nextKey;
      return {
        durationMs,
        harness: started,
      };
    };

    {
      const ensured = await ensureGatewayHarness({
        providerMode: selectMatrixQaCanaryProviderMode(scheduledScenarios),
      });
      gatewayHarness = ensured.harness;
      initialGatewayBootMs = ensured.durationMs;
    }
    checks.push({
      name: "Matrix channel ready",
      status: "pass",
      details: `accountId: ${sutAccountId}\nuserId: ${provisioning.sut.userId}`,
    });

    try {
      writeMatrixQaProgress("canary start");
      const canaryMeasured = await measureMatrixQaStep(() =>
        withMatrixQaRunDeadline(runDeadline, "Matrix canary", () =>
          runMatrixQaCanary({
            baseUrl: harness.baseUrl,
            driverAccessToken: provisioning.driver.accessToken,
            observedEvents,
            roomId: provisioning.roomId,
            syncState,
            syncStreams,
            sutUserId: provisioning.sut.userId,
            timeoutMs: resolveMatrixQaCanaryTimeoutMs(),
          }),
        ),
      );
      canaryMs = canaryMeasured.durationMs;
      const canary = canaryMeasured.result;
      canaryArtifact = {
        driverEventId: canary.driverEventId,
        reply: canary.reply,
        token: canary.token,
      };
      checks.push({
        name: "Matrix canary",
        status: "pass",
        details: buildMatrixReplyDetails("reply", canary.reply).join("\n"),
      });
      writeMatrixQaProgress(`canary pass ${formatMatrixQaDurationMs(canaryMeasured.durationMs)}`);
    } catch (error) {
      canaryFailed = true;
      checks.push({
        name: "Matrix canary",
        status: "fail",
        details: formatErrorMessage(error),
      });
      writeMatrixQaProgress(`canary fail ${formatErrorMessage(error)}`);
    }

    if (!canaryFailed) {
      for (const { scenario, originalIndex } of scheduledScenarios) {
        harness.recording.setScenarioId(scenario.id);
        const { entry: scenarioConfigEntry, summary: scenarioConfigSummary } =
          buildMatrixQaScenarioConfigEntry({
            gatewayConfigParams,
            scenario,
          });
        scenarioConfigSnapshots[originalIndex] = scenarioConfigEntry;
        let gatewayBootMs = 0;
        let gatewayRestartMs = 0;
        let transportInterruptMs = 0;
        try {
          writeMatrixQaProgress(`scenario start ${scenario.id}`);
          const scenarioGateway = await ensureGatewayHarness({
            overrides: scenario.configOverrides,
            providerMode: scenario.providerMode,
          });
          gatewayBootMs = scenarioGateway.durationMs;
          scenarioGatewayBootMs += gatewayBootMs;
          const measuredScenario = await measureMatrixQaStep(() =>
            withMatrixQaRunDeadline(runDeadline, `Matrix scenario ${scenario.id}`, () =>
              runMatrixQaScenario(scenario, {
                baseUrl: harness.baseUrl,
                canary: canaryArtifact,
                driverAccessToken: provisioning.driver.accessToken,
                driverDeviceId: provisioning.driver.deviceId,
                driverPassword: provisioning.driver.password,
                driverUserId: provisioning.driver.userId,
                faultProxyObserver: harness.recording,
                faultProxyTargetBaseUrl: harness.upstreamBaseUrl,
                installFaultRule: (rule) => harness.recording.installFaultRule(rule),
                interruptTransport: async () => {
                  writeMatrixQaProgress(`transport interrupt start ${scenario.id}`);
                  const measuredInterrupt = await measureMatrixQaStep(async () => {
                    await harness.restartService();
                    await waitForMatrixChannelReady(scenarioGateway.harness.gateway, sutAccountId, {
                      timeoutMs: 90_000,
                    });
                  });
                  transportInterruptMs += measuredInterrupt.durationMs;
                  scenarioTransportInterruptMs += measuredInterrupt.durationMs;
                  writeMatrixQaProgress(
                    `transport interrupt done ${scenario.id} ${formatMatrixQaDurationMs(measuredInterrupt.durationMs)}`,
                  );
                },
                observedEvents,
                observerAccessToken: provisioning.observer.accessToken,
                observerDeviceId: provisioning.observer.deviceId,
                observerPassword: provisioning.observer.password,
                observerUserId: provisioning.observer.userId,
                gatewayRuntimeEnv: scenarioGateway.harness.gateway.runtimeEnv,
                gatewayStateDir: scenarioGateway.harness.gateway.runtimeEnv?.OPENCLAW_STATE_DIR,
                gatewayWorkspaceDir: scenarioGateway.harness.gateway.workspaceDir,
                gatewayCall: async (method, paramsLocal, opts) =>
                  await scenarioGateway.harness.gateway.call(method, paramsLocal ?? {}, opts),
                outputDir,
                registrationToken: harness.registrationToken,
                restartGateway: async () => {
                  if (!gatewayHarness) {
                    throw new Error("Matrix restart scenario requires a live gateway");
                  }
                  writeMatrixQaProgress(`gateway restart start ${scenario.id}`);
                  const measuredRestart = await measureMatrixQaStep(async () => {
                    await scenarioGateway.harness.gateway.restart();
                    await waitForMatrixChannelReady(scenarioGateway.harness.gateway, sutAccountId, {
                      timeoutMs: getMatrixQaScenarioRestartReadyTimeoutMs(scenario),
                    });
                  });
                  gatewayRestartMs += measuredRestart.durationMs;
                  scenarioRestartGatewayMs += measuredRestart.durationMs;
                  writeMatrixQaProgress(
                    `gateway restart done ${scenario.id} ${formatMatrixQaDurationMs(measuredRestart.durationMs)}`,
                  );
                },
                restartGatewayAfterStateMutation: async (mutateState, opts) => {
                  if (!gatewayHarness) {
                    throw new Error(
                      "Matrix persisted-state restart scenario requires a live gateway",
                    );
                  }
                  const restartAfterStateMutation =
                    scenarioGateway.harness.gateway.restartAfterStateMutation;
                  if (!restartAfterStateMutation) {
                    throw new Error(
                      "Matrix persisted-state restart scenario requires a hard restart callback",
                    );
                  }
                  writeMatrixQaProgress(`gateway hard restart start ${scenario.id}`);
                  const measuredRestart = await measureMatrixQaStep(async () => {
                    await restartAfterStateMutation(mutateState);
                    await waitForMatrixChannelReady(
                      scenarioGateway.harness.gateway,
                      opts?.waitAccountId ?? sutAccountId,
                      {
                        timeoutMs:
                          opts?.timeoutMs ?? getMatrixQaScenarioRestartReadyTimeoutMs(scenario),
                      },
                    );
                  });
                  gatewayRestartMs += measuredRestart.durationMs;
                  scenarioRestartGatewayMs += measuredRestart.durationMs;
                  writeMatrixQaProgress(
                    `gateway hard restart done ${scenario.id} ${formatMatrixQaDurationMs(measuredRestart.durationMs)}`,
                  );
                },
                restartGatewayWithQueuedMessage: async (queueMessage) => {
                  if (!gatewayHarness) {
                    throw new Error("Matrix restart catchup scenario requires a live gateway");
                  }
                  writeMatrixQaProgress(`gateway restart+queue start ${scenario.id}`);
                  const measuredRestart = await measureMatrixQaStep(async () => {
                    await scenarioGateway.harness.gateway.restart();
                    await sleep(250);
                    await queueMessage();
                    await waitForMatrixChannelReady(scenarioGateway.harness.gateway, sutAccountId, {
                      timeoutMs: getMatrixQaScenarioRestartReadyTimeoutMs(scenario),
                    });
                  });
                  gatewayRestartMs += measuredRestart.durationMs;
                  scenarioRestartGatewayMs += measuredRestart.durationMs;
                  writeMatrixQaProgress(
                    `gateway restart+queue done ${scenario.id} ${formatMatrixQaDurationMs(measuredRestart.durationMs)}`,
                  );
                },
                roomId: provisioning.roomId,
                sutAccountId,
                sutAccessToken: provisioning.sut.accessToken,
                sutDeviceId: provisioning.sut.deviceId,
                sutPassword: provisioning.sut.password,
                syncState,
                syncStreams,
                sutUserId: provisioning.sut.userId,
                timeoutMs: scenario.timeoutMs,
                topology: provisioning.topology,
                patchGatewayConfig: async (patch, opts) => {
                  await patchMatrixQaGatewayConfig({
                    gateway: scenarioGateway.harness.gateway,
                    patch,
                    replacePaths: opts?.replacePaths,
                    restartDelayMs: opts?.restartDelayMs,
                  });
                },
                waitGatewayAccountReady: async (accountId, opts) => {
                  await waitForMatrixChannelReady(scenarioGateway.harness.gateway, accountId, {
                    timeoutMs:
                      opts?.timeoutMs ?? getMatrixQaScenarioRestartReadyTimeoutMs(scenario),
                  });
                },
              }),
            ),
          );
          const result = measuredScenario.result;
          scenarioTimings[originalIndex] = {
            durationMs: measuredScenario.durationMs,
            gatewayBootMs,
            gatewayRestartMs,
            id: scenario.id,
            title: scenario.title,
            transportInterruptMs,
          };
          scenarioResults[originalIndex] = buildMatrixQaScenarioResult({
            artifacts: result.artifacts,
            configSummary: scenarioConfigSummary,
            details: result.details,
            scenario,
            status: "pass",
          });
          writeMatrixQaProgress(
            `scenario pass ${scenario.id} ${formatMatrixQaDurationMs(measuredScenario.durationMs)}`,
          );
        } catch (error) {
          scenarioTimings[originalIndex] = {
            durationMs: 0,
            gatewayBootMs,
            gatewayRestartMs,
            id: scenario.id,
            title: scenario.title,
            transportInterruptMs,
          };
          scenarioResults[originalIndex] = buildMatrixQaScenarioResult({
            configSummary: scenarioConfigSummary,
            details: formatErrorMessage(error),
            scenario,
            status: "fail",
          });
          writeMatrixQaProgress(`scenario fail ${scenario.id} ${formatErrorMessage(error)}`);
          if (params.failFast) {
            writeMatrixQaProgress("fail-fast stop");
            break;
          }
        }
      }
    }
  } finally {
    harness.recording.setScenarioId("cleanup");
    if (gatewayHarness) {
      try {
        const shouldPreserveGatewayDebugArtifacts =
          scenarioResults.some((scenario) => scenario?.status === "fail") || canaryFailed;
        preservedGatewayDebugDirPath = shouldPreserveGatewayDebugArtifacts
          ? path.join(outputDir, "gateway-debug")
          : undefined;
        await cleanupMatrixQaResource({
          label: "Matrix live gateway cleanup",
          action: () =>
            gatewayHarness!.stop(
              preservedGatewayDebugDirPath
                ? { preserveToDir: preservedGatewayDebugDirPath }
                : undefined,
            ),
        });
      } catch (error) {
        appendLiveLaneIssue(cleanupErrors, "live gateway cleanup", error);
      }
    }
    try {
      await cleanupMatrixQaResource({
        label: "Matrix homeserver fault proxy cleanup",
        action: () => faultProxy.stop(),
      });
    } catch (error) {
      appendLiveLaneIssue(cleanupErrors, "Matrix fault proxy cleanup", error);
    }
    try {
      await cleanupMatrixQaResource({
        label: "Matrix homeserver cleanup",
        action: () => harness.stop(),
        recovery: harness.stopCommand,
      });
    } catch (error) {
      appendLiveLaneIssue(cleanupErrors, "Matrix harness cleanup", error);
    }
  }

  return await finalizeMatrixQaLiveRun({
    canaryArtifact,
    checks,
    cleanupErrors,
    defaultConfigSnapshot,
    differentialProbe,
    harness,
    harnessBootMs,
    includeObservedEventContent,
    initialGatewayBootMs,
    canaryMs,
    observedEvents,
    outputDir,
    preservedGatewayDebugDirPath,
    profile: params.profile,
    provisioning,
    provisioningMs,
    runStartedAtMs,
    scenarioConfigSnapshots,
    scenarioGatewayBootMs,
    scenarioRestartGatewayMs,
    scenarioResults,
    scenarioTimings,
    scenarioTransportInterruptMs,
    startedAt,
    startedAtDate,
    sutAccountId,
  });
}

export const testing = {
  buildMatrixQaSummary,
  getMatrixQaScenarioRestartReadyTimeoutMs,
  scheduleMatrixQaScenariosInCatalogOrder,
  selectMatrixQaCanaryProviderMode,
  resolveMatrixQaGatewayModels,
  MATRIX_QA_SCENARIOS,
  buildMatrixQaConfig,
  buildMatrixQaConfigSnapshot,
  createMatrixQaRunDeadline,
  findMatrixQaScenarios,
  isMatrixAccountReady,
  patchMatrixQaGatewayConfig,
  remainingMatrixQaRunMs,
  resolveMatrixQaOutputDir,
  resolveMatrixQaCanaryTimeoutMs,
  resolveMatrixQaModels,
  shouldWriteMatrixQaProgress,
  startMatrixQaFaultProxyForHarness,
  summarizeMatrixQaGatewayStderrLog,
  summarizeMatrixQaConfigSnapshot,
  waitForMatrixChannelReady,
  withMatrixQaRunDeadline,
};
export { testing as __testing };
