// Subagent announce output tests cover transcript reads, completion extraction,
// compact stats, and wait-outcome text used in announce messages.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  projectRecentChatDisplayMessages,
  resolveEffectiveChatHistoryMaxChars,
} from "../gateway/chat-display-projection.js";
import {
  CHAT_HISTORY_MAX_SINGLE_MESSAGE_BYTES,
  replaceOversizedChatHistoryMessages,
} from "../gateway/server-methods/chat.js";
import {
  testing,
  applySubagentWaitOutcome,
  buildCompactAnnounceStatsLine,
  buildChildCompletionFindings,
  isSyntheticNoOutputResult,
  dedupeLatestChildCompletionRows,
  readSubagentOutput,
} from "./subagent-announce-output.js";

type CallGateway = typeof import("../gateway/call.js").callGateway;
type GetRuntimeConfig = typeof import("./subagent-announce.runtime.js").getRuntimeConfig;
type ReadSessionEntry = typeof import("./subagent-announce.runtime.js").readSessionEntry;
type ReadSessionMessagesAsync =
  typeof import("./subagent-announce.runtime.js").readSessionMessagesAsync;
type ResolveAgentIdFromSessionKey =
  typeof import("./subagent-announce.runtime.js").resolveAgentIdFromSessionKey;
type ResolveStorePath = typeof import("./subagent-announce.runtime.js").resolveStorePath;

function installOutputDeps(params: {
  messages: Array<unknown>;
  transcriptMessages?: Array<unknown>;
}) {
  const callGateway = vi.fn(async () => ({ messages: params.messages }));
  const readSessionMessagesAsync = vi.fn(async () => params.transcriptMessages ?? []);
  testing.setDepsForTest({
    callGateway: callGateway as unknown as CallGateway,
    readSessionMessagesAsync: readSessionMessagesAsync as unknown as ReadSessionMessagesAsync,
  });
  return { callGateway, readSessionMessagesAsync };
}

function installGatewayHistoryDeps(report: string) {
  const rawMessages = [
    { role: "assistant", stopReason: "stop", content: [{ type: "text", text: report }] },
  ];
  const callGateway = async (request: {
    method: string;
    params: { sessionKey: string; limit?: number; maxChars?: number };
  }) => {
    const { sessionKey, limit, maxChars } = request.params;
    if (request.method !== "chat.history" || sessionKey !== "agent:main:subagent:child") {
      return { messages: [] };
    }
    const projected = projectRecentChatDisplayMessages(rawMessages, {
      maxChars: resolveEffectiveChatHistoryMaxChars(undefined, maxChars),
      maxMessages: limit,
    });
    const { messages } = replaceOversizedChatHistoryMessages({
      messages: projected,
      maxSingleMessageBytes: CHAT_HISTORY_MAX_SINGLE_MESSAGE_BYTES,
    });
    return { messages };
  };
  testing.setDepsForTest({ callGateway: callGateway as unknown as CallGateway });
}

function sessionsYieldTurn(message = "Waiting for subagent completion.") {
  // sessions_yield is requester control flow, not child output; fixtures keep
  // that wait turn adjacent to later assistant completions.
  return [
    {
      role: "assistant",
      stopReason: "toolUse",
      content: [
        { type: "text", text: message },
        {
          type: "toolCall",
          id: "call-yield",
          name: "sessions_yield",
          arguments: { message },
        },
      ],
    },
    {
      role: "toolResult",
      toolCallId: "call-yield",
      toolName: "sessions_yield",
      content: [
        {
          type: "text",
          text: JSON.stringify({ status: "yielded", message }, null, 2),
        },
      ],
      details: { status: "yielded", message },
    },
  ];
}

describe("dedupeLatestChildCompletionRows", () => {
  it("prefers the newer generation when child runs share a creation timestamp", () => {
    const childSessionKey = "agent:main:subagent:reused";
    const older = {
      runId: "run-older",
      generation: 1,
      childSessionKey,
      task: "older",
      createdAt: 1_000,
    };
    const newer = { ...older, runId: "run-newer", generation: 2, task: "newer" };

    expect(dedupeLatestChildCompletionRows([older, newer])).toStrictEqual([newer]);
  });
});

