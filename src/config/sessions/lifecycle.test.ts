// Terminal-main-session-transcript-vs-registry checks gate whether a stale-looking
// registry entry is still safe to reuse. See resolveTerminalMainSessionTranscriptRegistryCheck.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeOpenClawAgentDatabasesForTest,
  resolveOpenClawAgentSqlitePath,
} from "../../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseForTest } from "../../state/openclaw-state-db.js";
import {
  hasTerminalMainSessionTranscriptNewerThanRegistry,
  hasTerminalMainSessionTranscriptNewerThanRegistrySync,
  resolveSessionLifecycleTimestamps,
  resolveTerminalMainSessionTranscriptRegistryCheck,
} from "./lifecycle.js";
import {
  appendTranscriptEvent,
  loadSessionEntry,
  upsertSessionEntryCore,
} from "./session-accessor.js";
import type { SessionEntry } from "./types.js";

function buildEntry(overrides: Partial<SessionEntry> = {}): SessionEntry {
  return {
    sessionId: "11111111-1111-1111-1111-111111111111",
    sessionFile: "/tmp/does-not-matter.jsonl",
    status: "done",
    updatedAt: 1_000,
    ...overrides,
  } as SessionEntry;
}

const baseParams = {
  sessionKey: "agent:main:main",
  agentId: "main",
} as const;

describe("resolveTerminalMainSessionTranscriptRegistryCheck", () => {
  it("returns a check for a terminal 'killed' entry with a registry timestamp", () => {
    const check = resolveTerminalMainSessionTranscriptRegistryCheck({
      ...baseParams,
      entry: buildEntry({ status: "killed", updatedAt: 1_000 }),
    });
    expect(check).toEqual({
      sessionId: "11111111-1111-1111-1111-111111111111",
      registryTimestampMs: 1_000,
    });
  });

  it("exempts a 'done' entry: transcript writes can land after registry updates without making the session stale", () => {
    const check = resolveTerminalMainSessionTranscriptRegistryCheck({
      ...baseParams,
      entry: buildEntry({ status: "done", updatedAt: 1_000 }),
    });
    expect(check).toBeUndefined();
  });

  it("exempts a 'failed' entry so it stays reusable for retry/recovery", () => {
    const check = resolveTerminalMainSessionTranscriptRegistryCheck({
      ...baseParams,
      entry: buildEntry({ status: "failed", updatedAt: 1_000 }),
    });
    expect(check).toBeUndefined();
  });

  it("exempts an entry whose last run was aborted (e.g. a concurrent-turn lock conflict or a gateway-restart interruption), so it stays reusable instead of forcing a fresh session that silently drops history", () => {
    const check = resolveTerminalMainSessionTranscriptRegistryCheck({
      ...baseParams,
      entry: buildEntry({ status: "killed", updatedAt: 1_000, abortedLastRun: true }),
    });
    expect(check).toBeUndefined();
  });

  it("still returns a check for a cleanly 'killed' entry with abortedLastRun explicitly false", () => {
    const check = resolveTerminalMainSessionTranscriptRegistryCheck({
      ...baseParams,
      entry: buildEntry({ status: "killed", updatedAt: 1_000, abortedLastRun: false }),
    });
    expect(check).toEqual({
      sessionId: "11111111-1111-1111-1111-111111111111",
      registryTimestampMs: 1_000,
    });
  });
});

