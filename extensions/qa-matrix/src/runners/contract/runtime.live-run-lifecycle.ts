// Qa Matrix plugin module implements the live-run setup and finalization phases surrounding
// the scenario execution loop. The execution loop itself stays in runtime.ts because its
// closures mutate a large set of shared local state (gateway harness, timings, results) that
// is only safe to thread through as live bindings, not as values copied across a module
// boundary mid-run.
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { QaReportCheck } from "openclaw/plugin-sdk/qa-runtime";
import {
  buildQaLiveLaneArtifactsError as buildLiveLaneArtifactsError,
  renderQaMarkdownReport,
} from "openclaw/plugin-sdk/qa-runtime";
import type { QaProviderModeInput } from "../../run-config.js";
import { buildMatrixQaObservedEventsArtifact } from "../../substrate/artifacts.js";
import { provisionMatrixQaRoom } from "../../substrate/client.js";
import {
  buildMatrixQaConfigSnapshot,
  summarizeMatrixQaConfigSnapshot,
  type MatrixQaConfigSnapshot,
} from "../../substrate/config.js";
import {
  runMatrixQaDifferentialProbe,
  type MatrixQaDifferentialProbeResult,
} from "../../substrate/differential-probe.js";
import type { MatrixQaObservedEvent } from "../../substrate/events.js";
import { startMatrixQaHarness } from "../../substrate/harness.runtime.js";
import { resolveMatrixQaModels } from "./model-selection.js";
import {
  resolveMatrixQaOutputDir,
  scheduleMatrixQaScenariosInCatalogOrder,
  startMatrixQaFaultProxyForHarness,
  type MatrixQaLiveLaneGatewayHarness,
} from "./runtime.gateway-lifecycle.js";
import {
  cleanupMatrixQaResource,
  createMatrixQaRunDeadline,
  formatMatrixQaDurationMs,
  measureMatrixQaStep,
  readMatrixQaGatewayDebugSummary,
  withMatrixQaRunDeadline,
  writeMatrixQaProgress,
} from "./runtime.progress-and-timeouts.js";
import {
  buildMatrixQaSummary,
  type MatrixQaArtifactPaths,
  type MatrixQaRunResult,
  type MatrixQaScenarioConfigEntry,
  type MatrixQaScenarioResult,
  type MatrixQaScenarioTiming,
  type MatrixQaTimings,
} from "./runtime.summary.js";
import type { MatrixQaSyncStreams } from "./scenario-runtime-shared.js";
import {
  buildMatrixQaTopologyForScenarios,
  findMatrixQaScenarios,
  type MatrixQaCanaryArtifact,
} from "./scenarios.js";

