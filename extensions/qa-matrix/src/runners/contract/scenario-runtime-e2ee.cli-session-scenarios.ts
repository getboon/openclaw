// Qa Matrix plugin module implements e2ee CLI gateway-reply/self-verification scenario behavior.
import { randomUUID } from "node:crypto";
import { createMatrixQaClient } from "../../substrate/client.js";
import { createMatrixQaE2eeScenarioClient } from "../../substrate/e2ee-client.js";
import { buildMatrixQaE2eeScenarioRoomKey } from "./scenario-catalog.js";
import {
  patchMatrixQaGatewayMatrixAccount,
  replaceMatrixQaGatewayMatrixAccount,
} from "./scenario-runtime-config.js";
import {
  ensureMatrixQaE2eeOwnDeviceVerified,
  isMatrixQaCliBackupUsable,
  requireMatrixQaE2eeOutputDir,
  requireMatrixQaGatewayConfigPath,
  waitForMatrixQaVerificationSummary,
  type MatrixQaCliBackupRestoreStatus,
  type MatrixQaCliEncryptionSetupStatus,
  type MatrixQaCliVerificationStatus,
} from "./scenario-runtime-e2ee.bootstrap.js";
import {
  assertMatrixQaCliSasMatches,
  createMatrixQaCliGatewayRuntime,
  createMatrixQaCliSelfVerificationRuntime,
  createMatrixQaE2eeCliOwnerClient,
  isMatrixQaCliOwnerSelfVerification,
  parseMatrixQaCliJson,
  parseMatrixQaCliSasText,
  parseMatrixQaCliSummaryField,
  registerMatrixQaCliE2eeAccount,
  writeMatrixQaCliOutputArtifacts,
} from "./scenario-runtime-e2ee.cli-runtime.js";
import { assertMatrixQaCliE2eeStatus } from "./scenario-runtime-e2ee.cli-setup-helpers.js";
import { buildMatrixE2eeReplyArtifact } from "./scenario-runtime-e2ee.verification-context.js";
import {
  assertTopLevelReplyArtifact,
  buildMatrixQaToken,
  buildMatrixReplyDetails,
  buildMentionPrompt,
  isMatrixQaExactMarkerReply,
  type MatrixQaScenarioContext,
} from "./scenario-runtime-shared.js";
import type { MatrixQaScenarioExecution } from "./scenario-types.js";

