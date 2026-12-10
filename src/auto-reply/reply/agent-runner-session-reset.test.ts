// Tests agent runner session reset cleanup and restart behavior.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "../../config/sessions.js";
import {
  resetReplyRunSession,
  setAgentRunnerSessionResetTestDeps,
} from "./agent-runner-session-reset.js";
import { createTestFollowupRun, writeTestSessionStore } from "./agent-runner.test-fixtures.js";

const refreshQueuedFollowupSessionMock = vi.fn();
const errorMock = vi.fn();

async function expectPathMissing(targetPath: string): Promise<void> {
  let accessError: NodeJS.ErrnoException | undefined;
  try {
    await fs.access(targetPath);
  } catch (error) {
    accessError = error as NodeJS.ErrnoException;
  }
  expect(accessError?.code).toBe("ENOENT");
}

describe("resetReplyRunSession", () => {
  let rootDir = "";

  beforeEach(async () => {
    rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-reset-run-"));
    refreshQueuedFollowupSessionMock.mockReset();
    errorMock.mockReset();
    setAgentRunnerSessionResetTestDeps({
      generateSecureUuid: () => "00000000-0000-0000-0000-000000000123",
      refreshQueuedFollowupSession: refreshQueuedFollowupSessionMock as never,
      error: errorMock,
    });
  });

  afterEach(async () => {
    setAgentRunnerSessionResetTestDeps();
    await fs.rm(rootDir, { recursive: true, force: true });
  });

  it("rotates the session and clears stale runtime and fallback fields", async () => {
    const storePath = path.join(rootDir, "sessions.json");
    const sessionEntry: SessionEntry = {
      sessionId: "session",
      updatedAt: 1,
      sessionFile: path.join(rootDir, "session.jsonl"),
      modelProvider: "qwencode",
      model: "qwen",
      contextTokens: 123,
      contextBudgetStatus: {
        schemaVersion: 1,
        source: "pre-prompt-estimate",
        updatedAt: 1,
        provider: "qwencode",
        model: "qwen",
        route: "compact_then_truncate",
        shouldCompact: true,
        estimatedPromptTokens: 120_000,
        contextTokenBudget: 80_000,
        promptBudgetBeforeReserve: 70_000,
        reserveTokens: 10_000,
        effectiveReserveTokens: 10_000,
        remainingPromptBudgetTokens: 0,
        overflowTokens: 50_000,
        toolResultReducibleChars: 0,
        messageCount: 10,
        unwindowedMessageCount: 10,
        sessionId: "session",
      },
      fallbackNoticeSelectedModel: "anthropic/claude",
      fallbackNoticeActiveModel: "openai/gpt",
      fallbackNoticeReason: "rate limit",
      compactionCount: 5,
      memoryFlushAt: 123,
      memoryFlushCompactionCount: 4,
      memoryFlushContextHash: "stale-context",
      memoryFlushFailureCount: 3,
      memoryFlushLastFailedAt: 456,
      memoryFlushLastFailureError: "provider crashed",
      consecutiveFailedTurns: 3,
      systemPromptReport: {
        source: "run",
        generatedAt: 1,
        systemPrompt: { chars: 1, projectContextChars: 0, nonProjectContextChars: 1 },
        injectedWorkspaceFiles: [],
        skills: { promptChars: 0, entries: [] },
        tools: { listChars: 0, schemaChars: 0, entries: [] },
      },
    };
    const sessionStore = { main: sessionEntry };
    const followupRun = createTestFollowupRun();
    await writeTestSessionStore(storePath, "main", sessionEntry);

    let activeSessionEntry: SessionEntry | undefined = sessionEntry;
    let isNewSession = false;
    const reset = await resetReplyRunSession({
      options: {
        failureLabel: "compaction failure",
        buildLogMessage: (next) => `reset ${next}`,
      },
      sessionKey: "main",
      queueKey: "main",
      activeSessionEntry,
      activeSessionStore: sessionStore,
      storePath,
      followupRun,
      onActiveSessionEntry: (entry) => {
        activeSessionEntry = entry;
      },
      onNewSession: () => {
        isNewSession = true;
      },
    });

    expect(reset).toBe(true);
    expect(isNewSession).toBe(true);
    expect(activeSessionEntry?.sessionId).toBe("00000000-0000-0000-0000-000000000123");
    expect(followupRun.run.sessionId).toBe(activeSessionEntry?.sessionId);
    expect(activeSessionEntry?.modelProvider).toBeUndefined();
    expect(activeSessionEntry?.model).toBeUndefined();
    expect(activeSessionEntry?.contextTokens).toBeUndefined();
    expect(activeSessionEntry?.contextBudgetStatus).toBeUndefined();
    expect(activeSessionEntry?.fallbackNoticeSelectedModel).toBeUndefined();
    expect(activeSessionEntry?.fallbackNoticeActiveModel).toBeUndefined();
    expect(activeSessionEntry?.fallbackNoticeReason).toBeUndefined();
    expect(activeSessionEntry?.compactionCount).toBe(0);
    expect(activeSessionEntry?.memoryFlushAt).toBeUndefined();
    expect(activeSessionEntry?.memoryFlushCompactionCount).toBeUndefined();
    expect(activeSessionEntry?.memoryFlushContextHash).toBeUndefined();
    expect(activeSessionEntry?.memoryFlushFailureCount).toBeUndefined();
    expect(activeSessionEntry?.memoryFlushLastFailedAt).toBeUndefined();
    expect(activeSessionEntry?.memoryFlushLastFailureError).toBeUndefined();
    expect(activeSessionEntry?.consecutiveFailedTurns).toBeUndefined();
    expect(activeSessionEntry?.systemPromptReport).toBeUndefined();
    expect(refreshQueuedFollowupSessionMock).toHaveBeenCalledWith({
      key: "main",
      previousSessionId: "session",
      nextSessionId: activeSessionEntry?.sessionId,
      nextSessionFile: activeSessionEntry?.sessionFile,
    });
    expect(errorMock).toHaveBeenCalledWith("reset 00000000-0000-0000-0000-000000000123");

    const persisted = JSON.parse(await fs.readFile(storePath, "utf8")) as {
      main: SessionEntry;
    };
    expect(persisted.main.sessionId).toBe(activeSessionEntry?.sessionId);
    expect(persisted.main.contextBudgetStatus).toBeUndefined();
    expect(persisted.main.fallbackNoticeReason).toBeUndefined();
    expect(persisted.main.compactionCount).toBe(0);
    expect(persisted.main.memoryFlushFailureCount).toBeUndefined();
    expect(persisted.main.memoryFlushLastFailedAt).toBeUndefined();
    expect(persisted.main.memoryFlushLastFailureError).toBeUndefined();
    expect(persisted.main.consecutiveFailedTurns).toBeUndefined();
  });

  it("skips the transcript tail replay when replay is disabled", async () => {
    const storePath = path.join(rootDir, "sessions.json");
    const oldTranscriptPath = path.join(rootDir, "old-session.jsonl");
    await fs.writeFile(
      oldTranscriptPath,
      [
        JSON.stringify({ type: "session", id: "old-session" }),
        JSON.stringify({
          id: "msg-user",
          message: { role: "user", content: "poisoned request" },
          parentId: null,
          timestamp: "2026-06-16T00:00:00.000Z",
          type: "message",
        }),
        JSON.stringify({
          id: "msg-assistant",
          message: { role: "assistant", content: "poisoned reply" },
          parentId: "msg-user",
          timestamp: "2026-06-16T00:00:01.000Z",
          type: "message",
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    const sessionEntry: SessionEntry = {
      sessionId: "old-session",
      updatedAt: 1,
      sessionFile: oldTranscriptPath,
    };
    const sessionStore = { main: sessionEntry };
    await writeTestSessionStore(storePath, "main", sessionEntry);

    let nextSessionFile: string | undefined;
    await resetReplyRunSession({
      options: {
        failureLabel: "poisoned session",
        cleanupTranscripts: true,
        replay: false,
        buildLogMessage: (next) => `reset ${next}`,
      },
      sessionKey: "main",
      queueKey: "main",
      activeSessionEntry: sessionEntry,
      activeSessionStore: sessionStore,
      storePath,
      followupRun: createTestFollowupRun(),
      onActiveSessionEntry: (entry) => {
        nextSessionFile = entry.sessionFile;
      },
      onNewSession: () => {},
    });

    expect(nextSessionFile).toBeDefined();
    await expectPathMissing(nextSessionFile ?? "");
    await expectPathMissing(oldTranscriptPath);
  });

  it("cleans up the old transcript when requested", async () => {
    const storePath = path.join(rootDir, "sessions.json");
    const oldTranscriptPath = path.join(rootDir, "old-session.jsonl");
    await fs.writeFile(oldTranscriptPath, "old", "utf8");
    const sessionEntry: SessionEntry = {
      sessionId: "old-session",
      updatedAt: 1,
      sessionFile: oldTranscriptPath,
    };
    const sessionStore = { main: sessionEntry };
    await writeTestSessionStore(storePath, "main", sessionEntry);

    await resetReplyRunSession({
      options: {
        failureLabel: "role ordering conflict",
        cleanupTranscripts: true,
        buildLogMessage: (next) => `reset ${next}`,
      },
      sessionKey: "main",
      queueKey: "main",
      activeSessionEntry: sessionEntry,
      activeSessionStore: sessionStore,
      storePath,
      followupRun: createTestFollowupRun(),
      onActiveSessionEntry: () => {},
      onNewSession: () => {},
    });

    await expectPathMissing(oldTranscriptPath);
  });

  it("preserves the old transcript while still rotating when cleanup is disabled", async () => {
    const storePath = path.join(rootDir, "sessions.json");
    const oldTranscriptPath = path.join(rootDir, "old-session.jsonl");
    await fs.writeFile(oldTranscriptPath, "old", "utf8");
    const sessionEntry: SessionEntry = {
      sessionId: "old-session",
      updatedAt: 1,
      sessionFile: oldTranscriptPath,
    };
    const sessionStore = { main: sessionEntry };
    await writeTestSessionStore(storePath, "main", sessionEntry);

    let rotatedSessionId: string | undefined;
    await resetReplyRunSession({
      options: {
        failureLabel: "memory flush exhaustion",
        cleanupTranscripts: false,
        buildLogMessage: (next) => `reset ${next}`,
      },
      sessionKey: "main",
      queueKey: "main",
      activeSessionEntry: sessionEntry,
      activeSessionStore: sessionStore,
      storePath,
      followupRun: createTestFollowupRun(),
      onActiveSessionEntry: (entry) => {
        rotatedSessionId = entry.sessionId;
      },
      onNewSession: () => {},
    });

    // Rotation still happens, but the old transcript stays available for recovery.
    expect(rotatedSessionId).toBeDefined();
    expect(rotatedSessionId).not.toBe("old-session");
    await fs.access(oldTranscriptPath);
  });

  describe("when persisting the reset fails", () => {
    const sessionEntry: SessionEntry = { sessionId: "old-session", updatedAt: 1 };

    function failPersist() {
      setAgentRunnerSessionResetTestDeps({
        generateSecureUuid: () => "00000000-0000-0000-0000-000000000123",
        persistSessionResetLifecycle: vi.fn(async () => {
          throw new Error("store write failed");
        }),
        refreshQueuedFollowupSession: refreshQueuedFollowupSessionMock as never,
        error: errorMock,
      });
    }

    async function reset(params: {
      requirePersisted?: boolean;
      activeSessionStore: Record<string, SessionEntry>;
    }) {
      const followupRun = createTestFollowupRun({
        sessionId: "old-session",
        sessionFile: "/tmp/old-session.jsonl",
      });
      const onActiveSessionEntry = vi.fn();
      const onNewSession = vi.fn();
      const result = await resetReplyRunSession({
        options: {
          failureLabel: "poisoned session",
          cleanupTranscripts: true,
          replay: false,
          requirePersisted: params.requirePersisted,
          buildLogMessage: (next) => `reset ${next}`,
        },
        sessionKey: "main",
        queueKey: "main",
        activeSessionEntry: sessionEntry,
        activeSessionStore: params.activeSessionStore,
        storePath: path.join(rootDir, "sessions.json"),
        followupRun,
        onActiveSessionEntry,
        onNewSession,
      });
      return { result, followupRun, onActiveSessionEntry, onNewSession };
    }

    it.each([
      ["a stored entry", { main: sessionEntry }],
      ["no stored entry", {}],
    ])("keeps the old session with %s when the reset must persist", async (_name, initial) => {
      failPersist();
      const activeSessionStore: Record<string, SessionEntry> = { ...initial };

      const { result, followupRun, onActiveSessionEntry, onNewSession } = await reset({
        requirePersisted: true,
        activeSessionStore,
      });

      expect(result).toBe(false);
      expect(activeSessionStore).toStrictEqual(initial);
      expect(activeSessionStore.main).toBe((initial as Record<string, SessionEntry>).main);
      expect(followupRun.run.sessionId).toBe("old-session");
      expect(followupRun.run.sessionFile).toBe("/tmp/old-session.jsonl");
      expect(refreshQueuedFollowupSessionMock).not.toHaveBeenCalled();
      expect(onActiveSessionEntry).not.toHaveBeenCalled();
      expect(onNewSession).not.toHaveBeenCalled();
      expect(errorMock).toHaveBeenCalledOnce();
      expect(errorMock).toHaveBeenCalledWith(
        "Failed to persist session reset after poisoned session (main): Error: store write failed",
      );
    });

    it("forwards the persist requirement to the reset lifecycle", async () => {
      const persistSessionResetLifecycle = vi.fn(async () => ({ replayedMessages: 0 }));
      setAgentRunnerSessionResetTestDeps({
        generateSecureUuid: () => "00000000-0000-0000-0000-000000000123",
        persistSessionResetLifecycle,
        refreshQueuedFollowupSession: refreshQueuedFollowupSessionMock as never,
        error: errorMock,
      });

      const { result } = await reset({
        requirePersisted: true,
        activeSessionStore: { main: sessionEntry },
      });

      expect(result).toBe(true);
      expect(persistSessionResetLifecycle).toHaveBeenCalledWith(
        expect.objectContaining({ requirePersisted: true, replay: false }),
      );
    });

    it("still rotates in memory when the reset need not persist", async () => {
      failPersist();
      const activeSessionStore: Record<string, SessionEntry> = { main: sessionEntry };

      const { result, followupRun, onActiveSessionEntry, onNewSession } = await reset({
        activeSessionStore,
      });

      const nextSessionId = "00000000-0000-0000-0000-000000000123";
      expect(result).toBe(true);
      expect(activeSessionStore.main?.sessionId).toBe(nextSessionId);
      expect(followupRun.run.sessionId).toBe(nextSessionId);
      expect(refreshQueuedFollowupSessionMock).toHaveBeenCalledOnce();
      expect(onActiveSessionEntry).toHaveBeenCalledWith(activeSessionStore.main);
      expect(onNewSession).toHaveBeenCalledWith(
        nextSessionId,
        activeSessionStore.main?.sessionFile,
      );
      expect(errorMock).toHaveBeenCalledWith(`reset ${nextSessionId}`);
    });
  });
});
