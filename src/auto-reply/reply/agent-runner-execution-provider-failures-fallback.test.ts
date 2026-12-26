import { describe, expect, it, vi } from "vitest";
import { formatBillingErrorMessage } from "../../agents/embedded-agent-helpers.js";
import { FailoverError } from "../../agents/failover-error.js";
import { getReplyPayloadGatewayFailure } from "../reply-payload.js";
import type { TemplateContext } from "../templating.js";
import { SILENT_REPLY_TOKEN } from "../tokens.js";
import { MAX_TRANSIENT_BUSY_RETRIES } from "./agent-runner-error-handler.js";
import {
  DEFAULT_MODEL_ROUTING_OPTIONS,
  getRunAgentTurnWithFallback,
  createFallbackTurnFollowupRun,
  createMinimalFallbackTurnParams,
  type FallbackTurnRunnerParams,
} from "./agent-runner-execution.test-support.fallback.js";
import {
  PROVIDER_AUTHENTICATION_ERROR_USER_MESSAGE,
  PROVIDER_RATE_LIMIT_OR_QUOTA_ERROR_USER_MESSAGE,
  PROVIDER_INTERNAL_ERROR_USER_MESSAGE,
  setupAgentRunnerExecutionTestState,
  GENERIC_RUN_FAILURE_TEXT,
  TRANSIENT_CODED_FAILURE_TEXT,
  NON_DIRECT_FAILURE_SURFACE_CASES,
  createNonDirectFailureSessionCtx,
  createMockTypingSignaler,
} from "./agent-runner-execution.test-support.js";

const state = setupAgentRunnerExecutionTestState();

// Pure-transient (edge-block) 429s carry no soonestCooldownExpiry: the retry
// chain rides them out instead of surfacing an immediate cooldown countdown.
function makePureTransientSummaryError(): Error {
  return Object.assign(
    new Error(
      "All models failed (2): boon-llm-gateway/claude-opus-4-6: 429 (rate_limit) | " +
        "boon-llm-gateway/claude-sonnet-4-6: 429 (rate_limit)",
    ),
    {
      // Real FallbackSummaryError values are FailoverError instances (model-fallback-attempt.ts);
      // isFallbackSummaryError requires isFailoverError(err), which checks name + a string reason.
      name: "FailoverError",
      reason: "rate_limit",
      attempts: [
        {
          provider: "boon-llm-gateway",
          model: "claude-opus-4-6",
          error: "429 <!doctype html><html><title>Blocked</title></html>",
          reason: "rate_limit",
          status: 429,
        },
        {
          provider: "boon-llm-gateway",
          model: "claude-sonnet-4-6",
          error: "429 <!doctype html><html><title>Blocked</title></html>",
          reason: "rate_limit",
          status: 429,
        },
      ],
      soonestCooldownExpiry: null,
    },
  );
}

