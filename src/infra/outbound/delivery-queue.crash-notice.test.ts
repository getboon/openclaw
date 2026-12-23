// Covers the real crash-recovery notice path: startup recovery abandons a
// crash-ambiguous entry and sends the notice through the real send runtime.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChannelOutboundAdapter } from "../../channels/plugins/types.public.js";
import type { OpenClawConfig } from "../../config/config.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import { addTestHook } from "../../plugins/hooks.test-helpers.js";
import { createEmptyPluginRegistry } from "../../plugins/registry.js";
import {
  releasePinnedPluginChannelRegistry,
  setActivePluginRegistry,
} from "../../plugins/runtime.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { createOutboundTestPlugin, createTestRegistry } from "../../test-utils/channel-plugins.js";
import { recoverPendingDeliveries } from "./delivery-queue-recovery.js";
import { loadUnfinishedDeliveries } from "./delivery-queue-storage.js";
import {
  createRecoveryLog,
  installDeliveryQueueTmpDirHooks,
} from "./delivery-queue.test-helpers.js";

const DEAD_RECIPIENT_ERROR =
  "msteams send failed (HTTP 404): Request failed with status code 404 — ConversationNotFound: Conversation not found.";
const TARGET = "conversation:19:dead@thread.tacv2";
// Larger than the longest recovery backoff step, so every simulated restart
// sees all pending entries as eligible.
const RESTART_GAP_MS = 30 * 60_000;

let deliverOutboundPayloads: typeof import("./deliver.js").deliverOutboundPayloads;
let deliverOutboundPayloadsInternal: typeof import("./deliver.js").deliverOutboundPayloadsInternal;

function countFailedEntries(stateDir: string): number {
  const { db } = openOpenClawStateDatabase({
    env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
  });
  const row = db
    .prepare(
      "SELECT COUNT(*) AS count FROM delivery_queue_entries WHERE queue_name = 'outbound' AND status = 'failed'",
    )
    .get() as { count: number };
  return row.count;
}

describe("startup recovery crash notice (real send runtime)", () => {
  const fixtures = installDeliveryQueueTmpDirHooks();
  const cfg = {} as OpenClawConfig;
  const sendText = vi.fn<NonNullable<ChannelOutboundAdapter["sendText"]>>();
  const exhaustedHook = vi.fn();
  let tmpDir: string;
  let previousStateDir: string | undefined;

  beforeAll(async () => {
    ({ deliverOutboundPayloads, deliverOutboundPayloadsInternal } = await import("./deliver.js"));
  });

  beforeEach(() => {
    tmpDir = fixtures.tmpDir();
    previousStateDir = process.env.OPENCLAW_STATE_DIR;
    process.env.OPENCLAW_STATE_DIR = tmpDir;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.UTC(2026, 11, 7, 0, 0, 0));
    sendText.mockReset();
    exhaustedHook.mockReset();
    const registry = createTestRegistry([
      {
        pluginId: "msteams",
        source: "test",
        plugin: createOutboundTestPlugin({
          id: "msteams",
          outbound: { deliveryMode: "direct", sendText },
        }),
      },
    ]);
    addTestHook({
      registry,
      pluginId: "observer",
      hookName: "delivery_recovery_exhausted",
      handler: exhaustedHook,
    });
    setActivePluginRegistry(registry);
    initializeGlobalHookRunner(registry);
  });

  afterEach(() => {
    vi.useRealTimers();
    resetGlobalHookRunner();
    releasePinnedPluginChannelRegistry();
    setActivePluginRegistry(createEmptyPluginRegistry());
    if (previousStateDir === undefined) {
      delete process.env.OPENCLAW_STATE_DIR;
    } else {
      process.env.OPENCLAW_STATE_DIR = previousStateDir;
    }
  });

  async function failLiveSend(): Promise<void> {
    await expect(
      deliverOutboundPayloads({
        cfg,
        channel: "msteams",
        to: TARGET,
        payloads: [{ text: "agent reply" }],
        queuePolicy: "required",
      }),
    ).rejects.toThrow("ConversationNotFound");
  }

  async function simulateRestart() {
    vi.setSystemTime(Date.now() + RESTART_GAP_MS);
    const sendCallsBefore = sendText.mock.calls.length;
    const hookCallsBefore = exhaustedHook.mock.calls.length;
    await recoverPendingDeliveries({
      deliver: deliverOutboundPayloadsInternal,
      log: createRecoveryLog(),
      cfg,
      stateDir: tmpDir,
    });
    // The exhausted hook is fire-and-forget; let it settle before counting.
    for (let tick = 0; tick < 5; tick += 1) {
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
    }
    return {
      pending: (await loadUnfinishedDeliveries(tmpDir)).length,
      failed: countFailedEntries(tmpDir),
      sendAttempts: sendText.mock.calls.length - sendCallsBefore,
      exhaustedHooks: exhaustedHook.mock.calls.length - hookCallsBefore,
    };
  }

  it("sends one notice to a dead recipient and does not re-enter recovery on later restarts", async () => {
    sendText.mockRejectedValue(new Error(DEAD_RECIPIENT_ERROR));

    await failLiveSend();

    const seeded = await loadUnfinishedDeliveries(tmpDir);
    expect(seeded).toHaveLength(1);
    expect(seeded[0]?.recoveryState).toBe("send_attempt_started");
    expect(seeded[0]?.retryCount).toBe(1);
    expect(sendText).toHaveBeenCalledTimes(1);

    const runs = [];
    for (let run = 1; run <= 3; run += 1) {
      runs.push(await simulateRestart());
    }

    // A dead-lettered, non-retained entry is deleted rather than tombstoned
    // (see delivery-queue-sqlite.types.ts's retention-is-opt-in model), so
    // `failed` stays 0 even though the exhausted-recovery notice fired once.
    expect(runs).toEqual([
      { pending: 0, failed: 0, sendAttempts: 1, exhaustedHooks: 1 },
      { pending: 0, failed: 0, sendAttempts: 0, exhaustedHooks: 0 },
      { pending: 0, failed: 0, sendAttempts: 0, exhaustedHooks: 0 },
    ]);
  });

  it("delivers one notice to a live recipient and sends nothing on the next restart", async () => {
    sendText
      .mockRejectedValueOnce(new Error(DEAD_RECIPIENT_ERROR))
      .mockResolvedValue({ channel: "msteams", messageId: "notice-1" });

    await failLiveSend();
    const seeded = await loadUnfinishedDeliveries(tmpDir);
    expect(seeded).toHaveLength(1);
    expect(seeded[0]?.recoveryState).toBe("send_attempt_started");

    const first = await simulateRestart();
    expect(first).toMatchObject({ pending: 0, failed: 0, sendAttempts: 1 });
    expect(sendText.mock.calls.at(-1)?.[0].text).toContain("may not have gone through");

    const second = await simulateRestart();
    expect(second).toMatchObject({ pending: 0, failed: 0, sendAttempts: 0 });
  });
});
