// Tests agent runner execution setup, command args, and model fallback routing.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testing as cliBackendsTesting } from "../../agents/cli-backends.test-support.js";
import { FailoverError } from "../../agents/failover-error.js";
import { resolveSessionRuntimeOverrideForProvider } from "../../agents/session-runtime-compat.js";
import { messageOriginCodeCopy } from "../../channels/message/message-origin.js";
import type { SessionEntry } from "../../config/sessions.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { TemplateContext } from "../templating.js";
import { SILENT_REPLY_TOKEN } from "../tokens.js";
import { buildContextOverflowRecoveryText } from "./agent-runner-context-recovery.js";
import {
  MAX_TRANSIENT_BUSY_RETRIES,
  resolveTransientRetryBackoffMs,
} from "./agent-runner-error-handler.js";
import {
  DEFAULT_MODEL_ROUTING_OPTIONS,
  getRunAgentTurnWithFallback,
  createMinimalFallbackTurnParams,
} from "./agent-runner-execution.test-support.fallback.js";
import type { FallbackTurnRunnerParams } from "./agent-runner-execution.test-support.fallback.js";
import {
  setupAgentRunnerExecutionTestState,
  makeTestModel,
} from "./agent-runner-execution.test-support.js";
import { buildEmptyInteractiveReplyPayload } from "./agent-runner-failure-reply.js";
import { computeContextAwareReserveTokensFloor } from "./agent-runner-reserve-tokens.js";

const state = setupAgentRunnerExecutionTestState();

const EMPTY_INTERACTIVE_REPLY_TEXT =
  "I finished the turn, but it did not produce a visible reply. Please try again, or start a new session if this keeps happening.";

describe("resolveSessionRuntimeOverrideForProvider", () => {
  it("honors an explicit OpenClaw override for OpenAI", () => {
    expect(
      resolveSessionRuntimeOverrideForProvider({
        provider: "openai",
        entry: { agentRuntimeOverride: "openclaw" } as SessionEntry,
      }),
    ).toBe("openclaw");
  });

  afterEach(() => {
    cliBackendsTesting.resetDepsForTest();
  });

  it("ignores unsupported session runtime pins", () => {
    expect(
      resolveSessionRuntimeOverrideForProvider({
        provider: "openai",
        entry: { agentRuntimeOverride: "unsupported-runtime" },
      }),
    ).toBeUndefined();
  });

  it.each([
    { provider: "openai", expected: "codex" },
    { provider: "codex", expected: "codex" },
    { provider: "anthropic", expected: undefined },
  ])("resolves Codex runtime compatibility for $provider", ({ provider, expected }) => {
    expect(
      resolveSessionRuntimeOverrideForProvider({
        provider,
        entry: { agentRuntimeOverride: "codex" },
      }),
    ).toBe(expected);
  });

  it("keeps CLI runtime pins only when the runtime serves the selected provider", () => {
    cliBackendsTesting.setDepsForTest({
      resolveRuntimeCliBackends: () => [],
      resolvePluginSetupCliBackend: ({ backend, config }) =>
        backend === "claude-cli" && config
          ? {
              pluginId: "anthropic",
              backend: {
                id: "claude-cli",
                modelProvider: "anthropic",
                config: { command: "claude" },
                bundleMcp: false,
              },
            }
          : undefined,
    });
    const cfg = {
      agents: {
        defaults: {
          cliBackends: {
            "claude-cli": { command: "claude" },
          },
        },
      },
    } as OpenClawConfig;

    expect(
      resolveSessionRuntimeOverrideForProvider({
        provider: "anthropic",
        entry: { agentRuntimeOverride: "claude-cli" },
        cfg,
      }),
    ).toBe("claude-cli");
    expect(
      resolveSessionRuntimeOverrideForProvider({
        provider: "openai",
        entry: { agentRuntimeOverride: "claude-cli" },
        cfg,
      }),
    ).toBeUndefined();
  });
});

