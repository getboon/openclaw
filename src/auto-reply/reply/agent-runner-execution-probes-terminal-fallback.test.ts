import { describe, expect, it, vi } from "vitest";
import { FailoverError } from "../../agents/failover-error.js";
import { LiveSessionModelSwitchError } from "../../agents/live-model-switch-error.js";
import type { SessionEntry } from "../../config/sessions.js";
import {
  DEFAULT_MODEL_ROUTING_OPTIONS,
  getRunAgentTurnWithFallback,
  createFallbackTurnFollowupRun,
  createMinimalFallbackTurnParams,
} from "./agent-runner-execution.test-support.fallback.js";
import type {
  FallbackTurnRunnerParams,
  FallbackTurnEmbeddedAgentParams,
} from "./agent-runner-execution.test-support.fallback.js";
import {
  setupAgentRunnerExecutionTestState,
  createMockReplyOperation,
  expectRecordFields,
  expectMockCallArgFields,
} from "./agent-runner-execution.test-support.js";

const state = setupAgentRunnerExecutionTestState();

describe("runAgentTurnWithFallback: primary probe terminal classification and auth persistence", () => {
  it("reports a completed non-fallbackable error result as a failure terminal", async () => {
    const terminalErrorResult = {
      payloads: [{ text: "Command may have changed state", isError: true }],
      meta: {
        replayInvalid: true,
        error: {
          kind: "incomplete_turn",
          message: "raw provider detail should stay private",
          fallbackSafe: false,
        },
      },
    };
    state.runEmbeddedAgentMock.mockImplementationOnce(
      async (params: FallbackTurnEmbeddedAgentParams) => {
        await params.onAgentEvent?.({
          stream: "lifecycle",
          data: {
            phase: "finishing",
            error: "Command may have changed state",
            replayInvalid: true,
          },
        });
        return terminalErrorResult;
      },
    );
    state.runWithModelFallbackMock.mockImplementationOnce(
      async (params: FallbackTurnRunnerParams) => ({
        outcome: "completed",
        result: await params.run("anthropic", "claude", DEFAULT_MODEL_ROUTING_OPTIONS),
        provider: "anthropic",
        model: "claude",
        attempts: [],
      }),
    );
    const { replyOperation, failMock, retainFailureUntilCompleteMock } = createMockReplyOperation();
    const emitAgentEvent = vi.mocked((await import("../../infra/agent-events.js")).emitAgentEvent);

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    const result = await runAgentTurnWithFallback(
      createMinimalFallbackTurnParams({
        replyOperation,
        opts: { runId: "run-non-fallbackable-error" },
      }),
    );

    expect(result.outcome).toMatchObject({ kind: "settled", result: terminalErrorResult });
    expect(retainFailureUntilCompleteMock).toHaveBeenCalledTimes(1);
    expect(failMock).toHaveBeenCalledWith("run_failed", expect.any(Error));
    const lifecycleEvents = emitAgentEvent.mock.calls
      .map((call) => call[0])
      .filter(
        (event) => event.runId === "run-non-fallbackable-error" && event.stream === "lifecycle",
      );
    expect(lifecycleEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          data: expect.objectContaining({
            phase: "error",
            error: "Command may have changed state",
            replayInvalid: true,
          }),
        }),
      ]),
    );
    expect(
      lifecycleEvents.some(
        (event) => event.data.phase === "end" || event.data.fallbackExhaustedFailure === true,
      ),
    ).toBe(false);
    expect(JSON.stringify(lifecycleEvents)).not.toContain("raw provider detail");
  });

  it("ends a run whose last finishing event recovered from an earlier precheck error", async () => {
    state.runEmbeddedAgentMock.mockImplementationOnce(
      async (params: FallbackTurnEmbeddedAgentParams) => {
        await params.onAgentEvent?.({
          stream: "lifecycle",
          data: {
            phase: "finishing",
            error: "Context overflow: prompt too large for the model (precheck).",
          },
        });
        await params.onAgentEvent?.({
          stream: "lifecycle",
          data: { phase: "finishing" },
        });
        return { payloads: [{ text: "Recovered reply" }], meta: {} };
      },
    );
    state.runWithModelFallbackMock.mockImplementationOnce(
      async (params: FallbackTurnRunnerParams) => ({
        outcome: "completed",
        result: await params.run("anthropic", "claude", DEFAULT_MODEL_ROUTING_OPTIONS),
        provider: "anthropic",
        model: "claude",
        attempts: [],
      }),
    );
    const { replyOperation, failMock } = createMockReplyOperation();
    const emitAgentEvent = vi.mocked((await import("../../infra/agent-events.js")).emitAgentEvent);

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    const result = await runAgentTurnWithFallback(
      createMinimalFallbackTurnParams({
        replyOperation,
        opts: { runId: "run-recovered-precheck" },
      }),
    );

    expect(result.outcome.kind).toBe("settled");
    expect(failMock).not.toHaveBeenCalled();
    const lifecyclePhases = emitAgentEvent.mock.calls
      .map((call) => call[0])
      .filter((event) => event.runId === "run-recovered-precheck" && event.stream === "lifecycle")
      .map((event) => event.data.phase);
    expect(lifecyclePhases).toContain("end");
    expect(lifecyclePhases).not.toContain("error");
  });

  it("ends a yielded run that recovered from a mid-turn precheck", async () => {
    state.runEmbeddedAgentMock.mockImplementationOnce(
      async (params: FallbackTurnEmbeddedAgentParams) => {
        await params.onAgentEvent?.({
          stream: "lifecycle",
          data: {
            phase: "finishing",
            error: "Context overflow: prompt too large for the model (precheck).",
          },
        });
        await params.onAgentEvent?.({
          stream: "lifecycle",
          data: {
            phase: "finishing",
            yielded: true,
            stopReason: "end_turn",
            livenessState: "paused",
          },
        });
        return {
          payloads: undefined,
          meta: { yielded: true, stopReason: "end_turn", livenessState: "paused" },
          didSendViaMessagingTool: true,
          messagingToolSentTexts: ["Kicked off the leveling pass; results follow shortly."],
        };
      },
    );
    state.runWithModelFallbackMock.mockImplementationOnce(
      async (params: FallbackTurnRunnerParams) => ({
        outcome: "completed",
        result: await params.run("anthropic", "claude", DEFAULT_MODEL_ROUTING_OPTIONS),
        provider: "anthropic",
        model: "claude",
        attempts: [],
      }),
    );
    const { replyOperation, failMock } = createMockReplyOperation();
    const emitAgentEvent = vi.mocked((await import("../../infra/agent-events.js")).emitAgentEvent);

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    const result = await runAgentTurnWithFallback(
      createMinimalFallbackTurnParams({
        replyOperation,
        opts: { runId: "run-yielded-recovered-precheck" },
      }),
    );

    expect(result.outcome.kind).toBe("settled");
    expect(failMock).not.toHaveBeenCalled();
    const lifecycleEvents = emitAgentEvent.mock.calls
      .map((call) => call[0])
      .filter(
        (event) => event.runId === "run-yielded-recovered-precheck" && event.stream === "lifecycle",
      );
    const lifecyclePhases = lifecycleEvents.map((event) => event.data.phase);
    expect(lifecyclePhases).toContain("end");
    expect(lifecyclePhases).not.toContain("error");
    expect(lifecycleEvents.find((event) => event.data.phase === "end")?.data).toMatchObject({
      yielded: true,
    });
  });

  it("fails a run whose last finishing event still carries an error", async () => {
    const precheckError = "Context overflow: prompt too large for the model (precheck).";
    state.runEmbeddedAgentMock.mockImplementationOnce(
      async (params: FallbackTurnEmbeddedAgentParams) => {
        await params.onAgentEvent?.({
          stream: "lifecycle",
          data: { phase: "finishing", error: precheckError },
        });
        await params.onAgentEvent?.({
          stream: "lifecycle",
          data: { phase: "finishing", error: precheckError },
        });
        return {
          payloads: [{ text: "Context overflow", isError: true }],
          meta: { error: { kind: "context_overflow", message: precheckError } },
        };
      },
    );
    state.runWithModelFallbackMock.mockImplementationOnce(
      async (params: FallbackTurnRunnerParams) => ({
        outcome: "completed",
        result: await params.run("anthropic", "claude", DEFAULT_MODEL_ROUTING_OPTIONS),
        provider: "anthropic",
        model: "claude",
        attempts: [],
      }),
    );
    const { replyOperation, failMock } = createMockReplyOperation();

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    await runAgentTurnWithFallback(
      createMinimalFallbackTurnParams({
        replyOperation,
        opts: { runId: "run-unrecovered-precheck" },
      }),
    );

    expect(failMock).toHaveBeenCalledWith("run_failed", expect.anything());
  });

  it("fails a run whose last finishing event carries an error without an embedded error", async () => {
    state.runEmbeddedAgentMock.mockImplementationOnce(
      async (params: FallbackTurnEmbeddedAgentParams) => {
        await params.onAgentEvent?.({
          stream: "lifecycle",
          data: { phase: "finishing" },
        });
        await params.onAgentEvent?.({
          stream: "lifecycle",
          data: { phase: "finishing", error: "provider failed" },
        });
        return { payloads: [{ text: "Partial reply" }], meta: {} };
      },
    );
    state.runWithModelFallbackMock.mockImplementationOnce(
      async (params: FallbackTurnRunnerParams) => ({
        outcome: "completed",
        result: await params.run("anthropic", "claude", DEFAULT_MODEL_ROUTING_OPTIONS),
        provider: "anthropic",
        model: "claude",
        attempts: [],
      }),
    );
    const { replyOperation, failMock } = createMockReplyOperation();

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    await runAgentTurnWithFallback(
      createMinimalFallbackTurnParams({
        replyOperation,
        opts: { runId: "run-deferred-error-only" },
      }),
    );

    expect(failMock).toHaveBeenCalledWith("run_failed", expect.anything());
  });

  it("reports exhausted CLI results without a success lifecycle terminal", async () => {
    state.isCliProviderMock.mockReturnValue(true);
    state.runWithModelFallbackMock.mockImplementationOnce(
      async (params: FallbackTurnRunnerParams) => ({
        outcome: "exhausted",
        result: await params.run("codex-cli", "gpt-5.4", DEFAULT_MODEL_ROUTING_OPTIONS),
        provider: "codex-cli",
        model: "gpt-5.4",
        attempts: [{ provider: "codex-cli", model: "gpt-5.4", error: "incomplete" }],
      }),
    );
    state.runCliAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "Terminal tool summary", isError: true }],
      meta: {
        error: {
          kind: "incomplete_turn",
          message: "CLI turn ended incomplete",
        },
      },
    });
    const followupRun = createFallbackTurnFollowupRun();
    followupRun.run.provider = "codex-cli";
    followupRun.run.model = "gpt-5.4";
    const { replyOperation, failMock, retainFailureUntilCompleteMock } = createMockReplyOperation();
    const emitAgentEvent = vi.mocked((await import("../../infra/agent-events.js")).emitAgentEvent);

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    const result = await runAgentTurnWithFallback(
      createMinimalFallbackTurnParams({
        followupRun,
        replyOperation,
        opts: { runId: "run-cli-exhausted" },
      }),
    );

    expect(result.outcome).toMatchObject({
      kind: "settled",
      fallback: { exhausted: true },
      resolved: { provider: "codex-cli", model: "gpt-5.4" },
    });
    expect(retainFailureUntilCompleteMock).toHaveBeenCalledTimes(1);
    expect(failMock).toHaveBeenCalledWith("run_failed", expect.any(Error));
    const lifecycleEvents = emitAgentEvent.mock.calls
      .map((call) => call[0])
      .filter((event) => event.runId === "run-cli-exhausted" && event.stream === "lifecycle");
    expect(lifecycleEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          data: expect.objectContaining({
            phase: "error",
            fallbackExhaustedFailure: true,
          }),
        }),
      ]),
    );
    expect(lifecycleEvents.some((event) => event.data.phase === "end")).toBe(false);
  });

  it("preserves a CLI watchdog timeout through the lifecycle backstop", async () => {
    state.isCliProviderMock.mockReturnValue(true);
    state.runWithModelFallbackMock.mockImplementationOnce(
      async (params: FallbackTurnRunnerParams) => {
        try {
          return await params.run("codex-cli", "gpt-5.4", DEFAULT_MODEL_ROUTING_OPTIONS);
        } catch (cause) {
          throw new Error("All model fallback candidates failed", { cause });
        }
      },
    );
    state.runCliAgentMock.mockRejectedValueOnce(
      new FailoverError("CLI produced no output", { reason: "timeout" }),
    );
    const followupRun = createFallbackTurnFollowupRun();
    followupRun.run.provider = "codex-cli";
    followupRun.run.model = "gpt-5.4";
    const emitAgentEvent = vi.mocked((await import("../../infra/agent-events.js")).emitAgentEvent);

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    await runAgentTurnWithFallback(
      createMinimalFallbackTurnParams({
        followupRun,
        opts: { runId: "run-cli-timeout" },
      }),
    );

    expect(
      emitAgentEvent.mock.calls
        .map((call) => call[0])
        .find(
          (event) =>
            event.runId === "run-cli-timeout" &&
            event.stream === "lifecycle" &&
            event.data.phase === "error",
        )?.data,
    ).toMatchObject({
      stopReason: "timeout",
      timeoutPhase: "provider",
      fallbackExhaustedFailure: true,
    });
  });

  it("keeps fallback auth available for later same-provider fallback models", async () => {
    const probe = {
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      fallbackProvider: "openai",
      fallbackModel: "gpt-5.4",
      fallbackAuthProfileId: "openai:fallback",
      fallbackAuthProfileIdSource: "auto" as const,
    };
    const followupRun = createFallbackTurnFollowupRun();
    followupRun.run.provider = "anthropic";
    followupRun.run.model = "claude-sonnet-4-6";
    followupRun.run.authProfileId = "anthropic:primary";
    followupRun.run.authProfileIdSource = "auto";
    followupRun.run.autoFallbackPrimaryProbe = probe;
    const sessionKey = "same-provider-fallback-auth";
    const sessionEntry: SessionEntry = {
      sessionId: "session",
      updatedAt: 1,
      providerOverride: "openai",
      modelOverride: "gpt-5.4",
      modelOverrideSource: "auto",
      modelOverrideFallbackOriginProvider: "anthropic",
      modelOverrideFallbackOriginModel: "claude-sonnet-4-6",
      authProfileOverride: "openai:fallback",
      authProfileOverrideSource: "auto",
    };
    const activeSessionStore = { [sessionKey]: sessionEntry };
    state.runWithModelFallbackMock.mockImplementationOnce(
      async (params: FallbackTurnRunnerParams) => ({
        result: await params.run("openai", "gpt-5.5", DEFAULT_MODEL_ROUTING_OPTIONS),
        provider: "openai",
        model: "gpt-5.5",
        attempts: [
          { provider: "anthropic", model: "claude-sonnet-4-6", error: "rate limit" },
          { provider: "openai", model: "gpt-5.4", error: "rate limit" },
        ],
      }),
    );
    state.runEmbeddedAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "fallback" }],
      meta: {},
    });

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    await runAgentTurnWithFallback({
      ...createMinimalFallbackTurnParams({ followupRun }),
      sessionKey,
      activeSessionStore,
      getActiveSessionEntry: () => activeSessionStore[sessionKey],
    });

    expectMockCallArgFields(state.runEmbeddedAgentMock, 0, "embedded run", {
      provider: "openai",
      model: "gpt-5.5",
      authProfileId: "openai:fallback",
      authProfileIdSource: "auto",
    });
    expectRecordFields(sessionEntry as unknown as Record<string, unknown>, {
      providerOverride: "openai",
      modelOverride: "gpt-5.5",
      modelOverrideSource: "auto",
      modelOverrideFallbackOriginProvider: "anthropic",
      modelOverrideFallbackOriginModel: "claude-sonnet-4-6",
      authProfileOverride: "openai:fallback",
      authProfileOverrideSource: "auto",
    });
  });

  it("keeps the primary origin when an auto pin is cleared before fallback persists", async () => {
    const probe = {
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      fallbackProvider: "openai",
      fallbackModel: "gpt-5.4",
      fallbackAuthProfileId: "openai:fallback",
      fallbackAuthProfileIdSource: "auto" as const,
    };
    const followupRun = createFallbackTurnFollowupRun();
    followupRun.run.provider = "anthropic";
    followupRun.run.model = "claude-sonnet-4-6";
    followupRun.run.autoFallbackPrimaryProbe = probe;
    const sessionKey = "cleared-before-fallback-persists";
    const sessionEntry: SessionEntry = {
      sessionId: "session",
      updatedAt: 1,
      providerOverride: "openai",
      modelOverride: "gpt-5.4",
      modelOverrideSource: "auto",
      modelOverrideFallbackOriginProvider: "anthropic",
      modelOverrideFallbackOriginModel: "claude-sonnet-4-6",
      authProfileOverride: "openai:fallback",
      authProfileOverrideSource: "auto",
    };
    const activeSessionStore: Record<string, SessionEntry> = { [sessionKey]: sessionEntry };
    state.runWithModelFallbackMock.mockImplementationOnce(
      async (params: FallbackTurnRunnerParams) => {
        activeSessionStore[sessionKey] = {
          sessionId: "session",
          updatedAt: 2,
        };
        return {
          result: await params.run("openai", "gpt-5.5", DEFAULT_MODEL_ROUTING_OPTIONS),
          provider: "openai",
          model: "gpt-5.5",
          attempts: [{ provider: "anthropic", model: "claude-sonnet-4-6", error: "rate limit" }],
        };
      },
    );
    state.runEmbeddedAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "fallback" }],
      meta: {},
    });

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    await runAgentTurnWithFallback({
      ...createMinimalFallbackTurnParams({ followupRun }),
      sessionKey,
      activeSessionStore,
      getActiveSessionEntry: () => activeSessionStore[sessionKey],
    });

    expectRecordFields(activeSessionStore[sessionKey] as unknown as Record<string, unknown>, {
      providerOverride: "openai",
      modelOverride: "gpt-5.5",
      modelOverrideSource: "auto",
      modelOverrideFallbackOriginProvider: "anthropic",
      modelOverrideFallbackOriginModel: "claude-sonnet-4-6",
      authProfileOverride: "openai:fallback",
      authProfileOverrideSource: "auto",
    });
  });

  it("re-persists cross-provider same-model fallback pins after an in-flight clear", async () => {
    const probe = {
      provider: "openai",
      model: "gpt-5.5",
      fallbackProvider: "azure",
      fallbackModel: "gpt-5.5",
      fallbackAuthProfileId: "azure:fallback",
      fallbackAuthProfileIdSource: "auto" as const,
    };
    const followupRun = createFallbackTurnFollowupRun();
    followupRun.run.provider = "openai";
    followupRun.run.model = "gpt-5.5";
    followupRun.run.autoFallbackPrimaryProbe = probe;
    const sessionKey = "cleared-cross-provider-same-model";
    const sessionEntry: SessionEntry = {
      sessionId: "session",
      updatedAt: 1,
      providerOverride: "azure",
      modelOverride: "gpt-5.5",
      modelOverrideSource: "auto",
      modelOverrideFallbackOriginProvider: "openai",
      modelOverrideFallbackOriginModel: "gpt-5.5",
      authProfileOverride: "azure:fallback",
      authProfileOverrideSource: "auto",
    };
    const activeSessionStore: Record<string, SessionEntry> = { [sessionKey]: sessionEntry };
    state.runWithModelFallbackMock.mockImplementationOnce(
      async (params: FallbackTurnRunnerParams) => {
        activeSessionStore[sessionKey] = {
          sessionId: "session",
          updatedAt: 2,
        };
        return {
          result: await params.run("azure", "gpt-5.5", DEFAULT_MODEL_ROUTING_OPTIONS),
          provider: "azure",
          model: "gpt-5.5",
          attempts: [{ provider: "openai", model: "gpt-5.5", error: "rate limit" }],
        };
      },
    );
    state.runEmbeddedAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "fallback" }],
      meta: {},
    });

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    await runAgentTurnWithFallback({
      ...createMinimalFallbackTurnParams({ followupRun }),
      sessionKey,
      activeSessionStore,
      getActiveSessionEntry: () => activeSessionStore[sessionKey],
    });

    expectRecordFields(activeSessionStore[sessionKey] as unknown as Record<string, unknown>, {
      providerOverride: "azure",
      modelOverride: "gpt-5.5",
      modelOverrideSource: "auto",
      modelOverrideFallbackOriginProvider: "openai",
      modelOverrideFallbackOriginModel: "gpt-5.5",
      authProfileOverride: "azure:fallback",
      authProfileOverrideSource: "auto",
    });
  });

  it("keeps primary auth on same-provider primary probes", async () => {
    const probe = {
      provider: "openai",
      model: "gpt-5.5",
      fallbackProvider: "openai",
      fallbackModel: "gpt-5.4",
      fallbackAuthProfileId: "openai:fallback",
      fallbackAuthProfileIdSource: "auto" as const,
    };
    const followupRun = createFallbackTurnFollowupRun();
    followupRun.run.provider = "openai";
    followupRun.run.model = "gpt-5.5";
    followupRun.run.authProfileId = "openai:primary";
    followupRun.run.authProfileIdSource = "auto";
    followupRun.run.autoFallbackPrimaryProbe = probe;
    state.runWithModelFallbackMock.mockImplementationOnce(
      async (params: FallbackTurnRunnerParams) => {
        await params.run("openai", "gpt-5.5", DEFAULT_MODEL_ROUTING_OPTIONS);
        return {
          result: await params.run("openai", "gpt-5.4", DEFAULT_MODEL_ROUTING_OPTIONS),
          provider: "openai",
          model: "gpt-5.4",
          attempts: [{ provider: "openai", model: "gpt-5.5", error: "rate limit" }],
        };
      },
    );
    state.runEmbeddedAgentMock
      .mockResolvedValueOnce({ payloads: [], meta: {} })
      .mockResolvedValueOnce({ payloads: [{ text: "fallback" }], meta: {} });

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    await runAgentTurnWithFallback(createMinimalFallbackTurnParams({ followupRun }));

    expectMockCallArgFields(state.runEmbeddedAgentMock, 0, "primary run", {
      provider: "openai",
      model: "gpt-5.5",
      authProfileId: "openai:primary",
      authProfileIdSource: "auto",
    });
    expectMockCallArgFields(state.runEmbeddedAgentMock, 1, "fallback run", {
      provider: "openai",
      model: "gpt-5.4",
      authProfileId: "openai:fallback",
      authProfileIdSource: "auto",
    });
  });

  it("does not clear a concurrent user selection after primary probe success", async () => {
    const probe = {
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      fallbackProvider: "google",
      fallbackModel: "gemini-3-pro",
    };
    const sessionKey = "concurrent-user-switch-during-probe";
    const staleAutoEntry: SessionEntry = {
      sessionId: "session",
      updatedAt: 1,
      providerOverride: "google",
      modelOverride: "gemini-3-pro",
      modelOverrideSource: "auto",
      modelOverrideFallbackOriginProvider: "anthropic",
      modelOverrideFallbackOriginModel: "claude-sonnet-4-6",
    };
    const activeSessionStore = { [sessionKey]: staleAutoEntry };
    const followupRun = createFallbackTurnFollowupRun();
    followupRun.run.sessionKey = sessionKey;
    followupRun.run.provider = "anthropic";
    followupRun.run.model = "claude-sonnet-4-6";
    followupRun.run.autoFallbackPrimaryProbe = probe;
    state.runWithModelFallbackMock.mockImplementationOnce(
      async (params: FallbackTurnRunnerParams) => {
        const result = await params.run(
          params.provider,
          params.model,
          DEFAULT_MODEL_ROUTING_OPTIONS,
        );
        activeSessionStore[sessionKey] = {
          sessionId: "session",
          updatedAt: 2,
          providerOverride: "openai",
          modelOverride: "gpt-5.4",
          modelOverrideSource: "user",
        };
        return {
          result,
          provider: params.provider,
          model: params.model,
          attempts: [],
        };
      },
    );
    state.runEmbeddedAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "primary recovered" }],
      meta: {
        agentMeta: {
          provider: "anthropic",
          model: "claude-sonnet-4-6",
        },
      },
    });

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    await runAgentTurnWithFallback({
      ...createMinimalFallbackTurnParams({ followupRun }),
      sessionKey,
      activeSessionStore,
      getActiveSessionEntry: () => staleAutoEntry,
    });

    expectRecordFields(activeSessionStore[sessionKey] as unknown as Record<string, unknown>, {
      providerOverride: "openai",
      modelOverride: "gpt-5.4",
      modelOverrideSource: "user",
    });
  });

  it("keeps rechecked primary probe runs in sync after live model switches", async () => {
    const probe = {
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      fallbackProvider: "openai",
      fallbackModel: "gpt-5.5",
      fallbackAuthProfileId: "openai:fallback",
      fallbackAuthProfileIdSource: "auto" as const,
    };
    const sessionEntry: SessionEntry = {
      sessionId: "session",
      updatedAt: 1,
      providerOverride: "openai",
      modelOverride: "gpt-5.5",
      modelOverrideSource: "auto",
      modelOverrideFallbackOriginProvider: "anthropic",
      modelOverrideFallbackOriginModel: "claude-sonnet-4-6",
    };
    const sessionKey = "live-switch-probe";
    const activeSessionStore = { [sessionKey]: sessionEntry };
    const followupRun = createFallbackTurnFollowupRun();
    followupRun.run.sessionKey = sessionKey;
    followupRun.run.provider = "anthropic";
    followupRun.run.model = "claude-sonnet-4-6";
    followupRun.run.autoFallbackPrimaryProbe = probe;
    const attemptedProviders: Array<string | undefined> = [];
    state.runWithModelFallbackMock.mockImplementation(async (params: FallbackTurnRunnerParams) => {
      attemptedProviders.push(params.provider);
      const provider = params.provider ?? "anthropic";
      const model = params.model ?? "claude-sonnet-4-6";
      return {
        result: await params.run(provider, model, DEFAULT_MODEL_ROUTING_OPTIONS),
        provider,
        model,
        attempts: [],
      };
    });
    state.runEmbeddedAgentMock
      .mockImplementationOnce(async () => {
        throw new LiveSessionModelSwitchError({
          provider: "openai",
          model: "gpt-5.4",
          authProfileId: "openai:primary",
          authProfileIdSource: "auto",
        });
      })
      .mockResolvedValueOnce({
        payloads: [{ text: "switched" }],
        meta: {
          agentMeta: {
            provider: "openai",
            model: "gpt-5.4",
          },
        },
      });

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    const result = await runAgentTurnWithFallback({
      ...createMinimalFallbackTurnParams({ followupRun }),
      sessionKey,
      activeSessionStore,
      getActiveSessionEntry: () => activeSessionStore[sessionKey],
    });

    expect(result.outcome.kind).toBe("settled");
    expect(attemptedProviders).toEqual(["anthropic", "openai"]);
    expectMockCallArgFields(state.runEmbeddedAgentMock, 1, "embedded run", {
      provider: "openai",
      model: "gpt-5.4",
      authProfileId: "openai:primary",
      authProfileIdSource: "auto",
    });
  });
});
