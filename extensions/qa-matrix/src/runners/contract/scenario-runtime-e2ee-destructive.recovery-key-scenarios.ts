// Qa Matrix plugin module implements scenario runtime e2ee destructive recovery key scenarios behavior.
import { randomUUID } from "node:crypto";
import { createMatrixQaE2eeScenarioClient } from "../../substrate/e2ee-client.js";
import { mutateMatrixQaCliStateLoss } from "./scenario-runtime-e2ee-destructive.account-state.js";
import {
  assertMatrixQaCliBackupRestoreFailed,
  assertMatrixQaCliBackupRestoreSucceeded,
  createMatrixQaRecoveryCliRuntime,
  loginMatrixQaRecoveryDevice,
  runMatrixQaCliJson,
  runMatrixQaExternalKeyRestore,
  type MatrixQaCliBackupStatus,
  type MatrixQaCliVerificationStatus,
} from "./scenario-runtime-e2ee-destructive.cli-runtime.js";
import {
  cleanupMatrixQaTempDevices,
  ensureMatrixQaOwnerReady,
  prepareMatrixQaDestructiveSetup,
  requireMatrixQaE2eeOutputDir,
  requireMatrixQaPassword,
} from "./scenario-runtime-e2ee-destructive.setup.js";
import type { MatrixQaScenarioContext } from "./scenario-runtime-shared.js";
import type { MatrixQaScenarioExecution } from "./scenario-types.js";

export async function runMatrixQaE2eeStateLossExternalRecoveryKeyScenario(
  context: MatrixQaScenarioContext,
): Promise<MatrixQaScenarioExecution> {
  const setup = await prepareMatrixQaDestructiveSetup(
    context,
    "matrix-e2ee-state-loss-external-recovery-key",
  );
  const { cli, device } = await runMatrixQaExternalKeyRestore({
    accountId: "external-key",
    context,
    deviceName: "OpenClaw Matrix QA External Key Restore",
    label: "state-loss-external-recovery-key",
    password: setup.ownerPassword,
    userId: setup.ownerUserId,
  });
  try {
    const restored = await runMatrixQaCliJson<MatrixQaCliBackupStatus>({
      args: [
        "matrix",
        "verify",
        "backup",
        "restore",
        "--account",
        "external-key",
        "--recovery-key-stdin",
        "--json",
      ],
      label: "restore-with-external-key",
      runtime: cli,
      stdin: `${setup.encodedRecoveryKey}\n`,
      timeoutMs: context.timeoutMs,
    });
    assertMatrixQaCliBackupRestoreSucceeded(restored.payload, "external recovery-key");
    const diagnostics = await runMatrixQaCliJson<MatrixQaCliVerificationStatus>({
      args: ["matrix", "verify", "status", "--account", "external-key", "--json"],
      label: "status-after-external-key-restore",
      runtime: cli,
      timeoutMs: context.timeoutMs,
    });
    const backupKeyLoaded =
      diagnostics.payload.backup?.matchesDecryptionKey === true &&
      diagnostics.payload.backup?.decryptionKeyCached === true &&
      !diagnostics.payload.backup?.keyLoadError;
    const recoveryKeyCompletedIdentity =
      diagnostics.payload.verified === true &&
      diagnostics.payload.crossSigningVerified === true &&
      diagnostics.payload.signedByOwner === true;
    if (!backupKeyLoaded) {
      throw new Error(
        "external recovery-key scenario did not preserve backup-key restore diagnostics",
      );
    }
    return {
      artifacts: {
        recoveryDeviceId: device.deviceId,
        recoveryKeyAccepted: backupKeyLoaded,
        recoveryKeyId: setup.recoveryKeyId,
        restoreImported: restored.payload.imported,
        restoreTotal: restored.payload.total,
        selfVerificationTransactionId: null,
        seededEventId: setup.seededEventId,
        verificationExitCode: diagnostics.result.exitCode,
      },
      details: [
        "deleted Matrix state simulated with a fresh OpenClaw CLI state root",
        `encrypted room id: ${setup.roomId}`,
        `seeded encrypted event: ${setup.seededEventId}`,
        `recovery device: ${device.deviceId}`,
        `restore imported/total: ${restored.payload.imported ?? 0}/${restored.payload.total ?? 0}`,
        `recovery key accepted: ${backupKeyLoaded ? "yes" : "no"}`,
        `backup usable: ${backupKeyLoaded ? "yes" : "no"}`,
        `device owner verified before self-verification: ${
          diagnostics.payload.verified ? "yes" : "no"
        }`,
        `device owner verified after recovery flow: ${recoveryKeyCompletedIdentity ? "yes" : "no"}`,
        `restore stdout: ${restored.artifacts.stdoutPath}`,
        `verify diagnostics stdout: ${diagnostics.artifacts.stdoutPath}`,
        "verify self stdout: <not required; external recovery key proves backup access only>",
        "final status stdout: <not required>",
      ].join("\n"),
    };
  } finally {
    await cli.dispose().catch(() => undefined);
    await cleanupMatrixQaTempDevices(setup.owner, [device.deviceId]);
  }
}

