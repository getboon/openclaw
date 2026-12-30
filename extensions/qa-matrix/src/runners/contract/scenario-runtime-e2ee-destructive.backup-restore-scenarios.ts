// Qa Matrix plugin module implements scenario runtime e2ee destructive backup restore scenarios behavior.
import { randomUUID } from "node:crypto";
import {
  corruptMatrixQaCliIdbSnapshot,
  deleteMatrixQaServerRoomKeyBackup,
} from "./scenario-runtime-e2ee-destructive.account-state.js";
import {
  assertMatrixQaCliBackupRestoreSucceeded,
  runMatrixQaCliJson,
  runMatrixQaExternalKeyRestore,
  waitForMatrixQaNonEmptyCliBackupRestore,
  type MatrixQaCliBackupStatus,
} from "./scenario-runtime-e2ee-destructive.cli-runtime.js";
import {
  cleanupMatrixQaTempDevices,
  prepareMatrixQaDestructiveSetup,
} from "./scenario-runtime-e2ee-destructive.setup.js";
import type { MatrixQaScenarioContext } from "./scenario-runtime-shared.js";
import type { MatrixQaScenarioExecution } from "./scenario-types.js";

export async function runMatrixQaE2eeServerBackupDeletedLocalStateIntactScenario(
  context: MatrixQaScenarioContext,
): Promise<MatrixQaScenarioExecution> {
  const setup = await prepareMatrixQaDestructiveSetup(
    context,
    "matrix-e2ee-server-backup-deleted-local-state-intact",
  );
  try {
    const before = await setup.owner.restoreRoomKeyBackup({
      recoveryKey: setup.encodedRecoveryKey,
    });
    if (!before.success || !before.backupVersion) {
      throw new Error(`Matrix backup preflight restore failed: ${before.error ?? "unknown"}`);
    }
    const deleteStatus = await deleteMatrixQaServerRoomKeyBackup({
      accessToken: setup.ownerAccessToken,
      baseUrl: context.baseUrl,
      version: before.backupVersion,
    });
    const after = await setup.owner.restoreRoomKeyBackup({
      recoveryKey: setup.encodedRecoveryKey,
    });
    if (after.success) {
      throw new Error("restore unexpectedly succeeded after server room-key backup deletion");
    }
    const localEventId = await setup.owner.sendTextMessage({
      body: `E2EE local crypto still sends after backup deletion ${randomUUID().slice(0, 8)}`,
      roomId: setup.roomId,
    });
    return {
      artifacts: {
        backupDeletedHttpStatus: deleteStatus,
        deletedBackupVersion: before.backupVersion,
        localEventId,
        restoreErrorAfterDelete: after.error,
        seededEventId: setup.seededEventId,
      },
      details: [
        "server room-key backup was deleted while local crypto state stayed intact",
        `deleted backup version: ${before.backupVersion}`,
        `delete HTTP status: ${deleteStatus}`,
        `restore after delete error: ${after.error}`,
        `local encrypted send after delete: ${localEventId}`,
      ].join("\n"),
    };
  } finally {
    await setup.owner.resetRoomKeyBackup().catch(() => undefined);
    await setup.owner.stop().catch(() => undefined);
  }
}

export async function runMatrixQaE2eeServerBackupDeletedLocalReuploadRestoresScenario(
  context: MatrixQaScenarioContext,
): Promise<MatrixQaScenarioExecution> {
  const scenarioId = "matrix-e2ee-server-backup-deleted-local-reupload-restores";
  const setup = await prepareMatrixQaDestructiveSetup(context, scenarioId);
  const { cli, device } = await runMatrixQaExternalKeyRestore({
    accountId: "backup-reupload",
    context,
    deviceName: "OpenClaw Matrix QA Backup Reupload Restore",
    label: "server-backup-deleted-local-reupload-restores",
    password: setup.ownerPassword,
    userId: setup.ownerUserId,
  });
  try {
    const before = await setup.owner.restoreRoomKeyBackup({
      recoveryKey: setup.encodedRecoveryKey,
    });
    if (!before.success || !before.backupVersion) {
      throw new Error(
        `Matrix backup reupload preflight restore failed: ${before.error ?? "unknown"}`,
      );
    }
    const deleteStatus = await deleteMatrixQaServerRoomKeyBackup({
      accessToken: setup.ownerAccessToken,
      baseUrl: context.baseUrl,
      version: before.backupVersion,
    });
    const afterDelete = await setup.owner.restoreRoomKeyBackup({
      recoveryKey: setup.encodedRecoveryKey,
    });
    if (afterDelete.success) {
      throw new Error("restore unexpectedly succeeded after server room-key backup deletion");
    }
    const reset = await setup.owner.resetRoomKeyBackup();
    if (!reset.success || !reset.createdVersion) {
      throw new Error(
        `Matrix backup reset after server deletion failed: ${reset.error ?? "unknown"}`,
      );
    }
    const restored = await waitForMatrixQaNonEmptyCliBackupRestore({
      accountId: "backup-reupload",
      cli,
      label: "restore-after-server-backup-reupload",
      recoveryKey: setup.encodedRecoveryKey,
      timeoutMs: context.timeoutMs,
    });
    return {
      artifacts: {
        backupCreatedVersion: reset.createdVersion,
        backupDeletedHttpStatus: deleteStatus,
        deletedBackupVersion: before.backupVersion,
        recoveryDeviceId: device.deviceId,
        restoreErrorAfterDelete: afterDelete.error,
        restoreImported: restored.payload.imported,
        restoreTotal: restored.payload.total,
        seededEventId: setup.seededEventId,
      },
      details: [
        "server room-key backup was deleted, then recreated from intact local crypto state",
        `deleted backup version: ${before.backupVersion}`,
        `delete HTTP status: ${deleteStatus}`,
        `fresh backup version: ${reset.createdVersion}`,
        `restore after delete error: ${afterDelete.error}`,
        `fresh device restored imported/total: ${restored.payload.imported ?? 0}/${restored.payload.total ?? 0}`,
      ].join("\n"),
    };
  } finally {
    await cli.dispose().catch(() => undefined);
    await cleanupMatrixQaTempDevices(setup.owner, [device.deviceId]);
  }
}