describe("computeContextAwareReserveTokensFloor", () => {
  it("returns 100000 for 1M context windows", () => {
    expect(computeContextAwareReserveTokensFloor(1_000_000)).toBe(100_000);
  });

  it("returns 50000 for 200k context windows", () => {
    expect(computeContextAwareReserveTokensFloor(200_000)).toBe(50_000);
  });

  it("returns 35000 for 100k context windows", () => {
    expect(computeContextAwareReserveTokensFloor(100_000)).toBe(35_000);
  });

  it("returns 20000 for context windows below 100k", () => {
    expect(computeContextAwareReserveTokensFloor(99_999)).toBe(20_000);
    expect(computeContextAwareReserveTokensFloor(32_768)).toBe(20_000);
    expect(computeContextAwareReserveTokensFloor(50_000)).toBe(20_000);
  });

  it("returns 20000 for undefined context window", () => {
    expect(computeContextAwareReserveTokensFloor(undefined)).toBe(20_000);
  });

  it("returns 20000 for non-positive context window", () => {
    expect(computeContextAwareReserveTokensFloor(0)).toBe(20_000);
    expect(computeContextAwareReserveTokensFloor(-1)).toBe(20_000);
  });

  it("returns correct tiers at exact boundaries", () => {
    expect(computeContextAwareReserveTokensFloor(100_000)).toBe(35_000);
    expect(computeContextAwareReserveTokensFloor(200_000)).toBe(50_000);
    expect(computeContextAwareReserveTokensFloor(1_000_000)).toBe(100_000);
    expect(computeContextAwareReserveTokensFloor(99_999)).toBe(20_000);
    expect(computeContextAwareReserveTokensFloor(199_999)).toBe(35_000);
    expect(computeContextAwareReserveTokensFloor(999_999)).toBe(50_000);
  });
});

describe("buildEmptyInteractiveReplyPayload", () => {
  const baseParams = {
    isInteractive: true,
    isMessageToolOnly: false,
    hasPendingContinuation: false,
    hasExplicitSilentReply: false,
    hasCommittedDelivery: false,
    hasIntentionalTerminalCompletion: false,
    sessionCtx: {
      Provider: "discord",
      Surface: "discord",
      ChatType: "group",
    },
  } as const;

  it("preserves the default silent policy in group conversations", () => {
    const payload = buildEmptyInteractiveReplyPayload(baseParams);

    expect(payload?.text).toBe(SILENT_REPLY_TOKEN);
    expect(payload?.isError).toBeUndefined();
  });

  it("surfaces the fallback when group silence is explicitly disallowed", () => {
    expect(
      buildEmptyInteractiveReplyPayload({
        ...baseParams,
        cfg: { agents: { defaults: { silentReply: { group: "disallow" } } } },
      }),
    ).toMatchObject({ text: EMPTY_INTERACTIVE_REPLY_TEXT, isError: true });
  });
});

