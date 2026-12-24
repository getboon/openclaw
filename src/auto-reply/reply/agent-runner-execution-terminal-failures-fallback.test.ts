import { describe, expect, it, vi } from "vitest";
import { HEARTBEAT_EXTERNAL_RUN_FAILURE_TEXT } from "../../agents/failover/user-copy.js";
import { CommandLaneClearedError, GatewayDrainingError } from "../../process/command-queue.js";
import { getReplyPayloadGatewayFailure, getReplyPayloadMetadata } from "../reply-payload.js";
import type { TemplateContext } from "../templating.js";
import type { GetReplyOptions } from "../types.js";
import {
  getRunAgentTurnWithFallback,
  createFallbackTurnFollowupRun,
  createMinimalFallbackTurnParams,
} from "./agent-runner-execution.test-support.fallback.js";
import {
  setupAgentRunnerExecutionTestState,
  GENERIC_RUN_FAILURE_TEXT,
  TRANSIENT_CODED_FAILURE_TEXT,
  createMockTypingSignaler,
  createMockReplyOperation,
  createTestFallbackSummaryError,
  requireRecord,
  expectRecordFields,
  requireMockCall,
} from "./agent-runner-execution.test-support.js";

const state = setupAgentRunnerExecutionTestState();

describe("runAgentTurnWithFallback: terminal failures", () => {
  it("surfaces billing guidance for mixed-cause fallback exhaustion", async () => {
    state.runWithModelFallbackMock.mockRejectedValueOnce(
      Object.assign(
        new Error(
          "All models failed (2): anthropic/claude: 429 (rate_limit) | openai/gpt-5.4: 402 (billing)",
        ),
        {
          // Real FallbackSummaryError values are FailoverError instances (model-fallback-attempt.ts);
          // isFallbackSummaryError requires isFailoverError(err), which checks name + a string reason.
          name: "FailoverError",
          reason: "billing",
          attempts: [
            { provider: "anthropic", model: "claude", error: "429", reason: "rate_limit" },
            { provider: "openai", model: "gpt-5.4", error: "402", reason: "billing" },
          ],
          soonestCooldownExpiry: Date.now() + 60_000,
        },
      ),
    );

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    const result = await runAgentTurnWithFallback({
      commandBody: "hello",
      followupRun: createFallbackTurnFollowupRun(),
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

    expect(result.outcome.kind).toBe("rejected");
    if (result.outcome.kind === "rejected") {
      expect(result.outcome.payload.text).toContain("out of Boon Agent tokens");
      expect(result.outcome.payload.text).not.toContain("All models failed");
      expect(result.outcome.payload.text).not.toContain("402 (billing)");
      expect(result.outcome.payload.text).not.toContain("Rate-limited");
    }
  });

  it("tells the channel why an all-models-failed turn stopped: billing", async () => {
    state.runWithModelFallbackMock.mockRejectedValueOnce(
      Object.assign(new Error("All models failed (1): openai/gpt-5.5: 402 (billing)"), {
        name: "FailoverError",
        reason: "billing",
        attempts: [{ provider: "openai", model: "gpt-5.5", error: "402", reason: "billing" }],
      }),
    );

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    const result = await runAgentTurnWithFallback({
      ...createMinimalFallbackTurnParams({ followupRun: createFallbackTurnFollowupRun() }),
      sessionKey: "main",
      getActiveSessionEntry: () => undefined,
    });

    expect(result.outcome.kind).toBe("rejected");
    if (result.outcome.kind === "rejected") {
      expect(getReplyPayloadGatewayFailure(result.outcome.payload)).toEqual({
        code: "token_allocation_exhausted",
        retryAffordance: "requires_billing_action",
      });
    }
  });

  it("surfaces Codex usage-limit reset details for pure fallback exhaustion", async () => {
    const codexMessage =
      "You've reached your Codex subscription usage limit. Next reset in 42 minutes (2026-05-04T21:34:00.000Z). Run /codex account for current usage details.";
    state.runWithModelFallbackMock.mockRejectedValueOnce(
      createTestFallbackSummaryError({
        message: `All models failed (1): openai/gpt-5.5: ${codexMessage}`,
        attempts: [
          {
            provider: "openai",
            model: "gpt-5.5",
            error: codexMessage,
            reason: "rate_limit",
          },
        ],
        soonestCooldownExpiry: null,
      }),
    );

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    const result = await runAgentTurnWithFallback({
      commandBody: "hello",
      followupRun: createFallbackTurnFollowupRun(),
      sessionCtx: {
        Provider: "telegram",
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

    expect(result.outcome.kind).toBe("rejected");
    if (result.outcome.kind === "rejected") {
      expect(result.outcome.payload.text).toBe(`⚠️ ${codexMessage}`);
      expect(result.outcome.payload.text).not.toContain("All models failed");
      expectRecordFields(
        requireRecord(getReplyPayloadMetadata(result.outcome.payload), "reply metadata"),
        {
          deliverDespiteSourceReplySuppression: true,
        },
      );
    }
  });

  it("surfaces direct Codex usage-limit errors when fallback does not wrap one attempt", async () => {
    const codexMessage =
      "You've reached your Codex subscription usage limit. Codex did not return a reset time for this limit. Run /codex account for current usage details.";
    state.runWithModelFallbackMock.mockRejectedValueOnce(new Error(codexMessage));

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    const result = await runAgentTurnWithFallback({
      commandBody: "hello",
      followupRun: createFallbackTurnFollowupRun(),
      sessionCtx: {
        Provider: "telegram",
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

    expect(result.outcome.kind).toBe("rejected");
    if (result.outcome.kind === "rejected") {
      expect(result.outcome.payload.text).toBe(`⚠️ ${codexMessage}`);
      expectRecordFields(
        requireRecord(getReplyPayloadMetadata(result.outcome.payload), "reply metadata"),
        {
          deliverDespiteSourceReplySuppression: true,
        },
      );
    }
  });

  it("surfaces billing guidance for pure billing cooldown fallback exhaustion", async () => {
    state.runWithModelFallbackMock.mockRejectedValueOnce(
      Object.assign(
        new Error(
          "All models failed (2): anthropic/claude-opus-4-6: Provider anthropic has billing issue (skipping all models) (billing) | anthropic/claude-sonnet-4-6: Provider anthropic has billing issue (skipping all models) (billing)",
        ),
        {
          name: "FailoverError",
          reason: "billing",
          attempts: [
            {
              provider: "anthropic",
              model: "claude-opus-4-6",
              error: "Provider anthropic has billing issue (skipping all models)",
              reason: "billing",
            },
            {
              provider: "anthropic",
              model: "claude-sonnet-4-6",
              error: "Provider anthropic has billing issue (skipping all models)",
              reason: "billing",
            },
          ],
          soonestCooldownExpiry: Date.now() + 60_000,
        },
      ),
    );

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    const result = await runAgentTurnWithFallback({
      commandBody: "hello",
      followupRun: createFallbackTurnFollowupRun(),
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

    expect(result.outcome.kind).toBe("rejected");
    if (result.outcome.kind === "rejected") {
      expect(result.outcome.payload.text).toContain("out of Boon Agent tokens");
    }
  });

  it("surfaces restart text when fallback exhaustion wraps a drain error, keeping fail bookkeeping", async () => {
    const { replyOperation, failMock } = createMockReplyOperation();
    state.runWithModelFallbackMock.mockRejectedValueOnce(
      createTestFallbackSummaryError({
        message: "fallback exhausted",
        attempts: [
          {
            provider: "anthropic",
            model: "claude",
            error: new GatewayDrainingError().message,
            reason: "unknown",
          },
        ],
        soonestCooldownExpiry: null,
        cause: new GatewayDrainingError(),
      }),
    );

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    const result = await runAgentTurnWithFallback({
      commandBody: "hello",
      followupRun: createFallbackTurnFollowupRun(),
      sessionCtx: {
        Provider: "whatsapp",
        MessageSid: "msg",
      } as unknown as TemplateContext,
      replyOperation,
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

    expect(result.outcome.kind).toBe("rejected");
    if (result.outcome.kind === "rejected") {
      expect(result.outcome.payload.text).toBe(
        "⚠️ Gateway is restarting. Please wait a few seconds and try again.",
      );
    }
    const failCall = requireMockCall(failMock, 0, "reply operation fail");
    expect(failCall[0]).toBe("gateway_draining");
    expect(failCall[1]).toBeInstanceOf(GatewayDrainingError);
  });

  it("surfaces restart text when fallback exhaustion wraps a cleared lane error, keeping fail bookkeeping", async () => {
    const { replyOperation, failMock } = createMockReplyOperation();
    state.runWithModelFallbackMock.mockRejectedValueOnce(
      createTestFallbackSummaryError({
        message: "fallback exhausted",
        attempts: [
          {
            provider: "anthropic",
            model: "claude",
            error: new CommandLaneClearedError("session:main").message,
            reason: "unknown",
          },
        ],
        soonestCooldownExpiry: null,
        cause: new CommandLaneClearedError("session:main"),
      }),
    );

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    const result = await runAgentTurnWithFallback({
      commandBody: "hello",
      followupRun: createFallbackTurnFollowupRun(),
      sessionCtx: {
        Provider: "whatsapp",
        MessageSid: "msg",
      } as unknown as TemplateContext,
      replyOperation,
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

    expect(result.outcome.kind).toBe("rejected");
    if (result.outcome.kind === "rejected") {
      expect(result.outcome.payload.text).toBe(
        "⚠️ Gateway is restarting. Please wait a few seconds and try again.",
      );
    }
    const failCall = requireMockCall(failMock, 0, "reply operation fail");
    expect(failCall[0]).toBe("command_lane_cleared");
    expect(failCall[1]).toBeInstanceOf(CommandLaneClearedError);
  });

  it("stays silent (NO_REPLY) when the reply operation was aborted for restart", async () => {
    const agentEvents = await import("../../infra/agent-events.js");
    const emitAgentEvent = vi.mocked(agentEvents.emitAgentEvent);
    const { replyOperation, failMock } = createMockReplyOperation();
    Object.defineProperty(replyOperation, "result", {
      value: { kind: "aborted", code: "aborted_for_restart" } as const,
      configurable: true,
    });
    state.runEmbeddedAgentMock.mockRejectedValueOnce(
      Object.assign(new Error("aborted"), { name: "AbortError" }),
    );

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    const result = await runAgentTurnWithFallback({
      commandBody: "hello",
      followupRun: createFallbackTurnFollowupRun(),
      sessionCtx: {
        Provider: "whatsapp",
        MessageSid: "msg",
      } as unknown as TemplateContext,
      replyOperation,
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
      isRestartRecoveryArmed: () => true,
    });

    // Reply-operation result already records an aborted-for-restart state;
    // executeAgentTurn surfaces that as an `aborted` outcome directly instead
    // of a silent-token final payload.
    expect(result.outcome.kind).toBe("aborted");
    if (result.outcome.kind === "aborted") {
      expect(result.outcome.reason).toBe("restart");
    }
    expect(failMock).not.toHaveBeenCalled();
    expect(
      emitAgentEvent.mock.calls.some(
        ([event]) =>
          event.stream === "lifecycle" &&
          event.data.phase === "end" &&
          event.data.aborted === true &&
          event.data.stopReason === "restart",
      ),
    ).toBe(true);
  });

  it("preserves restart ownership when an aborted embedded runner resolves normally", async () => {
    const agentEvents = await import("../../infra/agent-events.js");
    const emitAgentEvent = vi.mocked(agentEvents.emitAgentEvent);
    const { replyOperation } = createMockReplyOperation();
    Object.defineProperty(replyOperation, "result", {
      value: { kind: "aborted", code: "aborted_for_restart" } as const,
      configurable: true,
    });
    state.runEmbeddedAgentMock.mockResolvedValueOnce({
      payloads: [],
      meta: {},
    });

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    const result = await runAgentTurnWithFallback({
      commandBody: "hello",
      followupRun: createFallbackTurnFollowupRun(),
      sessionCtx: {
        Provider: "whatsapp",
        MessageSid: "msg",
      } as unknown as TemplateContext,
      replyOperation,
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
      isRestartRecoveryArmed: () => true,
    });

    expect(result).toEqual({
      runId: expect.any(String),
      outcome: { kind: "aborted", reason: "restart" },
    });
    expect(
      emitAgentEvent.mock.calls.some(
        ([event]) =>
          event.stream === "lifecycle" &&
          event.data.phase === "end" &&
          event.data.aborted === true &&
          event.data.stopReason === "restart",
      ),
    ).toBe(true);
  });

  it("uses compact generic copy for raw external chat errors when verbose is off", async () => {
    const agentEvents = await import("../../infra/agent-events.js");
    const emitAgentEvent = vi.mocked(agentEvents.emitAgentEvent);
    state.runEmbeddedAgentMock.mockRejectedValueOnce(
      new Error("INVALID_ARGUMENT: some other failure"),
    );

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    const result = await runAgentTurnWithFallback({
      commandBody: "hello",
      followupRun: createFallbackTurnFollowupRun(),
      sessionCtx: {
        Provider: "whatsapp",
        MessageSid: "msg",
      } as unknown as TemplateContext,
      opts: { runId: "run-provider-failure" } as GetReplyOptions,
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

    expect(result.outcome.kind).toBe("rejected");
    if (result.outcome.kind === "rejected") {
      // An unclassified failure now surfaces deterministic
      // class-specific copy instead of the single generic string.
      expect(result.outcome.payload.text).toBe(TRANSIENT_CODED_FAILURE_TEXT);
      expect(result.outcome.payload.text).not.toBe(GENERIC_RUN_FAILURE_TEXT);
    }
    const terminalFailureEvent = emitAgentEvent.mock.calls
      .map((call) => call[0])
      .find((event) => {
        if (!event || typeof event !== "object") {
          return false;
        }
        const data = (event as { data?: Record<string, unknown> }).data;
        return (
          (event as { runId?: unknown }).runId === "run-provider-failure" &&
          (event as { stream?: unknown }).stream === "lifecycle" &&
          data?.phase === "error" &&
          data.fallbackExhaustedFailure === true
        );
      });
    expect(terminalFailureEvent).toBeDefined();
  });

  it("uses heartbeat failure copy for raw external errors during heartbeat runs", async () => {
    state.runEmbeddedAgentMock.mockRejectedValueOnce(
      new Error('Command lane "main" task timed out after 120000ms'),
    );

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    const result = await runAgentTurnWithFallback({
      ...createMinimalFallbackTurnParams(),
      isHeartbeat: true,
    });

    expect(result.outcome.kind).toBe("rejected");
    if (result.outcome.kind !== "rejected") {
      throw new Error("expected final reply");
    }
    expect(result.outcome.payload.text).toBe(HEARTBEAT_EXTERNAL_RUN_FAILURE_TEXT);
    expect(result.outcome.payload.text).not.toBe(GENERIC_RUN_FAILURE_TEXT);
    expect(result.outcome.payload.text).not.toContain("/new");
  });

  it.each([
    {
      rejection: new Error("CLI exceeded timeout (300s) and was terminated."),
      modeLabel: "overall CLI turn budget" as const,
      routingSubstring: undefined as string | undefined,
      expectedPrefix: "CLI turn",
      expectedDetail: "overall turn limit",
    },
    {
      rejection: new Error("CLI produced no output for 120s and was terminated."),
      modeLabel: "no-output stall" as const,
      routingSubstring: undefined,
      expectedPrefix: "CLI subprocess",
      expectedDetail: "no-output watchdog",
    },
    {
      rejection: new Error(
        "All models failed (2): anthropic/claude-opus-4-7: CLI exceeded timeout (300s) and was terminated. | anthropic/foo: bar",
      ),
      modeLabel: "overall CLI turn budget" as const,
      routingSubstring: "(routing anthropic/claude-opus-4-7)",
      expectedPrefix: "CLI turn",
      expectedDetail: "overall turn limit",
    },
    {
      rejection: new Error("codex-cli/gpt-5.5: CLI exceeded timeout (60s) and was terminated."),
      modeLabel: "overall CLI turn budget" as const,
      routingSubstring: "(routing codex-cli/gpt-5.5)",
      expectedPrefix: "CLI turn",
      expectedDetail: "overall turn limit",
    },
  ])(
    "surfaces CLI subprocess timeout copy instead of generic failure when verbose is off ($modeLabel)",
    async ({ rejection, routingSubstring, expectedPrefix, expectedDetail }) => {
      state.runWithModelFallbackMock.mockRejectedValueOnce(rejection);

      const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
      const result = await runAgentTurnWithFallback({
        ...createMinimalFallbackTurnParams(),
      });

      expect(result.outcome.kind).toBe("rejected");
      if (result.outcome.kind !== "rejected") {
        throw new Error("expected final reply");
      }
      expect(result.outcome.payload.text).not.toBe(GENERIC_RUN_FAILURE_TEXT);
      expect(result.outcome.payload.text).toContain(expectedPrefix);
      expect(result.outcome.payload.text).not.toContain("Claude CLI");
      expect(result.outcome.payload.text).toContain(expectedDetail);
      expect(result.outcome.payload.text).toContain("gateway is unaffected");
      if (routingSubstring) {
        expect(result.outcome.payload.text).toContain(routingSubstring);
      }
    },
  );

  it.each([
    {
      rejection: new Error("codex app-server client closed before turn completed"),
      expected: "connection closed",
    },
    {
      rejection: new Error("codex app-server turn idle timed out waiting for turn/completed"),
      expected: "did not replay the turn automatically",
    },
  ])(
    "surfaces Codex app-server bridge failures instead of generic copy",
    async ({ rejection, expected }) => {
      state.runWithModelFallbackMock.mockRejectedValueOnce(rejection);

      const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
      const result = await runAgentTurnWithFallback({
        ...createMinimalFallbackTurnParams(),
      });

      expect(result.outcome.kind).toBe("rejected");
      if (result.outcome.kind !== "rejected") {
        throw new Error("expected final reply");
      }
      expect(result.outcome.payload.text).not.toBe(GENERIC_RUN_FAILURE_TEXT);
      expect(result.outcome.payload.text).toContain("Codex app-server");
      expect(result.outcome.payload.text).toContain(expected);
    },
  );

  it("forwards sanitized generic errors on external chat channels when verbose is on", async () => {
    state.runEmbeddedAgentMock.mockRejectedValueOnce(
      new Error("INVALID_ARGUMENT: some other failure"),
    );

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    const result = await runAgentTurnWithFallback({
      commandBody: "hello",
      followupRun: createFallbackTurnFollowupRun(),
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
      resolvedVerboseLevel: "on",
    });

    expect(result.outcome.kind).toBe("rejected");
    if (result.outcome.kind === "rejected") {
      expect(result.outcome.payload.text).toBe(
        "⚠️ Agent failed before reply: INVALID_ARGUMENT: some other failure. Please try again, or use /new to start a fresh session.",
      );
    }
  });
});