describe("buildCompactAnnounceStatsLine", () => {
  afterEach(() => {
    testing.setDepsForTest();
  });

  it("rolls one-decimal thousand token stats over to the million unit", async () => {
    testing.setDepsForTest({
      getRuntimeConfig: (() => ({ session: { store: "memory" } })) as GetRuntimeConfig,
      readSessionEntry: (() => ({
        sessionId: "child-session",
        updatedAt: 0,
        inputTokens: 999_999,
        outputTokens: 0,
        totalTokens: 999_999,
      })) as ReadSessionEntry,
      resolveAgentIdFromSessionKey: (() => "main") as ResolveAgentIdFromSessionKey,
      resolveStorePath: (() => "/tmp/openclaw-session-store") as ResolveStorePath,
    });

    await expect(
      buildCompactAnnounceStatsLine({
        sessionKey: "agent:main:subagent:child",
      }),
    ).resolves.toBe("Stats: runtime n/a • tokens 1.0m (in 1.0m / out 0)");
  });
});

describe("readSubagentOutput", () => {
  afterEach(() => {
    testing.setDepsForTest();
  });

  it("does not treat a sessions_yield wait turn as subagent completion output", async () => {
    const deps = installOutputDeps({
      messages: sessionsYieldTurn(),
    });

    await expect(readSubagentOutput("agent:main:subagent:child")).resolves.toBeUndefined();
    expect(deps.callGateway).toHaveBeenCalledOnce();
  });

  it("returns final assistant output that arrives after a sessions_yield wait turn", async () => {
    installOutputDeps({
      messages: [
        ...sessionsYieldTurn(),
        {
          role: "system",
          content: [{ type: "text", text: "Compaction" }],
          __openclaw: { kind: "compaction" },
        },
        {
          role: "assistant",
          stopReason: "stop",
          content: [{ type: "text", text: "Created /tmp/final-deck.pptx" }],
        },
      ],
    });

    await expect(readSubagentOutput("agent:main:subagent:child")).resolves.toBe(
      "Created /tmp/final-deck.pptx",
    );
  });

  it("returns only the latest assistant turn, not trailing tool output", async () => {
    installOutputDeps({
      messages: [
        {
          role: "assistant",
          stopReason: "toolUse",
          content: [
            { type: "text", text: "Mapped the code path." },
            { type: "toolCall", id: "call-read", name: "read", arguments: {} },
          ],
        },
        {
          role: "toolResult",
          content: "tool result should not become the child result",
        },
      ],
    });

    await expect(readSubagentOutput("agent:main:subagent:child")).resolves.toBe(
      "Mapped the code path.",
    );
  });

  it("keeps earlier visible assistant text across a trailing empty assistant turn", async () => {
    installOutputDeps({
      messages: [
        {
          role: "assistant",
          content: [{ type: "text", text: "Mapped the code path." }],
        },
        {
          role: "assistant",
          stopReason: "toolUse",
          content: [{ type: "toolCall", id: "call-read", name: "read", arguments: {} }],
        },
        {
          role: "toolResult",
          content: "tool result should not become the child result",
        },
      ],
    });

    await expect(readSubagentOutput("agent:main:subagent:child")).resolves.toBe(
      "Mapped the code path.",
    );
  });

  it("does not fall back to tool output when the last assistant turn is empty", async () => {
    installOutputDeps({
      messages: [
        {
          role: "toolResult",
          content: "tool output only",
        },
        {
          role: "assistant",
          stopReason: "stop",
          content: [],
        },
      ],
    });

    await expect(readSubagentOutput("agent:main:subagent:child")).resolves.toBeUndefined();
  });

  it("returns a report longer than the default gateway history text cap whole", async () => {
    const lastLine = "\nFINAL-LINE: 42 doors, 17 windows";
    const report = "r".repeat(28_000 - lastLine.length) + lastLine;
    installGatewayHistoryDeps(report);

    const output = await readSubagentOutput("agent:main:subagent:child");

    expect(output?.slice(-lastLine.length)).toBe(lastLine);
    expect(output).toBe(report);
  });

  it("cuts a report over the subagent output cap and marks it as truncated", async () => {
    installGatewayHistoryDeps("r".repeat(32_001));

    const output = await readSubagentOutput("agent:main:subagent:child");

    expect(output).toBe(`${"r".repeat(32_000)}\n...(truncated)...`);
  });

  it("keeps a multibyte report at the cap under the gateway message byte limit", async () => {
    const report = "漢".repeat(32_000);
    installGatewayHistoryDeps(report);

    const output = await readSubagentOutput("agent:main:subagent:child");

    expect(output).toBe(report);
  });

  it("reads recovered output from the private transcript before gateway history", async () => {
    const deps = installOutputDeps({
      messages: [
        {
          role: "assistant",
          content: [{ type: "text", text: "stale visible output" }],
        },
      ],
      transcriptMessages: [
        {
          role: "assistant",
          stopReason: "stop",
          content: [{ type: "text", text: "fresh recovered output" }],
        },
      ],
    });

    // Private transcript data is fresher for recovered runs and avoids exposing
    // stale gateway-visible history after an internal completion is persisted.
    await expect(
      readSubagentOutput("agent:main:subagent:child", undefined, {
        sessionFile: "/tmp/openclaw-internal-run.jsonl",
      }),
    ).resolves.toBe("fresh recovered output");
    expect(deps.readSessionMessagesAsync).toHaveBeenCalledWith(
      {
        sessionFile: "/tmp/openclaw-internal-run.jsonl",
        sessionId: "agent:main:subagent:child",
      },
      { mode: "recent", maxMessages: 100, maxBytes: 1024 * 1024 },
    );
    expect(deps.callGateway).not.toHaveBeenCalled();
  });

  it("does not read visible gateway history when a private transcript is empty", async () => {
    const deps = installOutputDeps({
      messages: [
        {
          role: "assistant",
          content: [{ type: "text", text: "stale visible output" }],
        },
      ],
      transcriptMessages: [],
    });

    await expect(
      readSubagentOutput("agent:main:subagent:child", undefined, {
        sessionFile: "/tmp/openclaw-empty-internal-run.jsonl",
      }),
    ).resolves.toBeUndefined();
    expect(deps.callGateway).not.toHaveBeenCalled();
  });
});