export async function runMatrixQaE2eeStateLossStoredRecoveryKeyScenario(
  context: MatrixQaScenarioContext,
): Promise<MatrixQaScenarioExecution> {
  const setup = await prepareMatrixQaDestructiveSetup(
    context,
    "matrix-e2ee-state-loss-stored-recovery-key",
  );
  const { cli, device } = await runMatrixQaExternalKeyRestore({
    accountId: "stored-key",
    context,
    deviceName: "OpenClaw Matrix QA Stored Key Restore",
    label: "state-loss-stored-recovery-key",
    password: setup.ownerPassword,
    userId: setup.ownerUserId,
  });
  try {
    const initial = await runMatrixQaCliJson<MatrixQaCliBackupStatus>({
      args: [
        "matrix",
        "verify",
        "backup",
        "restore",
        "--account",
        "stored-key",
        "--recovery-key-stdin",
        "--json",
      ],
      label: "initial-restore-stores-key",
      runtime: cli,
      stdin: `${setup.encodedRecoveryKey}\n`,
      timeoutMs: context.timeoutMs,
    });
    assertMatrixQaCliBackupRestoreSucceeded(initial.payload, "initial stored-key");
    const mutation = await mutateMatrixQaCliStateLoss({
      deviceId: device.deviceId,
      preserveRecoveryKey: true,
      runtime: cli,
      userId: device.userId,
    });
    const restored = await runMatrixQaCliJson<MatrixQaCliBackupStatus>({
      args: ["matrix", "verify", "backup", "restore", "--account", "stored-key", "--json"],
      label: "restore-from-stored-key",
      runtime: cli,
      timeoutMs: context.timeoutMs,
    });
    assertMatrixQaCliBackupRestoreSucceeded(restored.payload, "stored recovery-key");
    const status = await runMatrixQaCliJson<MatrixQaCliVerificationStatus>({
      args: ["matrix", "verify", "status", "--account", "stored-key", "--json"],
      label: "status-after-stored-key-restore",
      runtime: cli,
      timeoutMs: context.timeoutMs,
    });
    if (status.payload.recoveryKeyStored !== true) {
      throw new Error("stored recovery-key restore did not keep recovery-key.json usable on disk");
    }
    return {
      artifacts: {
        accountRoot: mutation.accountRoot,
        recoveryDeviceId: device.deviceId,
        recoveryKeyPreserved: mutation.recoveryKeyPreserved,
        restoreImported: restored.payload.imported,
        restoreTotal: restored.payload.total,
        seededEventId: setup.seededEventId,
      },
      details: [
        "Matrix crypto/runtime state was deleted while recovery-key.json survived",
        `account root: ${mutation.accountRoot}`,
        `restore imported/total: ${restored.payload.imported ?? 0}/${restored.payload.total ?? 0}`,
        "restore command supplied recovery key: no",
        `recovery key stored after restore: ${status.payload.recoveryKeyStored ? "yes" : "no"}`,
        `restore stdout: ${restored.artifacts.stdoutPath}`,
      ].join("\n"),
    };
  } finally {
    await cli.dispose().catch(() => undefined);
    await cleanupMatrixQaTempDevices(setup.owner, [device.deviceId]);
  }
}

