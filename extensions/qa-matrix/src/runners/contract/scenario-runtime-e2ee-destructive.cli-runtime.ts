// Qa Matrix plugin module implements scenario runtime e2ee destructive cli runtime behavior.
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createMatrixQaClient } from "../../substrate/client.js";
import {
  createMatrixQaOpenClawCliRuntime,
  formatMatrixQaCliCommand,
  redactMatrixQaCliOutput,
  type MatrixQaCliRunResult,
} from "./scenario-runtime-cli.js";
import {
  requireMatrixQaCliRuntimeEnv,
  requireMatrixQaE2eeOutputDir,
} from "./scenario-runtime-e2ee-destructive.setup.js";
import type { MatrixQaScenarioContext } from "./scenario-runtime-shared.js";

export type MatrixQaCliRuntime = Awaited<ReturnType<typeof createMatrixQaOpenClawCliRuntime>>;

export type MatrixQaCliBackupStatus = {
  backup?: {
    decryptionKeyCached?: boolean | null;
    keyLoadError?: string | null;
    matchesDecryptionKey?: boolean | null;
    trusted?: boolean | null;
  };
  backupVersion?: string | null;
  error?: string;
  imported?: number;
  loadedFromSecretStorage?: boolean;
  success?: boolean;
  total?: number;
};

export type MatrixQaCliVerificationStatus = {
  backup?: MatrixQaCliBackupStatus["backup"];
  crossSigningVerified?: boolean;
  deviceId?: string | null;
  serverDeviceKnown?: boolean | null;
  error?: string;
  recoveryKeyAccepted?: boolean;
  backupUsable?: boolean;
  deviceOwnerVerified?: boolean;
  recoveryKeyStored?: boolean;
  signedByOwner?: boolean;
  success?: boolean;
  userId?: string | null;
  verified?: boolean;
};

export async function createMatrixQaRecoveryCliRuntime(params: {
  accountId: string;
  accessToken: string;
  context: MatrixQaScenarioContext;
  deviceId: string;
  label: string;
  userId: string;
}) {
  return await createMatrixQaOpenClawCliRuntime({
    accountId: params.accountId,
    accessToken: params.accessToken,
    artifactLabel: params.label,
    baseUrl: params.context.baseUrl,
    deviceId: params.deviceId,
    displayName: `Matrix QA ${params.label}`,
    outputDir: requireMatrixQaE2eeOutputDir(params.context),
    runtimeEnv: requireMatrixQaCliRuntimeEnv(params.context),
    userId: params.userId,
  });
}

export async function loginMatrixQaRecoveryDevice(params: {
  context: MatrixQaScenarioContext;
  deviceName: string;
  userId: string;
  password: string;
}): Promise<{
  accessToken: string;
  deviceId: string;
  password?: string;
  userId: string;
}> {
  const loginClient = createMatrixQaClient({ baseUrl: params.context.baseUrl });
  const device = await loginClient.loginWithPassword({
    deviceName: params.deviceName,
    password: params.password,
    userId: params.userId,
  });
  if (!device.deviceId) {
    throw new Error(`Matrix destructive recovery login did not return a device id`);
  }
  return {
    ...device,
    deviceId: device.deviceId,
  };
}

function parseMatrixQaCliJson(result: MatrixQaCliRunResult): unknown {
  const stdout = result.stdout.trim();
  const stderr = result.stderr.trim();
  const payload = stdout || stderr;
  if (!payload) {
    throw new Error(`${formatMatrixQaCliCommand(result.args)} did not print JSON`);
  }
  try {
    return JSON.parse(payload) as unknown;
  } catch (error) {
    throw new Error(
      `${formatMatrixQaCliCommand(result.args)} printed invalid JSON: ${
        error instanceof Error ? error.message : String(error)
      }\n${redactMatrixQaCliOutput(payload)}`,
      { cause: error },
    );
  }
}

async function writeMatrixQaCliArtifacts(params: {
  label: string;
  result: MatrixQaCliRunResult;
  runtime: MatrixQaCliRuntime;
}) {
  await mkdir(params.runtime.artifactDir, { mode: 0o700, recursive: true });
  const safe = params.label.replace(/[^A-Za-z0-9_-]/g, "-");
  const stdoutPath = path.join(params.runtime.artifactDir, `${safe}.stdout.txt`);
  const stderrPath = path.join(params.runtime.artifactDir, `${safe}.stderr.txt`);
  await Promise.all([
    writeFile(stdoutPath, redactMatrixQaCliOutput(params.result.stdout), { mode: 0o600 }),
    writeFile(stderrPath, redactMatrixQaCliOutput(params.result.stderr), { mode: 0o600 }),
  ]);
  return { stderrPath, stdoutPath };
}

