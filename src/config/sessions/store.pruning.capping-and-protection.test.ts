// Session store pruning tests cover model-run pruning (stale generated
// gateway model-run sessions), entry-count capping (recency/protection-aware
// eviction), disk-budget enforcement, protected-entry classification
// (thread/telegram-topic/archived/pinned protection windows), and
// maintenance-config resolution (defaults, disk-budget opt-outs, active-
// session warnings). Age/durability-based entry pruning, quota-suspension
// patches, and file-backed maintenance live in store.pruning.test.ts.
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { saveLegacySessionStore as saveSessionStore } from "../../infra/state-migrations.legacy-session-store.js";
import { withTestDir } from "../../test-helpers/temp-dir.js";
import { createFixtureSuite } from "../../test-utils/fixture-suite.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import { enforceSessionDiskBudget } from "./disk-budget.js";
import {
  collectSessionMaintenancePreserveKeys,
  registerSessionMaintenancePreserveKeysProvider,
} from "./store-maintenance-preserve.js";
import {
  capEntryCount,
  getActiveSessionMaintenanceWarning,
  pruneStaleModelRunEntries,
  resolveMaintenanceConfigFromInput,
  shouldPreserveMaintenanceEntry,
  shouldRunModelRunPrune,
  shouldRunSessionEntryMaintenance,
  THREAD_SESSION_PROTECTION_MAX_IDLE_MS,
} from "./store-maintenance.js";
import type { SessionEntry } from "./types.js";

const DAY_MS = 24 * 60 * 60 * 1000;

const fixtureSuite = createFixtureSuite("openclaw-pruning-suite-");

beforeAll(async () => {
  await fixtureSuite.setup();
});

afterAll(async () => {
  await fixtureSuite.cleanup();
});

function makeEntry(updatedAt: number): SessionEntry {
  return { sessionId: crypto.randomUUID(), updatedAt };
}

function makeStore(entries: Array<[string, SessionEntry]>): Record<string, SessionEntry> {
  return Object.fromEntries(entries);
}

function isGatewayModelRunSessionKey(sessionKey: string): boolean {
  const store = makeStore([[sessionKey, makeEntry(Date.now() - 10 * DAY_MS)]]);
  return pruneStaleModelRunEntries(store, DAY_MS) === 1;
}

function isProtectedSessionMaintenanceEntry(key: string, entry: SessionEntry | undefined): boolean {
  return shouldPreserveMaintenanceEntry({ key, entry });
}

function resolveSessionEntryMaintenanceHighWater(maxEntries: number): number {
  let entryCount = 0;
  while (!shouldRunSessionEntryMaintenance({ entryCount, maxEntries })) {
    entryCount += 1;
  }
  return entryCount;
}

// ---------------------------------------------------------------------------
// Unit tests — each function called with explicit override parameters.
// No config loading needed; overrides bypass resolveMaintenanceConfig().
// ---------------------------------------------------------------------------