describe("terminal main session transcript freshness", () => {
  let stateDir: string;
  let storePath: string;

  beforeEach(() => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-session-lifecycle-"));
    storePath = path.join(stateDir, "agents", "main", "sessions", "sessions.json");
  });

  afterEach(() => {
    closeOpenClawAgentDatabasesForTest();
    closeOpenClawStateDatabaseForTest();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  async function createEntry(params: {
    endedAt?: number;
    sessionFile?: string;
    sessionKey?: string;
    status?: SessionEntry["status"];
    updatedAt: number;
  }): Promise<{ entry: SessionEntry; sessionKey: string }> {
    const sessionKey = params.sessionKey ?? "agent:main:main";
    const sessionId = `session-${params.status ?? "ended"}-${sessionKey.replaceAll(":", "-")}`;
    const sessionEntry = {
      sessionFile:
        params.sessionFile ??
        `sqlite:main:${sessionId}:${resolveOpenClawAgentSqlitePath({
          agentId: "main",
          env: { OPENCLAW_STATE_DIR: stateDir },
        })}`,
      sessionId,
      updatedAt: params.updatedAt,
      ...(params.endedAt !== undefined ? { endedAt: params.endedAt } : {}),
      ...(params.status !== undefined ? { status: params.status } : {}),
    };
    await upsertSessionEntryCore({ agentId: "main", sessionKey, storePath }, sessionEntry);
    await appendTranscriptEvent(
      { agentId: "main", sessionId, sessionKey, storePath },
      {
        type: "custom",
        timestamp: "1970-01-01T00:00:00.001Z",
      },
    );
    const storedEntry = loadSessionEntry({ agentId: "main", sessionKey, storePath });
    if (!storedEntry) {
      throw new Error("expected session entry");
    }
    return {
      entry: {
        ...storedEntry,
        sessionFile: sessionEntry.sessionFile,
        updatedAt: params.updatedAt,
        ...(params.endedAt !== undefined ? { endedAt: params.endedAt } : {}),
        ...(params.status !== undefined ? { status: params.status } : {}),
      },
      sessionKey,
    };
  }

  function check(entry: SessionEntry, sessionKey: string): boolean {
    return hasTerminalMainSessionTranscriptNewerThanRegistrySync({
      agentId: "main",
      entry,
      sessionKey,
      storePath,
    });
  }

  it("uses the physical SQLite mutation watermark instead of event timestamps", async () => {
    const registryTimestampMs = Date.now() - 10_000;
    const { entry, sessionKey } = await createEntry({
      status: "killed",
      updatedAt: registryTimestampMs,
    });

    expect(entry.updatedAt).toBe(registryTimestampMs);
    expect(check(entry, sessionKey)).toBe(true);
    await expect(
      hasTerminalMainSessionTranscriptNewerThanRegistry({
        agentId: "main",
        entry,
        sessionKey,
        storePath,
      }),
    ).resolves.toBe(true);
  });

  it.each(["done", "failed"] as const)("keeps %s terminal sessions reusable", async (status) => {
    const { entry, sessionKey } = await createEntry({
      status,
      updatedAt: Date.now() - 10_000,
    });

    expect(check(entry, sessionKey)).toBe(false);
  });

  it("rotates endedAt-only main sessions after a later transcript mutation", async () => {
    const { entry, sessionKey } = await createEntry({
      endedAt: Date.now() - 20_000,
      updatedAt: Date.now() - 10_000,
    });

    expect(entry.status).toBeUndefined();
    expect(check(entry, sessionKey)).toBe(true);
  });

  it("uses SQLite freshness for entries that still contain legacy transcript paths", async () => {
    const { entry, sessionKey } = await createEntry({
      sessionFile: path.join(stateDir, "legacy-session.jsonl"),
      status: "killed",
      updatedAt: Date.now() - 10_000,
    });

    expect(check(entry, sessionKey)).toBe(true);
  });

  it("preserves Date.parse semantics for a numeric-looking transcript header", async () => {
    const sessionId = "session-header-without-key";
    const timestamp = "2026";
    await appendTranscriptEvent(
      { agentId: "main", sessionId, sessionKey: "agent:main:header", storePath },
      { type: "session", version: 3, id: sessionId, timestamp, cwd: stateDir },
    );

    expect(
      resolveSessionLifecycleTimestamps({
        agentId: "main",
        entry: { sessionId, updatedAt: Date.now() },
        storePath,
      }).sessionStartedAt,
    ).toBe(Date.parse(timestamp));
  });

  it("does not rotate after a same-millisecond registry write observes the mutation", async () => {
    const now = 1_700_000_000_000;
    const dateNow = vi.spyOn(Date, "now").mockReturnValue(now);
    const { entry, sessionKey } = await createEntry({
      status: "killed",
      updatedAt: now,
    });
    expect(check(entry, sessionKey)).toBe(true);

    await upsertSessionEntryCore({ agentId: "main", sessionKey, storePath }, entry);
    const refreshed = loadSessionEntry({ agentId: "main", sessionKey, storePath });
    dateNow.mockRestore();

    if (!refreshed) {
      throw new Error("expected refreshed session entry");
    }
    expect(check(refreshed, sessionKey)).toBe(false);
  });

  it("does not rotate non-main sessions or rows newer than the transcript", async () => {
    const nonMain = await createEntry({
      sessionKey: "agent:main:other",
      status: "killed",
      updatedAt: Date.now() - 10_000,
    });
    const newerRegistry = await createEntry({
      status: "timeout",
      updatedAt: Date.now() + 10_000,
    });
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey: newerRegistry.sessionKey, storePath },
      newerRegistry.entry,
    );
    const refreshedRegistry = loadSessionEntry({
      agentId: "main",
      sessionKey: newerRegistry.sessionKey,
      storePath,
    });
    if (!refreshedRegistry) {
      throw new Error("expected refreshed registry entry");
    }

    expect(check(nonMain.entry, nonMain.sessionKey)).toBe(false);
    expect(check(refreshedRegistry, newerRegistry.sessionKey)).toBe(false);
  });
});