export async function prepareMatrixQaLiveRun(params: {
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
}) {
  const repoRoot = path.resolve(params.repoRoot ?? process.cwd());
  const outputDir = resolveMatrixQaOutputDir({ outputDir: params.outputDir, repoRoot });
  await fs.mkdir(outputDir, { recursive: true });

  const defaultModels = resolveMatrixQaModels({
    providerMode: params.providerMode,
    primaryModel: params.primaryModel,
    alternateModel: params.alternateModel,
  });
  const { providerMode } = defaultModels;
  const sutAccountId = params.sutAccountId?.trim() || "sut";
  const scenarios = findMatrixQaScenarios(params.scenarioIds, params.profile);
  const runSuffix = randomUUID().slice(0, 8);
  const topology = buildMatrixQaTopologyForScenarios({
    defaultRoomName: `OpenClaw Matrix QA ${runSuffix}`,
    scenarios,
  });
  const observedEvents: MatrixQaObservedEvent[] = [];
  const includeObservedEventContent = process.env.OPENCLAW_QA_MATRIX_CAPTURE_CONTENT === "1";
  const startedAtDate = new Date();
  const startedAt = startedAtDate.toISOString();
  const runStartedAtMs = Date.now();
  const runDeadline = createMatrixQaRunDeadline();
  writeMatrixQaProgress(
    `suite start scenarios=${scenarios.length} profile=${params.profile?.trim() || "all"} provider=${providerMode} output=${outputDir} timeout=${formatMatrixQaDurationMs(runDeadline.timeoutMs)}`,
  );

  const { durationMs: harnessBootMs, result: harness } = await measureMatrixQaStep(() =>
    withMatrixQaRunDeadline(runDeadline, "Matrix harness boot", () =>
      startMatrixQaHarness({
        outputDir: path.join(outputDir, "matrix-harness"),
        repoRoot,
      }),
    ),
  );
  writeMatrixQaProgress(
    `harness ready ${formatMatrixQaDurationMs(harnessBootMs)} baseUrl=${harness.baseUrl}`,
  );
  const faultProxy = await startMatrixQaFaultProxyForHarness({
    harness,
  });
  const { durationMs: provisioningMs, result: provisioning } = await (async () => {
    try {
      return await measureMatrixQaStep(() =>
        withMatrixQaRunDeadline(runDeadline, "Matrix topology provisioning", () =>
          provisionMatrixQaRoom({
            baseUrl: harness.baseUrl,
            driverLocalpart: `qa-driver-${runSuffix}`,
            observerLocalpart: `qa-observer-${runSuffix}`,
            registrationToken: harness.registrationToken,
            roomName: `OpenClaw Matrix QA ${runSuffix}`,
            sutLocalpart: `qa-sut-${runSuffix}`,
            topology,
          }),
        ),
      );
    } catch (error) {
      await cleanupMatrixQaResource({
        label: "Matrix homeserver cleanup after provisioning failure",
        action: () => harness.stop(),
        recovery: harness.stopCommand,
      }).catch(() => {});
      await faultProxy.stop().catch(() => {});
      throw error;
    }
  })();
  writeMatrixQaProgress(
    `topology ready ${formatMatrixQaDurationMs(provisioningMs)} rooms=${provisioning.topology.rooms.length}`,
  );
  const checks: QaReportCheck[] = [
    {
      name: "Matrix harness ready",
      status: "pass",
      details: [
        `image: ${harness.image}`,
        `baseUrl: ${harness.baseUrl}`,
        `serverName: ${harness.serverName}`,
        `roomId: ${provisioning.roomId}`,
        `roomCount: ${provisioning.topology.rooms.length}`,
      ].join("\n"),
    },
  ];
  harness.recording.setScenarioId("matrix-qa-v1-probe");
  let differentialProbe: MatrixQaDifferentialProbeResult | undefined;
  try {
    differentialProbe = await withMatrixQaRunDeadline(
      runDeadline,
      "Matrix differential probe",
      () =>
        runMatrixQaDifferentialProbe({
          accessToken: provisioning.driver.accessToken,
          baseUrl: harness.baseUrl,
          roomId: provisioning.roomId,
          userId: provisioning.driver.userId,
        }),
    );
    checks.push({ name: "Matrix differential probe", status: "pass" });
  } catch (error) {
    checks.push({
      details: error instanceof Error ? error.message : String(error),
      name: "Matrix differential probe",
      status: "fail",
    });
  }
  const scenarioResults: Array<MatrixQaScenarioResult | undefined> = Array.from({
    length: scenarios.length,
  });
  const cleanupErrors: string[] = [];
  const syncState: { driver?: string; observer?: string } = {};
  const syncStreams: MatrixQaSyncStreams = {};
  const scenarioTimings: MatrixQaScenarioTiming[] = [];
  const gatewayConfigParams = {
    driverAccessToken: provisioning.driver.accessToken,
    driverUserId: provisioning.driver.userId,
    homeserver: faultProxy.baseUrl,
    observerAccessToken: provisioning.observer.accessToken,
    observerUserId: provisioning.observer.userId,
    sutAccessToken: provisioning.sut.accessToken,
    sutAccountId,
    sutDeviceId: provisioning.sut.deviceId,
    sutUserId: provisioning.sut.userId,
    topology: provisioning.topology,
  };
  const defaultConfigSnapshot = buildMatrixQaConfigSnapshot(gatewayConfigParams);
  const scenarioConfigSnapshots: MatrixQaScenarioConfigEntry[] = [];

  const scheduledScenarios = scheduleMatrixQaScenariosInCatalogOrder(scenarios);

  return {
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
    canaryArtifact: undefined as MatrixQaCanaryArtifact | undefined, // SAFETY: typed-undefined initializer for a field the live-run loop mutates in place, not a narrowing cast over untrusted data.
    gatewayHarness: null as MatrixQaLiveLaneGatewayHarness | null, // SAFETY: typed-null initializer for a field the live-run loop mutates in place, not a narrowing cast over untrusted data.
    gatewayHarnessKey: null as string | null, // SAFETY: typed-null initializer for a field the live-run loop mutates in place, not a narrowing cast over untrusted data.
    preservedGatewayDebugDirPath: undefined as string | undefined, // SAFETY: typed-undefined initializer for a field the live-run loop mutates in place, not a narrowing cast over untrusted data.
    canaryFailed: false,
    syncState,
    syncStreams,
    canaryMs: undefined as number | undefined, // SAFETY: typed-undefined initializer for a field the live-run loop mutates in place, not a narrowing cast over untrusted data.
    initialGatewayBootMs: 0,
    scenarioGatewayBootMs: 0,
    scenarioRestartGatewayMs: 0,
    scenarioTransportInterruptMs: 0,
    scenarioTimings,
    gatewayConfigParams,
    defaultConfigSnapshot,
    scenarioConfigSnapshots,
    scheduledScenarios,
  };
}

