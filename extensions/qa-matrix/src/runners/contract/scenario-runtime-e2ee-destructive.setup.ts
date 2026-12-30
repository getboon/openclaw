// Qa Matrix plugin module implements scenario runtime e2ee destructive setup behavior.
import { randomUUID } from "node:crypto";
import { createMatrixQaClient } from "../../substrate/client.js";
import {
  createMatrixQaE2eeScenarioClient,
  type MatrixQaE2eeScenarioClient,
} from "../../substrate/e2ee-client.js";
import {
  buildMatrixQaE2eeScenarioRoomKey,
  type MatrixQaE2eeScenarioId,
} from "./scenario-catalog.js";
import type { MatrixQaScenarioContext } from "./scenario-runtime-shared.js";

export type MatrixQaDestructiveSetup = {
  encodedRecoveryKey: string;
  owner: MatrixQaE2eeScenarioClient;
  ownerAccessToken: string;
  ownerDeviceId: string;
  ownerPassword: string;
  ownerUserId: string;
  recoveryKeyId: string | null;
  roomId: string;
  roomKey: string;
  seededEventId: string;
};

export async function cleanupMatrixQaTempDevices(
  client: MatrixQaE2eeScenarioClient,
  deviceIds: Array<string | null | undefined>,
): Promise<void> {
  await client.stop().catch(() => undefined);
  const uniqueDeviceIds = [
    ...new Set(deviceIds.filter((deviceId): deviceId is string => Boolean(deviceId))),
  ];
  if (uniqueDeviceIds.length > 0) {
    await client.deleteOwnDevices(uniqueDeviceIds).catch(() => undefined);
  }
}

export function requireMatrixQaE2eeOutputDir(context: MatrixQaScenarioContext) {
  if (!context.outputDir) {
    throw new Error("Matrix E2EE destructive QA scenarios require an output directory");
  }
  return context.outputDir;
}

export function requireMatrixQaCliRuntimeEnv(context: MatrixQaScenarioContext) {
  if (!context.gatewayRuntimeEnv) {
    throw new Error(
      "Matrix E2EE destructive CLI scenarios require the gateway runtime environment",
    );
  }
  return context.gatewayRuntimeEnv;
}

export function requireMatrixQaGatewayConfigPath(context: MatrixQaScenarioContext) {
  const configPath = requireMatrixQaCliRuntimeEnv(context).OPENCLAW_CONFIG_PATH?.trim();
  if (!configPath) {
    throw new Error("Matrix E2EE destructive QA scenarios require the gateway config path");
  }
  return configPath;
}

export function requireMatrixQaPassword(
  context: MatrixQaScenarioContext,
  actor: "driver" | "observer",
) {
  const password = actor === "driver" ? context.driverPassword : context.observerPassword;
  if (!password) {
    throw new Error(`Matrix E2EE destructive ${actor} password is required`);
  }
  return password;
}

export function requireMatrixQaRegistrationToken(context: MatrixQaScenarioContext) {
  const token = context.registrationToken?.trim();
  if (!token) {
    throw new Error("Matrix E2EE destructive QA scenarios require a registration token");
  }
  return token;
}

export async function createMatrixQaDriverPersistentClient(
  context: MatrixQaScenarioContext,
  scenarioId: MatrixQaE2eeScenarioId,
) {
  return await createMatrixQaE2eeScenarioClient({
    accessToken: context.driverAccessToken,
    actorId: "driver",
    baseUrl: context.baseUrl,
    deviceId: context.driverDeviceId,
    observedEvents: context.observedEvents,
    outputDir: requireMatrixQaE2eeOutputDir(context),
    password: context.driverPassword,
    scenarioId,
    timeoutMs: context.timeoutMs,
    userId: context.driverUserId,
  });
}