describe("pruneStaleModelRunEntries", () => {
  it("removes only stale generated gateway model-run sessions", () => {
    const now = Date.now();
    const staleModelRun = "agent:main:explicit:model-run-123e4567-e89b-12d3-a456-426614174000";
    const recentModelRun = "agent:main:explicit:model-run-123e4567-e89b-12d3-a456-426614174001";
    const store = makeStore([
      [staleModelRun, makeEntry(now - 25 * 60 * 60 * 1000)],
      [recentModelRun, makeEntry(now)],
      ["agent:main:explicit:model-run-not-a-uuid", makeEntry(now - 10 * DAY_MS)],
      [
        "agent:main:explicit:model-runner-123e4567-e89b-12d3-a456-426614174002",
        makeEntry(now - 10 * DAY_MS),
      ],
      ["agent:main:telegram:group:-100123:topic:77", makeEntry(now - 10 * DAY_MS)],
      ["agent:main:cron:job:run:123", makeEntry(now - 10 * DAY_MS)],
    ]);

    const pruned = pruneStaleModelRunEntries(store, DAY_MS);

    expect(pruned).toBe(1);
    expect(store[staleModelRun]).toBeUndefined();
    expect(store).toHaveProperty(recentModelRun);
    expect(store).toHaveProperty("agent:main:explicit:model-run-not-a-uuid");
    expect(store).toHaveProperty(
      "agent:main:explicit:model-runner-123e4567-e89b-12d3-a456-426614174002",
    );
    expect(store).toHaveProperty("agent:main:telegram:group:-100123:topic:77");
    expect(store).toHaveProperty("agent:main:cron:job:run:123");
  });

  it("honors preserve keys and disabled retention", () => {
    const staleModelRun = "agent:main:explicit:model-run-123e4567-e89b-12d3-a456-426614174000";
    const store = makeStore([[staleModelRun, makeEntry(Date.now() - 10 * DAY_MS)]]);

    expect(
      pruneStaleModelRunEntries(store, DAY_MS, { preserveKeys: new Set([staleModelRun]) }),
    ).toBe(0);
    expect(store).toHaveProperty(staleModelRun);
    expect(pruneStaleModelRunEntries(store, null)).toBe(0);
    expect(store).toHaveProperty(staleModelRun);
    expect(pruneStaleModelRunEntries(store, 0)).toBe(0);
    expect(store).toHaveProperty(staleModelRun);
    expect(pruneStaleModelRunEntries(store, -DAY_MS)).toBe(0);
    expect(store).toHaveProperty(staleModelRun);
  });

  it("preserves model-locked harness sessions from model-run pruning", () => {
    const staleModelRun = "agent:main:explicit:model-run-123e4567-e89b-12d3-a456-426614174000";
    const store = makeStore([
      [staleModelRun, { ...makeEntry(Date.now() - 10 * DAY_MS), modelSelectionLocked: true }],
    ]);

    expect(pruneStaleModelRunEntries(store, DAY_MS)).toBe(0);
    expect(store).toHaveProperty(staleModelRun);
  });

  it("rejects non-canonical session keys that do not parse as agent-scoped", () => {
    // Unscoped: missing `agent:<id>:` prefix — parseAgentSessionKey returns null.
    expect(
      isGatewayModelRunSessionKey("explicit:model-run-123e4567-e89b-12d3-a456-426614174000"),
    ).toBe(false);
    // Empty agent id segment: not a canonical `agent:<id>:` scoped key.
    expect(
      isGatewayModelRunSessionKey("agent::explicit:model-run-123e4567-e89b-12d3-a456-426614174000"),
    ).toBe(false);
    // Extra colon segment between agent id and `explicit:` — rest starts
    // with `extra:` and fails the predicate's regex.
    expect(
      isGatewayModelRunSessionKey(
        "agent:main:extra:explicit:model-run-123e4567-e89b-12d3-a456-426614174000",
      ),
    ).toBe(false);
    // Whitespace-padded keys are non-canonical even though parseAgentSessionKey
    // trims before normalizing; the predicate intentionally checks the original
    // key shape before accepting a model-run key.
    expect(
      isGatewayModelRunSessionKey(
        "  agent:main:explicit:model-run-123e4567-e89b-12d3-a456-426614174000",
      ),
    ).toBe(false);
    expect(
      isGatewayModelRunSessionKey(
        "agent:main:explicit:model-run-123e4567-e89b-12d3-a456-426614174000  ",
      ),
    ).toBe(false);
  });

  it("matches canonical keys whose agent id begins with model-run-", () => {
    // Guards against an over-tight fix that confuses the agent id segment
    // with the `explicit:model-run-<uuid>` rest segment.
    expect(
      isGatewayModelRunSessionKey(
        "agent:model-run-foo:explicit:model-run-123e4567-e89b-12d3-a456-426614174000",
      ),
    ).toBe(true);
  });

  it("preserves case-insensitive matching for canonical keys", () => {
    // normalizeLowercaseStringOrEmpty + parseAgentSessionKey's normalization
    // lower-case everything outside opaque peer IDs, so a mixed-case
    // canonical key still matches.
    expect(
      isGatewayModelRunSessionKey(
        "agent:Main:Explicit:Model-Run-123E4567-E89B-12D3-A456-426614174000",
      ),
    ).toBe(true);
  });
});