export async function runMatrixQaE2eeStateLossNoRecoveryKeyScenario(
  context: MatrixQaScenarioContext,
): Promise<MatrixQaScenarioExecution> {
  const setup = await prepareMatrixQaDestructiveSetup(
    context,
    "matrix-e2ee-state-loss-no-recovery-key",
  );
  const { cli, device } = await runMatrixQaExternalKeyRestore({
    accountId: "no-key",
    context,
    deviceName: "OpenClaw Matrix QA No Key Restore",
    label: "state-loss-no-recovery-key",
    password: setup.ownerPassword,
    userId: setup.ownerUserId,
  });
  try {
    const restored = await runMatrixQaCliJson<MatrixQaCliBackupStatus>({
      allowNonZero: true,
      args: ["matrix", "verify", "backup", "restore", "--account", "no-key", "--json"],
      label: "restore-without-key",
      runtime: cli,
      timeoutMs: context.timeoutMs,
    });
    assertMatrixQaCliBackupRestoreFailed(restored.payload, "no recovery-key restore");
    return {
      artifacts: {
        recoveryDeviceId: device.deviceId,
        restoreError: restored.payload.error,
        restoreExitCode: restored.result.exitCode,
        seededEventId: setup.seededEventId,
      },
      details: [
        "deleted Matrix state with no recovery key failed closed",
        `restore exit code: ${restored.result.exitCode}`,
        `restore error: ${restored.payload.error}`,
        `restore stdout: ${restored.artifacts.stdoutPath}`,
      ].join("\n"),
    };
  } finally {
    await cli.dispose().catch(() => undefined);
    await cleanupMatrixQaTempDevices(setup.owner, [device.deviceId]);
  }
}

export async function runMatrixQaE2eeStaleRecoveryKeyAfterBackupResetScenario(
  context: MatrixQaScenarioContext,
): Promise<MatrixQaScenarioExecution> {
  const setup = await prepareMatrixQaDestructiveSetup(
    context,
    "matrix-e2ee-stale-recovery-key-after-backup-reset",
  );
  const rotated = await setup.owner.resetRoomKeyBackup({ rotateRecoveryKey: true });
  if (!rotated.success) {
    await setup.owner.stop().catch(() => undefined);
    throw new Error(
      `Matrix recovery-key rotation failed before stale-key check: ${rotated.error ?? "unknown"}`,
    );
  }
  const freshKey = await setup.owner.getRecoveryKey();
  const freshEncodedKey = freshKey?.encodedPrivateKey?.trim();
  if (!freshEncodedKey || freshEncodedKey === setup.encodedRecoveryKey) {
    await setup.owner.stop().catch(() => undefined);
    throw new Error("Matrix backup reset did not rotate the recovery key for stale-key coverage");
  }
  const { cli, device } = await runMatrixQaExternalKeyRestore({
    accountId: "stale-key",
    context,
    deviceName: "OpenClaw Matrix QA Stale Key Restore",
    label: "stale-recovery-key-after-backup-reset",
    password: setup.ownerPassword,
    userId: setup.ownerUserId,
  });
  try {
    const restored = await runMatrixQaCliJson<MatrixQaCliBackupStatus>({
      allowNonZero: true,
      args: [
        "matrix",
        "verify",
        "backup",
        "restore",
        "--account",
        "stale-key",
        "--recovery-key-stdin",
        "--json",
      ],
      label: "restore-with-stale-key",
      runtime: cli,
      stdin: `${setup.encodedRecoveryKey}\n`,
      timeoutMs: context.timeoutMs,
    });
    assertMatrixQaCliBackupRestoreFailed(restored.payload, "stale recovery-key restore");
    return {
      artifacts: {
        backupCreatedVersion: rotated.createdVersion,
        backupPreviousVersion: rotated.previousVersion,
        recoveryDeviceId: device.deviceId,
        rotatedRecoveryKeyId: freshKey?.keyId ?? null,
        restoreError: restored.payload.error,
        restoreExitCode: restored.result.exitCode,
      },
      details: [
        "old recovery key was rejected after cross-signing and backup reset",
        `previous backup version: ${rotated.previousVersion ?? "<none>"}`,
        `current backup version: ${rotated.createdVersion ?? "<none>"}`,
        `restore error: ${restored.payload.error}`,
      ].join("\n"),
    };
  } finally {
    await cli.dispose().catch(() => undefined);
    await cleanupMatrixQaTempDevices(setup.owner, [device.deviceId]);
  }
}

