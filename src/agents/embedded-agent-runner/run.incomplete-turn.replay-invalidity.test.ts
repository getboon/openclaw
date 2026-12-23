// Coverage for incomplete-turn classification flags, unfinished-steps retry budgets, and replay-invalid/side-effect metadata.
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { RETRY_NUDGE_TEXT } from "../../auto-reply/reply/commands-retry.js";
import type { OpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { makeAttemptResult } from "./run.overflow-compaction.fixture.js";
import {
  createOverflowRunParams,
  loadRunOverflowCompactionHarness,
  mockedBuildEmbeddedRunPayloads,
  mockedClassifyFailoverReason,
  mockedGlobalHookRunner,
  mockedLog,
  mockedRunEmbeddedAttempt,
  resetRunOverflowCompactionHarnessMocks,
  warmRunOverflowCompactionHarness,
} from "./run.overflow-compaction.harness.js";
import {
  buildAttemptReplayMetadata,
  isIncompleteTerminalAssistantTurn,
  resolveIncompleteTurnPayloadText as resolveIncompleteTurnPayloadTextCore,
  resolveReplayInvalidFlag,
  resolveRunLivenessState,
  shouldRetrySilentErrorAssistantTurn,
  shouldRetryUnfinishedSteps,
} from "./run/incomplete-turn.js";
import type { EmbeddedRunAttemptResult } from "./run/types.js";

let runEmbeddedAgent: typeof import("./run.js").runEmbeddedAgent;
// `run.js` is dynamically re-imported after `vi.resetModules()` inside
// `loadRunOverflowCompactionHarness()`, so its transitive `reply-payload.js`
// (and the payload-metadata WeakMap it owns) is a *different module instance*
// than one imported statically at the top of this file. Import it the same
// way, post-reset, or `setReplyPayloadMetadata` here and
// `isReplyPayloadNonTerminalToolErrorWarning` inside `run.ts` read from two
// disjoint WeakMaps.
let setReplyPayloadMetadata: typeof import("../../auto-reply/reply-payload.js").setReplyPayloadMetadata;
let resetSubagentRegistryForTests: typeof import("../subagents/registry/subagent-registry.test-helpers.js").resetSubagentRegistryForTests;

function resolveIncompleteTurnPayloadText(
  params: Omit<Parameters<typeof resolveIncompleteTurnPayloadTextCore>[0], "externalAbort"> & {
    externalAbort?: boolean;
  },
): string | null {
  // Most helper tests exercise internal abort behavior; external aborts opt in
  // explicitly through params.
  return resolveIncompleteTurnPayloadTextCore({ externalAbort: false, ...params });
}

let state: OpenClawTestState;

describe("runEmbeddedAgent incomplete-turn safety", () => {
  beforeAll(async () => {
    ({ runEmbeddedAgent } = await loadRunOverflowCompactionHarness());
    ({ setReplyPayloadMetadata } = await import("../../auto-reply/reply-payload.js"));
    const { withOpenClawTestState } = await import("../../test-utils/openclaw-test-state.js");
    await withOpenClawTestState({ label: "incomplete-turn-warmup" }, async (warmupState) => {
      await warmRunOverflowCompactionHarness(runEmbeddedAgent, warmupState);
    });
    ({ resetSubagentRegistryForTests } =
      await import("../subagents/registry/subagent-registry.test-helpers.js"));
  });

  beforeEach(async () => {
    resetRunOverflowCompactionHarnessMocks();
    mockedGlobalHookRunner.hasHooks.mockImplementation(() => false);
    resetSubagentRegistryForTests({ persist: false });
    const { createOpenClawTestState } = await import("../../test-utils/openclaw-test-state.js");
    state = await createOpenClawTestState({ label: "run.incomplete-turn" });
  });

  afterEach(async () => {
    await state?.cleanup();
  });

  function warnMessages(): string[] {
    return mockedLog.warn.mock.calls.map(([message]) => String(message));
  }

  function expectWarnMessageWith(text: string): void {
    expect(warnMessages().join("\n")).toContain(text);
  }

  function expectNoWarnMessageWith(text: string): void {
    expect(warnMessages().join("\n")).not.toContain(text);
  }

  function runAttemptCall(index: number): {
    prompt?: string;
    disableTools?: boolean;
    clientTools?: unknown[];
    suppressNextUserMessagePersistence?: boolean;
  } {
    // Continuation prompt assertions read the exact prompt passed to the runner
    // attempt rather than derived result metadata.
    const call = mockedRunEmbeddedAttempt.mock.calls[index];
    if (!call) {
      throw new Error(`Expected run embedded attempt call ${index}`);
    }
    return call[0] as {
      prompt?: string;
      disableTools?: boolean;
      clientTools?: unknown[];
      suppressNextUserMessagePersistence?: boolean;
    };
  }

  it("marks incomplete-turn retries as replay-invalid abandoned runs", () => {
    const attempt = makeAttemptResult({
      assistantTexts: [],
      lastAssistant: {
        stopReason: "toolUse",
        provider: "openai",
        model: "gpt-5.4",
        content: [],
      } as unknown as EmbeddedRunAttemptResult["lastAssistant"],
    });
    const incompleteTurnText = "⚠️ Agent couldn't generate a response. Please try again.";

    expect(resolveReplayInvalidFlag({ attempt, incompleteTurnText })).toBe(true);
    expect(
      resolveRunLivenessState({
        payloadCount: 0,
        aborted: false,
        timedOut: false,
        attempt,
        incompleteTurnText,
      }),
    ).toBe("abandoned");
  });

  it("flags tool-use stop reason as incomplete even when pre-tool text exists (#76477)", () => {
    expect(
      isIncompleteTerminalAssistantTurn({
        hasAssistantVisibleText: true,
        lastAssistant: { stopReason: "toolUse" },
      }),
    ).toBe(true);
    expect(
      isIncompleteTerminalAssistantTurn({
        hasAssistantVisibleText: false,
        lastAssistant: { stopReason: "toolUse" },
      }),
    ).toBe(true);
    expect(
      isIncompleteTerminalAssistantTurn({
        hasAssistantVisibleText: true,
        lastAssistant: { stopReason: "end_turn" },
      }),
    ).toBe(false);
    expect(
      isIncompleteTerminalAssistantTurn({
        hasAssistantVisibleText: true,
        lastAssistant: { stopReason: "length" },
      }),
    ).toBe(false);
    expect(
      isIncompleteTerminalAssistantTurn({
        hasAssistantVisibleText: true,
        hasTerminalOutput: true,
        lastAssistant: { stopReason: "length" },
      }),
    ).toBe(false);
    expect(
      isIncompleteTerminalAssistantTurn({
        hasAssistantVisibleText: true,
        hasTerminalOutput: true,
        lastAssistant: { stopReason: "toolUse" },
      }),
    ).toBe(true);
  });

  it("does not flag stale lastAssistant=toolUse when currentAttemptAssistant=stop exists (#80918)", () => {
    const incompleteTurnText = resolveIncompleteTurnPayloadText({
      payloadCount: 1,
      aborted: false,
      timedOut: false,
      attempt: makeAttemptResult({
        assistantTexts: ["Analysis...", "Here is the final answer after update_plan."],
        toolMetas: [{ toolName: "update_plan" }],
        lastAssistant: {
          role: "assistant",
          stopReason: "toolUse",
          provider: "openai",
          model: "gpt-5.5",
          content: [
            { type: "text", text: "Analysis..." },
            { type: "tool_use", id: "tool_1", name: "update_plan", input: {} },
          ],
        } as unknown as EmbeddedRunAttemptResult["lastAssistant"],
        currentAttemptAssistant: {
          role: "assistant",
          stopReason: "stop",
          provider: "openai",
          model: "gpt-5.5",
          content: [{ type: "text", text: "Here is the final answer after update_plan." }],
        } as unknown as EmbeddedRunAttemptResult["currentAttemptAssistant"],
      }),
    });

    expect(incompleteTurnText).toBeNull();
  });

  it("still flags incomplete-turn when currentAttemptAssistant is absent and lastAssistant=toolUse (#76477 regression)", () => {
    const incompleteTurnText = resolveIncompleteTurnPayloadText({
      payloadCount: 1,
      aborted: false,
      timedOut: false,
      attempt: makeAttemptResult({
        assistantTexts: ["Let me update the file..."],
        toolMetas: [{ toolName: "write" }],
        lastAssistant: {
          role: "assistant",
          stopReason: "toolUse",
          provider: "openai",
          model: "gpt-5.4",
          content: [
            { type: "text", text: "Let me update the file..." },
            { type: "tool_use", id: "tool_1", name: "write", input: {} },
          ],
        } as unknown as EmbeddedRunAttemptResult["lastAssistant"],
        currentAttemptAssistant: undefined,
      }),
    });

    expect(incompleteTurnText).toContain("couldn't generate a response");
  });

  it("retries unfinished steps silently up to the bound, then stops", () => {
    const base = {
      aborted: false,
      externalAbort: false,
      timedOut: false,
      hasNonTerminalToolErrorWarning: true,
      hasCommittedMutation: false,
      maxRetryAttempts: 2,
    };
    expect(shouldRetryUnfinishedSteps({ ...base, retryAttempts: 0 })).toBe(true);
    expect(shouldRetryUnfinishedSteps({ ...base, retryAttempts: 1 })).toBe(true);
    // Budget exhausted: fall through to the user-visible note + Retry button.
    expect(shouldRetryUnfinishedSteps({ ...base, retryAttempts: 2 })).toBe(false);
  });

  it("does not retry unfinished steps when there is nothing non-terminal to recover", () => {
    expect(
      shouldRetryUnfinishedSteps({
        aborted: false,
        externalAbort: false,
        timedOut: false,
        hasNonTerminalToolErrorWarning: false,
        hasCommittedMutation: false,
        retryAttempts: 0,
        maxRetryAttempts: 2,
      }),
    ).toBe(false);
  });

  it("never retries unfinished steps for an aborted, externally aborted, or timed-out attempt", () => {
    const withWarning = {
      hasNonTerminalToolErrorWarning: true,
      hasCommittedMutation: false,
      retryAttempts: 0,
      maxRetryAttempts: 2,
    };
    expect(
      shouldRetryUnfinishedSteps({
        ...withWarning,
        aborted: true,
        externalAbort: false,
        timedOut: false,
      }),
    ).toBe(false);
    expect(
      shouldRetryUnfinishedSteps({
        ...withWarning,
        aborted: false,
        externalAbort: true,
        timedOut: false,
      }),
    ).toBe(false);
    expect(
      shouldRetryUnfinishedSteps({
        ...withWarning,
        aborted: false,
        externalAbort: false,
        timedOut: true,
      }),
    ).toBe(false);
  });

  it("never retries unfinished steps once the attempt had potential side effects (messaging/cron/session_spawn)", () => {
    // Re-prompting "redo it" after a mutation already landed risks the model
    // replaying that mutation with no human in the loop to catch a duplicate.
    expect(
      shouldRetryUnfinishedSteps({
        aborted: false,
        externalAbort: false,
        timedOut: false,
        hasNonTerminalToolErrorWarning: true,
        hasCommittedMutation: true,
        retryAttempts: 0,
        maxRetryAttempts: 2,
      }),
    ).toBe(false);
  });

  it("silently retries a full turn when payloads carry a non-terminal tool-error warning", async () => {
    // toolMetas includes a real `exec` call on purpose: exec is never in
    // UNCONDITIONALLY_REPLAY_SAFE_TOOL_NAMES (tool-replay-safety.ts), so
    // omitting it here would hide a regression where the retry gate
    // accidentally keys off the broad `hadPotentialSideEffects`/`replaySafe`
    // signal instead of the narrower committed-mutation one — that broad
    // signal is unconditionally true whenever `exec` was called at all,
    // which is every single case this retry exists to handle.
    mockedClassifyFailoverReason.mockReturnValue(null);
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(
      makeAttemptResult({ toolMetas: [{ toolName: "exec" }] }),
    );
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(makeAttemptResult({}));
    mockedBuildEmbeddedRunPayloads.mockReturnValueOnce([
      setReplyPayloadMetadata(
        { text: "2 steps didn't finish (6 of 8 steps completed): exec — not found." },
        { nonTerminalToolErrorWarning: true },
      ),
    ]);
    mockedBuildEmbeddedRunPayloads.mockReturnValueOnce([{ text: "All done." }]);

    const result = await runEmbeddedAgent({
      ...createOverflowRunParams(state),
      runId: "run-unfinished-steps-auto-retry",
    });

    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(2);
    expect(runAttemptCall(1).prompt).toContain(RETRY_NUDGE_TEXT);
    expectWarnMessageWith("unfinished steps detected");
    expect(result.payloads).toEqual([{ text: "All done." }]);
  });

  it("falls through to the user-visible note once the unfinished-steps retry budget is exhausted", async () => {
    mockedClassifyFailoverReason.mockReturnValue(null);
    mockedRunEmbeddedAttempt.mockResolvedValue(
      makeAttemptResult({ toolMetas: [{ toolName: "exec" }] }),
    );
    mockedBuildEmbeddedRunPayloads.mockReturnValue([
      setReplyPayloadMetadata(
        { text: "2 steps didn't finish (6 of 8 steps completed): exec — not found." },
        { nonTerminalToolErrorWarning: true },
      ),
    ]);

    await runEmbeddedAgent({
      ...createOverflowRunParams(state),
      runId: "run-unfinished-steps-budget-exhausted",
    });

    // 1 initial attempt + 2 silent retries (the bound) = 3 total, then it stops
    // retrying and lets the note through unchanged.
    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(3);
    expect(runAttemptCall(1).prompt).toContain(RETRY_NUDGE_TEXT);
    expect(runAttemptCall(2).prompt).toContain(RETRY_NUDGE_TEXT);
  });

  it("never auto-retries unfinished steps after a messaging-tool send already landed", async () => {
    // Re-prompting "redo it" after a real send already happened risks the
    // model replaying that send — no human is in the loop to catch the
    // duplicate the way a manual Retry click would.
    mockedClassifyFailoverReason.mockReturnValue(null);
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(
      makeAttemptResult({ didSendViaMessagingTool: true }),
    );
    mockedBuildEmbeddedRunPayloads.mockReturnValueOnce([
      setReplyPayloadMetadata(
        { text: "2 steps didn't finish (6 of 8 steps completed): exec — not found." },
        { nonTerminalToolErrorWarning: true },
      ),
    ]);

    await runEmbeddedAgent({
      ...createOverflowRunParams(state),
      runId: "run-unfinished-steps-side-effects-no-retry",
    });

    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(1);
    expectNoWarnMessageWith("unfinished steps detected");
  });

  it("never auto-retries unfinished steps after a session spawn was accepted", async () => {
    // Same duplication risk as a messaging-tool send: re-prompting "redo it"
    // could make the model spawn a second child session for the same request.
    mockedClassifyFailoverReason.mockReturnValue(null);
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(
      makeAttemptResult({
        acceptedSessionSpawns: [
          { runId: "run-child", childSessionKey: "agent:claude:subagent:child" },
        ],
      }),
    );
    mockedBuildEmbeddedRunPayloads.mockReturnValueOnce([
      setReplyPayloadMetadata(
        { text: "2 steps didn't finish (6 of 8 steps completed): exec — not found." },
        { nonTerminalToolErrorWarning: true },
      ),
    ]);

    await runEmbeddedAgent({
      ...createOverflowRunParams(state),
      runId: "run-unfinished-steps-session-spawn-no-retry",
    });

    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(1);
    expectNoWarnMessageWith("unfinished steps detected");
  });

  it("never auto-retries unfinished steps after a cron job was added", async () => {
    // Same duplication risk: re-prompting "redo it" could make the model add
    // a second cron job for the same request.
    mockedClassifyFailoverReason.mockReturnValue(null);
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(makeAttemptResult({ successfulCronAdds: 1 }));
    mockedBuildEmbeddedRunPayloads.mockReturnValueOnce([
      setReplyPayloadMetadata(
        { text: "2 steps didn't finish (6 of 8 steps completed): exec — not found." },
        { nonTerminalToolErrorWarning: true },
      ),
    ]);

    await runEmbeddedAgent({
      ...createOverflowRunParams(state),
      runId: "run-unfinished-steps-cron-add-no-retry",
    });

    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(1);
    expectNoWarnMessageWith("unfinished steps detected");
  });

  it("surfaces an error for tool-use terminal turn with pre-tool text via runEmbeddedAgent (#76477)", async () => {
    mockedClassifyFailoverReason.mockReturnValue(null);
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(
      makeAttemptResult({
        assistantTexts: ["Initial analysis of the issue..."],
        toolMetas: [{ toolName: "read", meta: "path=src/index.ts" }],
        lastAssistant: {
          stopReason: "toolUse",
          provider: "anthropic",
          model: "sonnet-4.6",
          content: [
            { type: "text", text: "Initial analysis of the issue..." },
            { type: "tool_use", id: "tool_1", name: "read", input: { path: "src/index.ts" } },
          ],
        } as unknown as EmbeddedRunAttemptResult["lastAssistant"],
      }),
    );

    const result = await runEmbeddedAgent({
      ...createOverflowRunParams(state),
      provider: "anthropic",
      model: "sonnet-4.6",
      runId: "run-tool-use-dropped-final-text",
    });

    expect(mockedRunEmbeddedAttempt).toHaveBeenCalledTimes(1);
    expect(result.payloads?.[0]?.isError).toBe(true);
    expect(result.payloads?.[0]?.text).toContain("couldn't generate a response");
    expectWarnMessageWith("incomplete turn detected");
  });

  it("delivers the current final answer when the session assistant is stale (#80918)", async () => {
    mockedClassifyFailoverReason.mockReturnValue(null);
    const finalText = "The requested update is complete.";
    mockedBuildEmbeddedRunPayloads.mockReturnValueOnce([{ text: finalText }]);
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(
      makeAttemptResult({
        assistantTexts: [finalText],
        toolMetas: [{ toolName: "update_plan", replaySafe: true }],
        lastAssistant: {
          role: "assistant",
          stopReason: "toolUse",
          provider: "openai",
          model: "gpt-5.5",
          content: [{ type: "tool_use", id: "tool_1", name: "update_plan", input: {} }],
          usage: { input: 100, output: 5, total: 105 },
        } as unknown as EmbeddedRunAttemptResult["lastAssistant"],
        currentAttemptAssistant: {
          role: "assistant",
          stopReason: "stop",
          provider: "openai",
          model: "gpt-5.5",
          content: [{ type: "text", text: finalText }],
          usage: { input: 200, output: 20, total: 220 },
        } as unknown as EmbeddedRunAttemptResult["currentAttemptAssistant"],
      }),
    );

    const result = await runEmbeddedAgent({
      ...createOverflowRunParams(state),
      provider: "openai",
      model: "gpt-5.5",
      runId: "run-current-assistant-after-tool-use",
    });

    expect(result.payloads).toEqual([{ text: finalText }]);
    expect(mockedBuildEmbeddedRunPayloads).toHaveBeenCalledWith(
      expect.objectContaining({
        currentAssistant: expect.objectContaining({
          stopReason: "stop",
          content: [{ type: "text", text: finalText }],
        }),
        lastAssistant: expect.objectContaining({ stopReason: "toolUse" }),
      }),
    );
    expect(result.meta.finalAssistantVisibleText).toBe(finalText);
    expect(result.meta.stopReason).toBe("stop");
    expect(result.meta.agentMeta?.lastCallUsage).toMatchObject({
      input: 200,
      output: 20,
      total: 220,
    });
    expectNoWarnMessageWith("incomplete turn detected");
  });

  it("treats missing replay metadata as replay-invalid", () => {
    const attempt = makeAttemptResult();
    delete (attempt as Partial<EmbeddedRunAttemptResult>).replayMetadata;

    expect(resolveReplayInvalidFlag({ attempt })).toBe(true);
  });

  it("still returns a timeout payload when the parent prompt times out after an accepted sessions_spawn", async () => {
    const acceptedSessionSpawns = [
      {
        runId: "run-child",
        childSessionKey: "agent:claude:subagent:child",
      },
    ];
    mockedClassifyFailoverReason.mockReturnValue(null);
    mockedRunEmbeddedAttempt.mockResolvedValueOnce(
      makeAttemptResult({
        assistantTexts: [],
        acceptedSessionSpawns,
        timedOut: true,
        lastAssistant: {
          role: "assistant",
          stopReason: "toolUse",
          provider: "openai",
          model: "gpt-5.4",
          content: [],
        } as unknown as EmbeddedRunAttemptResult["lastAssistant"],
      }),
    );

    const result = await runEmbeddedAgent({
      ...createOverflowRunParams(state),
      provider: "openai",
      model: "gpt-5.4",
      runId: "run-timeout-after-accepted-spawn",
    });

    expect(result.payloads).toEqual([
      {
        text: "Request timed out before a response was generated. Please try again, or increase `agents.defaults.timeoutSeconds` in your config.",
        isError: true,
      },
    ]);
    expect(result.acceptedSessionSpawns).toEqual(acceptedSessionSpawns);
  });

  it("treats committed messaging text as replay-invalid side effect metadata", () => {
    expect(
      buildAttemptReplayMetadata({
        toolMetas: [],
        didSendViaMessagingTool: false,
        messagingToolSentTexts: ["Delivered through the message tool."],
        messagingToolSentMediaUrls: [],
      }),
    ).toEqual({ hadPotentialSideEffects: true, replaySafe: false });
  });

  it("treats async-started background tools as replay-invalid side effects", () => {
    expect(
      buildAttemptReplayMetadata({
        toolMetas: [{ toolName: "image_generate", asyncStarted: true }],
        didSendViaMessagingTool: false,
        messagingToolSentTexts: [],
        messagingToolSentMediaUrls: [],
      }),
    ).toEqual({ hadPotentialSideEffects: true, replaySafe: false });
  });

  it("treats committed messaging media as replay-invalid side effect metadata", () => {
    expect(
      buildAttemptReplayMetadata({
        toolMetas: [],
        didSendViaMessagingTool: false,
        messagingToolSentTexts: [],
        messagingToolSentMediaUrls: ["file:///tmp/render.png"],
      }),
    ).toEqual({ hadPotentialSideEffects: true, replaySafe: false });
  });

  it("treats committed messaging targets as replay-invalid side effect metadata", () => {
    expect(
      buildAttemptReplayMetadata({
        toolMetas: [],
        didSendViaMessagingTool: false,
        messagingToolSentTexts: [],
        messagingToolSentMediaUrls: [],
        messagingToolSentTargets: [{ tool: "message", provider: "slack", to: "channel-1" }],
      }),
    ).toEqual({ hadPotentialSideEffects: true, replaySafe: false });
  });

  it("keeps token-limited partial answers with visible text complete, not incomplete (#76477)", () => {
    // A length stop that did produce visible text is a partial answer, not an
    // incomplete turn (run/incomplete-turn.ts:251-253) — unlike a tool-use stop,
    // which always expects a post-tool continuation regardless of visible text.
    const incompleteTurnText = resolveIncompleteTurnPayloadText({
      payloadCount: 1,
      aborted: false,
      timedOut: false,
      attempt: makeAttemptResult({
        assistantTexts: ["Partial answer"],
        lastAssistant: {
          role: "assistant",
          stopReason: "length",
          provider: "ollama",
          model: "qwen3.5",
          content: [{ type: "text", text: "Partial answer" }],
        } as unknown as EmbeddedRunAttemptResult["lastAssistant"],
      }),
    });

    expect(incompleteTurnText).toBeNull();
  });

  it.each([
    {
      name: "visible text",
      content: [
        { type: "thinking", thinking: "internal", thinkingSignature: "sig" },
        { type: "text", text: "partial answer" },
      ],
    },
    {
      name: "tool call",
      content: [
        { type: "thinking", thinking: "internal", thinkingSignature: "sig" },
        { type: "toolCall", id: "call_1", name: "read", arguments: { path: "README.md" } },
      ],
    },
    {
      name: "unknown block",
      content: [{ type: "provider_metadata", value: "opaque" }],
    },
  ])("does not retry errored turns containing $name", ({ content }) => {
    const assistant = {
      role: "assistant",
      stopReason: "error",
      provider: "anthropic",
      model: "claude-opus-4-8",
      content,
      usage: { input: 100, output: 1120, totalTokens: 1220 },
    } as unknown as EmbeddedRunAttemptResult["lastAssistant"];
    expect(
      shouldRetrySilentErrorAssistantTurn({
        attempt: makeAttemptResult({ assistantTexts: [], lastAssistant: assistant }),
        assistant,
      }),
    ).toBe(false);
  });
});
