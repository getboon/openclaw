import { describe, expect, it, vi } from "vitest";
import { HEARTBEAT_EXTERNAL_RUN_FAILURE_TEXT } from "../../agents/failover/user-copy.js";
import type { SessionEntry } from "../../config/sessions.js";
import type { TemplateContext } from "../templating.js";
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
  GENERIC_RUN_FAILURE_TEXT,
  createMockTypingSignaler,
  createMockReplyOperation,
  requireRecord,
  expectRecordFields,
  requireMockCall,
  expectMockCallArgFields,
  NON_DIRECT_FAILURE_SURFACE_CASES,
  createNonDirectFailureSessionCtx,
} from "./agent-runner-execution.test-support.js";

const state = setupAgentRunnerExecutionTestState();

describe("runAgentTurnWithFallback: result and tool delivery", () => {
  it.each([
    {
      label: "exhausted",
      outcome: "exhausted" as const,
      attempts: [{ error: "missing tool result" }],
      isHeartbeat: false,
      expectedText: GENERIC_RUN_FAILURE_TEXT,
    },
    {
      label: "completed",
      outcome: "completed" as const,
      attempts: [],
      isHeartbeat: false,
      expectedText: GENERIC_RUN_FAILURE_TEXT,
    },
    {
      label: "heartbeat",
      outcome: "completed" as const,
      attempts: [],
      isHeartbeat: true,
      expectedText: HEARTBEAT_EXTERNAL_RUN_FAILURE_TEXT,
    },
  ])("surfaces an empty $label terminal result through the normal reply path", async (testCase) => {
    state.runEmbeddedAgentMock.mockResolvedValueOnce({
      payloads: [],
      meta: {
        error: {
          kind: "tool_result_mismatch",
          message: "Agent run reached a terminal error before reply delivery.",
        },
      },
    });
    state.runWithModelFallbackMock.mockImplementationOnce(
      async (params: FallbackTurnRunnerParams) => ({
        outcome: testCase.outcome,
        result: await params.run("anthropic", "claude", DEFAULT_MODEL_ROUTING_OPTIONS),
        provider: "anthropic",
        model: "claude",
        attempts: testCase.attempts,
      }),
    );
    const { replyOperation, failMock } = createMockReplyOperation();

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    const result = await runAgentTurnWithFallback({
      ...createMinimalFallbackTurnParams({ replyOperation }),
      isHeartbeat: testCase.isHeartbeat,
    });

    expect(result.outcome).toMatchObject({
      kind: "settled",
      status: "failed",
      terminalFailurePayload: {
        text: testCase.expectedText,
        isError: true,
      },
      result: {
        payloads: [],
      },
    });
    expect(failMock).toHaveBeenCalledWith("run_failed", expect.any(Error));
  });

  it("forwards media-only tool results without typing text", async () => {
    const onToolResult = vi.fn();
    state.runEmbeddedAgentMock.mockImplementationOnce(
      async (params: FallbackTurnEmbeddedAgentParams) => {
        await params.onToolResult?.({ mediaUrls: ["/tmp/generated.png"] });
        return { payloads: [{ text: "final" }], meta: {} };
      },
    );

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    const pendingToolTasks = new Set<Promise<void>>();
    const typingSignals = createMockTypingSignaler();
    const result = await runAgentTurnWithFallback({
      commandBody: "hello",
      followupRun: createFallbackTurnFollowupRun(),
      sessionCtx: {
        Provider: "whatsapp",
        MessageSid: "msg",
      } as unknown as TemplateContext,
      opts: {
        onToolResult,
      } satisfies GetReplyOptions,
      typingSignals,
      blockReplyPipeline: null,
      blockStreamingEnabled: false,
      resolvedBlockStreamingBreak: "message_end",
      applyReplyToMode: (payload) => payload,
      shouldEmitToolResult: () => true,
      shouldEmitToolOutput: () => false,
      pendingToolTasks,
      resetSessionAfterRoleOrderingConflict: async () => false,
      isHeartbeat: false,
      sessionKey: "main",
      getActiveSessionEntry: () => undefined,
      resolvedVerboseLevel: "off",
    });

    await Promise.all(pendingToolTasks);

    expect(result.outcome.kind).toBe("settled");
    expect(typingSignals.signalTextDelta).not.toHaveBeenCalled();
    expect(onToolResult).toHaveBeenCalledTimes(1);
    expectMockCallArgFields(onToolResult, 0, "tool result payload", {
      mediaUrls: ["/tmp/generated.png"],
    });
    expect(
      requireRecord(
        requireMockCall(onToolResult, 0, "tool result payload")[0],
        "tool result payload",
      ).text,
    ).toBeUndefined();
  });

  it.each(NON_DIRECT_FAILURE_SURFACE_CASES)(
    "surfaces model capacity errors from no-text mid-turn failures in $label chats",
    async (testCase) => {
      state.runEmbeddedAgentMock.mockResolvedValueOnce({
        payloads: [{ text: "thinking", isReasoning: true }],
        meta: {
          error: {
            kind: "server_overloaded",
            message: "Selected model is at capacity. Please try a different model.",
          },
        },
      });

      const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
      const result = await runAgentTurnWithFallback(
        createMinimalFallbackTurnParams({
          sessionCtx: createNonDirectFailureSessionCtx(testCase),
        }),
      );

      expect(result.outcome.kind).toBe("settled");
      if (result.outcome.kind === "settled") {
        expect(result.outcome.result.payloads).toEqual([
          {
            text: "⚠️ Selected model is at capacity. Try a different model, or wait and retry.",
            isError: true,
          },
        ]);
      }
    },
  );

  it("surfaces model capacity errors from pre-reply CLI failures", async () => {
    state.runWithModelFallbackMock.mockRejectedValueOnce(
      new Error("Selected model is at capacity. Please try a different model."),
    );

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    const followupRun = createFallbackTurnFollowupRun();
    followupRun.run.provider = "openai";
    followupRun.run.model = "gpt-5.5";

    const result = await runAgentTurnWithFallback({
      commandBody: "hello",
      followupRun,
      sessionCtx: {
        Provider: "whatsapp",
        MessageSid: "msg",
      } as unknown as TemplateContext,
      opts: {},
      typingSignals: createMockTypingSignaler(),
      blockReplyPipeline: null,
      blockStreamingEnabled: false,
      resolvedBlockStreamingBreak: "message_end",
      applyReplyToMode: (payload) => payload,
      shouldEmitToolResult: () => true,
      shouldEmitToolOutput: () => false,
      pendingToolTasks: new Set(),
      resetSessionAfterRoleOrderingConflict: async () => false,
      isHeartbeat: false,
      sessionKey: "main",
      getActiveSessionEntry: () => undefined,
      resolvedVerboseLevel: "off",
    });

    expect(result).toEqual({
      runId: expect.any(String),
      outcome: {
        kind: "rejected",
        payload: {
          isError: true,
          text: "⚠️ Selected model is at capacity. Try a different model, or wait and retry.",
        },
        resolved: { provider: "openai", model: "gpt-5.5" },
      },
    });
  });

  it("classifies structured harness plan-only terminal results as fallback-eligible", async () => {
    const followupRun = createFallbackTurnFollowupRun();
    followupRun.run.provider = "openai";
    followupRun.run.model = "gpt-5.4";
    state.runEmbeddedAgentMock.mockResolvedValueOnce({
      payloads: [],
      meta: {
        agentHarnessResultClassification: "planning-only",
      },
    });
    state.runWithModelFallbackMock.mockImplementationOnce(
      async (params: FallbackTurnRunnerParams) => {
        // `params.run` is the real run-entry.ts candidate closure (see
        // `FallbackTurnRunnerParams.classifyResult` above), so it resolves the
        // nested `RunEntryCandidate<T>` shape, not a bare payload.
        const first = (await params.run("openai", "gpt-5.4", DEFAULT_MODEL_ROUTING_OPTIONS)) as {
          result: { payloads?: Array<{ text?: string; isError?: boolean; isReasoning?: boolean }> };
          turnAttempt?: unknown;
        };
        const classification = await params.classifyResult?.({
          result: first,
          provider: "openai",
          model: "gpt-5.4",
          attempt: 1,
          total: 2,
        });
        expectRecordFields(requireRecord(classification, "fallback classification"), {
          reason: "format",
          code: "planning_only_result",
        });
        return {
          result: {
            result: { payloads: [{ text: "fallback ok" }], meta: {} },
            turnAttempt: undefined,
          },
          provider: "anthropic",
          model: "claude",
          attempts: [
            {
              provider: "openai",
              model: "gpt-5.4",
              error: "planning-only",
              reason: "format",
            },
          ],
        };
      },
    );

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    const result = await runAgentTurnWithFallback(createMinimalFallbackTurnParams({ followupRun }));

    expect(result.outcome.kind).toBe("settled");
    if (result.outcome.kind === "settled") {
      expect(result.outcome.result.payloads?.[0]?.text).toBe("fallback ok");
      expect(result.outcome.resolved.provider).toBe("anthropic");
      expect(result.outcome.fallback.attempts[0]?.reason).toBe("format");
    }
  });

  it("does not classify silent NO_REPLY terminal results for fallback", async () => {
    state.runWithModelFallbackMock.mockImplementationOnce(
      async (params: FallbackTurnRunnerParams) => {
        const result = { payloads: [{ text: "NO_REPLY" }], meta: {} };
        expect(
          await params.classifyResult?.({
            result: { result, turnAttempt: undefined },
            provider: "openai",
            model: "gpt-5.4",
            attempt: 1,
            total: 2,
          }),
        ).toBeNull();
        return {
          result: { result, turnAttempt: undefined },
          provider: "openai",
          model: "gpt-5.4",
          attempts: [],
        };
      },
    );

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    const result = await runAgentTurnWithFallback(createMinimalFallbackTurnParams());

    expect(result.outcome.kind).toBe("settled");
  });

  it("does not classify empty final payloads after block replies were sent", async () => {
    const followupRun = createFallbackTurnFollowupRun();
    followupRun.run.provider = "openai";
    followupRun.run.model = "gpt-5.4";
    state.createBlockReplyDeliveryHandlerMock.mockImplementationOnce(
      (params: { directlySentBlockKeys?: Set<string> }) => async () => {
        params.directlySentBlockKeys?.add("block:1");
      },
    );
    state.runEmbeddedAgentMock.mockImplementationOnce(
      async (params: FallbackTurnEmbeddedAgentParams) => {
        await params.onBlockReply?.({ text: "streamed block" });
        return { payloads: [], meta: {} };
      },
    );
    state.runWithModelFallbackMock.mockImplementationOnce(
      async (params: FallbackTurnRunnerParams) => {
        // See the nested `RunEntryCandidate<T>` comment above: `params.run`
        // resolves `{ result, turnAttempt }`, not a bare payload.
        const result = (await params.run("openai", "gpt-5.4", DEFAULT_MODEL_ROUTING_OPTIONS)) as {
          result: { payloads?: Array<{ text?: string; isError?: boolean; isReasoning?: boolean }> };
          turnAttempt?: unknown;
        };
        expect(
          await params.classifyResult?.({
            result,
            provider: "openai",
            model: "gpt-5.4",
            attempt: 1,
            total: 2,
          }),
        ).toBeNull();
        return {
          result,
          provider: "openai",
          model: "gpt-5.4",
          attempts: [],
        };
      },
    );

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    const result = await runAgentTurnWithFallback(
      createMinimalFallbackTurnParams({
        followupRun,
        opts: { onBlockReply: vi.fn() } satisfies GetReplyOptions,
      }),
    );

    expect(result.outcome.kind).toBe("settled");
  });

  it("does not classify empty final payloads while block replies are buffered", async () => {
    const followupRun = createFallbackTurnFollowupRun();
    followupRun.run.provider = "openai";
    followupRun.run.model = "gpt-5.4";
    const blockReplyPipeline = {
      enqueue: vi.fn(),
      flush: vi.fn(async () => {}),
      stop: vi.fn(),
      hasBuffered: vi.fn(() => true),
      didStream: vi.fn(() => false),
      isAborted: vi.fn(() => false),
      hasSentPayload: vi.fn(() => false),
      getSentMediaUrls: vi.fn(() => []),
    };
    state.runWithModelFallbackMock.mockImplementationOnce(
      async (params: FallbackTurnRunnerParams) => {
        const result = { payloads: [], meta: {} };
        expect(
          await params.classifyResult?.({
            result: { result, turnAttempt: undefined },
            provider: "openai",
            model: "gpt-5.4",
            attempt: 1,
            total: 2,
          }),
        ).toBeNull();
        return {
          result: { result, turnAttempt: undefined },
          provider: "openai",
          model: "gpt-5.4",
          attempts: [],
        };
      },
    );

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    const result = await runAgentTurnWithFallback({
      ...createMinimalFallbackTurnParams({ followupRun }),
      blockReplyPipeline,
      blockStreamingEnabled: true,
      opts: { onBlockReply: vi.fn() } satisfies GetReplyOptions,
    });

    expect(result.outcome.kind).toBe("settled");
  });

  it("classifies final GPT-5 terminal-empty results instead of silently succeeding", async () => {
    state.runWithModelFallbackMock.mockImplementationOnce(
      async (params: FallbackTurnRunnerParams) => {
        const result = { payloads: [], meta: {} };
        const classification = await params.classifyResult?.({
          result: { result, turnAttempt: undefined },
          provider: "openai",
          model: "gpt-5.4",
          attempt: 1,
          total: 1,
        });
        expectRecordFields(requireRecord(classification, "fallback classification"), {
          reason: "format",
          code: "empty_result",
        });
        return {
          result: { result, turnAttempt: undefined },
          provider: "openai",
          model: "gpt-5.4",
          attempts: [],
        };
      },
    );

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    const result = await runAgentTurnWithFallback(createMinimalFallbackTurnParams());

    expect(result.outcome.kind).toBe("settled");
  });

  it("rolls back persisted fallback selection when result classification rejects a candidate", async () => {
    const followupRun = createFallbackTurnFollowupRun();
    // The effective run already targets a recovered override (deepseek):
    // get-reply.ts substitutes the stored override for the nominal primary
    // before a primary is ever attempted, and resolves the probe below from
    // that override's origin matching the nominal primary (anthropic/claude).
    // Without this established probe, a candidate diverging from the primary
    // stays turn-local and there is nothing to optimistically persist or roll
    // back (see "keeps cross-provider fallback selection turn-local").
    followupRun.run.provider = "deepseek";
    followupRun.run.model = "deepseek-v4";
    followupRun.run.autoFallbackPrimaryProbe = {
      provider: "anthropic",
      model: "claude",
      fallbackProvider: "deepseek",
      fallbackModel: "deepseek-v4",
    };
    const sessionEntry: SessionEntry = {
      sessionId: "session",
      updatedAt: Date.now(),
      totalTokens: 1,
      compactionCount: 0,
      providerOverride: "deepseek",
      modelOverride: "deepseek-v4",
      modelOverrideFallbackOriginProvider: "anthropic",
      modelOverrideFallbackOriginModel: "claude",
    };
    const activeSessionStore = { main: sessionEntry };
    state.runEmbeddedAgentMock.mockResolvedValueOnce({ payloads: [], meta: {} });
    state.runWithModelFallbackMock.mockImplementationOnce(
      async (params: FallbackTurnRunnerParams) => {
        const failedResult = await params.run("openai", "gpt-5.4", DEFAULT_MODEL_ROUTING_OPTIONS);
        expect(sessionEntry.providerOverride).toBe("openai");
        expect(sessionEntry.modelOverride).toBe("gpt-5.4");
        const classification = await params.classifyResult?.({
          // See the nested `RunEntryCandidate<T>` comment above `FallbackTurnRunnerParams`.
          result: failedResult as { result: { payloads?: [] }; turnAttempt?: unknown },
          provider: "openai",
          model: "gpt-5.4",
          attempt: 1,
          total: 2,
        });
        expectRecordFields(requireRecord(classification, "fallback classification"), {
          code: "empty_result",
        });
        expect(sessionEntry.providerOverride).toBe("deepseek");
        expect(sessionEntry.modelOverride).toBe("deepseek-v4");
        return {
          result: {
            result: { payloads: [{ text: "fallback ok" }], meta: {} },
            turnAttempt: undefined,
          },
          provider: "deepseek",
          model: "deepseek-v4",
          attempts: [],
        };
      },
    );

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    const result = await runAgentTurnWithFallback({
      ...createMinimalFallbackTurnParams({ followupRun }),
      activeSessionStore,
      getActiveSessionEntry: () => sessionEntry,
    });

    expect(result.outcome.kind).toBe("settled");
    expect(sessionEntry.providerOverride).toBe("deepseek");
    expect(sessionEntry.modelOverride).toBe("deepseek-v4");
  });

  it("strips a glued leading NO_REPLY token from streamed tool results", async () => {
    const onToolResult = vi.fn();
    state.runEmbeddedAgentMock.mockImplementationOnce(
      async (params: FallbackTurnEmbeddedAgentParams) => {
        await params.onToolResult?.({ text: "NO_REPLYThe user is saying hello" });
        return { payloads: [{ text: "final" }], meta: {} };
      },
    );

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    const pendingToolTasks = new Set<Promise<void>>();
    const typingSignals = createMockTypingSignaler();
    const result = await runAgentTurnWithFallback({
      commandBody: "hello",
      followupRun: createFallbackTurnFollowupRun(),
      sessionCtx: {
        Provider: "whatsapp",
        MessageSid: "msg",
      } as unknown as TemplateContext,
      opts: {
        onToolResult,
      } satisfies GetReplyOptions,
      typingSignals,
      blockReplyPipeline: null,
      blockStreamingEnabled: false,
      resolvedBlockStreamingBreak: "message_end",
      applyReplyToMode: (payload) => payload,
      shouldEmitToolResult: () => true,
      shouldEmitToolOutput: () => false,
      pendingToolTasks,
      resetSessionAfterRoleOrderingConflict: async () => false,
      isHeartbeat: false,
      sessionKey: "main",
      getActiveSessionEntry: () => undefined,
      resolvedVerboseLevel: "off",
    });

    await Promise.all(pendingToolTasks);

    expect(result.outcome.kind).toBe("settled");
    expect(typingSignals.signalTextDelta).toHaveBeenCalledWith("The user is saying hello");
    expect(onToolResult).toHaveBeenCalledWith({ text: "The user is saying hello" });
  });

  it("continues delivering later streamed tool results after an earlier delivery failure", async () => {
    const delivered: string[] = [];
    const onToolResult = vi.fn(async (payload: { text?: string }) => {
      if (payload.text === "first") {
        throw new Error("simulated delivery failure");
      }
      delivered.push(payload.text ?? "");
    });
    state.runEmbeddedAgentMock.mockImplementationOnce(
      async (params: FallbackTurnEmbeddedAgentParams) => {
        void params.onToolResult?.({ text: "first", mediaUrls: [] });
        void params.onToolResult?.({ text: "second", mediaUrls: [] });
        return { payloads: [{ text: "final" }], meta: {} };
      },
    );

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    const pendingToolTasks = new Set<Promise<void>>();
    const result = await runAgentTurnWithFallback({
      commandBody: "hello",
      followupRun: createFallbackTurnFollowupRun(),
      sessionCtx: {
        Provider: "whatsapp",
        MessageSid: "msg",
      } as unknown as TemplateContext,
      opts: { onToolResult } satisfies GetReplyOptions,
      typingSignals: createMockTypingSignaler(),
      blockReplyPipeline: null,
      blockStreamingEnabled: false,
      resolvedBlockStreamingBreak: "message_end",
      applyReplyToMode: (payload) => payload,
      shouldEmitToolResult: () => true,
      shouldEmitToolOutput: () => false,
      pendingToolTasks,
      resetSessionAfterRoleOrderingConflict: async () => false,
      isHeartbeat: false,
      sessionKey: "main",
      getActiveSessionEntry: () => undefined,
      resolvedVerboseLevel: "off",
    });

    await Promise.all(pendingToolTasks);

    expect(result.outcome.kind).toBe("settled");
    expect(onToolResult).toHaveBeenCalledTimes(2);
    expect(delivered).toEqual(["second"]);
  });

  it("delivers streamed tool results in callback order even when dispatch latency differs", async () => {
    const deliveryOrder: string[] = [];
    const onToolResult = vi.fn(async (payload: { text?: string }) => {
      const delay = payload.text === "first" ? 5 : 1;
      await new Promise((resolve) => {
        setTimeout(resolve, delay);
      });
      deliveryOrder.push(payload.text ?? "");
    });
    state.runEmbeddedAgentMock.mockImplementationOnce(
      async (params: FallbackTurnEmbeddedAgentParams) => {
        void params.onToolResult?.({ text: "first", mediaUrls: [] });
        void params.onToolResult?.({ text: "second", mediaUrls: [] });
        return { payloads: [{ text: "final" }], meta: {} };
      },
    );

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    const pendingToolTasks = new Set<Promise<void>>();
    const result = await runAgentTurnWithFallback({
      commandBody: "hello",
      followupRun: createFallbackTurnFollowupRun(),
      sessionCtx: {
        Provider: "whatsapp",
        MessageSid: "msg",
      } as unknown as TemplateContext,
      opts: { onToolResult } satisfies GetReplyOptions,
      typingSignals: createMockTypingSignaler(),
      blockReplyPipeline: null,
      blockStreamingEnabled: false,
      resolvedBlockStreamingBreak: "message_end",
      applyReplyToMode: (payload) => payload,
      shouldEmitToolResult: () => true,
      shouldEmitToolOutput: () => false,
      pendingToolTasks,
      resetSessionAfterRoleOrderingConflict: async () => false,
      isHeartbeat: false,
      sessionKey: "main",
      getActiveSessionEntry: () => undefined,
      resolvedVerboseLevel: "off",
    });

    await Promise.all(pendingToolTasks);

    expect(result.outcome.kind).toBe("settled");
    expect(onToolResult).toHaveBeenCalledTimes(2);
    expect(deliveryOrder).toEqual(["first", "second"]);
  });
});
