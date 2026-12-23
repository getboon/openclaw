// Tests the repeated-failed-turns session-reset streak: counting
// consecutive failed turns on a session, resetting it once the threshold is
// crossed (and the cases that must not reset), and streak bookkeeping when
// reset rotation itself fails or classification throws. Direct runtime
// config resolution, memory-flush/preflight-compaction interplay, and abort
// classification live in agent-runner-direct-runtime-config.test.ts.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadSessionEntry } from "../../config/sessions/session-accessor.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { getReplyPayloadMetadata, setReplyPayloadMetadata } from "../reply-payload.js";
import type { TemplateContext } from "../templating.js";
import { setAgentRunnerSessionResetTestDeps } from "./agent-runner-session-reset.test-support.js";
import { createTestFollowupRun, writeTestSessionStore } from "./agent-runner.test-fixtures.js";
import type { QueueSettings } from "./queue.js";
import type { ReplyOperation } from "./reply-run-registry.js";
import { createMockTypingController } from "./test-helpers.js";

const staleCfg = {
  runtimeFresh: false,
  skills: {
    entries: {
      whisper: {
        apiKey: { source: "env" as const, provider: "default", id: "OPENAI_API_KEY" },
      },
    },
  },
};

const resolveQueuedReplyExecutionConfigMock = vi.fn();
const resolveReplyToModeMock = vi.fn();
const createReplyToModeFilterForChannelMock = vi.fn();
const createReplyMediaContextMock = vi.fn();
const createReplyMediaPathNormalizerMock = vi.fn();
const runSessionCompactionIfNeededMock = vi.fn();
const runMemoryFlushIfNeededMock = vi.fn();
const executeAgentTurnMock = vi.fn();
const prepareGitCoauthorAttributionMock = vi.fn();
const resetReplyRunSessionMock = vi.fn();
const enqueueFollowupRunMock = vi.fn();
const scheduleFollowupDrainMock = vi.fn();
const classifyReplyTurnOutcomeMock = vi.fn();

vi.mock("./agent-runner-utils.js", async () => {
  const actual =
    await vi.importActual<typeof import("./agent-runner-utils.js")>("./agent-runner-utils.js");
  return {
    ...actual,
    resolveQueuedReplyExecutionConfig: (...args: unknown[]) =>
      resolveQueuedReplyExecutionConfigMock(...args),
  };
});

vi.mock("./reply-threading.js", async () => {
  const actual =
    await vi.importActual<typeof import("./reply-threading.js")>("./reply-threading.js");
  return {
    ...actual,
    resolveReplyToMode: (...args: unknown[]) => resolveReplyToModeMock(...args),
    createReplyToModeFilterForChannel: (...args: unknown[]) =>
      createReplyToModeFilterForChannelMock(...args),
  };
});

vi.mock("./reply-media-paths.js", () => ({
  createReplyMediaContext: (...args: unknown[]) => {
    createReplyMediaContextMock(...args);
    return {
      normalizePayload: createReplyMediaPathNormalizerMock(...args),
    };
  },
  createReplyMediaPathNormalizer: (...args: unknown[]) =>
    createReplyMediaPathNormalizerMock(...args),
}));

vi.mock("./agent-runner-memory.js", () => ({
  runSessionCompactionIfNeeded: (...args: unknown[]) => runSessionCompactionIfNeededMock(...args),
  runMemoryFlushIfNeeded: (...args: unknown[]) => runMemoryFlushIfNeededMock(...args),
}));

vi.mock("./agent-runner-execution.js", async () => {
  const actual = await vi.importActual<typeof import("./agent-runner-execution.js")>(
    "./agent-runner-execution.js",
  );
  return {
    ...actual,
    executeAgentTurn: (...args: unknown[]) => executeAgentTurnMock(...args),
  };
});

