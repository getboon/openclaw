// Qa Matrix plugin module implements scenario runtime e2ee destructive sync state scenario behavior.
import { createMatrixQaClient } from "../../substrate/client.js";
import type { MatrixQaE2eeScenarioClient } from "../../substrate/e2ee-client.js";
import { buildMatrixQaE2eeScenarioRoomKey } from "./scenario-catalog.js";
import {
  readMatrixQaGatewayMatrixAccount,
  replaceMatrixQaGatewayMatrixAccount,
} from "./scenario-runtime-config.js";
import {
  createMatrixQaDriverPersistentClient,
  registerMatrixQaDestructiveOwner,
  requireMatrixQaGatewayConfigPath,
} from "./scenario-runtime-e2ee-destructive.setup.js";
import {
  assertTopLevelReplyArtifact,
  buildMentionPrompt,
  buildMatrixReplyArtifact,
  buildMatrixReplyDetails,
  buildMatrixQaToken,
  createMatrixQaDriverScenarioClient,
  isMatrixQaExactMarkerReply,
  type MatrixQaScenarioContext,
} from "./scenario-runtime-shared.js";
import {
  deleteMatrixSyncStoreCursor,
  waitForMatrixSyncStoreWithCursor,
} from "./scenario-runtime-state-files.js";
import type { MatrixQaScenarioExecution } from "./scenario-types.js";

export async function runMatrixQaE2eeSyncStateLossCryptoIntactScenario(
  context: MatrixQaScenarioContext,
): Promise<MatrixQaScenarioExecution> {
  if (!context.gatewayStateDir || !context.restartGatewayAfterStateMutation) {
    throw new Error("Matrix E2EE sync-state loss scenario requires gateway state restart support");
  }
  const restoreAccountId = context.sutAccountId ?? "sut";
  const configPath = requireMatrixQaGatewayConfigPath(context);
  const originalAccountConfig = await readMatrixQaGatewayMatrixAccount({
    accountId: restoreAccountId,
    configPath,
  });
  const accountId = "sync-state-loss-gateway";
  const account = await registerMatrixQaDestructiveOwner(
    context,
    "matrix-e2ee-sync-state-loss-crypto-intact",
  );
  const roomKey = `${buildMatrixQaE2eeScenarioRoomKey("matrix-e2ee-sync-state-loss-crypto-intact")}-recovery`;
  const rawDriver = createMatrixQaDriverScenarioClient(context);
  const roomId = await rawDriver.createPrivateRoom({
    encrypted: true,
    inviteUserIds: [context.observerUserId, account.userId],
    name: "Matrix QA E2EE Sync State Loss Recovery Room",
  });
  await Promise.all([
    createMatrixQaClient({
      accessToken: context.observerAccessToken,
      baseUrl: context.baseUrl,
    }).joinRoom(roomId),
    createMatrixQaClient({
      accessToken: account.accessToken,
      baseUrl: context.baseUrl,
    }).joinRoom(roomId),
  ]);
  const accountConfig: Record<string, unknown> = {
    ...originalAccountConfig,
    accessToken: account.accessToken,
    deviceId: account.deviceId,
    enabled: true,
    encryption: true,
    groups: {
      [roomId]: {
        enabled: true,
        requireMention: true,
      },
    },
    homeserver: context.baseUrl,
    password: account.password,
    startupVerification: "off",
    userId: account.userId,
  };
  let driver: MatrixQaE2eeScenarioClient | undefined;
  let gatewayAccountReplaced = false;
  try {
    await context.restartGatewayAfterStateMutation(
      async () => {
        await replaceMatrixQaGatewayMatrixAccount({
          accountConfig,
          accountId,
          configPath,
        });
        gatewayAccountReplaced = true;
      },
      {
        timeoutMs: context.timeoutMs,
        waitAccountId: accountId,
      },
    );
    const syncStore = await waitForMatrixSyncStoreWithCursor({
      accountId,
      context,
      stateDir: context.gatewayStateDir,
      timeoutMs: context.timeoutMs,
      userId: account.userId,
    });
    await context.restartGatewayAfterStateMutation(
      async () => {
        await deleteMatrixSyncStoreCursor(syncStore);
      },
      {
        timeoutMs: context.timeoutMs,
        waitAccountId: accountId,
      },
    );
    await context.waitGatewayAccountReady?.(accountId, {
      timeoutMs: context.timeoutMs,
    });
    driver = await createMatrixQaDriverPersistentClient(
      context,
      "matrix-e2ee-sync-state-loss-crypto-intact",
    );
    const token = buildMatrixQaToken("MATRIX_QA_E2EE_SYNC_LOSS");
    const driverStartSince = await driver.prime();
    const rawStartSince = await rawDriver.primeRoom();
    const driverEventId = await driver.sendTextMessage({
      body: buildMentionPrompt(account.userId, token),
      mentionUserIds: [account.userId],
      roomId,
    });
    const decrypted = await driver.waitForRoomEvent({
      predicate: (event) =>
        isMatrixQaExactMarkerReply(event, {
          roomId,
          sutUserId: account.userId,
          token,
        }),
      roomId,
      timeoutMs: context.timeoutMs,
    });
    const reply = buildMatrixReplyArtifact(decrypted.event, token);
    assertTopLevelReplyArtifact("sync-state loss E2EE reply", reply);
    const encrypted = await rawDriver.waitForRoomEvent({
      observedEvents: context.observedEvents,
      predicate: (event) =>
        event.roomId === roomId &&
        event.sender === account.userId &&
        event.type === "m.room.encrypted",
      roomId,
      since: rawStartSince,
      timeoutMs: context.timeoutMs,
    });
    return {
      artifacts: {
        deletedSyncStorePath: syncStore.pathname,
        driverEventId,
        reply,
        replyEventId: reply.eventId,
        roomKey,
      },
      details: [
        "gateway sync cursor was deleted while Matrix crypto state stayed intact",
        `deleted sync store: ${syncStore.pathname}`,
        `driver event: ${driverEventId}`,
        `driver E2EE cursor: ${driverStartSince}`,
        `encrypted SUT reply event: ${encrypted.event.eventId}`,
        ...buildMatrixReplyDetails("decrypted SUT reply", reply),
      ].join("\n"),
    };
  } finally {
    await driver?.stop().catch(() => undefined);
    if (gatewayAccountReplaced) {
      await context
        .restartGatewayAfterStateMutation(
          async () => {
            await replaceMatrixQaGatewayMatrixAccount({
              accountConfig: originalAccountConfig,
              accountId: restoreAccountId,
              configPath,
            });
          },
          {
            timeoutMs: context.timeoutMs,
            waitAccountId: restoreAccountId,
          },
        )
        .catch(() => undefined);
    }
  }
}