describe("capEntryCount", () => {
  it("over limit: keeps N most recent by updatedAt, deletes rest", () => {
    const now = Date.now();
    const store = makeStore([
      ["oldest", makeEntry(now - 4 * DAY_MS)],
      ["old", makeEntry(now - 3 * DAY_MS)],
      ["mid", makeEntry(now - 2 * DAY_MS)],
      ["recent", makeEntry(now - DAY_MS)],
      ["newest", makeEntry(now)],
    ]);

    const evicted = capEntryCount(store, 3);

    expect(evicted).toBe(2);
    expect(Object.keys(store)).toHaveLength(3);
    expect(store).toHaveProperty("newest");
    expect(store).toHaveProperty("recent");
    expect(store).toHaveProperty("mid");
    expect(store.oldest).toBeUndefined();
    expect(store.old).toBeUndefined();
  });

  it("preserves durable external conversation entries when capping", () => {
    const now = Date.now();
    const threadKey = "agent:main:discord:channel:123456:thread:987654";
    const store = makeStore([
      // Inside the thread protection window: durability now tracks recent activity, so a thread
      // idle past the window is deliberately NOT durable (see the idle-thread cases below).
      [threadKey, makeEntry(now - 2 * DAY_MS)],
      ["oldest", makeEntry(now - 4 * DAY_MS)],
      ["old", makeEntry(now - 3 * DAY_MS)],
      ["recent", makeEntry(now - DAY_MS)],
      ["newest", makeEntry(now)],
    ]);

    const evicted = capEntryCount(store, 3);

    expect(evicted).toBe(2);
    expect(Object.keys(store)).toHaveLength(3);
    expect(store).toHaveProperty(threadKey);
    expect(store).toHaveProperty("newest");
    expect(store).toHaveProperty("recent");
    expect(store.oldest).toBeUndefined();
    expect(store.old).toBeUndefined();
  });

  it("caps long-idle thread sessions while keeping live ones", () => {
    const now = Date.now();
    const idleThreadKey = "agent:main:discord:channel:123456:thread:111111";
    const liveThreadKey = "agent:main:discord:channel:123456:thread:222222";
    const store = makeStore([
      [idleThreadKey, makeEntry(now - 30 * DAY_MS)],
      [liveThreadKey, makeEntry(now - DAY_MS)],
      ["recent", makeEntry(now - 2 * DAY_MS)],
      ["newest", makeEntry(now)],
    ]);

    const evicted = capEntryCount(store, 3);

    expect(evicted).toBe(1);
    expect(store[idleThreadKey]).toBeUndefined();
    expect(store).toHaveProperty(liveThreadKey);
    expect(store).toHaveProperty("recent");
    expect(store).toHaveProperty("newest");
  });

  it("never evicts the agent primary main session even when protected entries fill the cap (#112637)", () => {
    const now = Date.now();
    const mainKey = "agent:main:main";
    // `main` is the oldest entry, so pre-fix it was the first unprotected eviction target once
    // protected thread entries (>= maxEntries) left zero removable budget.
    const store = makeStore([
      [mainKey, makeEntry(now - 10 * DAY_MS)],
      ["agent:main:slack:channel:C1:thread:1", makeEntry(now - 3 * DAY_MS)],
      ["agent:main:slack:channel:C2:thread:2", makeEntry(now - 2 * DAY_MS)],
      ["agent:main:slack:channel:C3:thread:3", makeEntry(now - DAY_MS)],
    ]);

    const evicted = capEntryCount(store, 2);

    // Every entry is now protected (main + threads), so nothing is evicted and `main` survives.
    expect(store).toHaveProperty(mainKey);
    expect(evicted).toBe(0);
    expect(Object.keys(store)).toHaveLength(4);
  });

  it("preserves model-locked harness sessions when capping", () => {
    const now = Date.now();
    const lockedKey = "agent:main:harness-owned:locked";
    const store = makeStore([
      [lockedKey, { ...makeEntry(now - 10 * DAY_MS), modelSelectionLocked: true }],
      ["recent", makeEntry(now)],
      ["old", makeEntry(now - DAY_MS)],
    ]);

    const evicted = capEntryCount(store, 2);

    expect(evicted).toBe(1);
    expect(store).toHaveProperty(lockedKey);
    expect(store).toHaveProperty("recent");
    expect(store.old).toBeUndefined();
  });

  it("preserves archived sessions when capping", () => {
    const now = Date.now();
    const store = makeStore([
      ["archived", { ...makeEntry(now - 10 * DAY_MS), archivedAt: now - 5 * DAY_MS }],
      ["recent", makeEntry(now)],
      ["old", makeEntry(now - DAY_MS)],
    ]);

    expect(capEntryCount(store, 2)).toBe(1);
    expect(store).toHaveProperty("archived");
    expect(store).toHaveProperty("recent");
    expect(store.old).toBeUndefined();
  });

  it("preserves runtime-provided pending subagent sessions when capping", () => {
    const now = Date.now();
    const childKey = "agent:main:subagent:child";
    const store = makeStore([
      [childKey, { ...makeEntry(now - 10 * DAY_MS), spawnedBy: "agent:main:slack:direct:U1" }],
      ["recent-1", makeEntry(now)],
      ["recent-2", makeEntry(now - 1)],
      ["old", makeEntry(now - 2)],
    ]);
    const unregister = registerSessionMaintenancePreserveKeysProvider(() => [childKey]);

    try {
      const evicted = capEntryCount(store, 2, {
        preserveKeys: collectSessionMaintenancePreserveKeys(),
      });

      expect(evicted).toBe(2);
      expect(Object.keys(store)).toHaveLength(2);
      expect(store).toHaveProperty(childKey);
      expect(store).toHaveProperty("recent-1");
      expect(store["recent-2"]).toBeUndefined();
      expect(store.old).toBeUndefined();
    } finally {
      unregister();
    }
  });

  it("normalizes runtime-provided preserve keys to match lowercased store keys", () => {
    const now = Date.now();
    const childKey = "agent:main:subagent:child";
    const store = makeStore([
      [childKey, { ...makeEntry(now - 10 * DAY_MS), spawnedBy: "agent:main:slack:direct:U1" }],
      ["recent-1", makeEntry(now)],
      ["old", makeEntry(now - 1)],
    ]);
    // Provider returns the key in mixed case + with surrounding whitespace;
    // normalization must match the lowercased store key during maintenance.
    const unregister = registerSessionMaintenancePreserveKeysProvider(() => [
      "  Agent:Main:Subagent:CHILD  ",
    ]);

    try {
      const evicted = capEntryCount(store, 2, {
        preserveKeys: collectSessionMaintenancePreserveKeys(),
      });

      expect(evicted).toBe(1);
      expect(Object.keys(store)).toHaveLength(2);
      expect(store).toHaveProperty(childKey);
      expect(store).toHaveProperty("recent-1");
      expect(store.old).toBeUndefined();
    } finally {
      unregister();
    }
  });

  it("can temporarily exceed the cap when every candidate is runtime-protected", () => {
    const now = Date.now();
    const store = makeStore([
      ["agent:main:subagent:child-a", makeEntry(now - 2)],
      ["agent:main:subagent:child-b", makeEntry(now - 1)],
    ]);
    const unregister = registerSessionMaintenancePreserveKeysProvider(() => Object.keys(store));

    try {
      const evicted = capEntryCount(store, 1, {
        preserveKeys: collectSessionMaintenancePreserveKeys(),
      });

      expect(evicted).toBe(0);
      expect(Object.keys(store)).toHaveLength(2);
    } finally {
      unregister();
    }
  });
});

