import {
  assertMatrixQaCliBackupRestoreSucceeded,
  isMatrixQaDeletedDeviceStatus,
  isMatrixQaVerifyStatusHealthy,
  runMatrixQaCliJson,
  runMatrixQaExternalKeyRestore,
  type MatrixQaCliBackupStatus,
  type MatrixQaCliVerificationStatus,
} from "./scenario-runtime-e2ee-destructive.cli-runtime.js";
import {
  cleanupMatrixQaTempDevices,
  prepareMatrixQaDestructiveSetup,
} from "./scenario-runtime-e2ee-destructive.setup.js";
// Qa Matrix plugin module implements scenario runtime e2ee destructive device scenarios behavior.
import type { MatrixQaScenarioContext } from "./scenario-runtime-shared.js";
import type { MatrixQaScenarioExecution } from "./scenario-types.js";

export async function runMatrixQaE2eeServerDeviceDeletedLocalStateIntactScenario(
  context: MatrixQaScenarioContext,
): Promise<MatrixQaScenarioExecution> {
  const setup = await prepareMatrixQaDestructiveSetup(
    context,
    "matrix-e2ee-server-device-deleted-local-state-intact",
  );
  const { cli, device } = await runMatrixQaExternalKeyRestore({
    accountId: "deleted-device",
    context,
    deviceName: "OpenClaw Matrix QA Deleted Device",
    label: "server-device-deleted-local-state-intact",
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
        "deleted-device",
        "--recovery-key-stdin",
        "--json",
      ],
      label: "restore-before-device-delete",
      runtime: cli,
      stdin: `${setup.encodedRecoveryKey}\n`,
      timeoutMs: context.timeoutMs,
    });
    assertMatrixQaCliBackupRestoreSucceeded(restored.payload, "deleted-device preflight");
    await setup.owner.deleteOwnDevices([device.deviceId]);
    const ownerDevicesAfterDelete = await setup.owner.listOwnDevices();
    await setup.owner.stop().catch(() => undefined);
    const defaultStatus = await runMatrixQaCliJson<MatrixQaCliVerificationStatus>({
      allowNonZero: true,
      args: ["matrix", "verify", "status", "--account", "deleted-device", "--json"],
      label: "status-after-device-delete-default",
      runtime: cli,
      timeoutMs: context.timeoutMs,
    });
    if (isMatrixQaVerifyStatusHealthy(defaultStatus)) {
      throw new Error("default deleted device status reported healthy local state");
    }
    const status = await runMatrixQaCliJson<MatrixQaCliVerificationStatus>({
      allowNonZero: true,
      args: [
        "matrix",
        "verify",
        "status",
        "--account",
        "deleted-device",
        "--allow-degraded-local-state",
        "--json",
      ],
      label: "status-after-device-delete-degraded",
      runtime: cli,
      timeoutMs: context.timeoutMs,
    });
    const ownerDeviceListContainsDeletedDevice = ownerDevicesAfterDelete.some(
      (entry) => entry.deviceId === device.deviceId,
    );
    const invalidation = isMatrixQaDeletedDeviceStatus({
      ownerDeviceListContainsDeletedDevice,
      status,
    });
    if (!invalidation.invalidated) {
      throw new Error("deleted device status did not report homeserver device invalidation");
    }
    return {
      artifacts: {
        defaultStatusError: defaultStatus.payload.error,
        defaultStatusExitCode: defaultStatus.result.exitCode,
        deletedDeviceId: device.deviceId,
        serverDeviceKnown: status.payload.serverDeviceKnown ?? null,
        statusError: status.payload.error,
        statusExitCode: status.result.exitCode,
      },
      details: [
        "server-side device deletion invalidated the surviving local credentials",
        `deleted device: ${device.deviceId}`,
        `default status exit code: ${defaultStatus.result.exitCode}`,
        `degraded status exit code: ${status.result.exitCode}`,
        invalidation.authInvalidated
          ? `status error: ${status.payload.error}`
          : `device present on server: ${invalidation.deviceMissing ? "no" : "yes"}`,
      ].join("\n"),
    };
  } finally {
    await cli.dispose().catch(() => undefined);
    await setup.owner.stop().catch(() => undefined);
  }
}

