// Qa Matrix plugin module implements runtime gateway lifecycle and scenario scheduling behavior.
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { loadQaRuntimeModule } from "openclaw/plugin-sdk/qa-runner-runtime";
import { normalizeQaProviderMode, type QaProviderModeInput } from "../../run-config.js";
import { createLiveTransportQaRunId } from "../../shared/live-transport-artifacts.js";
import type { MatrixQaConfigOverrides } from "../../substrate/config.js";
import { startMatrixQaFaultProxy } from "../../substrate/fault-proxy.js";
import { startMatrixQaHarness } from "../../substrate/harness.runtime.js";
import { resolveMatrixQaModels, type ResolvedMatrixQaModels } from "./model-selection.js";
import { cleanupMatrixQaResource } from "./runtime.progress-and-timeouts.js";
import { MATRIX_QA_SCENARIOS } from "./scenarios.js";

export type MatrixQaGatewayChild = {
  call(
    method: string,
    params: Record<string, unknown>,
    options?: { expectFinal?: boolean; timeoutMs?: number },
  ): Promise<unknown>;
  restartAfterStateMutation?: (
    mutateState: (context: { stateDir: string }) => Promise<void>,
  ) => Promise<void>;
  restart(): Promise<void>;
  runtimeEnv?: NodeJS.ProcessEnv;
  workspaceDir: string;
};

export type MatrixQaLiveLaneGatewayHarness = {
  gateway: MatrixQaGatewayChild;
  stop(opts?: { keepTemp?: boolean; preserveToDir?: string }): Promise<void>;
};

export function buildMatrixQaGatewayConfigKey(params: {
  models?: ResolvedMatrixQaModels;
  overrides?: MatrixQaConfigOverrides;
  providerModeKey?: string;
}) {
  return JSON.stringify({
    models: params.models
      ? {
          alternateModel: params.models.alternateModel,
          primaryModel: params.models.primaryModel,
          providerMode: params.models.providerMode,
        }
      : undefined,
    overrides: params.overrides ?? null,
    providerModeKey: params.providerModeKey,
  });
}

const MATRIX_QA_EXECUTION_TAIL_SCENARIO_IDS = new Set(["matrix-e2ee-wrong-account-recovery-key"]);

export type MatrixQaScheduledScenario = {
  originalIndex: number;
  scenario: (typeof MATRIX_QA_SCENARIOS)[number];
};

export type MatrixQaGatewaySelection = {
  overrides?: MatrixQaConfigOverrides;
  providerMode?: QaProviderModeInput;
};

export async function startMatrixQaFaultProxyForHarness(params: {
  harness: Pick<
    Awaited<ReturnType<typeof startMatrixQaHarness>>,
    "baseUrl" | "stop" | "stopCommand"
  >;
}) {
  try {
    return await startMatrixQaFaultProxy({
      rules: [],
      targetBaseUrl: params.harness.baseUrl,
    });
  } catch (error) {
    await cleanupMatrixQaResource({
      label: "Matrix homeserver cleanup after fault proxy startup failure",
      action: () => params.harness.stop(),
      recovery: params.harness.stopCommand,
    }).catch(() => {});
    throw error;
  }
}

export function scheduleMatrixQaScenariosInCatalogOrder(
  scenarios: readonly (typeof MATRIX_QA_SCENARIOS)[number][],
): MatrixQaScheduledScenario[] {
  const entries = scenarios.map((scenario, originalIndex) => ({ originalIndex, scenario }));
  const groupedEntries: MatrixQaScheduledScenario[][] = [];
  const groupIndexes = new Map<string, number>();
  const tailEntries: MatrixQaScheduledScenario[] = [];

  for (const entry of entries) {
    if (MATRIX_QA_EXECUTION_TAIL_SCENARIO_IDS.has(entry.scenario.id)) {
      tailEntries.push(entry);
      continue;
    }
    const key = buildMatrixQaGatewayConfigKey({
      overrides: entry.scenario.configOverrides,
      providerModeKey: entry.scenario.providerMode ?? "suite",
    });
    const existingIndex = groupIndexes.get(key);
    if (existingIndex !== undefined) {
      groupedEntries[existingIndex]?.push(entry);
      continue;
    }
    groupIndexes.set(key, groupedEntries.length);
    groupedEntries.push([entry]);
  }

  return [...groupedEntries.flat(), ...tailEntries];
}

export function selectMatrixQaCanaryProviderMode(
  scheduledScenarios: readonly MatrixQaScheduledScenario[],
): QaProviderModeInput | undefined {
  let selectedProviderMode: QaProviderModeInput | undefined;
  for (const { scenario } of scheduledScenarios) {
    if (!scenario.providerMode) {
      return undefined;
    }
    if (!selectedProviderMode) {
      selectedProviderMode = scenario.providerMode;
      continue;
    }
    if (scenario.providerMode !== selectedProviderMode) {
      return undefined;
    }
  }
  return selectedProviderMode;
}