export async function finalizeMatrixQaLiveRun(params: {
  canaryArtifact?: MatrixQaCanaryArtifact;
  checks: QaReportCheck[];
  cleanupErrors: string[];
  defaultConfigSnapshot: MatrixQaConfigSnapshot;
  differentialProbe?: MatrixQaDifferentialProbeResult;
  harness: Awaited<ReturnType<typeof startMatrixQaHarness>>;
  harnessBootMs: number;
  includeObservedEventContent: boolean;
  initialGatewayBootMs: number;
  canaryMs?: number;
  observedEvents: MatrixQaObservedEvent[];
  outputDir: string;
  preservedGatewayDebugDirPath?: string;
  profile?: string;
  provisioning: Awaited<ReturnType<typeof provisionMatrixQaRoom>>;
  provisioningMs: number;
  runStartedAtMs: number;
  scenarioConfigSnapshots: MatrixQaScenarioConfigEntry[];
  scenarioGatewayBootMs: number;
  scenarioRestartGatewayMs: number;
  scenarioResults: Array<MatrixQaScenarioResult | undefined>;
  scenarioTimings: MatrixQaScenarioTiming[];
  scenarioTransportInterruptMs: number;
  startedAt: string;
  startedAtDate: Date;
  sutAccountId: string;
}): Promise<MatrixQaRunResult> {
  const {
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
    profile,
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
  } = params;

  const completedScenarioResults = scenarioResults.filter(
    (scenario): scenario is MatrixQaScenarioResult => scenario !== undefined,
  );
  if (cleanupErrors.length > 0) {
    checks.push({
      name: "Matrix cleanup",
      status: "fail",
      details: cleanupErrors.join("\n"),
    });
  }
  const gatewayDebugSummary = preservedGatewayDebugDirPath
    ? await readMatrixQaGatewayDebugSummary(preservedGatewayDebugDirPath)
    : undefined;
  if (preservedGatewayDebugDirPath) {
    checks.push({
      name: "Matrix gateway debug logs",
      status: "pass",
      details: [`preserved at: ${preservedGatewayDebugDirPath}`, gatewayDebugSummary]
        .filter(Boolean)
        .join("\n"),
    });
  }

  const finishedAtDate = new Date();
  const finishedAt = finishedAtDate.toISOString();
  const reportPath = path.join(outputDir, "matrix-qa-report.md");
  const summaryPath = path.join(outputDir, "matrix-qa-summary.json");
  const observedEventsPath = path.join(outputDir, "matrix-qa-observed-events.json");
  const routeStateManifestPath = path.join(outputDir, "matrix-qa-route-state-manifest.json");
  const artifactPaths = {
    observedEvents: observedEventsPath,
    report: reportPath,
    routeStateManifest: routeStateManifestPath,
    summary: summaryPath,
  } satisfies MatrixQaArtifactPaths;
  const routeStateManifest = harness.recording.buildManifest({
    generatedAt: finishedAt,
    requestedProfile: profile?.trim() || "all",
    scenarioIds: completedScenarioResults.map((scenario) => scenario.id),
    substrate: {
      id: "tuwunel",
      version: harness.image,
    },
  });
  const report = renderQaMarkdownReport({
    title: "Matrix QA Report",
    startedAt: startedAtDate,
    finishedAt: finishedAtDate,
    checks,
    scenarios: completedScenarioResults.map((scenario) => ({
      details: scenario.details,
      name: scenario.title,
      status: scenario.status,
    })),
    notes: [
      `roomId: ${provisioning.roomId}`,
      `roomIds: ${provisioning.topology.rooms.map((room) => room.roomId).join(", ")}`,
      `default config: ${summarizeMatrixQaConfigSnapshot(defaultConfigSnapshot)}`,
      `driver: ${provisioning.driver.userId}`,
      `observer: ${provisioning.observer.userId}`,
      `sut: ${provisioning.sut.userId}`,
      `homeserver: ${harness.baseUrl}`,
      `image: ${harness.image}`,
      `timings: harness=${harnessBootMs}ms provisioning=${provisioningMs}ms gateway=${initialGatewayBootMs}ms canary=${canaryMs ?? 0}ms`,
    ],
  });
  const artifactWriteStartedAtMs = Date.now();
  const summary = buildMatrixQaSummary({
    artifactPaths,
    canary: canaryArtifact,
    checks,
    config: {
      default: defaultConfigSnapshot,
      scenarios: scenarioConfigSnapshots,
    },
    differentialProbe,
    finishedAt,
    harness: {
      baseUrl: harness.baseUrl,
      composeFile: harness.composeFile,
      dmRoomIds: provisioning.topology.rooms
        .filter((room) => room.kind === "dm")
        .map((room) => room.roomId),
      image: harness.image,
      roomId: provisioning.roomId,
      roomIds: provisioning.topology.rooms.map((room) => room.roomId),
      serverName: harness.serverName,
    },
    observedEventCount: observedEvents.length,
    scenarios: completedScenarioResults,
    startedAt,
    sutAccountId,
    timings: {
      artifactWriteMs: 0,
      canaryMs,
      harnessBootMs,
      initialGatewayBootMs,
      provisioningMs,
      scenarioGatewayBootMs,
      scenarioRestartGatewayMs,
      scenarioTransportInterruptMs,
      scenarios: scenarioTimings,
      totalMs: Date.now() - runStartedAtMs,
    } satisfies MatrixQaTimings,
    userIds: {
      driver: provisioning.driver.userId,
      observer: provisioning.observer.userId,
      sut: provisioning.sut.userId,
    },
  });

  await fs.writeFile(reportPath, `${report}\n`, { encoding: "utf8", mode: 0o600 });
  await fs.writeFile(
    observedEventsPath,
    `${JSON.stringify(
      buildMatrixQaObservedEventsArtifact({
        includeContent: includeObservedEventContent,
        observedEvents,
      }),
      null,
      2,
    )}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
  await fs.writeFile(routeStateManifestPath, `${JSON.stringify(routeStateManifest, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  summary.timings.artifactWriteMs = Date.now() - artifactWriteStartedAtMs;
  summary.timings.totalMs = Date.now() - runStartedAtMs;
  await fs.writeFile(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  writeMatrixQaProgress(
    `suite ${summary.counts.failed > 0 ? "fail" : "pass"} ${summary.counts.passed}/${summary.counts.total} total=${formatMatrixQaDurationMs(summary.timings.totalMs)}`,
  );

  const failedChecks = checks.filter(
    (check) => check.status === "fail" && check.name !== "Matrix cleanup",
  );
  const failedScenarios = completedScenarioResults.filter((scenario) => scenario.status === "fail");
  if (failedChecks.length > 0 || failedScenarios.length > 0) {
    throw new Error(
      buildLiveLaneArtifactsError({
        heading: "Matrix QA failed.",
        details: [
          ...failedChecks.map((check) => `check ${check.name}: ${check.details ?? "failed"}`),
          ...failedScenarios.map((scenario) => `scenario ${scenario.id}: ${scenario.details}`),
          ...(gatewayDebugSummary ? [`gateway debug: ${gatewayDebugSummary}`] : []),
          ...cleanupErrors.map((error) => `cleanup: ${error}`),
        ],
        artifacts: artifactPaths,
      }),
    );
  }
  if (cleanupErrors.length > 0) {
    throw new Error(
      buildLiveLaneArtifactsError({
        heading: "Matrix QA cleanup failed after artifacts were written.",
        details: cleanupErrors,
        artifacts: artifactPaths,
      }),
    );
  }

  return {
    observedEventsPath,
    outputDir,
    reportPath,
    routeStateManifestPath,
    scenarios: completedScenarioResults,
    summaryPath,
  };
}