export async function runMatrixQaE2eeServerDeviceDeletedReloginRecoversScenario(
  context: MatrixQaScenarioContext,
): Promise<MatrixQaScenarioExecution> {
  const setup = await prepareMatrixQaDestructiveSetup(
    context,
    "matrix-e2ee-server-device-deleted-relogin-recovers",
  );
  const deleted = await runMatrixQaExternalKeyRestore({
    accountId: "deleted-device-recovery",
    context,
    deviceName: "OpenClaw Matrix QA Deleted Device Recovery Source",
    label: "server-device-deleted-relogin-source",
    password: setup.ownerPassword,
    userId: setup.ownerUserId,
  });
  let replacement: Awaited<ReturnType<typeof runMatrixQaExternalKeyRestore>> | undefined;
  try {
    const preflight = await runMatrixQaCliJson<MatrixQaCliBackupStatus>({
      args: [
        "matrix",
        "verify",
        "backup",
        "restore",
        "--account",
        "deleted-device-recovery",
        "--recovery-key-stdin",
        "--json",
      ],
      label: "restore-before-device-delete",
      runtime: deleted.cli,
      stdin: `${setup.encodedRecoveryKey}\n`,
      timeoutMs: context.timeoutMs,
    });
    assertMatrixQaCliBackupRestoreSucceeded(preflight.payload, "deleted-device recovery preflight");

    await setup.owner.deleteOwnDevices([deleted.device.deviceId]);
    const ownerDevicesAfterDelete = await setup.owner.listOwnDevices();
    await setup.owner.stop().catch(() => undefined);
    const defaultStatus = await runMatrixQaCliJson<MatrixQaCliVerificationStatus>({
      allowNonZero: true,
      args: ["matrix", "verify", "status", "--account", "deleted-device-recovery", "--json"],
      label: "status-after-source-device-delete",
      runtime: deleted.cli,
      timeoutMs: context.timeoutMs,
    });
    const invalidation = isMatrixQaDeletedDeviceStatus({
      ownerDeviceListContainsDeletedDevice: ownerDevicesAfterDelete.some(
        (entry) => entry.deviceId === deleted.device.deviceId,
      ),
      status: defaultStatus,
    });
    if (isMatrixQaVerifyStatusHealthy(defaultStatus) || !invalidation.invalidated) {
      throw new Error("deleted source device did not fail closed before recovery re-login");
    }

    replacement = await runMatrixQaExternalKeyRestore({
      accountId: "deleted-device-recovery-relogin",
      context,
      deviceName: "OpenClaw Matrix QA Deleted Device Recovery Relogin",
      label: "server-device-deleted-relogin-recovery",
      password: setup.ownerPassword,
      userId: setup.ownerUserId,
    });
    const restored = await runMatrixQaCliJson<MatrixQaCliBackupStatus>({
      args: [
        "matrix",
        "verify",
        "backup",
        "restore",
        "--account",
        "deleted-device-recovery-relogin",
        "--recovery-key-stdin",
        "--json",
      ],
      label: "restore-after-relogin",
      runtime: replacement.cli,
      stdin: `${setup.encodedRecoveryKey}\n`,
      timeoutMs: context.timeoutMs,
    });
    assertMatrixQaCliBackupRestoreSucceeded(restored.payload, "deleted-device relogin recovery");
    const status = await runMatrixQaCliJson<MatrixQaCliVerificationStatus>({
      args: [
        "matrix",
        "verify",
        "status",
        "--account",
        "deleted-device-recovery-relogin",
        "--json",
      ],
      label: "status-after-relogin-restore",
      runtime: replacement.cli,
      timeoutMs: context.timeoutMs,
    });
    const backupKeyLoaded =
      status.payload.backup?.matchesDecryptionKey === true &&
      status.payload.backup?.decryptionKeyCached === true &&
      !status.payload.backup?.keyLoadError;
    if (!backupKeyLoaded) {
      throw new Error("deleted-device re-login recovery did not restore usable backup access");
    }
    return {
      artifacts: {
        defaultStatusError: defaultStatus.payload.error,
        defaultStatusExitCode: defaultStatus.result.exitCode,
        deletedDeviceId: deleted.device.deviceId,
        recoveryKeyAccepted: backupKeyLoaded,
        replacementDeviceId: replacement.device.deviceId,
        restoreImported: restored.payload.imported,
        restoreTotal: restored.payload.total,
        statusExitCode: status.result.exitCode,
      },
      details: [
        "server-side device deletion failed closed, then a replacement login restored backup access",
        `deleted device: ${deleted.device.deviceId}`,
        `replacement device: ${replacement.device.deviceId}`,
        `default deleted-device status exit code: ${defaultStatus.result.exitCode}`,
        `restore imported/total: ${restored.payload.imported ?? 0}/${restored.payload.total ?? 0}`,
        `backup usable after re-login: ${backupKeyLoaded ? "yes" : "no"}`,
      ].join("\n"),
    };
  } finally {
    await replacement?.cli.dispose().catch(() => undefined);
    await deleted.cli.dispose().catch(() => undefined);
    await cleanupMatrixQaTempDevices(setup.owner, [
      replacement?.device.deviceId,
      deleted.device.deviceId,
    ]);
  }
}