describe("enforceSessionDiskBudget", () => {
  it("preserves archived sessions under disk pressure", async () => {
    const dir = await fixtureSuite.createCaseDir("archived-disk-budget");
    const storePath = path.join(dir, "sessions.json");
    const archivedKey = "agent:main:archived";
    const removableKey = "agent:main:subagent:old-worker";
    const activeKey = "agent:main:main";
    const store: Record<string, SessionEntry> = {
      [archivedKey]: {
        sessionId: "archived",
        updatedAt: 1,
        archivedAt: 2,
        displayName: "a".repeat(2_000),
      },
      [removableKey]: {
        sessionId: "removable",
        updatedAt: 2,
        displayName: "r".repeat(2_000),
      },
      [activeKey]: { sessionId: "active", updatedAt: 3 },
    };
    await fs.writeFile(storePath, JSON.stringify(store, null, 2), "utf-8");

    const result = await enforceSessionDiskBudget({
      store,
      storePath,
      activeSessionKey: activeKey,
      maintenance: { maxDiskBytes: 1_000, highWaterBytes: 500 },
      warnOnly: false,
    });

    expect(store).toHaveProperty(archivedKey);
    expect(store[removableKey]).toBeUndefined();
    expect(store).toHaveProperty(activeKey);
    expect(result?.removedEntries).toBe(1);
  });
});