export async function runMatrixQaE2eeCliSetupThenGatewayReplyScenario(
  context: MatrixQaScenarioContext,
): Promise<MatrixQaScenarioExecution> {
  if (!context.restartGatewayAfterStateMutation) {
    throw new Error(
      "Matrix CLI setup gateway reply scenario requires hard gateway restart support",
    );
  }
  const gatewayConfigPath = requireMatrixQaGatewayConfigPath(context);
  const accountId = "cli-setup-gateway";
  const scenarioId = "matrix-e2ee-cli-setup-then-gateway-reply";
  const roomKey = buildMatrixQaE2eeScenarioRoomKey(scenarioId);
  const account = await registerMatrixQaCliE2eeAccount({
    context,
    deviceName: "OpenClaw Matrix QA CLI Setup Gateway",
    scenarioId,
  });
  const driverAccount = await registerMatrixQaCliE2eeAccount({
    context,
    deviceName: "OpenClaw Matrix QA CLI Setup Driver",
    scenarioId,
  });
  const driverApi = createMatrixQaClient({
    accessToken: driverAccount.accessToken,
    baseUrl: context.baseUrl,
  });
  const gatewayApi = createMatrixQaClient({
    accessToken: account.accessToken,
    baseUrl: context.baseUrl,
  });
  const roomId = await driverApi.createPrivateRoom({
    encrypted: true,
    inviteUserIds: [account.userId],
    name: "Matrix QA CLI Setup Gateway E2EE",
  });
  await gatewayApi.joinRoom(roomId);

  const accountConfig = {
    accessToken: account.accessToken,
    deviceId: account.deviceId,
    dm: {
      allowFrom: [driverAccount.userId],
      enabled: true,
      policy: "allowlist",
      sessionScope: "per-room",
      threadReplies: "inbound",
    },
    enabled: true,
    encryption: false,
    groupAllowFrom: [driverAccount.userId],
    groupPolicy: "allowlist",
    groups: {
      [roomId]: {
        enabled: true,
        requireMention: true,
      },
    },
    homeserver: context.baseUrl,
    initialSyncLimit: 1,
    name: "Matrix QA CLI Setup Gateway",
    network: {
      dangerouslyAllowPrivateNetwork: true,
    },
    password: account.password,
    startupVerification: "off",
    threadReplies: "inbound",
    userId: account.userId,
  };
  await context.restartGatewayAfterStateMutation(
    async () => {
      await replaceMatrixQaGatewayMatrixAccount({
        accountConfig,
        accountId,
        configPath: gatewayConfigPath,
      });
    },
    {
      timeoutMs: context.timeoutMs,
      waitAccountId: accountId,
    },
  );
  await context.waitGatewayAccountReady?.(accountId, {
    timeoutMs: context.timeoutMs,
  });
  const cli = await createMatrixQaCliGatewayRuntime({
    artifactLabel: "cli-setup-then-gateway-reply",
    context,
  });
  try {
    const setupResult = await cli.run([
      "matrix",
      "encryption",
      "setup",
      "--account",
      accountId,
      "--json",
    ]);
    const setupArtifacts = await writeMatrixQaCliOutputArtifacts({
      label: "encryption-setup",
      result: setupResult,
      rootDir: cli.rootDir,
    });
    const setup = parseMatrixQaCliJson(setupResult) as MatrixQaCliEncryptionSetupStatus; // SAFETY: parseMatrixQaCliJson returns unknown; this narrows the CLI's own --json output contract under test, and the checks below validate the expected fields at runtime.
    if (
      setup.accountId !== accountId ||
      setup.success !== true ||
      setup.bootstrap?.success !== true
    ) {
      throw new Error(
        `Matrix CLI gateway account setup did not succeed: ${setup.bootstrap?.error ?? "unknown error"}`,
      );
    }
    if (setup.status) {
      assertMatrixQaCliE2eeStatus("Matrix CLI gateway account setup", setup.status);
    }
    await context.restartGatewayAfterStateMutation(
      async () => {
        await patchMatrixQaGatewayMatrixAccount({
          accountPatch: {
            encryption: true,
            password: account.password,
          },
          accountId,
          configPath: gatewayConfigPath,
        });
      },
      {
        timeoutMs: context.timeoutMs,
        waitAccountId: accountId,
      },
    );
    await context.waitGatewayAccountReady?.(accountId, {
      timeoutMs: context.timeoutMs,
    });
    const driverClient = await createMatrixQaE2eeScenarioClient({
      accessToken: driverAccount.accessToken,
      actorId: `driver-cli-setup-gateway-${randomUUID().slice(0, 8)}`,
      baseUrl: context.baseUrl,
      deviceId: driverAccount.deviceId,
      observedEvents: context.observedEvents,
      outputDir: requireMatrixQaE2eeOutputDir(context),
      password: driverAccount.password,
      scenarioId,
      timeoutMs: context.timeoutMs,
      userId: driverAccount.userId,
    });
    const replied = await (async () => {
      try {
        await ensureMatrixQaE2eeOwnDeviceVerified({
          client: driverClient,
          label: "Matrix CLI setup scenario driver",
        });
        await driverClient.waitForJoinedMember({
          roomId,
          timeoutMs: context.timeoutMs,
          userId: account.userId,
        });
        await driverClient.prime();
        const token = buildMatrixQaToken("MATRIX_QA_E2EE_CLI_GATEWAY");
        const driverEventId = await driverClient.sendTextMessage({
          body: buildMentionPrompt(account.userId, token),
          mentionUserIds: [account.userId],
          roomId,
        });
        const matched = await driverClient.waitForRoomEvent({
          predicate: (event) =>
            isMatrixQaExactMarkerReply(event, {
              roomId,
              sutUserId: account.userId,
              token,
            }) && event.relatesTo === undefined,
          roomId,
          timeoutMs: context.timeoutMs,
        });
        const reply = buildMatrixE2eeReplyArtifact(matched.event, token);
        assertTopLevelReplyArtifact("gateway reply", reply);
        return {
          driverEventId,
          reply,
        };
      } finally {
        await driverClient.stop();
      }
    })();

    return {
      artifacts: {
        accountId,
        cliDeviceId: setup.status?.deviceId ?? account.deviceId ?? null,
        driverUserId: driverAccount.userId,
        encryptionChanged: setup.encryptionChanged,
        gatewayReply: replied.reply,
        gatewayUserId: account.userId,
        roomKey,
        roomId,
        setupSuccess: setup.success,
        verificationBootstrapSuccess: setup.bootstrap.success,
      },
      details: [
        "Matrix CLI encryption setup left the gateway able to reply in an encrypted room",
        `setup stdout: ${setupArtifacts.stdoutPath}`,
        `setup stderr: ${setupArtifacts.stderrPath}`,
        `driver user: ${driverAccount.userId}`,
        `gateway user: ${account.userId}`,
        `encrypted room key: ${roomKey}`,
        `encrypted room id: ${roomId}`,
        `driver event: ${replied.driverEventId}`,
        ...buildMatrixReplyDetails("gateway reply", replied.reply),
      ].join("\n"),
    };
  } finally {
    await cli.dispose();
  }
}