export async function registerMatrixQaDestructiveOwner(
  context: MatrixQaScenarioContext,
  scenarioId: MatrixQaE2eeScenarioId,
) {
  const localpartSuffix = scenarioId
    .replace(/^matrix-e2ee-/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  const account = await createMatrixQaClient({ baseUrl: context.baseUrl }).registerWithToken({
    deviceName: "OpenClaw Matrix QA Destructive Owner",
    localpart: `qa-destructive-${localpartSuffix}-${randomUUID().replaceAll("-", "").slice(0, 8)}`,
    password: `matrix-qa-${randomUUID()}`,
    registrationToken: requireMatrixQaRegistrationToken(context),
  });
  if (!account.deviceId) {
    throw new Error(
      `Matrix destructive QA registration for ${scenarioId} did not return a device id`,
    );
  }
  return {
    ...account,
    deviceId: account.deviceId,
  };
}

export async function createMatrixQaDestructiveOwnerClient(params: {
  account: Awaited<ReturnType<typeof registerMatrixQaDestructiveOwner>>;
  context: MatrixQaScenarioContext;
  scenarioId: MatrixQaE2eeScenarioId;
}) {
  return await createMatrixQaE2eeScenarioClient({
    accessToken: params.account.accessToken,
    actorId: `driver-destructive-${randomUUID().slice(0, 8)}`,
    baseUrl: params.context.baseUrl,
    deviceId: params.account.deviceId,
    observedEvents: params.context.observedEvents,
    outputDir: requireMatrixQaE2eeOutputDir(params.context),
    password: params.account.password,
    scenarioId: params.scenarioId,
    timeoutMs: params.context.timeoutMs,
    userId: params.account.userId,
  });
}

export async function ensureMatrixQaOwnerReady(params: {
  allowCrossSigningResetOnRepair?: boolean;
  client: MatrixQaE2eeScenarioClient;
  label: string;
}) {
  let bootstrap = await params.client.bootstrapOwnDeviceVerification({
    allowAutomaticCrossSigningReset: false,
  });
  if (!bootstrap.success && isMatrixQaRepairableBackupBootstrapError(bootstrap.error)) {
    const reset = await params.client.resetRoomKeyBackup();
    if (reset.success) {
      bootstrap = await params.client.bootstrapOwnDeviceVerification({
        allowAutomaticCrossSigningReset: false,
      });
    }
  }
  if (
    !bootstrap.success &&
    params.allowCrossSigningResetOnRepair === true &&
    isMatrixQaRepairableBackupBootstrapError(bootstrap.error)
  ) {
    bootstrap = await params.client.bootstrapOwnDeviceVerification({
      forceResetCrossSigning: true,
    });
  }
  if (
    !bootstrap.success ||
    !bootstrap.verification.verified ||
    !bootstrap.verification.crossSigningVerified ||
    !bootstrap.verification.backupVersion
  ) {
    throw new Error(
      `${params.label} Matrix E2EE bootstrap did not leave identity trust and backup ready: ${
        bootstrap.error ?? "unknown error"
      }`,
    );
  }
  const recoveryKey = await params.client.getRecoveryKey();
  const encodedRecoveryKey = recoveryKey?.encodedPrivateKey?.trim();
  if (!encodedRecoveryKey) {
    throw new Error(`${params.label} Matrix E2EE bootstrap did not expose a recovery key`);
  }
  return {
    backupVersion: bootstrap.verification.backupVersion,
    encodedRecoveryKey,
    recoveryKeyId: recoveryKey?.keyId ?? null,
  };
}

function isMatrixQaRepairableBackupBootstrapError(error: string | undefined) {
  const normalized = error?.toLowerCase() ?? "";
  return (
    normalized.includes("room key backup is not usable") ||
    normalized.includes("room key backup is missing") ||
    normalized.includes("no current key backup") ||
    normalized.includes("m.megolm_backup.v1") ||
    normalized.includes("backup decryption key could not be loaded") ||
    normalized.includes("bad mac")
  );
}

export async function prepareMatrixQaDestructiveSetup(
  context: MatrixQaScenarioContext,
  scenarioId: MatrixQaE2eeScenarioId,
): Promise<MatrixQaDestructiveSetup> {
  const account = await registerMatrixQaDestructiveOwner(context, scenarioId);
  const setupClient = createMatrixQaClient({
    accessToken: account.accessToken,
    baseUrl: context.baseUrl,
  });
  const roomKey = buildMatrixQaE2eeScenarioRoomKey(scenarioId);
  const roomId = await setupClient.createPrivateRoom({
    encrypted: true,
    inviteUserIds: [],
    name: `Matrix QA ${scenarioId}`,
  });
  const owner = await createMatrixQaDestructiveOwnerClient({ account, context, scenarioId });
  try {
    const ready = await ensureMatrixQaOwnerReady({ client: owner, label: "destructive owner" });
    const seededEventId = await owner.sendTextMessage({
      body: `E2EE destructive restore seed ${randomUUID().slice(0, 8)}`,
      roomId,
    });
    return {
      encodedRecoveryKey: ready.encodedRecoveryKey,
      owner,
      ownerAccessToken: account.accessToken,
      ownerDeviceId: account.deviceId,
      ownerPassword: account.password,
      ownerUserId: account.userId,
      recoveryKeyId: ready.recoveryKeyId,
      roomId,
      roomKey,
      seededEventId,
    };
  } catch (error) {
    await owner.stop().catch(() => undefined);
    throw error;
  }
}