describe("isProtectedSessionMaintenanceEntry", () => {
  it.each([
    ["agent:main:main", true],
    ["agent:worker:main", true],
    ["global", true],
    ["agent:main:opaque", false],
  ])("classifies primary session key %s as protected=%s", (key, expected) => {
    expect(isProtectedSessionMaintenanceEntry(key, makeEntry(Date.now()))).toBe(expected);
  });

  it("treats generated ACP bridge sessions as disposable", () => {
    expect(
      isProtectedSessionMaintenanceEntry("agent:main:acp-bridge:session-1", {
        ...makeEntry(Date.now()),
        chatType: "group",
      }),
    ).toBe(false);
  });

  it("does not protect synthetic sessions just because they carry group metadata", () => {
    expect(
      isProtectedSessionMaintenanceEntry("agent:main:subagent:worker", {
        ...makeEntry(Date.now()),
        chatType: "group",
      }),
    ).toBe(false);
    expect(
      isProtectedSessionMaintenanceEntry("agent:main:cron:job:run:123", {
        ...makeEntry(Date.now()),
        delivery: normalizeSessionDeliveryState({
          context: { channel: "telegram", to: "group:test" },
          origin: { chatType: "group" },
        }),
      }),
    ).toBe(false);
  });

  it("protects metadata-less Telegram topic keys without treating every :topic: id as a thread", () => {
    expect(
      isProtectedSessionMaintenanceEntry(
        "agent:main:telegram:group:-100123:topic:77",
        makeEntry(Date.now()),
      ),
    ).toBe(true);
    expect(
      isProtectedSessionMaintenanceEntry(
        "agent:main:opaque:topic:om_topic_root:sender:ou_topic_user",
        makeEntry(Date.now()),
      ),
    ).toBe(false);
  });

  it("protects metadata-less channel session keys and channel chat metadata", () => {
    expect(
      isProtectedSessionMaintenanceEntry("agent:main:slack:channel:C123", makeEntry(Date.now())),
    ).toBe(true);
    expect(
      isProtectedSessionMaintenanceEntry(
        "agent:main:custom:channel:room-one:with:colon",
        makeEntry(Date.now()),
      ),
    ).toBe(true);
    expect(
      isProtectedSessionMaintenanceEntry("agent:main:opaque", {
        ...makeEntry(Date.now()),
        chatType: "channel",
      }),
    ).toBe(true);
  });

  it("pins the protection window to a value below the entry cap", () => {
    // Asserted absolutely, not relative to the constant: a relative assertion moves with the
    // value and would stay green if the window were widened. Protection must stay under
    // `maxEntries / threads-per-day` or `capEntryCount` loses its removal budget entirely.
    expect(THREAD_SESSION_PROTECTION_MAX_IDLE_MS).toBe(4 * DAY_MS);
    const threadKey = "agent:main:slack:channel:C123:thread:1710000000.000100";
    const now = Date.now();
    expect(isProtectedSessionMaintenanceEntry(threadKey, makeEntry(now - 3 * DAY_MS))).toBe(true);
    expect(isProtectedSessionMaintenanceEntry(threadKey, makeEntry(now - 5 * DAY_MS))).toBe(false);
  });

  it("pins both edges of the thread protection window", () => {
    const now = Date.now();
    const threadKey = "agent:main:slack:channel:C123:thread:1710000000.000100";
    const hour = 60 * 60 * 1000;
    // Boundary cases, asserted against the constant rather than a literal: widening the window
    // must fail here rather than silently re-protecting every idle thread.
    expect(
      isProtectedSessionMaintenanceEntry(
        threadKey,
        makeEntry(now - (THREAD_SESSION_PROTECTION_MAX_IDLE_MS - hour)),
      ),
    ).toBe(true);
    expect(
      isProtectedSessionMaintenanceEntry(
        threadKey,
        makeEntry(now - (THREAD_SESSION_PROTECTION_MAX_IDLE_MS + hour)),
      ),
    ).toBe(false);
    // Same boundary via the interaction stamp, which is the authoritative clock.
    expect(
      isProtectedSessionMaintenanceEntry(threadKey, {
        ...makeEntry(now),
        lastInteractionAt: now - (THREAD_SESSION_PROTECTION_MAX_IDLE_MS + hour),
      }),
    ).toBe(false);
  });

  it("keeps protecting an idle telegram topic even when it resolves as thread-keyed", () => {
    // Regression: once the telegram plugin is loaded, `resolveLoadedSessionThreadInfo` reports a
    // forum-topic key as thread-keyed. The topic check must therefore run BEFORE the thread
    // branch, or a long-idle topic loses durable protection and gets pruned. A bare process does
    // not load plugins, so this is asserted directly against the ordering instead.
    const topicKey = "agent:main:telegram:group:-100123:topic:77";
    expect(isProtectedSessionMaintenanceEntry(topicKey, makeEntry(Date.now() - 400 * DAY_MS))).toBe(
      true,
    );
    expect(
      isProtectedSessionMaintenanceEntry(topicKey, {
        ...makeEntry(Date.now()),
        lastInteractionAt: Date.now() - 400 * DAY_MS,
      }),
    ).toBe(true);
  });

  it("treats lastInteractionAt as authoritative over a bumped updatedAt", () => {
    const now = Date.now();
    const threadKey = "agent:main:slack:channel:C123:thread:1710000000.000100";
    // A transcript-append or marker write bumps `updatedAt` without a user turn; that must not
    // renew protection, or a silent thread stays pinned forever.
    expect(
      isProtectedSessionMaintenanceEntry(threadKey, {
        ...makeEntry(now),
        lastInteractionAt: now - 30 * DAY_MS,
      }),
    ).toBe(false);
  });

  it("keeps protecting a thread session whose timestamps are unusable", () => {
    const threadKey = "agent:main:slack:channel:C123:thread:1710000000.000100";
    // A non-finite persisted stamp must not read as "infinitely idle" and drop the entry.
    expect(
      isProtectedSessionMaintenanceEntry(threadKey, {
        ...makeEntry(Date.now() - 400 * DAY_MS),
        lastInteractionAt: Number.NaN,
        updatedAt: Number.NaN,
      } as SessionEntry),
    ).toBe(true);
  });

  it("stops protecting thread sessions that went idle past the retention window", () => {
    expect(
      isProtectedSessionMaintenanceEntry(
        "agent:main:slack:channel:C123:thread:1710000000.000100",
        makeEntry(Date.now() - 31 * DAY_MS),
      ),
    ).toBe(false);
  });

  it("keeps protecting a thread session with recent activity", () => {
    const now = Date.now();
    expect(
      isProtectedSessionMaintenanceEntry(
        "agent:main:slack:channel:C123:thread:1710000000.000100",
        makeEntry(now),
      ),
    ).toBe(true);
    expect(
      isProtectedSessionMaintenanceEntry("agent:main:slack:channel:C123:thread:1710000000.000100", {
        ...makeEntry(now - 31 * DAY_MS),
        lastInteractionAt: now - 60_000,
      }),
    ).toBe(true);
  });

  it("keeps protecting a thread session whose entry carries no timestamps", () => {
    expect(
      isProtectedSessionMaintenanceEntry(
        "agent:main:slack:channel:C123:thread:1710000000.000100",
        undefined,
      ),
    ).toBe(true);
  });

  it("keeps protecting idle non-thread group and channel sessions", () => {
    const idle = makeEntry(Date.now() - 400 * DAY_MS);
    expect(isProtectedSessionMaintenanceEntry("agent:main:slack:channel:C999", idle)).toBe(true);
    expect(
      isProtectedSessionMaintenanceEntry("agent:main:telegram:group:-100123:topic:77", idle),
    ).toBe(true);
    expect(
      isProtectedSessionMaintenanceEntry("agent:main:opaque", { ...idle, chatType: "group" }),
    ).toBe(true);
  });
});