export async function runMatrixQaCliJson<T>(params: {
  allowNonZero?: boolean;
  args: string[];
  decode?: (payload: unknown) => T;
  label: string;
  runtime: MatrixQaCliRuntime;
  stdin?: string;
  timeoutMs: number;
}) {
  const result = await params.runtime.run(params.args, {
    allowNonZero: params.allowNonZero,
    stdin: params.stdin,
    timeoutMs: params.timeoutMs,
  });
  const artifacts = await writeMatrixQaCliArtifacts({
    label: params.label,
    result,
    runtime: params.runtime,
  });
  const parsed = parseMatrixQaCliJson(result);
  return {
    artifacts,
    payload: params.decode ? params.decode(parsed) : (parsed as T), // SAFETY: parsed is this CLI command's own --json output; callers supply T to match that command's documented status shape.
    result,
  };
}

export function assertMatrixQaCliBackupRestoreSucceeded(
  restore: MatrixQaCliBackupStatus,
  label: string,
) {
  if (restore.success !== true) {
    throw new Error(`${label} backup restore failed: ${restore.error ?? "unknown error"}`);
  }
  if (restore.backup?.keyLoadError) {
    throw new Error(
      `${label} backup restore left a backup key error: ${restore.backup.keyLoadError}`,
    );
  }
  if (restore.backup?.matchesDecryptionKey !== true) {
    throw new Error(`${label} backup restore did not load the matching backup key`);
  }
}

export function assertMatrixQaCliBackupRestoreFailed(
  restore: MatrixQaCliBackupStatus | MatrixQaCliVerificationStatus,
  label: string,
) {
  if (restore.success === true) {
    throw new Error(`${label} unexpectedly succeeded`);
  }
  if (!restore.error) {
    throw new Error(`${label} failed without an actionable diagnostic`);
  }
}

export function isMatrixQaVerifyStatusHealthy(status: {
  payload: MatrixQaCliVerificationStatus;
  result: MatrixQaCliRunResult;
}) {
  return status.result.exitCode === 0 && status.payload.serverDeviceKnown !== false;
}

export function isMatrixQaDeletedDeviceStatus(params: {
  ownerDeviceListContainsDeletedDevice: boolean;
  status: {
    payload: MatrixQaCliVerificationStatus;
    result: MatrixQaCliRunResult;
  };
}) {
  const authInvalidated =
    params.status.result.exitCode !== 0 &&
    typeof params.status.payload.error === "string" &&
    (params.status.payload.error.includes("M_UNKNOWN_TOKEN") ||
      params.status.payload.error.toLowerCase().includes("access token"));
  const deviceMissing =
    params.status.payload.serverDeviceKnown === false ||
    !params.ownerDeviceListContainsDeletedDevice;
  return {
    authInvalidated,
    deviceMissing,
    invalidated: authInvalidated || deviceMissing,
  };
}

export async function runMatrixQaExternalKeyRestore(params: {
  accountId: string;
  context: MatrixQaScenarioContext;
  deviceName: string;
  label: string;
  password: string;
  userId: string;
}) {
  const device = await loginMatrixQaRecoveryDevice({
    context: params.context,
    deviceName: params.deviceName,
    password: params.password,
    userId: params.userId,
  });
  const cli = await createMatrixQaRecoveryCliRuntime({
    accountId: params.accountId,
    accessToken: device.accessToken,
    context: params.context,
    deviceId: device.deviceId,
    label: params.label,
    userId: device.userId,
  });
  return { cli, device };
}

export async function waitForMatrixQaNonEmptyCliBackupRestore(params: {
  accountId: string;
  cli: MatrixQaCliRuntime;
  label: string;
  recoveryKey: string;
  timeoutMs: number;
}) {
  const startedAt = Date.now();
  let last: Awaited<ReturnType<typeof runMatrixQaCliJson<MatrixQaCliBackupStatus>>> | null = null;
  while (Date.now() - startedAt < params.timeoutMs) {
    const remainingMs = params.timeoutMs - (Date.now() - startedAt);
    const restored = await runMatrixQaCliJson<MatrixQaCliBackupStatus>({
      args: [
        "matrix",
        "verify",
        "backup",
        "restore",
        "--account",
        params.accountId,
        "--recovery-key-stdin",
        "--json",
      ],
      label: params.label,
      runtime: params.cli,
      stdin: `${params.recoveryKey}\n`,
      timeoutMs: Math.max(1, remainingMs),
    });
    last = restored;
    assertMatrixQaCliBackupRestoreSucceeded(restored.payload, params.label);
    if ((restored.payload.total ?? 0) > 0 && (restored.payload.imported ?? 0) > 0) {
      return restored;
    }
    await sleep(500);
  }
  throw new Error(
    `Matrix E2EE CLI restore did not import uploaded room keys before timeout (last imported/total: ${last?.payload.imported ?? 0}/${last?.payload.total ?? 0})`,
  );
}
