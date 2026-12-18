// Tests failed-turn classification, eligibility, and streak persistence for repeated-failure resets.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { EmbeddedAgentRunResult } from "../../agents/embedded-agent-runner/types.js";
import { FailoverError } from "../../agents/failover-error.js";
import {
  createAgentRunRestartAbortError,
  createAgentRunStuckRecoveryAbortError,
} from "../../agents/run-termination.js";
import type { GatewayFailureCode } from "../../channels/message/message-origin.js";
import type { OpenClawConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions.js";
import { loadSessionEntry } from "../../config/sessions/session-accessor.js";
import { createAbortError } from "../../infra/abort-signal.js";
import { getReplyPayloadMetadata, setReplyPayloadMetadata } from "../reply-payload.js";
import { SILENT_REPLY_TOKEN } from "../tokens.js";
import type { ReplyPayload } from "../types.js";
import {
  buildPoisonedSessionNoticePayload,
  classifyReplyTurnOutcome,
  readPoisonedSessionStreak,
  recordReplyTurnOutcome,
  resolvePoisonSessionBackstopTarget,
  resolveReplyTurnRunEvidence,
} from "./agent-runner-poison-session.js";
import { createTestFollowupRun, writeTestSessionStore } from "./agent-runner.test-fixtures.js";
import { createReplyOperation, type ReplyOperationResult } from "./reply-run-registry.js";
import { testing as replyRunTesting } from "./reply-run-registry.test-support.js";

const THREAD_KEY = "agent:main:slack:channel:c1:thread:1700000000.000100";

function codedFailure(code: GatewayFailureCode): ReplyPayload {
  return setReplyPayloadMetadata(
    { text: "failure copy", isError: true },
    { gatewayFailureCode: code },
  );
}

function abortedSignal(reason: unknown): AbortSignal {
  const controller = new AbortController();
  controller.abort(reason);
  return controller.signal;
}

function runResult(meta: Partial<EmbeddedAgentRunResult["meta"]> = {}): EmbeddedAgentRunResult {
  return { meta: { durationMs: 1, ...meta } } as EmbeddedAgentRunResult;
}

describe("resolvePoisonSessionBackstopTarget", () => {
  const cfg = {} as OpenClawConfig;
  const base = {
    cfg,
    sessionKey: THREAD_KEY,
    storePath: "/tmp/sessions.json",
    isHeartbeat: false,
  };

  it("targets external user turns on thread and per-peer sessions", () => {
    expect(resolvePoisonSessionBackstopTarget(base)).toEqual({
      sessionKey: THREAD_KEY,
      storePath: "/tmp/sessions.json",
    });
    expect(
      resolvePoisonSessionBackstopTarget({
        ...base,
        sessionKey: "agent:main:telegram:default:direct:123",
        inputProvenance: { kind: "external_user" },
      }),
    ).toEqual({
      sessionKey: "agent:main:telegram:default:direct:123",
      storePath: "/tmp/sessions.json",
    });
  });

  it.each([
    ["heartbeat turns", { isHeartbeat: true }],
    ["missing store path", { storePath: undefined }],
    ["missing session key", { sessionKey: undefined }],
    ["inter-session input", { inputProvenance: { kind: "inter_session" as const } }],
    ["internal system input", { inputProvenance: { kind: "internal_system" as const } }],
    ["subagent sessions", { sessionKey: "agent:main:subagent:abc" }],
    ["cron sessions", { sessionKey: "agent:main:cron:job-1" }],
    ["acp sessions", { sessionKey: "agent:main:acp:abc" }],
    ["the agent main session", { sessionKey: "agent:main:main" }],
    ["another agent main session", { sessionKey: "agent:ops:main" }],
    ["room events", { inboundEventKind: "room_event" as const }],
  ])("skips %s", (_name, overrides) => {
    expect(resolvePoisonSessionBackstopTarget({ ...base, ...overrides })).toBeUndefined();
  });

  it("skips the configured main key and the global session", () => {
    expect(
      resolvePoisonSessionBackstopTarget({
        ...base,
        cfg: { session: { mainKey: "home" } } as OpenClawConfig,
        sessionKey: "agent:main:home",
      }),
    ).toBeUndefined();
    expect(
      resolvePoisonSessionBackstopTarget({
        ...base,
        cfg: { session: { scope: "global" } } as OpenClawConfig,
        sessionKey: "global",
      }),
    ).toBeUndefined();
  });
});

describe("classifyReplyTurnOutcome", () => {
  const failed = (code: "run_failed" | "turn_deadline" | "gateway_draining") =>
    ({ kind: "failed", code, cause: new Error("x") }) satisfies ReplyOperationResult;
  const userAborted = { kind: "aborted", code: "aborted_by_user" } satisfies ReplyOperationResult;

  it.each([
    ["malformed history", "provider_malformed_history", "failed"],
    ["context overflow", "model_context_length_exceeded", "failed"],
    ["transient retries", "agent_failed_transient_after_retries", "neutral"],
    ["failed before reply", "agent_failed_before_reply", "neutral"],
    ["provider 5xx", "provider_upstream_5xx", "neutral"],
    ["provider rate limit", "provider_rate_limit_shared", "neutral"],
    ["billing", "token_allocation_exhausted", "neutral"],
    ["missing credentials", "missing_api_key", "neutral"],
    ["boon core outage", "boon_core_unreachable", "neutral"],
  ] as const)("classifies a %s run failure as %s", (_name, code, expected) => {
    expect(
      classifyReplyTurnOutcome({
        result: failed("run_failed"),
        operationAbortSignal: new AbortController().signal,
        reply: codedFailure(code),
      }),
    ).toBe(expected);
  });

  it("counts uncoded run failures and turn deadlines", () => {
    const signal = new AbortController().signal;
    expect(
      classifyReplyTurnOutcome({
        result: failed("run_failed"),
        operationAbortSignal: signal,
        reply: { text: "⚠️ auto-compaction could not recover", isError: true },
      }),
    ).toBe("failed");
    expect(
      classifyReplyTurnOutcome({
        result: failed("run_failed"),
        operationAbortSignal: signal,
        reply: undefined,
      }),
    ).toBe("failed");
    expect(
      classifyReplyTurnOutcome({
        result: failed("turn_deadline"),
        operationAbortSignal: signal,
        reply: undefined,
      }),
    ).toBe("failed");
  });

  it("classifies uncoded run failures by their cause", () => {
    const signal = new AbortController().signal;
    const withCause = (cause: unknown) =>
      classifyReplyTurnOutcome({
        result: { kind: "failed", code: "run_failed", cause },
        operationAbortSignal: signal,
        reply: { text: "failure copy", isError: true },
      });

    expect(withCause(new FailoverError("billing", { reason: "billing" }))).toBe("neutral");
    expect(withCause(new FailoverError("auth", { reason: "auth_permanent" }))).toBe("neutral");
    expect(withCause(new FailoverError("busy", { reason: "rate_limit" }))).toBe("neutral");
    expect(withCause(new FailoverError("down", { reason: "server_error" }))).toBe("neutral");
    expect(withCause(new FailoverError("bad", { reason: "format" }))).toBe("failed");
    expect(withCause(new Error("interactive agent run completed without a visible reply"))).toBe(
      "failed",
    );
  });

  it.each([
    "Preflight compaction required but failed: Compaction timed out",
    "Preflight compaction required but failed: Request was aborted.",
  ])("counts the preflight compaction failure %j", (message) => {
    expect(
      classifyReplyTurnOutcome({
        result: { kind: "failed", code: "run_failed", cause: new Error(message) },
        operationAbortSignal: new AbortController().signal,
        reply: {
          text: "⚠️ Context is too large and auto-compaction could not recover this turn.",
          isError: true,
        },
      }),
    ).toBe("failed");
  });

  it("leaves restart and drain outcomes unchanged", () => {
    expect(
      classifyReplyTurnOutcome({
        result: failed("gateway_draining"),
        operationAbortSignal: new AbortController().signal,
        reply: { text: "restarting" },
      }),
    ).toBe("neutral");
    expect(
      classifyReplyTurnOutcome({
        result: { kind: "aborted", code: "aborted_for_restart" },
        operationAbortSignal: abortedSignal(createAgentRunRestartAbortError()),
        reply: { text: SILENT_REPLY_TOKEN },
      }),
    ).toBe("neutral");
  });

  it("leaves user stops unchanged but counts stuck-recovery aborts", () => {
    expect(
      classifyReplyTurnOutcome({
        result: userAborted,
        operationAbortSignal: abortedSignal(createAbortError("Reply operation aborted by user")),
        reply: { text: SILENT_REPLY_TOKEN },
      }),
    ).toBe("neutral");
    expect(
      classifyReplyTurnOutcome({
        result: userAborted,
        operationAbortSignal: abortedSignal(createAgentRunStuckRecoveryAbortError()),
        reply: { text: SILENT_REPLY_TOKEN },
      }),
    ).toBe("failed");
  });

  it("leaves a live-handle stuck abort neutral because it carries the plain user-abort reason", () => {
    const operation = createReplyOperation({
      sessionKey: THREAD_KEY,
      sessionId: "session-stuck-handle",
      resetTriggered: false,
    });
    try {
      operation.setPhase("running");
      operation.abortByUser();

      expect(
        classifyReplyTurnOutcome({
          result: operation.result,
          operationAbortSignal: operation.abortSignal,
          reply: { text: SILENT_REPLY_TOKEN },
        }),
      ).toBe("neutral");
    } finally {
      operation.complete();
      replyRunTesting.resetReplyRunRegistry();
    }
  });

  it("counts channel turn-budget timeouts but not channel stops", () => {
    const budget = new DOMException("Turn budget exceeded", "TimeoutError");
    expect(
      classifyReplyTurnOutcome({
        result: userAborted,
        operationAbortSignal: abortedSignal(budget),
        upstreamAbortSignal: abortedSignal(budget),
        reply: { text: SILENT_REPLY_TOKEN },
      }),
    ).toBe("failed");
    expect(
      classifyReplyTurnOutcome({
        result: userAborted,
        operationAbortSignal: abortedSignal(budget),
        upstreamAbortSignal: abortedSignal(budget),
        reply: { text: SILENT_REPLY_TOKEN },
        runEvidence: { delivered: false, quiet: false },
      }),
    ).toBe("failed");
    const stop = new Error("stopped by user");
    stop.name = "BoonWebStopError";
    expect(
      classifyReplyTurnOutcome({
        result: userAborted,
        operationAbortSignal: abortedSignal(stop),
        upstreamAbortSignal: abortedSignal(stop),
        reply: { text: SILENT_REPLY_TOKEN },
      }),
    ).toBe("neutral");
  });

  it("leaves channel turn-budget timeouts neutral after visible delivery", () => {
    const budget = new DOMException("Turn budget exceeded", "TimeoutError");
    const timedOut = (
      reply: ReplyPayload | undefined,
      runEvidence?: { delivered: boolean; quiet: boolean },
    ) =>
      classifyReplyTurnOutcome({
        result: userAborted,
        operationAbortSignal: abortedSignal(budget),
        upstreamAbortSignal: abortedSignal(budget),
        reply,
        runEvidence,
      });

    expect(timedOut(undefined, { delivered: true, quiet: false })).toBe("neutral");
    expect(timedOut({ text: "partial answer" })).toBe("neutral");
  });

  it("leaves failures neutral after visible output", () => {
    const delivered = { delivered: true, quiet: false };
    const classify = (
      result: ReplyOperationResult | null,
      operationAbortSignal: AbortSignal,
      reply: ReplyPayload | ReplyPayload[] | undefined,
      runEvidence?: { delivered: boolean; quiet: boolean },
    ) => classifyReplyTurnOutcome({ result, operationAbortSignal, reply, runEvidence });
    const signal = new AbortController().signal;
    const malformed = codedFailure("provider_malformed_history");

    expect(classify(failed("run_failed"), signal, [{ text: "partial answer" }, malformed])).toBe(
      "neutral",
    );
    expect(classify(failed("run_failed"), signal, malformed, delivered)).toBe("neutral");
    expect(classify(failed("run_failed"), signal, malformed)).toBe("failed");
    expect(classify(failed("run_failed"), signal, undefined, delivered)).toBe("neutral");
    expect(classify(failed("turn_deadline"), signal, undefined, delivered)).toBe("neutral");
    expect(
      classify(
        userAborted,
        abortedSignal(createAgentRunStuckRecoveryAbortError()),
        { text: SILENT_REPLY_TOKEN },
        delivered,
      ),
    ).toBe("neutral");
    expect(
      classify(null, abortedSignal(createAgentRunStuckRecoveryAbortError()), {
        text: "partial answer",
      }),
    ).toBe("neutral");
  });

  it("classifies completed turns by visible output", () => {
    const signal = new AbortController().signal;
    const quietless = { delivered: false, quiet: false };
    expect(
      classifyReplyTurnOutcome({
        result: null,
        operationAbortSignal: signal,
        reply: { text: "here is your answer" },
        runEvidence: quietless,
      }),
    ).toBe("success");
    expect(
      classifyReplyTurnOutcome({
        result: { kind: "completed" },
        operationAbortSignal: signal,
        reply: undefined,
        runEvidence: { delivered: true, quiet: false },
      }),
    ).toBe("success");
    expect(
      classifyReplyTurnOutcome({
        result: null,
        operationAbortSignal: signal,
        reply: undefined,
        runEvidence: quietless,
      }),
    ).toBe("failed");
    expect(
      classifyReplyTurnOutcome({
        result: null,
        operationAbortSignal: signal,
        reply: [{ text: "thinking", isReasoning: true }, { text: SILENT_REPLY_TOKEN }],
        runEvidence: quietless,
      }),
    ).toBe("failed");
    expect(
      classifyReplyTurnOutcome({
        result: null,
        operationAbortSignal: signal,
        reply: { text: SILENT_REPLY_TOKEN },
        runEvidence: { delivered: false, quiet: true },
      }),
    ).toBe("neutral");
  });

  it("leaves turns that never ran the model unchanged", () => {
    expect(
      classifyReplyTurnOutcome({
        result: null,
        operationAbortSignal: new AbortController().signal,
        reply: buildPoisonedSessionNoticePayload(),
      }),
    ).toBe("neutral");
  });
});

describe("resolveReplyTurnRunEvidence", () => {
  it("treats final assistant text and committed delivery as delivered", () => {
    const followupRun = createTestFollowupRun();
    expect(
      resolveReplyTurnRunEvidence({
        runResult: runResult({ finalAssistantVisibleText: "Done." }),
        followupRun,
        delivered: false,
      }),
    ).toEqual({ delivered: true, quiet: false });
    expect(
      resolveReplyTurnRunEvidence({ runResult: runResult(), followupRun, delivered: true }),
    ).toEqual({ delivered: true, quiet: false });
    expect(
      resolveReplyTurnRunEvidence({
        runResult: runResult({ finalAssistantVisibleText: "   " }),
        followupRun,
        delivered: false,
      }),
    ).toEqual({ delivered: false, quiet: false });
  });

  it("counts an exhausted context-overflow give-up whose final text is the error", () => {
    const text = "Context overflow: this conversation reached the model's context limit.";
    const runEvidence = resolveReplyTurnRunEvidence({
      runResult: runResult({
        finalAssistantVisibleText: text,
        finalAssistantRawText: text,
        error: { kind: "context_overflow", message: "prompt is too long" },
      }),
      followupRun: createTestFollowupRun(),
      delivered: false,
    });

    expect(runEvidence).toEqual({ delivered: false, quiet: false });
    expect(
      classifyReplyTurnOutcome({
        result: { kind: "failed", code: "run_failed", cause: new Error(text) },
        operationAbortSignal: new AbortController().signal,
        reply: { text, isError: true },
        runEvidence,
      }),
    ).toBe("failed");
  });

  it("treats deliberate silence, yields, and pending tool calls as quiet", () => {
    const followupRun = createTestFollowupRun();
    for (const meta of [
      { finalAssistantVisibleText: SILENT_REPLY_TOKEN },
      { yielded: true },
      { pendingToolCalls: [{ id: "t1", name: "tool", arguments: "{}" }] },
    ]) {
      expect(
        resolveReplyTurnRunEvidence({ runResult: runResult(meta), followupRun, delivered: false }),
      ).toEqual({ delivered: false, quiet: true });
    }
  });

  it("treats silent-expected runs as quiet", () => {
    expect(
      resolveReplyTurnRunEvidence({
        runResult: runResult(),
        followupRun: createTestFollowupRun({ silentExpected: true }),
        delivered: false,
      }).quiet,
    ).toBe(true);
  });
});

describe("failed-turn streak persistence", () => {
  let rootDir = "";
  let storePath = "";

  beforeEach(async () => {
    rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-poison-session-"));
    storePath = path.join(rootDir, "sessions.json");
  });

  afterEach(async () => {
    await fs.rm(rootDir, { recursive: true, force: true });
  });

  function readEntry(): SessionEntry | undefined {
    return loadSessionEntry({ storePath, sessionKey: THREAD_KEY });
  }

  it("increments on failure, resets on success, and ignores neutral turns", async () => {
    await writeTestSessionStore(storePath, THREAD_KEY, { sessionId: "s1", updatedAt: 1 });
    const target = { sessionKey: THREAD_KEY, storePath, sessionId: "s1" };

    await recordReplyTurnOutcome({ ...target, outcome: "failed" });
    expect((await readEntry())?.consecutiveFailedTurns).toBe(1);
    await recordReplyTurnOutcome({ ...target, outcome: "neutral" });
    expect((await readEntry())?.consecutiveFailedTurns).toBe(1);
    await recordReplyTurnOutcome({ ...target, outcome: "failed" });
    expect((await readEntry())?.consecutiveFailedTurns).toBe(2);
    await recordReplyTurnOutcome({ ...target, outcome: "success" });
    expect((await readEntry())?.consecutiveFailedTurns).toBe(0);
  });

  it("does not write a success when the streak is already clear", async () => {
    await writeTestSessionStore(storePath, THREAD_KEY, { sessionId: "s1", updatedAt: 1 });
    const before = await readEntry();

    await recordReplyTurnOutcome({
      sessionKey: THREAD_KEY,
      storePath,
      sessionId: "s1",
      outcome: "success",
    });

    expect(await readEntry()).toEqual(before);
  });

  it("skips the write when the session rotated under the turn", async () => {
    await writeTestSessionStore(storePath, THREAD_KEY, {
      sessionId: "s2",
      updatedAt: 1,
      consecutiveFailedTurns: 2,
    });

    await recordReplyTurnOutcome({
      sessionKey: THREAD_KEY,
      storePath,
      sessionId: "s1",
      outcome: "failed",
    });

    expect((await readEntry())?.consecutiveFailedTurns).toBe(2);
  });

  it("never throws when the store cannot be written", async () => {
    await expect(
      recordReplyTurnOutcome({
        sessionKey: THREAD_KEY,
        storePath: path.join(rootDir, "missing-dir", "nested", "\0bad", "sessions.json"),
        sessionId: "s1",
        outcome: "failed",
      }),
    ).resolves.toBeUndefined();
  });

  describe("readPoisonedSessionStreak", () => {
    const entry = (consecutiveFailedTurns: number, sessionId = "s1"): SessionEntry => ({
      sessionId,
      updatedAt: 1,
      consecutiveFailedTurns,
    });
    const read = (sessionEntry: SessionEntry | undefined, sessionId = "s1") =>
      readPoisonedSessionStreak({
        target: { sessionKey: THREAD_KEY, storePath },
        sessionEntry,
        sessionId,
      });

    it("resets when the held and stored streaks both reach the threshold", async () => {
      await writeTestSessionStore(storePath, THREAD_KEY, entry(3));

      expect(read(entry(3))).toBe(3);
    });

    it("decides on the held entry below the threshold", async () => {
      await writeTestSessionStore(storePath, THREAD_KEY, entry(3));

      expect(read(entry(2))).toBeUndefined();
      expect(read(undefined)).toBeUndefined();
    });

    it("ignores a held streak from another session id", async () => {
      await writeTestSessionStore(storePath, THREAD_KEY, entry(3, "other"));

      expect(read(entry(3, "other"))).toBeUndefined();
    });

    it("does not reset when a later turn already cleared the stored streak", async () => {
      await writeTestSessionStore(storePath, THREAD_KEY, entry(0));

      expect(read(entry(3))).toBeUndefined();
    });

    it("does not reset when the stored session rotated under the held entry", async () => {
      await writeTestSessionStore(storePath, THREAD_KEY, entry(3, "s2"));

      expect(read(entry(3))).toBeUndefined();
    });
  });
});

describe("buildPoisonedSessionNoticePayload", () => {
  it("builds a deliverable notice tagged with the reset code", () => {
    const payload = buildPoisonedSessionNoticePayload();

    expect(payload.text).toBe(
      "Something in this conversation kept failing on my end, so I reset it. Quickest fix: start a fresh thread and send your last message again.",
    );
    expect(payload.isError).toBeUndefined();
    expect(getReplyPayloadMetadata(payload)).toMatchObject({
      deliverDespiteSourceReplySuppression: true,
      gatewayFailureCode: "session_reset_after_repeated_failures",
    });
  });
});