describe("buildContextOverflowRecoveryText", () => {
  it("keeps the generic compaction-buffer hint without heartbeat model evidence", () => {
    const text = buildContextOverflowRecoveryText({
      cfg: {},
      primaryProvider: "openrouter",
      primaryModel: "qwen3.6-plus",
    });

    expect(text).toContain(
      "Try starting a fresh session or using a model with a larger context window.",
    );
    expect(text).not.toContain("heartbeat model bleed");
  });

  it("keeps the preserved-session copy distinct from the reset-conversation copy", () => {
    const text = buildContextOverflowRecoveryText({
      preserveSessionMapping: true,
      cfg: {},
      primaryProvider: "openrouter",
      primaryModel: "qwen3.6-plus",
    });

    expect(text).toContain("I kept this conversation mapped to the current session");
    expect(text).not.toContain("I've reset our conversation to start fresh");
  });

  it("does not use stale heartbeat bleed hints for different explicit runtime refs", () => {
    const text = buildContextOverflowRecoveryText({
      cfg: {
        agents: {
          defaults: {
            heartbeat: { model: "ollama/qwen3.5-9b-32k:latest" },
          },
        },
      },
      primaryProvider: "openrouter",
      primaryModel: "qwen3.6-plus",
      runtimeProvider: "custom",
      runtimeModel: "uncataloged-32k",
      activeSessionEntry: {
        sessionId: "session",
        updatedAt: 1,
        modelProvider: "ollama",
        model: "qwen3.5-9b-32k:latest",
        contextTokens: 32_768,
      },
    });

    expect(text).toContain(
      "Try starting a fresh session or using a model with a larger context window.",
    );
    expect(text).not.toContain("heartbeat model bleed");
  });

  it("points to heartbeat model bleed when the last runtime model matches configured heartbeat.model", () => {
    const text = buildContextOverflowRecoveryText({
      cfg: {
        models: {
          providers: {
            openrouter: {
              baseUrl: "https://openrouter.test",
              models: [makeTestModel("qwen3.6-plus", 1_000_000)],
            },
            ollama: {
              baseUrl: "http://ollama.test",
              models: [makeTestModel("qwen3.5-9b-32k:latest", 32_768)],
            },
          },
        },
        agents: {
          defaults: {
            heartbeat: { model: "ollama/qwen3.5-9b-32k:latest" },
          },
        },
      },
      agentId: "agent",
      primaryProvider: "openrouter",
      primaryModel: "qwen3.6-plus",
      activeSessionEntry: {
        sessionId: "session",
        updatedAt: 1,
        modelProvider: "ollama",
        model: "qwen3.5-9b-32k:latest",
        contextTokens: 32_768,
      },
    });

    expect(text).toContain("ollama/qwen3.5-9b-32k:latest (32k context)");
    expect(text).toContain("openrouter/qwen3.6-plus");
    expect(text).toContain("heartbeat model bleed");
    expect(text).toContain("heartbeat.isolatedSession");
    expect(text).not.toContain("reserveTokensFloor");
  });

  it("uses the stored session context window as the uncataloged runtime model fallback", () => {
    const text = buildContextOverflowRecoveryText({
      cfg: {
        models: {
          providers: {
            openrouter: {
              baseUrl: "https://openrouter.test",
              models: [makeTestModel("qwen3.6-plus", 1_000_000)],
            },
          },
        },
        agents: {
          defaults: {
            heartbeat: { model: "ollama/custom-32k" },
          },
        },
      },
      agentId: "agent",
      primaryProvider: "openrouter",
      primaryModel: "qwen3.6-plus",
      activeSessionEntry: {
        sessionId: "session",
        updatedAt: 1,
        modelProvider: "ollama",
        model: "custom-32k",
        contextTokens: 32_768,
      },
    });

    expect(text).toContain("ollama/custom-32k (32k context)");
    expect(text).not.toContain("ollama/custom-32k (98k context)");
    expect(text).toContain("heartbeat model bleed");
  });

  it("does not blame heartbeat when the cataloged runtime and primary windows are equal", () => {
    const text = buildContextOverflowRecoveryText({
      cfg: {
        models: {
          providers: {
            openrouter: {
              baseUrl: "https://openrouter.test",
              models: [makeTestModel("qwen3.6-plus", 1_000_000)],
            },
            ollama: {
              baseUrl: "http://ollama.test",
              models: [makeTestModel("custom-large", 1_000_000)],
            },
          },
        },
        agents: {
          defaults: {
            heartbeat: { model: "ollama/custom-large" },
          },
        },
      },
      agentId: "agent",
      primaryProvider: "openrouter",
      primaryModel: "qwen3.6-plus",
      activeSessionEntry: {
        sessionId: "session",
        updatedAt: 1,
        modelProvider: "ollama",
        model: "custom-large",
        contextTokens: 1_000_000,
      },
    });

    expect(text).not.toContain("heartbeat model bleed");
  });

  it("does not blame heartbeat when the smaller runtime model is not the configured heartbeat model", () => {
    const text = buildContextOverflowRecoveryText({
      cfg: {
        agents: {
          defaults: {
            heartbeat: { model: "ollama/qwen3.5-9b-32k:latest" },
          },
        },
      },
      primaryProvider: "openrouter",
      primaryModel: "qwen3.6-plus",
      activeSessionEntry: {
        sessionId: "session",
        updatedAt: 1,
        modelProvider: "anthropic",
        model: "claude-haiku-4-5",
        contextTokens: 32_768,
      },
    });

    expect(text).not.toContain("heartbeat model bleed");
  });
});

describe("resolveTransientRetryBackoffMs", () => {
  it("grows exponentially with base 5s, doubling, capped at 60s/step (un-jittered upper bound)", () => {
    // rng()→1 yields just under the full `temp` (half fixed + floor(~1 * half)).
    // Integer flooring means the max is temp-1, so assert a tight window.
    const max = () => 0.999_999;
    const near = (actual: number, temp: number) => {
      expect(actual).toBeGreaterThanOrEqual(temp - 2);
      expect(actual).toBeLessThanOrEqual(temp);
    };
    near(resolveTransientRetryBackoffMs(0, max), 5_000);
    near(resolveTransientRetryBackoffMs(1, max), 10_000);
    near(resolveTransientRetryBackoffMs(2, max), 20_000);
    near(resolveTransientRetryBackoffMs(3, max), 40_000);
    // attempt 4: 5s*2^4 = 80s, capped to 60s.
    near(resolveTransientRetryBackoffMs(4, max), 60_000);
    near(resolveTransientRetryBackoffMs(5, max), 60_000);
  });

  it("applies equal jitter: never fires before half the step (no early re-trip of the limiter)", () => {
    // rng()=0 yields exactly the fixed half — the minimum possible delay.
    const min = () => 0;
    expect(resolveTransientRetryBackoffMs(0, min)).toBe(2_500); // half of 5s
    expect(resolveTransientRetryBackoffMs(1, min)).toBe(5_000); // half of 10s
    expect(resolveTransientRetryBackoffMs(4, min)).toBe(30_000); // half of capped 60s
  });

  it("keeps every jittered value within [half, full] of the un-jittered step", () => {
    for (const attempt of [0, 1, 2, 3, 4, 5]) {
      const lo = resolveTransientRetryBackoffMs(attempt, () => 0);
      const hi = resolveTransientRetryBackoffMs(attempt, () => 0.999_999);
      for (const frac of [0.1, 0.5, 0.9]) {
        const v = resolveTransientRetryBackoffMs(attempt, () => frac);
        expect(v).toBeGreaterThanOrEqual(lo);
        expect(v).toBeLessThanOrEqual(hi);
      }
    }
  });

  it("retries up to 5 times for a robust recovery window", () => {
    expect(MAX_TRANSIENT_BUSY_RETRIES).toBe(5);
  });
});