describe("buildChildCompletionFindings", () => {
  it("does not convert ANNOUNCE_SKIP child completions into no-output findings", () => {
    const findings = buildChildCompletionFindings([
      {
        childSessionKey: "agent:main:subagent:silent",
        task: "silent task",
        createdAt: 1,
        completion: { resultText: "ANNOUNCE_SKIP" },
        outcome: { status: "ok" },
      },
    ]);

    expect(findings).toBeUndefined();
  });

  it("keeps failed ANNOUNCE_SKIP child completions visible", () => {
    const findings = buildChildCompletionFindings([
      {
        childSessionKey: "agent:main:subagent:silent",
        task: "silent task",
        createdAt: 1,
        completion: { resultText: "ANNOUNCE_SKIP" },
        outcome: { status: "error", error: "boom" },
      },
    ]);

    expect(findings).toContain("status: error: boom");
    expect(findings).toContain("ANNOUNCE_SKIP");
  });

  it("uses frozen child completion text when normalized completion is absent", () => {
    const findings = buildChildCompletionFindings([
      {
        childSessionKey: "agent:main:subagent:child",
        task: "child task",
        createdAt: 1,
        frozenResultText: "final child output",
        outcome: { status: "ok" },
      },
    ]);

    expect(findings).toContain("final child output");
    expect(findings).not.toContain("(no output)");
  });

  it("uses pending delivery payload text when completion text has been cleared", () => {
    const findings = buildChildCompletionFindings([
      {
        childSessionKey: "agent:main:subagent:child",
        task: "child task",
        createdAt: 1,
        completion: { resultText: null },
        delivery: {
          payload: {
            frozenResultText: "delivery payload output",
          },
        },
        outcome: { status: "ok" },
      },
    ]);

    expect(findings).toContain("delivery payload output");
    expect(findings).not.toContain("(no output)");
  });

  it("numbers findings contiguously after skipped silent completions", () => {
    const findings = buildChildCompletionFindings([
      {
        childSessionKey: "agent:main:subagent:silent",
        task: "silent task",
        createdAt: 1,
        completion: { resultText: "ANNOUNCE_SKIP" },
        outcome: { status: "ok" },
      },
      {
        childSessionKey: "agent:main:subagent:visible",
        task: "visible task",
        createdAt: 2,
        completion: { resultText: "actual output" },
        outcome: { status: "ok" },
      },
    ]);

    expect(findings).toContain("1. visible task");
    expect(findings).not.toContain("2. visible task");
  });
});