describe("runAgentTurnWithFallback: provider failures", () => {
  it("auto-recovers after a transient edge block: retries the chain and succeeds without surfacing an error", async () => {
    vi.useFakeTimers();
    try {
      // First two full-chain attempts exhaust on a pure-transient (edge-block)
      // 429; the third succeeds. The user should never see a failure.
      state.runWithModelFallbackMock
        .mockRejectedValueOnce(makePureTransientSummaryError())
        .mockRejectedValueOnce(makePureTransientSummaryError())
        .mockImplementationOnce(async (params: FallbackTurnRunnerParams) => ({
          result: await params.run(
            "boon-llm-gateway",
            "claude-opus-4-6",
            DEFAULT_MODEL_ROUTING_OPTIONS,
          ),
          provider: "boon-llm-gateway",
          model: "claude-opus-4-6",
          attempts: [],
        }));
      state.runEmbeddedAgentMock.mockResolvedValueOnce({
        payloads: [{ text: "recovered reply" }],
        meta: {},
      });

      const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
      const resultPromise = runAgentTurnWithFallback({
        ...createMinimalFallbackTurnParams({ followupRun: createFallbackTurnFollowupRun() }),
        sessionKey: "main",
        getActiveSessionEntry: () => undefined,
      });
      // A bounded advance, not runAllTimersAsync: the plugin terminal-event-
      // handler wait (src/plugins/host-hook-runtime.ts) races a real settle
      // against its own 5s safety timeout and clears the loser, which the
      // fake clock's loop-detection (sinonjs/fake-timers#250) can
      // misidentify as never-ending. Two retries max 5_000ms + 10_000ms.
      await vi.advanceTimersByTimeAsync(20_000);
      const result = await resultPromise;

      expect(state.runWithModelFallbackMock).toHaveBeenCalledTimes(3);
      expect(result.outcome.kind).toBe("settled");
    } finally {
      vi.useRealTimers();
    }
  });

  it("surfaces a generic, non-revealing busy message after retries are exhausted", async () => {
    vi.useFakeTimers();
    try {
      // Every attempt (initial + MAX_TRANSIENT_BUSY_RETRIES) exhausts.
      state.runWithModelFallbackMock.mockRejectedValue(makePureTransientSummaryError());

      const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
      const resultPromise = runAgentTurnWithFallback({
        ...createMinimalFallbackTurnParams({ followupRun: createFallbackTurnFollowupRun() }),
        sessionKey: "main",
        getActiveSessionEntry: () => undefined,
      });
      await vi.runAllTimersAsync();
      const result = await resultPromise;

      // Initial attempt + MAX_TRANSIENT_BUSY_RETRIES backoff retries.
      expect(state.runWithModelFallbackMock).toHaveBeenCalledTimes(1 + MAX_TRANSIENT_BUSY_RETRIES);
      expect(result.outcome.kind).toBe("rejected");
      if (result.outcome.kind === "rejected") {
        const text = result.outcome.payload.text ?? "";
        expect(text).toBe(
          "⚠️ The AI service is briefly busy — retrying automatically… If it persists, please try again in a few minutes.",
        );
        // Must NOT divulge the underlying cause (LLM rate-limit vs WAF vs Render edge).
        expect(text).not.toMatch(/rate.?limit/i);
        expect(text).not.toContain("429");
        expect(text).not.toMatch(/blocked|cloudflare|render|gateway|waf/i);
        expect(text).not.toContain("All models");
        expect(text).not.toContain("boon-llm-gateway");
        // Terminal: the "retrying automatically" class is downgraded, never claimed.
        expect(getReplyPayloadGatewayFailure(result.outcome.payload)).toEqual({
          code: "agent_failed_transient_after_retries",
          retryAffordance: "user_can_retry",
        });
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("rides out an edge block that classifies as timeout (HTML body), not just rate_limit", async () => {
    vi.useFakeTimers();
    try {
      // Post-fix shape: an edge/WAF HTML 429 now classifies as `timeout`, but
      // the preserved HTML body still marks it as a pure-transient edge block
      // worth riding out. Two exhaustions then a recovery — no surfaced error.
      const makeTimeoutEdgeBlockError = () =>
        Object.assign(new Error("All models failed (2)"), {
          name: "FailoverError",
          reason: "timeout",
          attempts: [
            {
              provider: "boon-llm-gateway",
              model: "claude-opus-4-6",
              error: "429 <!doctype html><html><title>Blocked</title></html>",
              reason: "timeout",
              status: 408,
            },
            {
              provider: "boon-llm-gateway",
              model: "claude-sonnet-4-6",
              error: "429 <!doctype html><html><title>Blocked</title></html>",
              reason: "timeout",
              status: 408,
            },
          ],
          soonestCooldownExpiry: null,
        });
      state.runWithModelFallbackMock
        .mockRejectedValueOnce(makeTimeoutEdgeBlockError())
        .mockRejectedValueOnce(makeTimeoutEdgeBlockError())
        .mockImplementationOnce(async (params: FallbackTurnRunnerParams) => ({
          result: await params.run(
            "boon-llm-gateway",
            "claude-opus-4-6",
            DEFAULT_MODEL_ROUTING_OPTIONS,
          ),
          provider: "boon-llm-gateway",
          model: "claude-opus-4-6",
          attempts: [],
        }));
      state.runEmbeddedAgentMock.mockResolvedValueOnce({
        payloads: [{ text: "recovered reply" }],
        meta: {},
      });

      const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
      const resultPromise = runAgentTurnWithFallback({
        ...createMinimalFallbackTurnParams({ followupRun: createFallbackTurnFollowupRun() }),
        sessionKey: "main",
        getActiveSessionEntry: () => undefined,
      });
      await vi.runAllTimersAsync();
      const result = await resultPromise;

      expect(state.runWithModelFallbackMock).toHaveBeenCalledTimes(3);
      expect(result.outcome.kind).toBe("settled");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does NOT ride out a genuine model timeout with no HTML body — surfaces once", async () => {
    vi.useFakeTimers();
    try {
      // A real model idle/timeout (no HTML edge body) must not be swept into the
      // long edge-block backoff loop. It surfaces on the first exhaustion.
      const err = Object.assign(new Error("All models failed (1)"), {
        name: "FallbackSummaryError",
        attempts: [
          {
            provider: "anthropic",
            model: "claude",
            error: "LLM request timed out.",
            reason: "timeout",
            status: 408,
          },
        ],
        soonestCooldownExpiry: null,
      });
      state.runWithModelFallbackMock.mockRejectedValue(err);

      const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
      const resultPromise = runAgentTurnWithFallback({
        ...createMinimalFallbackTurnParams({ followupRun: createFallbackTurnFollowupRun() }),
        sessionKey: "main",
        getActiveSessionEntry: () => undefined,
      });
      await vi.runAllTimersAsync();
      const result = await resultPromise;

      expect(state.runWithModelFallbackMock).toHaveBeenCalledTimes(1);
      expect(result.outcome.kind).toBe("rejected");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does NOT auto-retry when a real cooldown expiry is known — surfaces the countdown immediately", async () => {
    vi.useFakeTimers();
    try {
      // A genuine provider rate-limit with a known cooldown: retrying is futile
      // and would hide the countdown. Should surface once, no backoff retries.
      const err = Object.assign(new Error("All models failed (1)"), {
        name: "FailoverError",
        reason: "rate_limit",
        attempts: [
          {
            provider: "anthropic",
            model: "claude",
            error: "429",
            reason: "rate_limit",
            status: 429,
          },
        ],
        soonestCooldownExpiry: Date.now() + 30_000,
      });
      state.runWithModelFallbackMock.mockRejectedValue(err);

      const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
      const resultPromise = runAgentTurnWithFallback({
        ...createMinimalFallbackTurnParams({ followupRun: createFallbackTurnFollowupRun() }),
        sessionKey: "main",
        getActiveSessionEntry: () => undefined,
      });
      await vi.runAllTimersAsync();
      const result = await resultPromise;

      expect(state.runWithModelFallbackMock).toHaveBeenCalledTimes(1);
      expect(result.outcome.kind).toBe("rejected");
      if (result.outcome.kind === "rejected") {
        expect(result.outcome.payload.text ?? "").toMatch(/ready in ~\d+s/);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(NON_DIRECT_FAILURE_SURFACE_CASES)(
    "keeps raw runner failure boilerplate out of $label chats",
    async (testCase) => {
      state.runEmbeddedAgentMock.mockRejectedValueOnce(
        new Error("openai/gpt-5.5 ended with an incomplete terminal response"),
      );

      const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
      const result = await runAgentTurnWithFallback(
        createMinimalFallbackTurnParams({
          sessionCtx: createNonDirectFailureSessionCtx(testCase),
        }),
      );

      expect(result.outcome.kind).toBe("rejected");
      if (result.outcome.kind === "rejected") {
        expect(result.outcome.payload.text).toBe(SILENT_REPLY_TOKEN);
      }
    },
  );

  it.each(["group", "channel"] as const)(
    "surfaces raw runner failure copy in Discord %s chats when silentReply.group is set to disallow",
    async (chatType) => {
      state.runEmbeddedAgentMock.mockRejectedValueOnce(
        new Error("openai/gpt-5.5 ended with an incomplete terminal response"),
      );

      const followupRun = createFallbackTurnFollowupRun();
      followupRun.run.config = {
        agents: {
          defaults: {
            silentReply: { group: "disallow" },
          },
        },
      };

      const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
      const result = await runAgentTurnWithFallback(
        createMinimalFallbackTurnParams({
          followupRun,
          sessionCtx: {
            Provider: "discord",
            Surface: "discord",
            ChatType: chatType,
            GroupSubject: "agent group",
            GroupChannel: "#general",
            MessageSid: "msg",
          } as unknown as TemplateContext,
        }),
      );

      expect(result.outcome.kind).toBe("rejected");
      if (result.outcome.kind === "rejected") {
        // disallow policy surfaces the failure in groups; this makes that
        // surfaced text the deterministic coded copy, not the generic string.
        expect(result.outcome.payload.text).not.toBe(SILENT_REPLY_TOKEN);
        expect(result.outcome.payload.text).toBe(TRANSIENT_CODED_FAILURE_TEXT);
      }
    },
  );

  it("surfaces raw runner failure copy when per-surface silentReply.group is set to disallow", async () => {
    state.runEmbeddedAgentMock.mockRejectedValueOnce(
      new Error("openai/gpt-5.5 ended with an incomplete terminal response"),
    );

    const followupRun = createFallbackTurnFollowupRun();
    followupRun.run.config = {
      agents: {
        defaults: {
          silentReply: { group: "allow" },
        },
      },
      surfaces: {
        discord: {
          silentReply: { group: "disallow" },
        },
      },
    };

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    const result = await runAgentTurnWithFallback(
      createMinimalFallbackTurnParams({
        followupRun,
        sessionCtx: {
          Provider: "discord",
          Surface: "discord",
          ChatType: "group",
          GroupSubject: "agent group",
          GroupChannel: "#general",
          MessageSid: "msg",
        } as unknown as TemplateContext,
      }),
    );

    expect(result.outcome.kind).toBe("rejected");
    if (result.outcome.kind === "rejected") {
      // Per-surface disallow surfaces the failure; this makes it coded.
      expect(result.outcome.payload.text).toBe(TRANSIENT_CODED_FAILURE_TEXT);
    }
  });

  it.each(NON_DIRECT_FAILURE_SURFACE_CASES)(
    "keeps default silent behavior in $label chats when silentReply policy is unset",
    async (testCase) => {
      state.runEmbeddedAgentMock.mockRejectedValueOnce(
        new Error("openai/gpt-5.5 ended with an incomplete terminal response"),
      );

      const followupRun = createFallbackTurnFollowupRun();
      followupRun.run.config = {};

      const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
      const result = await runAgentTurnWithFallback(
        createMinimalFallbackTurnParams({
          followupRun,
          sessionCtx: createNonDirectFailureSessionCtx(testCase),
        }),
      );

      expect(result.outcome.kind).toBe("rejected");
      if (result.outcome.kind === "rejected") {
        expect(result.outcome.payload.text).toBe(SILENT_REPLY_TOKEN);
      }
    },
  );

  it.each(NON_DIRECT_FAILURE_SURFACE_CASES)(
    "keeps classified non-transient failures visible in $label chats",
    async (testCase) => {
      state.runEmbeddedAgentMock.mockRejectedValueOnce(
        new Error('No API key found for provider "openai"'),
      );

      const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
      const result = await runAgentTurnWithFallback(
        createMinimalFallbackTurnParams({
          sessionCtx: createNonDirectFailureSessionCtx(testCase),
        }),
      );

      expect(result.outcome.kind).toBe("rejected");
      if (result.outcome.kind === "rejected") {
        expect(result.outcome.payload.text).not.toBe(SILENT_REPLY_TOKEN);
        expect(result.outcome.payload.text).toContain('Missing API key for provider "openai"');
      }
    },
  );

  it.each(NON_DIRECT_FAILURE_SURFACE_CASES)(
    "surfaces provider authentication failures in $label chats",
    async (testCase) => {
      const rawError =
        "unexpected status 401 Unauthorized: Missing bearer or basic authentication in header, url: https://api.openai.com/v1/responses";
      state.runEmbeddedAgentMock.mockRejectedValueOnce(
        new FailoverError("LLM request unauthorized.", {
          reason: "auth",
          provider: "openai",
          model: "gpt-5.5",
          status: 401,
          rawError,
        }),
      );

      const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
      const result = await runAgentTurnWithFallback(
        createMinimalFallbackTurnParams({
          sessionCtx: createNonDirectFailureSessionCtx(testCase),
        }),
      );

      expect(result.outcome.kind).toBe("rejected");
      if (result.outcome.kind === "rejected") {
        expect(result.outcome.payload.isError).toBe(true);
        expect(result.outcome.payload.text).toBe(PROVIDER_AUTHENTICATION_ERROR_USER_MESSAGE);
        expect(result.outcome.payload.text).not.toBe(SILENT_REPLY_TOKEN);
        expect(result.outcome.payload.text).not.toContain(rawError);
      }
    },
  );

  it.each(NON_DIRECT_FAILURE_SURFACE_CASES)(
    "surfaces transient-busy fallback copy in $label chats",
    async (testCase) => {
      state.runEmbeddedAgentMock.mockRejectedValueOnce(new Error("429 rate limit exceeded"));

      const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
      const result = await runAgentTurnWithFallback(
        createMinimalFallbackTurnParams({
          sessionCtx: createNonDirectFailureSessionCtx(testCase),
        }),
      );

      expect(result.outcome.kind).toBe("rejected");
      if (result.outcome.kind === "rejected") {
        expect(result.outcome.payload.isError).toBe(true);
        expect(result.outcome.payload.text).not.toBe(SILENT_REPLY_TOKEN);
        // Fork (#28): a bare 429 with no fallback summary and no known cooldown
        // is treated as an unexplained transient edge block, so the honest
        // "briefly busy" copy is surfaced instead of "rate-limited".
        expect(result.outcome.payload.text).toContain("briefly busy");
      }
    },
  );

  it.each(NON_DIRECT_FAILURE_SURFACE_CASES)(
    "surfaces overloaded fallback copy in $label chats",
    async (testCase) => {
      state.runEmbeddedAgentMock.mockRejectedValueOnce(new Error("model is overloaded"));

      const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
      const result = await runAgentTurnWithFallback(
        createMinimalFallbackTurnParams({
          sessionCtx: createNonDirectFailureSessionCtx(testCase),
        }),
      );

      expect(result.outcome.kind).toBe("rejected");
      if (result.outcome.kind === "rejected") {
        expect(result.outcome.payload.isError).toBe(true);
        expect(result.outcome.payload.text).not.toBe(SILENT_REPLY_TOKEN);
        expect(result.outcome.payload.text).toContain("overloaded");
      }
    },
  );

  it("surfaces transient-busy fallback copy in Discord group chats when silentReply.group is disallow", async () => {
    state.runEmbeddedAgentMock.mockRejectedValueOnce(new Error("429 rate limit exceeded"));

    const followupRun = createFallbackTurnFollowupRun();
    followupRun.run.config = {
      agents: {
        defaults: {
          silentReply: { group: "disallow" },
        },
      },
    };

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    const result = await runAgentTurnWithFallback(
      createMinimalFallbackTurnParams({
        followupRun,
        sessionCtx: {
          Provider: "discord",
          Surface: "discord",
          ChatType: "group",
          GroupSubject: "agent group",
          GroupChannel: "#general",
          MessageSid: "msg",
        } as unknown as TemplateContext,
      }),
    );

    expect(result.outcome.kind).toBe("rejected");
    if (result.outcome.kind === "rejected") {
      expect(result.outcome.payload.isError).toBe(true);
      expect(result.outcome.payload.text).not.toBe(SILENT_REPLY_TOKEN);
      // Fork (#28): bare 429 → honest "briefly busy" copy, not "rate-limited".
      expect(result.outcome.payload.text).toContain("briefly busy");
    }
  });

  it("uses compact generic copy for raw runner failures in normal Discord direct chats", async () => {
    state.runEmbeddedAgentMock.mockRejectedValueOnce(
      new Error("openai/gpt-5.5 ended with an incomplete terminal response"),
    );

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    const result = await runAgentTurnWithFallback(
      createMinimalFallbackTurnParams({
        sessionCtx: {
          Provider: "discord",
          Surface: "discord",
          ChatType: "direct",
          MessageSid: "msg",
        } as unknown as TemplateContext,
      }),
    );

    expect(result.outcome.kind).toBe("rejected");
    if (result.outcome.kind === "rejected") {
      // DM surfaces the deterministic coded copy for this class.
      expect(result.outcome.payload.text).toBe(TRANSIENT_CODED_FAILURE_TEXT);
      expect(result.outcome.payload.text).not.toBe(GENERIC_RUN_FAILURE_TEXT);
    }
  });

  it("keeps raw runner failure guidance visible in verbose Discord direct chats", async () => {
    state.runEmbeddedAgentMock.mockRejectedValueOnce(
      new Error("openai/gpt-5.5 ended with an incomplete terminal response"),
    );

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    const result = await runAgentTurnWithFallback({
      ...createMinimalFallbackTurnParams({
        sessionCtx: {
          Provider: "discord",
          Surface: "discord",
          ChatType: "direct",
          MessageSid: "msg",
        } as unknown as TemplateContext,
      }),
      resolvedVerboseLevel: "on",
    });

    expect(result.outcome.kind).toBe("rejected");
    if (result.outcome.kind === "rejected") {
      expect(result.outcome.payload.text).toContain("Agent failed before reply");
      expect(result.outcome.payload.text).toContain("incomplete terminal response");
    }
  });

  it("surfaces provider quota guidance for generic HTTP 429 failures before reply", async () => {
    const error = new Error(
      "Something went wrong while processing your request. Please try again.",
    );
    Object.assign(error, { status: 429 });
    state.runEmbeddedAgentMock.mockRejectedValueOnce(error);

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    const result = await runAgentTurnWithFallback(
      createMinimalFallbackTurnParams({
        sessionCtx: {
          Provider: "discord",
          Surface: "discord",
          ChatType: "direct",
          MessageSid: "msg",
        } as unknown as TemplateContext,
      }),
    );

    expect(result.outcome.kind).toBe("rejected");
    if (result.outcome.kind === "rejected") {
      expect(result.outcome.payload.text).toBe(PROVIDER_RATE_LIMIT_OR_QUOTA_ERROR_USER_MESSAGE);
      expect(result.outcome.payload.text).not.toBe(GENERIC_RUN_FAILURE_TEXT);
    }
  });

  it("surfaces provider internal errors without session reset guidance before reply", async () => {
    state.runEmbeddedAgentMock.mockRejectedValueOnce(
      new FailoverError(
        "The AI service returned an internal error. Please try again in a moment.",
        {
          reason: "server_error",
          provider: "fyapis",
          model: "gpt-5.5",
          status: 500,
        },
      ),
    );

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    const result = await runAgentTurnWithFallback(
      createMinimalFallbackTurnParams({
        sessionCtx: {
          Provider: "telegram",
          Surface: "telegram",
          ChatType: "direct",
          MessageSid: "msg",
        } as unknown as TemplateContext,
      }),
    );

    expect(result.outcome.kind).toBe("rejected");
    if (result.outcome.kind === "rejected") {
      expect(result.outcome.payload.text).toBe(PROVIDER_INTERNAL_ERROR_USER_MESSAGE);
      expect(result.outcome.payload.text).not.toContain("/new");
      expect(result.outcome.payload.text).not.toBe(GENERIC_RUN_FAILURE_TEXT);
    }
  });

  it("surfaces billing guidance for Volcengine Coding Plan subscription failures before reply", async () => {
    state.runEmbeddedAgentMock.mockRejectedValueOnce(
      new Error(
        'HTTP 400 Bad Request: {"error":{"code":"InvalidSubscription","message":"Your account does not have a valid CodingPlan subscription, or your subscription has expired."}}',
      ),
    );

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    const result = await runAgentTurnWithFallback(
      createMinimalFallbackTurnParams({
        sessionCtx: {
          Provider: "discord",
          Surface: "discord",
          ChatType: "direct",
          MessageSid: "msg",
        } as unknown as TemplateContext,
      }),
    );

    expect(result.outcome.kind).toBe("rejected");
    if (result.outcome.kind === "rejected") {
      expect(result.outcome.payload.text).toContain("out of Boon Agent tokens");
      expect(result.outcome.payload.text).not.toBe(GENERIC_RUN_FAILURE_TEXT);
    }
  });

  it("shows Boon top-up billing copy for OAuth failover errors", async () => {
    state.runEmbeddedAgentMock.mockRejectedValueOnce(
      new FailoverError(formatBillingErrorMessage("Anthropic", "claude-sonnet-4-5", "oauth"), {
        reason: "billing",
        provider: "Anthropic",
        model: "claude-sonnet-4-5",
        authMode: "oauth",
      }),
    );

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    const result = await runAgentTurnWithFallback(createMinimalFallbackTurnParams());

    expect(result.outcome.kind).toBe("rejected");
    if (result.outcome.kind === "rejected") {
      // Boon fork: all billing failures point at the Boon billing page, never
      // provider-API-key wording.
      expect(result.outcome.payload.text).toContain("out of Boon Agent tokens");
      expect(result.outcome.payload.text).toContain("app.getboon.ai/billing?open=agent");
      expect(result.outcome.payload.text).not.toContain("API key");
    }
  });

  it("shows Boon top-up billing copy after fallback exhaustion", async () => {
    state.runWithModelFallbackMock.mockRejectedValueOnce(
      Object.assign(new Error("All models failed (1): openai/gpt-5.5: billing"), {
        name: "FailoverError",
        reason: "billing",
        attempts: [
          {
            provider: "openai",
            model: "gpt-5.5",
            error: "billing",
            reason: "billing",
            authMode: "oauth",
          },
        ],
        soonestCooldownExpiry: null,
      }),
    );

    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    const result = await runAgentTurnWithFallback(createMinimalFallbackTurnParams());

    expect(result.outcome.kind).toBe("rejected");
    if (result.outcome.kind === "rejected") {
      expect(result.outcome.payload.text).toContain("out of Boon Agent tokens");
      expect(result.outcome.payload.text).toContain("app.getboon.ai/billing?open=agent");
      expect(result.outcome.payload.text).not.toContain("API key");
    }
  });

  it("formats raw Codex API payloads before forwarding verbose external errors", async () => {
    state.runEmbeddedAgentMock.mockRejectedValueOnce(
      new Error(
        'Codex error: {"type":"error","error":{"type":"server_error","message":"Something exploded"},"sequence_number":2}',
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
      resolvedVerboseLevel: "on",
    });

    expect(result.outcome.kind).toBe("rejected");
    if (result.outcome.kind === "rejected") {
      expect(result.outcome.payload.text).toBe(
        "⚠️ Agent failed before reply: LLM error server_error: Something exploded. Please try again, or use /new to start a fresh session.",
      );
    }
  });
});