export function resolveMatrixQaGatewayModels(params: {
  defaultModels: ResolvedMatrixQaModels;
  providerMode?: QaProviderModeInput;
}): ResolvedMatrixQaModels {
  if (!params.providerMode) {
    return params.defaultModels;
  }
  const providerMode = normalizeQaProviderMode(params.providerMode);
  return providerMode === params.defaultModels.providerMode
    ? params.defaultModels
    : resolveMatrixQaModels({ providerMode });
}

export function getMatrixQaScenarioRestartReadyTimeoutMs(scenario: { timeoutMs: number }): number {
  return scenario.timeoutMs;
}

export function isMatrixAccountReady(entry?: {
  connected?: boolean;
  healthState?: string;
  restartPending?: boolean;
  running?: boolean;
}): boolean {
  return (
    entry?.running === true &&
    entry.connected === true &&
    entry.restartPending !== true &&
    (entry.healthState === undefined || entry.healthState === "healthy")
  );
}

export async function waitForMatrixChannelReady(
  gateway: MatrixQaGatewayChild,
  accountId: string,
  opts?: {
    pollMs?: number;
    timeoutMs?: number;
  },
) {
  const pollMs = opts?.pollMs ?? 500;
  const timeoutMs = opts?.timeoutMs ?? 60_000;
  const startedAt = Date.now();
  const deadlineMs = startedAt + timeoutMs;
  let lastAccounts: unknown;
  while (Date.now() < deadlineMs) {
    const remainingMs = Math.max(1, deadlineMs - Date.now());
    const statusTimeoutMs = Math.min(5_000, remainingMs);
    try {
      const payload = (await gateway.call(
        "channels.status",
        { probe: false, timeoutMs: Math.min(2_000, statusTimeoutMs) },
        { timeoutMs: statusTimeoutMs },
        // SAFETY: gateway.call returns unknown; this is channels.status's own response shape.
      )) as {
        channelAccounts?: Record<
          string,
          Array<{
            accountId?: string;
            connected?: boolean;
            healthState?: string;
            restartPending?: boolean;
            running?: boolean;
          }>
        >;
      };
      const accounts = payload.channelAccounts?.matrix ?? [];
      lastAccounts = accounts;
      const match = accounts.find((entry) => entry.accountId === accountId);
      if (isMatrixAccountReady(match)) {
        return;
      }
    } catch {
      // retry
    }
    await sleep(Math.min(pollMs, Math.max(1, deadlineMs - Date.now())));
  }
  throw new Error(
    `matrix account "${accountId}" did not become ready; last matrix accounts: ${JSON.stringify(
      lastAccounts ?? [],
    )}`,
  );
}

export async function patchMatrixQaGatewayConfig(params: {
  gateway: MatrixQaGatewayChild;
  patch: Record<string, unknown>;
  replacePaths?: string[];
  restartDelayMs?: number;
}) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    // SAFETY: gateway.call returns unknown; this is config.get's own response shape.
    const snapshot = (await params.gateway.call("config.get", {}, { timeoutMs: 60_000 })) as {
      hash?: string;
    };
    if (!snapshot.hash) {
      throw new Error("Matrix QA config patch requires config.get hash");
    }
    try {
      await params.gateway.call(
        "config.patch",
        {
          raw: JSON.stringify(params.patch, null, 2),
          baseHash: snapshot.hash,
          ...(params.replacePaths?.length ? { replacePaths: params.replacePaths } : {}),
          restartDelayMs: params.restartDelayMs ?? 0,
        },
        { timeoutMs: 60_000 },
      );
      return;
    } catch (error) {
      if (attempt === 0 && isMatrixQaStaleConfigPatchError(error)) {
        continue;
      }
      throw error;
    }
  }
}

function isMatrixQaStaleConfigPatchError(error: unknown) {
  return formatErrorMessage(error).toLowerCase().includes("config changed since last load");
}

export function resolveMatrixQaOutputDir(params: { outputDir?: string; repoRoot: string }) {
  return (
    params.outputDir ??
    path.join(params.repoRoot, ".artifacts", "qa-e2e", `matrix-${createLiveTransportQaRunId()}`)
  );
}

export async function startMatrixQaLiveLaneGateway(params: {
  repoRoot: string;
  transport: {
    requiredPluginIds: readonly string[];
    createGatewayConfig: (params: {
      baseUrl: string;
    }) => Pick<OpenClawConfig, "channels" | "messages">;
  };
  transportBaseUrl: string;
  providerMode: "mock-openai" | "live-frontier";
  primaryModel: string;
  alternateModel: string;
  enabledPluginIds?: string[];
  fastMode?: boolean;
  controlUiEnabled?: boolean;
  mutateConfig?: (cfg: OpenClawConfig) => OpenClawConfig;
}): Promise<MatrixQaLiveLaneGatewayHarness> {
  return (await loadQaRuntimeModule()
    .createQaLiveLaneGateway()
    // SAFETY: the dynamically loaded module is typed loosely; start() returns this lane's harness.
    .start(params)) as MatrixQaLiveLaneGatewayHarness;
}