export async function runMatrixQaE2eeCliSelfVerificationScenario(
  context: MatrixQaScenarioContext,
): Promise<MatrixQaScenarioExecution> {
  const accountId = "cli";
  const account = await registerMatrixQaCliE2eeAccount({
    context,
    deviceName: "OpenClaw Matrix QA CLI Self Verification Owner",
    scenarioId: "matrix-e2ee-cli-self-verification",
  });
  const owner = await createMatrixQaE2eeCliOwnerClient({
    account,
    context,
    scenarioId: "matrix-e2ee-cli-self-verification",
  });
  try {
    const ownerReady = await ensureMatrixQaE2eeOwnDeviceVerified({
      client: owner,
      label: "CLI self-verification owner",
    });
    const encodedRecoveryKey = ownerReady.recoveryKey?.encodedPrivateKey?.trim();
    if (!encodedRecoveryKey) {
      throw new Error("Matrix E2EE self-verification scenario did not expose a recovery key");
    }
    const loginClient = createMatrixQaClient({
      baseUrl: context.baseUrl,
    });
    const cliDevice = await loginClient.loginWithPassword({
      deviceName: "OpenClaw Matrix QA CLI Self Verification Device",
      password: account.password,
      userId: account.userId,
    });
    if (!cliDevice.deviceId) {
      throw new Error("Matrix E2EE CLI verification login did not return a device id");
    }

    const cli = await createMatrixQaCliSelfVerificationRuntime({
      accountId,
      accessToken: cliDevice.accessToken,
      context,
      deviceId: cliDevice.deviceId,
      userId: cliDevice.userId,
    });
    try {
      const restoreResult = await cli.run(
        [
          "matrix",
          "verify",
          "backup",
          "restore",
          "--account",
          accountId,
          "--recovery-key-stdin",
          "--json",
        ],
        context.timeoutMs,
        `${encodedRecoveryKey}\n`,
      );
      const restoreArtifacts = await writeMatrixQaCliOutputArtifacts({
        label: "verify-backup-restore",
        result: restoreResult,
        rootDir: cli.rootDir,
      });
      const restored = parseMatrixQaCliJson(restoreResult) as MatrixQaCliBackupRestoreStatus; // SAFETY: parseMatrixQaCliJson returns unknown; this narrows the CLI's own --json output contract under test, and the checks below validate the expected fields at runtime.
      if (
        restored.success !== true ||
        restored.backup?.decryptionKeyCached !== true ||
        restored.backup?.matchesDecryptionKey !== true ||
        restored.backup?.keyLoadError
      ) {
        throw new Error(
          `Matrix CLI recovery key did not load matching room-key backup material before self-verification: ${
            restored.error ?? restored.backup?.keyLoadError ?? "unknown backup state"
          }`,
        );
      }
      const session = cli.start(
        [
          "matrix",
          "verify",
          "self",
          "--account",
          accountId,
          "--timeout-ms",
          String(context.timeoutMs),
        ],
        context.timeoutMs * 2,
      );
      try {
        const requestOutput = await session.waitForOutput(
          (output) => output.text.includes("Accept this verification request"),
          "self-verification request guidance",
          context.timeoutMs,
        );
        const cliTransactionId = parseMatrixQaCliSummaryField(requestOutput.text, "Transaction id");
        const ownerRequested = await waitForMatrixQaVerificationSummary({
          client: owner,
          label: "owner received CLI self-verification request",
          predicate: (summary) =>
            isMatrixQaCliOwnerSelfVerification({
              cliDeviceId: cliTransactionId ? undefined : cliDevice.deviceId,
              ownerUserId: account.userId,
              requirePending: true,
              summary,
              transactionId: cliTransactionId ?? undefined,
            }),
          timeoutMs: context.timeoutMs,
        });
        if (ownerRequested.canAccept) {
          await owner.acceptVerification(ownerRequested.id);
        }

        const sasOutput = await session.waitForOutput(
          (output) => /^SAS (?:emoji|decimals):/m.test(output.text),
          "SAS emoji or decimals",
          context.timeoutMs,
        );
        const cliSas = parseMatrixQaCliSasText(
          sasOutput.text,
          "interactive openclaw matrix verify self",
        );
        const ownerSas = await waitForMatrixQaVerificationSummary({
          client: owner,
          label: "owner SAS for CLI self-verification",
          predicate: (summary) =>
            isMatrixQaCliOwnerSelfVerification({
              cliDeviceId: cliTransactionId ? undefined : cliDevice.deviceId,
              ownerUserId: account.userId,
              requireSas: true,
              summary,
              transactionId: cliTransactionId ?? undefined,
            }),
          timeoutMs: context.timeoutMs,
        });
        const sasArtifact = assertMatrixQaCliSasMatches({
          cliSas,
          owner: ownerSas,
        });
        const ownerConfirm = owner.confirmVerificationSas(ownerSas.id);
        await session.writeStdin("yes\n");
        session.endStdin();
        await ownerConfirm;
        const completedCli = await session.wait();
        const selfVerificationArtifacts = await writeMatrixQaCliOutputArtifacts({
          label: "verify-self",
          result: completedCli,
          rootDir: cli.rootDir,
        });
        if (!/^Device verified by owner:\s*yes$/m.test(completedCli.stdout)) {
          throw new Error(
            "Interactive Matrix CLI self-verification did not report final device verification",
          );
        }
        if (!/^Cross-signing verified:\s*yes$/m.test(completedCli.stdout)) {
          throw new Error(
            "Interactive Matrix CLI self-verification did not report full Matrix identity trust",
          );
        }
        const completedOwner = await waitForMatrixQaVerificationSummary({
          client: owner,
          label: "owner completed CLI self-verification",
          predicate: (summary) =>
            isMatrixQaCliOwnerSelfVerification({
              cliDeviceId: cliTransactionId ? undefined : cliDevice.deviceId,
              ownerUserId: account.userId,
              requireCompleted: true,
              summary,
              transactionId: cliTransactionId ?? undefined,
            }),
          timeoutMs: context.timeoutMs,
        });
        const cliVerificationId =
          completedCli.stdout.match(/^Verification id:\s*(\S+)/m)?.[1] ?? "interactive-cli";
        const statusResult = await cli.run([
          "matrix",
          "verify",
          "status",
          "--account",
          accountId,
          "--json",
        ]);
        const statusArtifacts = await writeMatrixQaCliOutputArtifacts({
          label: "verify-status",
          result: statusResult,
          rootDir: cli.rootDir,
        });
        const status = parseMatrixQaCliJson(statusResult) as MatrixQaCliVerificationStatus; // SAFETY: parseMatrixQaCliJson returns unknown; this narrows the CLI's own --json output contract under test, and the checks below validate the expected fields at runtime.
        if (
          status.verified !== true ||
          status.crossSigningVerified !== true ||
          status.signedByOwner !== true ||
          status.backup?.trusted !== true ||
          status.backup?.matchesDecryptionKey !== true ||
          status.backup?.keyLoadError
        ) {
          throw new Error(
            `Matrix CLI device was not fully usable after SAS completion: ownerVerified=${
              status.verified === true &&
              status.crossSigningVerified === true &&
              status.signedByOwner === true
                ? "yes"
                : "no"
            }, backupUsable=${isMatrixQaCliBackupUsable(status.backup) ? "yes" : "no"}${
              status.backup?.keyLoadError ? `, backupError=${status.backup.keyLoadError}` : ""
            }`,
          );
        }
        return {
          artifacts: {
            completedVerificationIds: [cliVerificationId, completedOwner.id],
            currentDeviceId: status.deviceId ?? cliDevice.deviceId,
            ...(cliSas.kind === "emoji" ? { sasEmoji: sasArtifact } : {}),
            secondaryDeviceId: cliDevice.deviceId,
          },
          details: [
            "Matrix CLI self-verification established full Matrix identity trust through interactive openclaw matrix verify self",
            "cli secret config cleaned after run: yes",
            `cli backup restore stdout: ${restoreArtifacts.stdoutPath}`,
            `cli backup restore stderr: ${restoreArtifacts.stderrPath}`,
            `cli verify self stdout: ${selfVerificationArtifacts.stdoutPath}`,
            `cli verify self stderr: ${selfVerificationArtifacts.stderrPath}`,
            `cli verify status stdout: ${statusArtifacts.stdoutPath}`,
            `cli verify status stderr: ${statusArtifacts.stderrPath}`,
            `cli device: ${cliDevice.deviceId}`,
            `cli verification id: ${cliVerificationId}`,
            `owner-side verification id: ${completedOwner.id}`,
            `transaction: ${completedOwner.transactionId ?? "<none>"}`,
            `cli verified by owner: ${status.verified ? "yes" : "no"}`,
            `cli cross-signing verified: ${status.crossSigningVerified ? "yes" : "no"}`,
            `cli backup usable: ${isMatrixQaCliBackupUsable(status.backup) ? "yes" : "no"}`,
          ].join("\n"),
        };
      } finally {
        session.kill();
      }
    } finally {
      try {
        await cli.dispose();
      } finally {
        await owner.stop().catch(() => undefined);
        await owner.deleteOwnDevices([cliDevice.deviceId]).catch(() => undefined);
      }
    }
  } finally {
    await owner.stop().catch(() => undefined);
  }
}