export async function runMatrixQaE2eeCorruptCryptoIdbSnapshotScenario(
  context: MatrixQaScenarioContext,
): Promise<MatrixQaScenarioExecution> {
  const setup = await prepareMatrixQaDestructiveSetup(
    context,
    "matrix-e2ee-corrupt-crypto-idb-snapshot",
  );
  const { cli, device } = await runMatrixQaExternalKeyRestore({
    accountId: "corrupt-idb",
    context,
    deviceName: "OpenClaw Matrix QA Corrupt IDB Restore",
    label: "corrupt-crypto-idb-snapshot",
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
        "corrupt-idb",
        "--recovery-key-stdin",
        "--json",
      ],
      label: "initial-restore-before-corruption",
      runtime: cli,
      stdin: `${setup.encodedRecoveryKey}\n`,
      timeoutMs: context.timeoutMs,
    });
    assertMatrixQaCliBackupRestoreSucceeded(initial.payload, "corrupt-idb initial restore");
    const corruptedPath = await corruptMatrixQaCliIdbSnapshot({
      deviceId: device.deviceId,
      runtime: cli,
      userId: device.userId,
    });
    const repaired = await runMatrixQaCliJson<MatrixQaCliBackupStatus>({
      args: [
        "matrix",
        "verify",
        "backup",
        "restore",
        "--account",
        "corrupt-idb",
        "--recovery-key-stdin",
        "--json",
      ],
      label: "restore-after-idb-corruption",
      runtime: cli,
      stdin: `${setup.encodedRecoveryKey}\n`,
      timeoutMs: context.timeoutMs,
    });
    assertMatrixQaCliBackupRestoreSucceeded(repaired.payload, "corrupt-idb recovery");
    return {
      artifacts: {
        corruptedPath,
        recoveryDeviceId: device.deviceId,
        restoreImported: repaired.payload.imported,
        restoreTotal: repaired.payload.total,
      },
      details: [
        "corrupted Matrix IDB snapshot state was repaired by explicit backup restore",
        `corrupted state: ${corruptedPath}`,
        `restore imported/total: ${repaired.payload.imported ?? 0}/${repaired.payload.total ?? 0}`,
      ].join("\n"),
    };
  } finally {
    await cli.dispose().catch(() => undefined);
    await cleanupMatrixQaTempDevices(setup.owner, [device.deviceId]);
  }
}

export async function runMatrixQaE2eeHistoryExistsBackupEmptyScenario(
  context: MatrixQaScenarioContext,
): Promise<MatrixQaScenarioExecution> {
  const setup = await prepareMatrixQaDestructiveSetup(
    context,
    "matrix-e2ee-history-exists-backup-empty",
  );
  const reset = await setup.owner.resetRoomKeyBackup();
  if (!reset.success) {
    await setup.owner.stop().catch(() => undefined);
    throw new Error(`Matrix empty-backup reset failed: ${reset.error ?? "unknown"}`);
  }
  const freshKey = await setup.owner.getRecoveryKey();
  const freshEncodedKey = freshKey?.encodedPrivateKey?.trim();
  if (!freshEncodedKey) {
    await setup.owner.stop().catch(() => undefined);
    throw new Error("Matrix empty-backup reset did not expose a fresh recovery key");
  }
  const { cli, device } = await runMatrixQaExternalKeyRestore({
    accountId: "empty-backup",
    context,
    deviceName: "OpenClaw Matrix QA Empty Backup",
    label: "history-exists-backup-empty",
    password: setup.ownerPassword,
    userId: setup.ownerUserId,
  });
  try {
    const restored = await waitForMatrixQaNonEmptyCliBackupRestore({
      accountId: "empty-backup",
      cli,
      label: "restore-reset-backup",
      recoveryKey: freshEncodedKey,
      timeoutMs: context.timeoutMs,
    });
    return {
      artifacts: {
        backupCreatedVersion: reset.createdVersion,
        historyEventId: setup.seededEventId,
        recoveryDeviceId: device.deviceId,
        restoreImported: restored.payload.imported,
        restoreTotal: restored.payload.total,
      },
      details: [
        "encrypted history survived a server backup reset through local key re-upload",
        `history event: ${setup.seededEventId}`,
        `reset backup version: ${reset.createdVersion ?? "<none>"}`,
        `restore imported/total: ${restored.payload.imported ?? 0}/${restored.payload.total ?? 0}`,
      ].join("\n"),
    };
  } finally {
    await cli.dispose().catch(() => undefined);
    await cleanupMatrixQaTempDevices(setup.owner, [device.deviceId]);
  }
}