describe("runAgentTurnWithFallback — contextual coded copy", () => {
  beforeEach(() => {
    state.runEmbeddedAgentMock.mockReset();
    state.runWithModelFallbackMock.mockReset();
    state.isInternalMessageChannelMock.mockReset();
    state.isInternalMessageChannelMock.mockReturnValue(false);
    state.runWithModelFallbackMock.mockImplementation(async (params: FallbackTurnRunnerParams) => ({
      result: await params.run("anthropic", "claude", DEFAULT_MODEL_ROUTING_OPTIONS),
      provider: "anthropic",
      model: "claude",
      attempts: [],
    }));
  });

  const directCtx = {
    Provider: "discord",
    Surface: "discord",
    ChatType: "direct",
    MessageSid: "msg",
  } as unknown as TemplateContext;
  const groupCtx = {
    Provider: "discord",
    Surface: "discord",
    ChatType: "group",
    GroupSubject: "agent group",
    GroupChannel: "#general",
    MessageSid: "msg",
  } as unknown as TemplateContext;

  async function runFailure(
    err: unknown,
    sessionCtx: TemplateContext,
  ): Promise<string | undefined> {
    state.runEmbeddedAgentMock.mockRejectedValueOnce(err);
    const runAgentTurnWithFallback = await getRunAgentTurnWithFallback();
    const result = await runAgentTurnWithFallback(createMinimalFallbackTurnParams({ sessionCtx }));
    return result.outcome.kind === "rejected" ? result.outcome.payload.text : undefined;
  }

  const runDirectFailure = (err: unknown) => runFailure(err, directCtx);

  it("surfaces the malformed-history class for a format failure in a DM", async () => {
    const text = await runDirectFailure(
      new FailoverError("provider rejected the request schema", { reason: "format" }),
    );
    expect(text).toBe(messageOriginCodeCopy("provider_malformed_history"));
  });

  it("downgrades a would-auto-retry class to the terminal transient copy at exhaustion", async () => {
    // A server_error is provider_upstream_5xx (will_auto_retry), but this path
    // runs only after retries are exhausted, so the "retrying automatically"
    // copy would be a stale lie — it must downgrade to the terminal class.
    const text = await runDirectFailure(
      new FailoverError("bad gateway", { reason: "server_error", status: 502 }),
    );
    expect(text).toBe(messageOriginCodeCopy("agent_failed_transient_after_retries"));
    expect(text).not.toBe(messageOriginCodeCopy("provider_upstream_5xx"));
  });

  it("surfaces the transient class for an unclassified failure in a DM", async () => {
    const text = await runDirectFailure(
      new Error("openai/gpt-5.5 ended with an incomplete terminal response"),
    );
    expect(text).toBe(messageOriginCodeCopy("agent_failed_transient_after_retries"));
  });

  it("stays silent in a group chat with default policy (group silence preserved)", async () => {
    const text = await runFailure(
      new Error("openai/gpt-5.5 ended with an incomplete terminal response"),
      groupCtx,
    );
    expect(text).toBe(SILENT_REPLY_TOKEN);
  });

  it("is deterministic — the same failure class yields the same copy across calls", async () => {
    const first = await runDirectFailure(
      new FailoverError("provider rejected the request schema", { reason: "format" }),
    );
    const second = await runDirectFailure(
      new FailoverError("provider rejected the request schema", { reason: "format" }),
    );
    expect(first).toBe(messageOriginCodeCopy("provider_malformed_history"));
    expect(second).toBe(first);
  });
});