vi.mock("../../agents/git-coauthor-attribution.js", async () => {
  const actual = await vi.importActual<typeof import("../../agents/git-coauthor-attribution.js")>(
    "../../agents/git-coauthor-attribution.js",
  );
  return {
    ...actual,
    prepareGitCoauthorAttribution: (...args: unknown[]) =>
      prepareGitCoauthorAttributionMock(...args),
  };
});

vi.mock("./agent-runner-session-reset.js", async () => {
  const actual = await vi.importActual<typeof import("./agent-runner-session-reset.js")>(
    "./agent-runner-session-reset.js",
  );
  return {
    ...actual,
    resetReplyRunSession: (...args: unknown[]) => resetReplyRunSessionMock(...args),
  };
});

vi.mock("./queue.js", async () => {
  const actual = await vi.importActual<typeof import("./queue.js")>("./queue.js");
  return {
    ...actual,
    enqueueFollowupRun: (...args: unknown[]) => enqueueFollowupRunMock(...args),
    scheduleFollowupDrain: (...args: unknown[]) => scheduleFollowupDrainMock(...args),
  };
});

vi.mock("./agent-runner-poison-session.js", async () => {
  const actual = await vi.importActual<typeof import("./agent-runner-poison-session.js")>(
    "./agent-runner-poison-session.js",
  );
  return {
    ...actual,
    classifyReplyTurnOutcome: (...args: unknown[]) => classifyReplyTurnOutcomeMock(...args),
  };
});

const actualQueue = await vi.importActual<typeof import("./queue.js")>("./queue.js");
const actualPoisonSession = await vi.importActual<
  typeof import("./agent-runner-poison-session.js")
>("./agent-runner-poison-session.js");
const { runReplyAgent } = await import("./agent-runner.js");

function createTelegramSessionCtx(): TemplateContext {
  return {
    Provider: "telegram",
    OriginatingChannel: "telegram",
    OriginatingTo: "12345",
    AccountId: "default",
    ChatType: "dm",
    MessageSid: "msg-1",
  } as unknown as TemplateContext;
}

type TestReplyOperation = ReplyOperation & {
  setPhase: ReturnType<typeof vi.fn<ReplyOperation["setPhase"]>>;
};

function createReplyOperation(): TestReplyOperation {
  let sessionId = "session-1";
  return {
    key: "test",
    get sessionId() {
      return sessionId;
    },
    turnKind: "visible",
    abortSignal: new AbortController().signal,
    resetTriggered: false,
    phase: "queued",
    result: null,
    startedAtMs: Date.now(),
    lastActivityAtMs: Date.now(),
    recordActivity: vi.fn(),
    setPhase: vi.fn(),
    markWaitingForDeferredMaintenance: vi.fn(),
    markDeferredMaintenanceWaitEnded: vi.fn(),
    markWaitingForGlobalLane: vi.fn(),
    markGlobalLaneWaitEnded: vi.fn(),
    updateSessionId: vi.fn((nextSessionId: string) => {
      sessionId = nextSessionId;
    }),
    updateSessionKey: vi.fn(),
    hasOwnedSessionId: vi.fn(() => false),
    bindToolAuthorityFingerprint: vi.fn(),
    bindToolAuthorityProjector: vi.fn(),
    projectToolAuthorityFingerprint: vi.fn(),
    bindToolAuthorityRoute: vi.fn(),
    attachBackend: vi.fn(),
    detachBackend: vi.fn(),
    retainFailureUntilComplete: vi.fn(),
    complete: vi.fn(),
    completeThen: vi.fn((afterClear: () => void) => {
      afterClear();
    }),
    completeWithAfterClearBarrier: vi.fn(),
    fail: vi.fn(),
    freezeAbort: vi.fn(),
    abortByUser: vi.fn(),
    abortForRestart: vi.fn(),
    supersede: vi.fn(),
    terminalRecovery: false,
    acceptedSteeredInboundAudio: false,
    markTerminalRecovery: vi.fn(),
    markAcceptedSteeredInboundAudio: vi.fn(),
  };
}