export async function runMatrixQaE2eeWrongAccountRecoveryKeyScenario(
  context: MatrixQaScenarioContext,
): Promise<MatrixQaScenarioExecution> {
  const observerPassword = requireMatrixQaPassword(context, "observer");
  const driverSetup = await prepareMatrixQaDestructiveSetup(
    context,
    "matrix-e2ee-wrong-account-recovery-key",
  );
  const observer = await createMatrixQaE2eeScenarioClient({
    accessToken: context.observerAccessToken,
    actorId: `driver-destructive-${randomUUID().slice(0, 8)}`,
    baseUrl: context.baseUrl,
    deviceId: context.observerDeviceId,
    observedEvents: context.observedEvents,
    outputDir: requireMatrixQaE2eeOutputDir(context),
    password: context.observerPassword,
    scenarioId: "matrix-e2ee-wrong-account-recovery-key",
    timeoutMs: context.timeoutMs,
    userId: context.observerUserId,
  });
  try {
    await ensureMatrixQaOwnerReady({
      allowCrossSigningResetOnRepair: true,
      client: observer,
      label: "observer",
    });
    let device: Awaited<ReturnType<typeof loginMatrixQaRecoveryDevice>> | undefined;
    let cli: Awaited<ReturnType<typeof createMatrixQaRecoveryCliRuntime>> | undefined;
    try {
      device = await loginMatrixQaRecoveryDevice({
        context,
        deviceName: "OpenClaw Matrix QA Wrong Account Key",
        password: observerPassword,
        userId: context.observerUserId,
      });
      cli = await createMatrixQaRecoveryCliRuntime({
        accountId: "wrong-account",
        accessToken: device.accessToken,
        context,
        deviceId: device.deviceId,
        label: "wrong-account-recovery-key",
        userId: device.userId,
      });
      const restored = await runMatrixQaCliJson<MatrixQaCliBackupStatus>({
        allowNonZero: true,
        args: [
          "matrix",
          "verify",
          "backup",
          "restore",
          "--account",
          "wrong-account",
          "--recovery-key-stdin",
          "--json",
        ],
        label: "restore-with-wrong-account-key",
        runtime: cli,
        stdin: `${driverSetup.encodedRecoveryKey}\n`,
        timeoutMs: context.timeoutMs,
      });
      assertMatrixQaCliBackupRestoreFailed(restored.payload, "wrong-account recovery-key restore");
      return {
        artifacts: {
          observerRecoveryDeviceId: device.deviceId,
          restoreError: restored.payload.error,
          restoreExitCode: restored.result.exitCode,
        },
        details: [
          "driver recovery key was rejected for observer account backup",
          `restore exit code: ${restored.result.exitCode}`,
          `restore error: ${restored.payload.error}`,
        ].join("\n"),
      };
    } finally {
      await cli?.dispose().catch(() => undefined);
      await observer.stop().catch(() => undefined);
      if (device) {
        await observer.deleteOwnDevices([device.deviceId]).catch(() => undefined);
      }
    }
  } finally {
    await observer.stop().catch(() => undefined);
    await driverSetup.owner.stop().catch(() => undefined);
  }
}
