import { describe, expect, it, vi } from "vitest";
import { createAgentRunRestartAbortError } from "../../agents/run-termination.js";
import type { GetReplyOptions } from "../types.js";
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
  createMockTypingSignaler,
  createMockReplyOperation,
  requireRecord,
  expectMockCallArgFields,
} from "./agent-runner-execution.test-support.js";
import { createReplyOperation, type ReplyOperation } from "./reply-run-registry.js";

const state = setupAgentRunnerExecutionTestState();

describe("runAgentTurnWithFallback: run lifecycle and ownership", () => {
  it("passes the reply abort signal to fallback orchestration and candidates", async () => {
    const abortController = new AbortController();
    const { replyOperation } = createMockReplyOperation({ abortSignal: abortController.signal });
    let observedFallbackAborted: boolean | undefined;
    let observedEmbeddedAborted: boolean | undefined;
    state.runEmbeddedAgentMock.mockImplementationOnce(
      async (params: { abortSignal?: AbortSignal }) => {
        // The reply abort signal is combined with internal lifecycle
        // cancellation into one composite signal (AbortSignal.any), so
        // candidates see a derived signal rather than the exact same
        // reference. Abort mid-flight, while every reference in this chain
        // is still alive on the stack, and observe follow-through instead
        // of asserting reference identity.
        abortController.abort();
        observedFallbackAborted = (
          state.runWithModelFallbackMock.mock.calls[0]?.[0] as { abortSignal?: AbortSignal }
        )?.abortSignal?.aborted;
        observedEmbeddedAborted = params.abortSignal?.aborted;
        return { payloads: [{ text: "ok" }], meta: {} };
      },
    );

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    await runAgentTurnWithFallback({
      ...createMinimalFallbackTurnParams(),
      replyOperation,
    });

    const fallbackCall = requireRecord(
      state.runWithModelFallbackMock.mock.calls[0]?.[0],
      "runWithModelFallback params",
    );
    requireRecord(state.runEmbeddedAgentMock.mock.calls[0]?.[0], "runEmbeddedAgent params");
    expect(fallbackCall.abortSignal).toBeInstanceOf(AbortSignal);
    expect(observedFallbackAborted).toBe(true);
    expect(observedEmbeddedAborted).toBe(true);
    expect(fallbackCall.sessionId).toBe("session");
  });

  it("passes per-turn model request headers to embedded execution", async () => {
    const modelRequestHeaders = {
      "X-Boon-Session-ID": "provisioning-smoke-42",
    };
    state.runEmbeddedAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "ok" }],
      meta: {},
    });

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    await runAgentTurnWithFallback(
      createMinimalFallbackTurnParams({
        opts: { modelRequestHeaders },
      }),
    );

    const embeddedCall = requireRecord(
      state.runEmbeddedAgentMock.mock.calls[0]?.[0],
      "runEmbeddedAgent params",
    );
    expect(embeddedCall.modelRequestHeaders).toBe(modelRequestHeaders);
  });

  it("revalidates thinking for each main-chat fallback candidate without mutating the run", async () => {
    const followupRun = createFallbackTurnFollowupRun();
    followupRun.run.provider = "openai";
    followupRun.run.model = "gpt-5.6-sol";
    followupRun.run.thinkLevel = "ultra";
    followupRun.run.config = {
      agents: {
        defaults: {
          models: {
            "openai/gpt-5.6-sol": { agentRuntime: { id: "openclaw" } },
          },
        },
      },
    };
    state.runWithModelFallbackMock.mockImplementationOnce(
      async (params: FallbackTurnRunnerParams) => {
        await params.run("openai", "gpt-5.6-sol", DEFAULT_MODEL_ROUTING_OPTIONS);
        const result = await params.run("demo", "basic", DEFAULT_MODEL_ROUTING_OPTIONS);
        return { result, provider: "demo", model: "basic", attempts: [] };
      },
    );
    state.runEmbeddedAgentMock.mockResolvedValue({ payloads: [{ text: "ok" }], meta: {} });

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    await runAgentTurnWithFallback({
      ...createMinimalFallbackTurnParams({ followupRun }),
    });

    expect(state.runEmbeddedAgentMock.mock.calls.map((call) => call[0]?.thinkLevel)).toEqual([
      "ultra",
      "high",
    ]);
    expect(followupRun.run.thinkLevel).toBe("ultra");
  });

  it("freezes abort ownership only after model fallback settles", async () => {
    const { replyOperation, freezeAbortMock } = createMockReplyOperation();
    state.runWithModelFallbackMock.mockImplementationOnce(
      async (params: FallbackTurnRunnerParams) => {
        expect(freezeAbortMock).not.toHaveBeenCalled();
        await params
          .run("anthropic", "claude", DEFAULT_MODEL_ROUTING_OPTIONS)
          .catch(() => undefined);
        expect(freezeAbortMock).not.toHaveBeenCalled();
        const result = await params.run("openai", "gpt-5.5", DEFAULT_MODEL_ROUTING_OPTIONS);
        expect(freezeAbortMock).not.toHaveBeenCalled();
        return {
          result,
          provider: "openai",
          model: "gpt-5.5",
          attempts: [],
        };
      },
    );
    state.runEmbeddedAgentMock
      .mockRejectedValueOnce(new Error("primary failed"))
      .mockResolvedValueOnce({
        payloads: [{ text: "ok" }],
        meta: {},
      });

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    await runAgentTurnWithFallback({
      ...createMinimalFallbackTurnParams(),
      replyOperation,
    });

    expect(state.runEmbeddedAgentMock).toHaveBeenCalledTimes(2);
    expect(freezeAbortMock).toHaveBeenCalledTimes(1);
  });

  it("suppresses a settled fallback result after an accepted user abort", async () => {
    const { replyOperation, freezeAbortMock } = createMockReplyOperation();
    const abortController = new AbortController();
    let operationResult: ReplyOperation["result"] = null;
    let releaseFallback: () => void = () => undefined;
    let markCandidateSettled: () => void = () => undefined;
    const candidateSettled = new Promise<void>((resolve) => {
      markCandidateSettled = resolve;
    });
    const fallbackRelease = new Promise<void>((resolve) => {
      releaseFallback = resolve;
    });
    let releaseToolTask: () => void = () => undefined;
    const pendingToolTask = new Promise<void>((resolve) => {
      releaseToolTask = resolve;
    });
    const pendingToolTasks = new Set([pendingToolTask]);
    Object.defineProperty(replyOperation, "abortSignal", {
      configurable: true,
      get: () => abortController.signal,
    });
    Object.defineProperty(replyOperation, "result", {
      configurable: true,
      get: () => operationResult,
    });
    replyOperation.abortByUser = vi.fn(() => {
      operationResult = { kind: "aborted", code: "aborted_by_user" };
      abortController.abort("user_abort");
      return true;
    });
    state.runEmbeddedAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "late reply" }],
      meta: {},
    });
    state.runWithModelFallbackMock.mockImplementationOnce(
      async (params: FallbackTurnRunnerParams) => {
        const result = await params.run("anthropic", "claude", DEFAULT_MODEL_ROUTING_OPTIONS);
        markCandidateSettled();
        await fallbackRelease;
        return {
          result,
          provider: "anthropic",
          model: "claude",
          attempts: [],
        };
      },
    );

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    const pending = runAgentTurnWithFallback({
      ...createMinimalFallbackTurnParams(),
      replyOperation,
      pendingToolTasks,
    });
    await candidateSettled;
    expect(replyOperation.abortByUser()).toBe(true);
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    releaseFallback();
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(settled).toBe(false);
    expect(freezeAbortMock).not.toHaveBeenCalled();
    releaseToolTask();

    // Upstream `abortByUser()` sets `replyOperation.result` to an aborted-by-user
    // record; `executeAgentTurn` now surfaces that directly as an `aborted`
    // outcome (reason "user") instead of a silent-token final payload.
    await expect(pending).resolves.toEqual({
      runId: expect.any(String),
      outcome: { kind: "aborted", reason: "user" },
    });
    expect(freezeAbortMock).toHaveBeenCalledTimes(1);
  });

  it("suppresses a settled fallback result after an upstream abort", async () => {
    const upstreamAbort = new AbortController();
    const replyOperation = createReplyOperation({
      sessionKey: "agent:main:upstream-settled-fallback",
      sessionId: "upstream-settled-fallback",
      resetTriggered: false,
      upstreamAbortSignal: upstreamAbort.signal,
    });
    replyOperation.setPhase("running");
    let releaseFallback: () => void = () => undefined;
    let markCandidateSettled: () => void = () => undefined;
    const candidateSettled = new Promise<void>((resolve) => {
      markCandidateSettled = resolve;
    });
    const fallbackRelease = new Promise<void>((resolve) => {
      releaseFallback = resolve;
    });
    state.runEmbeddedAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "late reply" }],
      meta: {},
    });
    state.runWithModelFallbackMock.mockImplementationOnce(
      async (params: FallbackTurnRunnerParams) => {
        const result = await params.run("anthropic", "claude", DEFAULT_MODEL_ROUTING_OPTIONS);
        markCandidateSettled();
        await fallbackRelease;
        return {
          result,
          provider: "anthropic",
          model: "claude",
          attempts: [],
        };
      },
    );

    try {
      const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
      const pending = runAgentTurnWithFallback({
        ...createMinimalFallbackTurnParams(),
        replyOperation,
      });
      await candidateSettled;
      upstreamAbort.abort(new Error("caller cancelled"));
      expect(replyOperation.result).toEqual({ kind: "aborted", code: "aborted_by_user" });
      expect(replyOperation.abortSignal.aborted).toBe(true);
      releaseFallback();

      await expect(pending).resolves.toEqual({
        runId: expect.any(String),
        outcome: { kind: "aborted", reason: "user" },
      });
    } finally {
      replyOperation.complete();
    }
  });

  it("preserves restart reply classification after an upstream abort settles fallback", async () => {
    const upstreamAbort = new AbortController();
    const replyOperation = createReplyOperation({
      sessionKey: "agent:main:upstream-settled-restart",
      sessionId: "upstream-settled-restart",
      resetTriggered: false,
      upstreamAbortSignal: upstreamAbort.signal,
    });
    replyOperation.setPhase("running");
    let releaseFallback: () => void = () => undefined;
    let markCandidateSettled: () => void = () => undefined;
    const candidateSettled = new Promise<void>((resolve) => {
      markCandidateSettled = resolve;
    });
    const fallbackRelease = new Promise<void>((resolve) => {
      releaseFallback = resolve;
    });
    state.runEmbeddedAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "late reply" }],
      meta: {},
    });
    state.runWithModelFallbackMock.mockImplementationOnce(
      async (params: FallbackTurnRunnerParams) => {
        const result = await params.run("anthropic", "claude", DEFAULT_MODEL_ROUTING_OPTIONS);
        markCandidateSettled();
        await fallbackRelease;
        return {
          result,
          provider: "anthropic",
          model: "claude",
          attempts: [],
        };
      },
    );

    try {
      const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
      const pending = runAgentTurnWithFallback({
        ...createMinimalFallbackTurnParams(),
        replyOperation,
      });
      await candidateSettled;
      upstreamAbort.abort(createAgentRunRestartAbortError());
      releaseFallback();

      await expect(pending).resolves.toEqual({
        runId: expect.any(String),
        outcome: { kind: "aborted", reason: "restart" },
      });
    } finally {
      replyOperation.complete();
    }
  });

  it("passes the hydrated run account to embedded execution", async () => {
    state.runEmbeddedAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "ok" }],
      meta: {},
    });
    const followupRun = createFallbackTurnFollowupRun();
    followupRun.run.agentAccountId = "work";
    followupRun.originatingChannel = "slack";
    followupRun.originatingTo = "user:U1";
    followupRun.originatingAccountId = "work";
    followupRun.originatingChatType = "direct";

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    await runAgentTurnWithFallback(
      createMinimalFallbackTurnParams({
        followupRun,
        sessionCtx: {
          Provider: "cron-event",
        },
      }),
    );

    expectMockCallArgFields(state.runEmbeddedAgentMock, 0, "embedded run params", {
      messageProvider: "slack",
      messageTo: "user:U1",
      agentAccountId: "work",
      chatType: "direct",
    });
  });

  it("signals typing from embedded harness execution phases before assistant text", async () => {
    const typingSignals = createMockTypingSignaler();
    const onAgentRunStart = vi.fn();
    state.runEmbeddedAgentMock.mockImplementationOnce(
      async (params: FallbackTurnEmbeddedAgentParams) => {
        params.onExecutionPhase?.({
          phase: "model_call_started",
          provider: "openai",
          model: "gpt-5.4",
          firstModelCallStarted: true,
        });
        return { payloads: [{ text: "final" }], meta: {} };
      },
    );

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    const result = await runAgentTurnWithFallback({
      ...createMinimalFallbackTurnParams({
        opts: {
          onAgentRunStart,
        } satisfies GetReplyOptions,
      }),
      typingSignals,
    });

    expect(result.outcome.kind).toBe("settled");
    expect(typingSignals.signalExecutionActivity).toHaveBeenCalledOnce();
    expect(typingSignals.signalRunStart).not.toHaveBeenCalled();
    expect(onAgentRunStart).toHaveBeenCalledOnce();
  });

  it("forwards CLI harness execution phases into typing signals", async () => {
    state.isCliProviderMock.mockReturnValue(true);
    state.runWithModelFallbackMock.mockImplementationOnce(
      async (params: FallbackTurnRunnerParams) => ({
        result: await params.run("codex-cli", "gpt-5.4", DEFAULT_MODEL_ROUTING_OPTIONS),
        provider: "codex-cli",
        model: "gpt-5.4",
        attempts: [],
      }),
    );
    state.runCliAgentMock.mockImplementationOnce(
      async (params: FallbackTurnEmbeddedAgentParams) => {
        params.onExecutionPhase?.({
          phase: "process_spawned",
          provider: "codex-cli",
          model: "gpt-5.4",
          backend: "codex",
        });
        return { payloads: [{ text: "final" }], meta: {} };
      },
    );
    const followupRun = createFallbackTurnFollowupRun();
    followupRun.run.provider = "codex-cli";
    followupRun.run.model = "gpt-5.4";
    const typingSignals = createMockTypingSignaler();

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    const result = await runAgentTurnWithFallback(
      createMinimalFallbackTurnParams({
        followupRun,
        typingSignals,
      }),
    );

    expect(result.outcome.kind).toBe("settled");
    expect(typingSignals.signalExecutionActivity).toHaveBeenCalledOnce();
    expectMockCallArgFields(state.runCliAgentMock, 0, "CLI run params", {
      provider: "codex-cli",
      model: "gpt-5.4",
    });
  });

  it("registers run ownership before asynchronous image preflight", async () => {
    const agentRunRegistry = await import("../../infra/agent-run-registry.js");
    const registerAgentRunContext = vi.mocked(agentRunRegistry.registerAgentRunContext);
    let resolveImages: (() => void) | undefined;
    state.resolveCurrentTurnImagesMock.mockImplementationOnce(
      () =>
        new Promise<Record<string, never>>((resolve) => {
          resolveImages = () => resolve({});
        }),
    );
    state.runEmbeddedAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "ok" }],
      meta: {},
    });

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    const runPromise = runAgentTurnWithFallback(createMinimalFallbackTurnParams());

    expect(registerAgentRunContext).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        sessionKey: "main",
        sessionId: "session",
      }),
    );
    expect(state.runWithModelFallbackMock).not.toHaveBeenCalled();

    resolveImages?.();
    await runPromise;
  });

  it("clears run ownership when image preflight fails", async () => {
    const agentRunRegistry = await import("../../infra/agent-run-registry.js");
    const clearAgentRunContext = vi.mocked(agentRunRegistry.clearAgentRunContext);
    state.resolveCurrentTurnImagesMock.mockRejectedValueOnce(new Error("invalid image metadata"));

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    await expect(
      runAgentTurnWithFallback(
        createMinimalFallbackTurnParams({
          opts: { runId: "preflight-failure" },
        }),
      ),
    ).rejects.toThrow("invalid image metadata");

    expect(clearAgentRunContext).toHaveBeenCalledWith("preflight-failure", expect.any(String));
    expect(state.runWithModelFallbackMock).not.toHaveBeenCalled();
  });

  it("passes runtime toolsAllow to embedded agent runs", async () => {
    state.runEmbeddedAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "ok" }],
      meta: {},
    });

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    await runAgentTurnWithFallback(
      createMinimalFallbackTurnParams({
        opts: {
          toolsAllow: ["message"],
        },
      }),
    );

    expectMockCallArgFields(state.runEmbeddedAgentMock, 0, "embedded run params", {
      toolsAllow: ["message"],
    });
  });
});