describe("applySubagentWaitOutcome", () => {
  it("treats blocked ok wait snapshots as errors", () => {
    const applied = applySubagentWaitOutcome({
      wait: {
        status: "ok",
        startedAt: 100,
        endedAt: 150,
        livenessState: "blocked",
        error: "Context overflow: prompt too large for the model.",
      },
      outcome: undefined,
    });

    expect(applied.outcome).toEqual({
      status: "error",
      error: "Context overflow: prompt too large for the model.",
      startedAt: 100,
      endedAt: 150,
      elapsedMs: 50,
    });
  });

  it("treats abandoned ok wait snapshots as incomplete failures", () => {
    const applied = applySubagentWaitOutcome({
      wait: {
        status: "ok",
        startedAt: 100,
        endedAt: 150,
        livenessState: "abandoned",
      },
      outcome: undefined,
    });

    expect(applied.outcome).toEqual({
      status: "error",
      error: "Agent run ended before producing a complete result.",
      startedAt: 100,
      endedAt: 150,
      elapsedMs: 50,
    });
  });

  it("keeps provider hard timeouts stronger than blocked wait metadata", () => {
    const applied = applySubagentWaitOutcome({
      wait: {
        status: "error",
        startedAt: 100,
        endedAt: 150,
        livenessState: "blocked",
        timeoutPhase: "provider",
        providerStarted: true,
        error: "model timed out",
      },
      outcome: undefined,
    });

    expect(applied.outcome).toEqual({
      status: "timeout",
      startedAt: 100,
      endedAt: 150,
      elapsedMs: 50,
    });
  });

  it("keeps explicit cancellation distinct from timeout outcomes", () => {
    const applied = applySubagentWaitOutcome({
      wait: {
        status: "timeout",
        startedAt: 100,
        endedAt: 150,
        stopReason: "rpc",
      },
      outcome: undefined,
    });

    expect(applied.outcome).toEqual({
      status: "error",
      error: "subagent run terminated",
      startedAt: 100,
      endedAt: 150,
      elapsedMs: 50,
    });
  });

  it("treats aborted ok wait snapshots as terminated subagent errors", () => {
    const applied = applySubagentWaitOutcome({
      wait: {
        status: "ok",
        startedAt: 100,
        endedAt: 150,
        stopReason: "aborted",
      },
      outcome: undefined,
    });

    expect(applied.outcome).toEqual({
      status: "error",
      error: "subagent run terminated",
      startedAt: 100,
      endedAt: 150,
      elapsedMs: 50,
    });
  });
});

describe("isSyntheticNoOutputResult", () => {
  it("matches the zero-flush fallback and empty results", () => {
    expect(isSyntheticNoOutputResult("(no output)")).toBe(true);
    expect(isSyntheticNoOutputResult("  (no output)  ")).toBe(true);
    expect(isSyntheticNoOutputResult("")).toBe(true);
    expect(isSyntheticNoOutputResult("   ")).toBe(true);
    expect(isSyntheticNoOutputResult(undefined)).toBe(true);
  });

  it("matches the partial-flush tool-calls placeholder for any count", () => {
    // Drift guard: these literals must stay in sync with
    // selectSubagentOutputText's formatToolCallsWithoutOutput output.
    expect(isSyntheticNoOutputResult("1 tool call(s) made without visible output.")).toBe(true);
    expect(isSyntheticNoOutputResult("37 tool call(s) made without visible output.")).toBe(true);
  });

  it("does not match real child output", () => {
    expect(isSyntheticNoOutputResult("DONE-MARKER-OK")).toBe(false);
    expect(
      isSyntheticNoOutputResult("2 tool call(s) made without visible output. Then I found X."),
    ).toBe(false);
    expect(isSyntheticNoOutputResult("(no output) but here is context")).toBe(false);
  });
});