function createDirectRuntimeReplyParams({
  shouldFollowup,
  isActive,
}: {
  shouldFollowup: boolean;
  isActive: boolean;
}) {
  const followupRun = createTestFollowupRun({
    sessionId: "session-1",
    sessionKey: "agent:main:telegram:default:direct:test",
    messageProvider: "telegram",
    config: staleCfg,
    provider: "openai",
    model: "gpt-5.4",
  });
  const resolvedQueue = { mode: "interrupt" } as QueueSettings;
  const replyParams: Parameters<typeof runReplyAgent>[0] = {
    commandBody: "hello",
    followupRun,
    queueKey: "main",
    resolvedQueue,
    shouldSteer: false,
    shouldFollowup,
    isActive,
    isStreaming: false,
    typing: createMockTypingController(),
    sessionCtx: createTelegramSessionCtx(),
    defaultModel: "openai/gpt-5.4",
    resolvedVerboseLevel: "off",
    isNewSession: false,
    blockStreamingEnabled: false,
    resolvedBlockStreamingBreak: "message_end",
    shouldInjectGroupIntro: false,
    typingMode: "instant",
  };

  return { followupRun, resolvedQueue, replyParams };
}

describe("runReplyAgent runtime config repeated failed turns", () => {
  beforeEach(() => {
    resolveQueuedReplyExecutionConfigMock.mockReset();
    resolveReplyToModeMock.mockReset();
    createReplyToModeFilterForChannelMock.mockReset();
    createReplyMediaContextMock.mockReset();
    createReplyMediaPathNormalizerMock.mockReset();
    runSessionCompactionIfNeededMock.mockReset();
    runMemoryFlushIfNeededMock.mockReset();
    executeAgentTurnMock.mockReset();
    prepareGitCoauthorAttributionMock.mockReset();
    resetReplyRunSessionMock.mockReset();
    enqueueFollowupRunMock.mockReset();
    scheduleFollowupDrainMock.mockReset();
    classifyReplyTurnOutcomeMock.mockReset();

    scheduleFollowupDrainMock.mockImplementation(actualQueue.scheduleFollowupDrain);
    classifyReplyTurnOutcomeMock.mockImplementation(actualPoisonSession.classifyReplyTurnOutcome);
    resolveQueuedReplyExecutionConfigMock.mockResolvedValue({ runtimeFresh: true });
    resolveReplyToModeMock.mockReturnValue("all");
    createReplyToModeFilterForChannelMock.mockReturnValue((payload: unknown) => payload);
    createReplyMediaPathNormalizerMock.mockReturnValue((payload: unknown) => payload);
    runSessionCompactionIfNeededMock.mockRejectedValue(new Error("stop-after-preflight"));
    runMemoryFlushIfNeededMock.mockResolvedValue({ sessionEntry: undefined, outcome: "skipped" });
    executeAgentTurnMock.mockResolvedValue({
      runId: "runtime-config-test",
      outcome: { kind: "rejected", payload: { text: "main reply" } },
    });
    prepareGitCoauthorAttributionMock.mockReturnValue(undefined);
    resetReplyRunSessionMock.mockResolvedValue(false);
  });

  const threadKey = "agent:main:telegram:default:direct:test";
  let rootDir = "";
  let storePath = "";

  beforeEach(async () => {
    rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-runner-poison-"));
    storePath = path.join(rootDir, "sessions.json");
    runSessionCompactionIfNeededMock.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    await fs.rm(rootDir, { recursive: true, force: true });
  });

  async function prepare(params: {
    sessionKey?: string;
    consecutiveFailedTurns?: number;
    sessionFile?: string;
  }) {
    const sessionKey = params.sessionKey ?? threadKey;
    await writeTestSessionStore(storePath, sessionKey, {
      sessionId: "session-1",
      updatedAt: 1,
      ...(params.sessionFile !== undefined ? { sessionFile: params.sessionFile } : {}),
      ...(params.consecutiveFailedTurns !== undefined
        ? { consecutiveFailedTurns: params.consecutiveFailedTurns }
        : {}),
    });
    return await loadTurn(sessionKey);
  }

  function readStore(sessionKey = threadKey): SessionEntry | undefined {
    return loadSessionEntry({ storePath, sessionKey });
  }

  async function loadTurn(sessionKey = threadKey) {
    const { replyParams, followupRun } = createDirectRuntimeReplyParams({
      shouldFollowup: false,
      isActive: false,
    });
    const sessionEntry = readStore(sessionKey);
    replyParams.sessionKey = sessionKey;
    replyParams.storePath = storePath;
    replyParams.sessionEntry = sessionEntry;
    replyParams.sessionStore = sessionEntry ? { [sessionKey]: sessionEntry } : {};
    const updateSessionIdSpy = vi.fn();
    const replyOperation = createReplyOperation();
    replyOperation.updateSessionId = updateSessionIdSpy;
    replyParams.replyOperation = replyOperation;
    return { replyParams, followupRun, updateSessionIdSpy, sessionKey };
  }

  function readStreak(sessionKey = threadKey): number | undefined {
    return readStore(sessionKey)?.consecutiveFailedTurns;
  }

  function mockRotation() {
    resetReplyRunSessionMock.mockImplementation(async (params: unknown) => {
      const resetParams = params as {
        activeSessionEntry?: SessionEntry;
        onActiveSessionEntry: (entry: SessionEntry) => void;
        onNewSession: (sessionId: string, sessionFile: string) => void;
      };
      const nextEntry = {
        ...resetParams.activeSessionEntry,
        sessionId: "session-rotated",
        updatedAt: 2,
        consecutiveFailedTurns: undefined,
      };
      resetParams.onActiveSessionEntry(nextEntry);
      resetParams.onNewSession(nextEntry.sessionId, "/tmp/session-rotated.jsonl");
      return true;
    });
  }

  it("resets the session and returns the fresh-thread notice without running the model", async () => {
    const { replyParams, updateSessionIdSpy, sessionKey } = await prepare({
      consecutiveFailedTurns: 3,
    });
    replyParams.opts = { sourceReplyDeliveryMode: "message_tool_only" };
    mockRotation();

    const result = await runReplyAgent(replyParams);

    expect(resetReplyRunSessionMock).toHaveBeenCalledOnce();
    expect(resetReplyRunSessionMock.mock.calls[0]?.[0]).toMatchObject({
      options: {
        failureLabel: "poisoned session",
        cleanupTranscripts: true,
        replay: false,
      },
      sessionKey,
    });
    expect(updateSessionIdSpy).toHaveBeenCalledWith("session-rotated");
    if (!result || Array.isArray(result)) {
      throw new Error("expected a single notice payload");
    }
    expect(result.text).toBe(
      "Something in this conversation kept failing on my end, so I reset it. Quickest fix: start a fresh thread and send your last message again.",
    );
    expect(result.isError).toBeUndefined();
    expect(getReplyPayloadMetadata(result)).toMatchObject({
      deliverDespiteSourceReplySuppression: true,
      gatewayFailureCode: "session_reset_after_repeated_failures",
    });
    expect(runMemoryFlushIfNeededMock).not.toHaveBeenCalled();
    expect(executeAgentTurnMock).not.toHaveBeenCalled();
  });

  it("resets after three counted failed turns in a row on the same session", async () => {
    const { resetReplyRunSession } = await vi.importActual<
      typeof import("./agent-runner-session-reset.js")
    >("./agent-runner-session-reset.js");
    resetReplyRunSessionMock.mockImplementation(resetReplyRunSession);
    executeAgentTurnMock.mockImplementation(async () => ({
      runId: "repeated-failed-turns-test",
      outcome: {
        kind: "rejected",
        payload: setReplyPayloadMetadata(
          { text: "history broken", isError: true },
          { gatewayFailureCode: "provider_malformed_history" },
        ),
      },
    }));
    const transcriptDir = await fs.realpath(rootDir);
    const transcriptPath = path.join(transcriptDir, "session-1.jsonl");
    const transcriptContents =
      [
        JSON.stringify({ type: "session", id: "session-1" }),
        JSON.stringify({
          type: "message",
          id: "msg-poison-user",
          parentId: null,
          message: { role: "user", content: "poison transcript marker" },
        }),
      ].join("\n") + "\n";
    await fs.writeFile(transcriptPath, transcriptContents, "utf8");
    await prepare({ sessionFile: transcriptPath });

    for (const expectedStreak of [1, 2, 3]) {
      await runReplyAgent((await loadTurn()).replyParams);
      expect(readStreak()).toBe(expectedStreak);
    }
    expect(executeAgentTurnMock).toHaveBeenCalledTimes(3);

    const result = await runReplyAgent((await loadTurn()).replyParams);

    expect(executeAgentTurnMock).toHaveBeenCalledTimes(3);
    if (!result || Array.isArray(result)) {
      throw new Error("expected a single notice payload");
    }
    expect(getReplyPayloadMetadata(result)).toMatchObject({
      gatewayFailureCode: "session_reset_after_repeated_failures",
    });
    const rotated = readStore(threadKey);
    expect(rotated?.lifecycleRevision).toBeDefined();
    expect(rotated?.consecutiveFailedTurns).toBeUndefined();
  });

  it("runs the turn normally when the reset cannot rotate the session", async () => {
    const { replyParams } = await prepare({ consecutiveFailedTurns: 3 });

    await expect(runReplyAgent(replyParams)).resolves.toEqual({ text: "main reply" });

    expect(resetReplyRunSessionMock).toHaveBeenCalledOnce();
    expect(executeAgentTurnMock).toHaveBeenCalledOnce();
  });

  it("runs the turn on the old session when the reset cannot be persisted", async () => {
    const actual = await vi.importActual<typeof import("./agent-runner-session-reset.js")>(
      "./agent-runner-session-reset.js",
    );
    setAgentRunnerSessionResetTestDeps({
      persistSessionResetLifecycle: async () => {
        throw new Error("store write failed");
      },
      error: () => {},
    });
    resetReplyRunSessionMock.mockImplementation(actual.resetReplyRunSession);
    try {
      const { replyParams, followupRun, updateSessionIdSpy } = await prepare({
        consecutiveFailedTurns: 3,
      });

      await expect(runReplyAgent(replyParams)).resolves.toEqual({ text: "main reply" });

      expect(resetReplyRunSessionMock.mock.calls[0]?.[0]).toMatchObject({
        options: { requirePersisted: true },
      });
      expect(executeAgentTurnMock).toHaveBeenCalledOnce();
      expect(followupRun.run.sessionId).toBe("session-1");
      expect(updateSessionIdSpy).not.toHaveBeenCalled();
    } finally {
      setAgentRunnerSessionResetTestDeps();
    }
  });

  it("runs the turn normally below the threshold and clears the streak on success", async () => {
    const { replyParams } = await prepare({ consecutiveFailedTurns: 2 });

    await expect(runReplyAgent(replyParams)).resolves.toEqual({ text: "main reply" });

    expect(resetReplyRunSessionMock).not.toHaveBeenCalled();
    expect(executeAgentTurnMock).toHaveBeenCalledOnce();
    expect(readStreak()).toBe(0);
  });

  it.each([
    ["the agent main session", { sessionKey: "agent:main:main" }],
    ["heartbeat turns", { isHeartbeat: true }],
    ["inter-session input", { inputProvenance: { kind: "inter_session" as const } }],
    ["room events", { roomEvent: true }],
  ])("does not reset %s", async (_name, variant) => {
    const { replyParams, followupRun } = await prepare({
      sessionKey: "sessionKey" in variant ? variant.sessionKey : undefined,
      consecutiveFailedTurns: 3,
    });
    if ("isHeartbeat" in variant) {
      replyParams.opts = { isHeartbeat: true };
    }
    if ("inputProvenance" in variant) {
      followupRun.run.inputProvenance = variant.inputProvenance;
    }
    if ("roomEvent" in variant) {
      followupRun.currentInboundEventKind = "room_event";
    }

    await runReplyAgent(replyParams);

    expect(resetReplyRunSessionMock).not.toHaveBeenCalled();
    expect(executeAgentTurnMock).toHaveBeenCalledOnce();
    expect(readStreak(replyParams.sessionKey)).toBe(3);
  });

  it("counts a malformed-history failure and ignores a transient provider failure", async () => {
    const { replyParams } = await prepare({ consecutiveFailedTurns: 1 });
    executeAgentTurnMock.mockResolvedValueOnce({
      runId: "repeated-failed-turns-test",
      outcome: {
        kind: "rejected",
        payload: setReplyPayloadMetadata(
          { text: "history broken", isError: true },
          { gatewayFailureCode: "provider_malformed_history" },
        ),
      },
    });

    await runReplyAgent(replyParams);
    expect(readStreak()).toBe(2);

    const next = await prepare({ consecutiveFailedTurns: 2 });
    executeAgentTurnMock.mockResolvedValueOnce({
      runId: "repeated-failed-turns-test",
      outcome: {
        kind: "rejected",
        payload: setReplyPayloadMetadata(
          { text: "try again", isError: true },
          { gatewayFailureCode: "agent_failed_transient_after_retries" },
        ),
      },
    });

    await runReplyAgent(next.replyParams);
    expect(readStreak()).toBe(2);
  });

  it("counts a preflight compaction timeout surfaced as a failure reply", async () => {
    const { replyParams } = await prepare({ consecutiveFailedTurns: 1 });
    const operation = replyParams.replyOperation as ReplyOperation;
    let operationResult: ReplyOperation["result"] = null;
    Object.defineProperty(operation, "result", { get: () => operationResult });
    operation.fail = vi.fn((code, cause) => {
      operationResult = { kind: "failed", code, cause };
    });
    runSessionCompactionIfNeededMock.mockRejectedValueOnce(
      new Error("Preflight compaction required but failed: Compaction timed out"),
    );

    const result = await runReplyAgent(replyParams);

    expect(Array.isArray(result) ? undefined : result?.text).toContain(
      "auto-compaction timed out before it could finish",
    );
    expect(readStreak()).toBe(2);
  });

  it("still returns the reply and drains queued follow-ups when classification throws", async () => {
    const { replyParams } = await prepare({ consecutiveFailedTurns: 1 });
    classifyReplyTurnOutcomeMock.mockImplementationOnce(() => {
      throw new Error("classifier failed");
    });

    await expect(runReplyAgent(replyParams)).resolves.toEqual({ text: "main reply" });

    expect(classifyReplyTurnOutcomeMock).toHaveBeenCalledOnce();
    expect(scheduleFollowupDrainMock).toHaveBeenCalledWith("main", expect.any(Function));
    expect(replyParams.typing.markRunComplete).toHaveBeenCalled();
    expect(readStreak()).toBe(1);
  });

  it.each([
    ["a held streak that the store already cleared", { held: 3, stored: 0 }],
    ["a held streak below the threshold", { held: 2, stored: 3 }],
  ])("does not reset on %s", async (_name, streaks) => {
    const { replyParams } = await prepare({ consecutiveFailedTurns: streaks.stored });
    replyParams.sessionEntry = {
      ...replyParams.sessionEntry,
      sessionId: "session-1",
      updatedAt: 1,
      consecutiveFailedTurns: streaks.held,
    };
    mockRotation();

    await runReplyAgent(replyParams);

    expect(resetReplyRunSessionMock).not.toHaveBeenCalled();
    expect(executeAgentTurnMock).toHaveBeenCalledOnce();
  });
});