describe("resolveMaintenanceConfigFromInput", () => {
  it("defaults to enforcing session maintenance", () => {
    const maintenance = resolveMaintenanceConfigFromInput();

    expect(maintenance.mode).toBe("enforce");
  });

  it("defaults gateway model-run probes to fixed 24h retention", () => {
    expect(resolveMaintenanceConfigFromInput().modelRunPruneAfterMs).toBe(DAY_MS);
  });

  it("keeps archived transcripts by default and bounds growth with a disk budget", () => {
    const maintenance = resolveMaintenanceConfigFromInput();

    expect(maintenance.resetArchiveRetentionMs).toBeNull();
    expect(maintenance.maxDiskBytes).toBe(10 * 1024 * 1024 * 1024);
    expect(maintenance.highWaterBytes).toBe(Math.floor(10 * 1024 * 1024 * 1024 * 0.8));
  });

  it("honors explicit archive retention and disk budget opt-outs", () => {
    const maintenance = resolveMaintenanceConfigFromInput({
      resetArchiveRetention: "7d",
      maxDiskBytes: false,
    });

    expect(maintenance.resetArchiveRetentionMs).toBe(7 * DAY_MS);
    expect(maintenance.maxDiskBytes).toBeNull();
    expect(maintenance.highWaterBytes).toBeNull();
  });

  it("disables the disk budget when an explicit maxDiskBytes fails to parse", () => {
    const maintenance = resolveMaintenanceConfigFromInput({ maxDiskBytes: "lots" });

    expect(maintenance.maxDiskBytes).toBeNull();
    expect(maintenance.highWaterBytes).toBeNull();
  });

  it("disables the disk budget when maxDiskBytes is 0", () => {
    const maintenance = resolveMaintenanceConfigFromInput({ maxDiskBytes: 0 });

    expect(maintenance.maxDiskBytes).toBeNull();
    expect(maintenance.highWaterBytes).toBeNull();
  });

  it("disables the disk budget when maxDiskBytes is the string '0'", () => {
    const maintenance = resolveMaintenanceConfigFromInput({ maxDiskBytes: "0" });

    expect(maintenance.maxDiskBytes).toBeNull();
    expect(maintenance.highWaterBytes).toBeNull();
  });

  it("retains session history when a zero maxDiskBytes disables the budget", async () => {
    await withTestDir({ prefix: "openclaw-zero-disk-budget-" }, async (dir) => {
      const storePath = path.join(dir, "sessions.json");
      const transcriptPath = path.join(dir, "old-session.jsonl");
      await fs.writeFile(transcriptPath, JSON.stringify({ role: "user", content: "hello" }));
      const store: Record<string, SessionEntry> = {
        "agent:main:subagent:old-worker": {
          sessionId: "old-session",
          updatedAt: 1,
          transcriptPath,
        },
      };
      await saveSessionStore(storePath, store, { skipMaintenance: true });

      const maintenance = resolveMaintenanceConfigFromInput({ maxDiskBytes: 0 });
      const result = await enforceSessionDiskBudget({
        store,
        storePath,
        maintenance: {
          maxDiskBytes: maintenance.maxDiskBytes,
          highWaterBytes: maintenance.highWaterBytes,
        },
        warnOnly: false,
      });

      expect(maintenance.maxDiskBytes).toBeNull();
      expect(maintenance.highWaterBytes).toBeNull();
      expect(result).toBeNull();
      await expect(fs.access(transcriptPath)).resolves.toBeUndefined();
    });
  });

  it.each([
    ["the number 0", 0],
    ["the string '0'", "0"],
    ["the byte string '0b'", "0b"],
    ["a byte string that rounds to zero", "0.4b"],
  ])("falls back to the default high-water mark when highWaterBytes is %s", (_label, raw) => {
    const maintenance = resolveMaintenanceConfigFromInput({
      maxDiskBytes: "500mb",
      highWaterBytes: raw,
    });

    expect(maintenance.maxDiskBytes).toBe(500 * 1024 * 1024);
    expect(maintenance.highWaterBytes).toBe(Math.floor(500 * 1024 * 1024 * 0.8));
  });

  it("keeps an explicit positive highWaterBytes", () => {
    const maintenance = resolveMaintenanceConfigFromInput({
      maxDiskBytes: "500mb",
      highWaterBytes: "300mb",
    });

    expect(maintenance.highWaterBytes).toBe(300 * 1024 * 1024);
  });

  it("force-gates the unset model-run prune default to the cap-eviction threshold", () => {
    const defaultMaintenance = resolveMaintenanceConfigFromInput({ maxEntries: 50 });
    expect(resolveSessionEntryMaintenanceHighWater(50)).toBe(75);
    expect(shouldRunModelRunPrune({ maintenance: defaultMaintenance, entryCount: 60 })).toBe(false);
    expect(
      shouldRunModelRunPrune({ maintenance: defaultMaintenance, entryCount: 60, force: true }),
    ).toBe(true);
    expect(
      shouldRunModelRunPrune({ maintenance: defaultMaintenance, entryCount: 50, force: true }),
    ).toBe(false);
  });

  it("batches normal entry-count maintenance for production-sized caps", () => {
    expect(resolveSessionEntryMaintenanceHighWater(2)).toBe(3);
    expect(resolveSessionEntryMaintenanceHighWater(50)).toBe(75);
    expect(resolveSessionEntryMaintenanceHighWater(500)).toBe(550);
  });
});

describe("getActiveSessionMaintenanceWarning", () => {
  it("warns when the active session is outside the retained recent entries", () => {
    const now = Date.now();
    const store = makeStore([
      ["newest", makeEntry(now)],
      ["recent", makeEntry(now - 1)],
      ["active", makeEntry(now - 2)],
      ["old", makeEntry(now - 3)],
    ]);

    const warning = getActiveSessionMaintenanceWarning({
      store,
      activeSessionKey: "active",
      pruneAfterMs: DAY_MS,
      maxEntries: 2,
      nowMs: now,
    });

    expect(warning?.wouldCap).toBe(true);
    expect(warning?.wouldPrune).toBe(false);
  });

  it("preserves insertion order tie behavior from stable sorting", () => {
    const now = Date.now();
    const store = makeStore([
      ["same-before", makeEntry(now)],
      ["active", makeEntry(now)],
      ["same-after", makeEntry(now)],
    ]);

    const warning = getActiveSessionMaintenanceWarning({
      store,
      activeSessionKey: "active",
      pruneAfterMs: DAY_MS,
      maxEntries: 1,
      nowMs: now,
    });

    expect(warning?.wouldCap).toBe(true);
  });
});
