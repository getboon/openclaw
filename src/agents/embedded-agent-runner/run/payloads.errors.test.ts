// Error payload tests cover provider error sanitization (raw JSON/overloaded
// payload redaction, synthetic completion text, compact tool-error
// fallback) and non-mutating/sessions_spawn tool-error suppression. Exec/
// tool raw-metadata formatting, recovered-tool status badges, and
// verbose-detail gating live in payloads.tool-error-formatting.test.ts.
import type { AssistantMessage } from "openclaw/plugin-sdk/llm";
import { describe, expect, it, vi } from "vitest";
// Classification fixtures here exercise message/status tables. Provider-attributed
// structured signals otherwise cross the plugin-consult gate and cold-materialize
// the full bundled provider runtime, timing the unit test out under CI load
// (src/agents/CLAUDE.md: no full-runtime cold loads for table coverage).
vi.mock("../../../plugins/provider-hook-runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../plugins/provider-hook-runtime.js")>();
  return {
    ...actual,
    resolveProviderHookPlugin: () => undefined,
    resolveProviderPluginsForHooks: () => [],
  };
});

import { getReplyPayloadMetadata } from "../../../auto-reply/reply-payload.js";
import { formatBillingErrorMessage } from "../../embedded-agent-helpers.js";
import { makeAssistantMessageFixture } from "../../test-helpers/assistant-message-fixtures.js";
import {
  buildPayloads,
  expectSinglePayloadText,
  expectSingleToolErrorPayload,
} from "./payloads.test-helpers.js";

describe("buildEmbeddedRunPayloads", () => {
  const OVERLOADED_FALLBACK_TEXT =
    "The AI service is temporarily overloaded. Please try again in a moment.";
  const REDACTED_TEST_MODEL_FAILURE_TEXT = "⚠️ openai/test-model request failed.";
  const errorJson =
    '{"type":"error","error":{"details":null,"type":"overloaded_error","message":"Overloaded"},"request_id":"req_011CX7DwS7tSvggaNHmefwWg"}';
  const errorJsonPretty = `{
  "type": "error",
  "error": {
    "details": null,
    "type": "overloaded_error",
    "message": "Overloaded"
  },
  "request_id": "req_011CX7DwS7tSvggaNHmefwWg"
}`;
  const makeAssistant = (overrides: Partial<AssistantMessage>): AssistantMessage =>
    // Default to an overloaded provider error so each test can override only
    // the assistant fields relevant to user-visible payload sanitization.
    makeAssistantMessageFixture({
      errorMessage: errorJson,
      content: [{ type: "text", text: errorJson }],
      ...overrides,
    });
  const makeStoppedAssistant = () =>
    makeAssistant({
      stopReason: "stop",
      errorMessage: undefined,
      content: [],
    });

  const expectOverloadedFallback = (payloads: ReturnType<typeof buildPayloads>) => {
    // Overloaded JSON is normalized into stable copy rather than replayed as a
    // raw provider object.
    expect(payloads).toHaveLength(1);
    expect(payloads[0]?.text).toBe(OVERLOADED_FALLBACK_TEXT);
  };

  const expectNoPayloadTextContaining = (
    payloads: ReturnType<typeof buildPayloads>,
    needle: string,
  ) => {
    expect(payloads.map((payload) => payload.text ?? "").join("\n")).not.toContain(needle);
  };

  function expectSinglePayloadSummary(
    payloads: ReturnType<typeof buildPayloads>,
    expected: { text: string; isError?: boolean },
  ) {
    expectSinglePayloadText(payloads, expected.text);
    if (expected.isError === undefined) {
      expect(payloads[0]?.isError).toBeUndefined();
      return;
    }
    expect(payloads[0]?.isError).toBe(expected.isError);
  }

  function expectNoPayloads(params: Parameters<typeof buildPayloads>[0]) {
    // Many suppression cases should produce no channel reply at all; keep the
    // assertion explicit so accidental fallback text is obvious.
    const payloads = buildPayloads(params);
    expect(payloads).toHaveLength(0);
  }

  function expectNoSyntheticCompletionForSession(sessionKey: string) {
    expectNoPayloads({
      sessionKey,
      lastAssistant: makeAssistant({
        stopReason: "stop",
        errorMessage: undefined,
        content: [],
      }),
    });
  }

  it("suppresses raw API error JSON when the assistant errored", () => {
    const payloads = buildPayloads({
      assistantTexts: [errorJson],
      lastAssistant: makeAssistant({}),
    });

    expectOverloadedFallback(payloads);
    expect(payloads[0]?.isError).toBe(true);
    expect(payloads.map((payload) => payload.text)).not.toContain(errorJson);
  });

  it("marks the assistant-error payload for delivery despite message_tool_only suppression", () => {
    // A provider/run-level error is exactly the kind of failure signal that
    // must not vanish just because normal assistant prose is suppressed on
    // this channel.
    const payloads = buildPayloads({
      assistantTexts: [errorJson],
      lastAssistant: makeAssistant({}),
      sourceReplyDeliveryMode: "message_tool_only",
    });

    expectOverloadedFallback(payloads);
    expect(
      getReplyPayloadMetadata(payloads[0] as object)?.deliverDespiteSourceReplySuppression,
    ).toBe(true);
  });

  // Token-exhaustion replies carry plain-language copy with an inline billing
  // link AND a rich-card button (static Boon billing URL). The gateway 402 code
  // (allocation_exhausted / trial_budget_exhausted) lands in errorBody; the
  // prettified errorMessage carries only the human message (no code), so
  // recognition must key on the body — reproducing the live-tested trial gap.
  const BILLING_URL = "https://app.getboon.ai/billing?open=agent";

  it("PAID exhaustion: inline top-up link in text + button (recognized from errorBody code)", () => {
    const errorBody =
      '{"error":"allocation_exhausted","message":"Token allocation exhausted. Top up to continue."}';
    const payloads = buildPayloads({
      assistantTexts: ["boon-llm-gateway (402): Token allocation exhausted. Top up to continue."],
      lastAssistant: makeAssistant({
        stopReason: "error",
        errorMessage: "boon-llm-gateway (402): Token allocation exhausted. Top up to continue.",
        errorBody,
      }),
    });

    expect(payloads[0]?.isError).toBe(true);
    expect(payloads[0]?.text).toContain(`[Top up your tokens](${BILLING_URL})`);
    expect(payloads[0]?.text).not.toMatch(/switch to a different api key/i);
    expect(payloads[0]?.presentation?.blocks).toEqual([
      {
        type: "buttons",
        buttons: [{ label: "Top up tokens", url: BILLING_URL, style: "primary" }],
      },
    ]);
  });

  it("TRIAL exhaustion: inline upgrade link in text + button (message text alone would NOT match)", () => {
    // "Trial token budget exhausted; upgrade to continue." does NOT match
    // /trial[_ ]budget[_ ]exhausted/ (the word "token" is between "Trial" and
    // "budget"), so recognition MUST come from the errorBody code.
    const errorBody =
      '{"error":"trial_budget_exhausted","message":"Trial token budget exhausted; upgrade to continue.","granted":500000,"used":500000}';
    const payloads = buildPayloads({
      assistantTexts: [
        "boon-llm-gateway (402): Trial token budget exhausted; upgrade to continue.",
      ],
      lastAssistant: makeAssistant({
        stopReason: "error",
        errorMessage: "boon-llm-gateway (402): Trial token budget exhausted; upgrade to continue.",
        errorBody,
      }),
    });

    expect(payloads[0]?.text).toContain(`[Upgrade your plan](${BILLING_URL})`);
    expect(payloads[0]?.presentation?.blocks).toEqual([
      { type: "buttons", buttons: [{ label: "Upgrade plan", url: BILLING_URL, style: "primary" }] },
    ]);
  });

  it.each(["worker", "main"])("keeps global tool-error replies owned by %s", (agentId) => {
    const payloads = buildPayloads({
      agentId,
      sessionKey: "global",
      config: {
        agents: {
          entries: {
            main: { sandbox: { mode: "off" } },
            worker: { sandbox: { mode: "all" } },
          },
        },
        tools: { sandbox: { tools: { deny: ["browser"] } } },
      },
      lastAssistant: makeAssistant({ errorMessage: "unknown tool: browser", content: [] }),
    });
    expect(payloads).toEqual([
      {
        text:
          agentId === "worker"
            ? expect.stringContaining('Tool "browser" blocked by sandbox tool policy')
            : REDACTED_TEST_MODEL_FAILURE_TEXT,
        isError: true,
      },
    ]);
  });

  it("turns returned OpenAI refresh failures into Codex login recovery", () => {
    const payloads = buildPayloads({
      provider: "openai",
      lastAssistant: makeAssistant({
        stopReason: "error",
        errorMessage: "OAuth token refresh failed for openai: refresh_token_invalidated",
        content: [],
      }),
    });

    expect(payloads).toEqual([
      {
        text: expect.stringContaining("/login codex"),
        isError: true,
        presentation: {
          blocks: [
            {
              type: "buttons",
              buttons: [
                {
                  label: "Log in to Codex",
                  action: { type: "command", command: "/login codex" },
                },
              ],
            },
          ],
        },
      },
    ]);
  });

  it("suppresses mutating tool warnings when an assistant error reply already covers the turn", () => {
    const payloads = buildPayloads({
      assistantTexts: [errorJson],
      lastAssistant: makeAssistant({}),
      lastToolError: { toolName: "edit", error: "file missing" },
      sessionKey: "agent:main:telegram:direct:u123",
    });

    expectOverloadedFallback(payloads);
    expect(payloads[0]?.isError).toBe(true);
    expectNoPayloadTextContaining(payloads, "Edit");
    expectNoPayloadTextContaining(payloads, "missing");
  });

  it("suppresses the sessions_spawn failure badge when an assistant error reply already covers the turn", () => {
    // ENG-16868: a genuine spawn failure on a turn the assistant already
    // reported as an error must not stack a second "⚠️ Sub-agent failed" line —
    // matches the mutating branch this replaced (hasUserFacingErrorReply guard).
    const payloads = buildPayloads({
      assistantTexts: [errorJson],
      lastAssistant: makeAssistant({}),
      lastToolError: { toolName: "sessions_spawn", error: "sub-agent step errored" },
      sessionKey: "agent:main:telegram:direct:u123",
    });

    expectOverloadedFallback(payloads);
    expect(payloads[0]?.isError).toBe(true);
    expectNoPayloadTextContaining(payloads, "Sub-agent");
    expectNoPayloadTextContaining(payloads, "failed");
  });

  it("keeps mutating tool warnings when assistant error artifacts are not user-facing", () => {
    const payloads = buildPayloads({
      assistantTexts: [errorJson],
      lastAssistant: makeAssistant({}),
      lastToolError: { toolName: "edit", error: "file missing" },
      didSendDeterministicApprovalPrompt: true,
      sessionKey: "agent:main:telegram:direct:u123",
    });

    expectSingleToolErrorPayload(payloads, {
      title: "Edit",
      absentDetail: "missing",
    });
  });

  it("suppresses pretty-printed error JSON that differs from the errorMessage", () => {
    const payloads = buildPayloads({
      assistantTexts: [errorJsonPretty],
      lastAssistant: makeAssistant({ errorMessage: errorJson }),
      verboseLevel: "on",
    });

    expectOverloadedFallback(payloads);
    expect(payloads.map((payload) => payload.text)).not.toContain(errorJsonPretty);
  });

  it("suppresses raw error JSON from fallback assistant text", () => {
    const payloads = buildPayloads({
      lastAssistant: makeAssistant({ content: [{ type: "text", text: errorJsonPretty }] }),
    });

    expectOverloadedFallback(payloads);
    expectNoPayloadTextContaining(payloads, "request_id");
  });

  it("does not expose provider request ids from generic internal errors", () => {
    const rawError =
      "An error occurred while processing your request. Please include request ID req_synthetic_provider_request_001 in your message.";
    const payloads = buildPayloads({
      lastAssistant: makeAssistant({
        errorMessage: rawError,
        content: [{ type: "text", text: rawError }],
      }),
    });

    expectSinglePayloadSummary(payloads, {
      text: "The AI service returned an internal error. Please try again in a moment.",
      isError: true,
    });
    expectNoPayloadTextContaining(payloads, "request ID");
    expectNoPayloadTextContaining(payloads, "req_synthetic_provider_request_001");
  });

  it("suppresses raw assistant error messages in user-facing reply payloads", () => {
    // Canary text proves raw provider error strings do not escape into channel
    // replies when the assistant stopped in an error state.
    const payloads = buildPayloads({
      lastAssistant: makeAssistant({
        stopReason: "error",
        errorMessage: "SECRET_CANARY_69737",
        content: [],
      }),
    });

    expectSinglePayloadSummary(payloads, {
      text: REDACTED_TEST_MODEL_FAILURE_TEXT,
      isError: true,
    });
    expectNoPayloadTextContaining(payloads, "SECRET_CANARY_69737");
  });

  it("suppresses streamed assistant text and reasoning when the assistant errored", () => {
    const payloads = buildPayloads({
      assistantTexts: ["provider error details"],
      lastAssistant: makeAssistant({
        stopReason: "error",
        errorMessage: "provider failed",
        content: [
          { type: "thinking", thinking: "partial hidden reasoning" },
          { type: "text", text: "provider error details" },
        ],
      }),
      reasoningLevel: "on",
    });

    expectSinglePayloadSummary(payloads, {
      text: REDACTED_TEST_MODEL_FAILURE_TEXT,
      isError: true,
    });
    expectNoPayloadTextContaining(payloads, "provider error details");
    expectNoPayloadTextContaining(payloads, "partial hidden reasoning");
  });

  it("surfaces a terminal error after only a message-tool progress update", () => {
    const payloads = buildPayloads({
      lastAssistant: makeAssistant({
        stopReason: "error",
        errorMessage: "SECRET_PROGRESS_FAILURE",
        content: [],
      }),
      didSendViaMessagingTool: true,
      didDeliverSourceReplyViaMessageTool: true,
      messagingToolSentTargets: [
        {
          tool: "message",
          provider: "discord",
          to: "channel:C1",
          sourceReplyFinal: false,
        },
      ],
      sourceReplyDeliveryMode: "message_tool_only",
    });

    expectSinglePayloadSummary(payloads, {
      text: REDACTED_TEST_MODEL_FAILURE_TEXT,
      isError: true,
    });
    expect(getReplyPayloadMetadata(payloads[0] as object)).toMatchObject({
      deliverDespiteSourceReplySuppression: true,
    });
    expectNoPayloadTextContaining(payloads, "SECRET_PROGRESS_FAILURE");
  });

  it("keeps terminal errors suppressed after an explicit final message-tool reply", () => {
    const payloads = buildPayloads({
      lastAssistant: makeAssistant({
        stopReason: "error",
        errorMessage: "SECRET_POST_FINAL_FAILURE",
        content: [],
      }),
      didSendViaMessagingTool: true,
      didDeliverSourceReplyViaMessageTool: true,
      messagingToolSentTargets: [
        {
          tool: "message",
          provider: "discord",
          to: "channel:C1",
          sourceReplyFinal: true,
        },
      ],
      sourceReplyDeliveryMode: "message_tool_only",
    });

    expect(payloads).toEqual([]);
  });

  it("suppresses structured provider error messages in user-facing reply payloads", () => {
    const rawError =
      '{"type":"error","error":{"type":"invalid_request_error","message":"SECRET_CANARY_69737"}}';
    const payloads = buildPayloads({
      lastAssistant: makeAssistant({
        stopReason: "error",
        errorMessage: rawError,
        content: [{ type: "text", text: rawError }],
      }),
    });

    expectSinglePayloadSummary(payloads, {
      text: "LLM request failed: provider rejected the request schema or tool payload.",
      isError: true,
    });
    expectNoPayloadTextContaining(payloads, "SECRET_CANARY_69737");
    expectNoPayloadTextContaining(payloads, "LLM request rejected");
  });

  it("surfaces actionable numeric provider limits without replaying the raw error", () => {
    const rawError =
      "400 max_tokens (384000) exceeds model's maximum output tokens (65536) for model deepseek-v4-flash:0731";
    const payloads = buildPayloads({
      lastAssistant: makeAssistant({
        stopReason: "error",
        errorMessage: rawError,
        content: [{ type: "text", text: rawError }],
      }),
    });

    expectSinglePayloadSummary(payloads, {
      text: "LLM request rejected: configured maxTokens is 384000, above the provider maximum of 65536. Lower maxTokens and try again.",
      isError: true,
    });
    expectNoPayloadTextContaining(payloads, "deepseek-v4-flash:0731");
  });

  it("keeps numeric limits generic for non-token parameters", () => {
    const rawError = "400 account_id (1234567890123456) exceeds maximum length (8)";
    const payloads = buildPayloads({
      lastAssistant: makeAssistant({
        stopReason: "error",
        errorMessage: rawError,
        content: [{ type: "text", text: rawError }],
      }),
    });

    expectSinglePayloadSummary(payloads, {
      text: "LLM request failed: provider rejected the request schema or tool payload.",
      isError: true,
    });
    expectNoPayloadTextContaining(payloads, "1234567890123456");
  });

  it("does not infer a token maximum from unrelated trailing digits", () => {
    const rawError = "400 max_tokens 384000 exceeds maximum for model gpt-5";
    const payloads = buildPayloads({
      lastAssistant: makeAssistant({
        stopReason: "error",
        errorMessage: rawError,
        content: [{ type: "text", text: rawError }],
      }),
    });

    expectSinglePayloadSummary(payloads, {
      text: "LLM request failed: provider rejected the request schema or tool payload.",
      isError: true,
    });
    expectNoPayloadTextContaining(payloads, "provider maximum of 5");
  });

  it("surfaces /new guidance for terminal thinking-signature replay failures", () => {
    const rawError =
      '{"type":"error","error":{"type":"invalid_request_error","message":"messages.1.content.1: Invalid `signature` in `thinking` block"}}';
    const payloads = buildPayloads({
      lastAssistant: makeAssistant({
        stopReason: "error",
        errorMessage: rawError,
        content: [],
      }),
    });

    expectSinglePayloadSummary(payloads, {
      text: "Session history or replay state is invalid. Use /new to start a fresh session and try again.",
      isError: true,
    });
  });

  it("uses structured provider details for model-not-found reply payloads", () => {
    const payloads = buildPayloads({
      lastAssistant: makeAssistant({
        stopReason: "error",
        errorMessage: "400 Param Incorrect",
        errorCode: "400",
        errorBody:
          '{"code":"400","message":"Param Incorrect","param":"Not supported model some-model-id"}',
        content: [],
      }),
    });

    expectSinglePayloadSummary(payloads, {
      text: "The selected model was not found by the provider. Check the model id or choose a different model.",
      isError: true,
    });
    expectNoPayloadTextContaining(payloads, "some-model-id");
    expectNoPayloadTextContaining(payloads, "Param Incorrect");
  });

  it("suppresses escaped structured provider error messages in user-facing reply payloads", () => {
    const rawError =
      '{"type":"error","error":{"type":"invalid_request_error","message":"SECRET\\nCANARY_69737"}}';
    const payloads = buildPayloads({
      lastAssistant: makeAssistant({
        stopReason: "error",
        errorMessage: rawError,
        content: [{ type: "text", text: rawError }],
      }),
    });

    expectSinglePayloadSummary(payloads, {
      text: "LLM request failed: provider rejected the request schema or tool payload.",
      isError: true,
    });
    expectNoPayloadTextContaining(payloads, "SECRET");
    expectNoPayloadTextContaining(payloads, "CANARY_69737");
    expectNoPayloadTextContaining(payloads, "LLM request rejected");
  });

  it("renders plain-language error copy under the consumer audience (ENG-16617)", () => {
    const rawError =
      '{"type":"error","error":{"type":"invalid_request_error","message":"SECRET\\nCANARY_69737"}}';
    const payloads = buildPayloads({
      config: {
        agents: { defaults: { messaging: { audience: "consumer" } } },
      } as unknown as import("../../../config/types.openclaw.js").OpenClawConfig,
      lastAssistant: makeAssistant({
        stopReason: "error",
        errorMessage: rawError,
        content: [{ type: "text", text: rawError }],
      }),
    });

    expect(payloads[0]?.isError).toBe(true);
    expect(payloads[0]?.text).toContain(
      "Something went wrong while I was talking to the AI service",
    );
    expectNoPayloadTextContaining(payloads, "provider rejected");
    expectNoPayloadTextContaining(payloads, "SECRET");
    expectNoPayloadTextContaining(payloads, "CANARY_69737");
  });

  it("still attaches the top-up card under the consumer audience", () => {
    const body =
      '{"error":"allocation_exhausted","message":"Token allocation exhausted. Top up to continue.","top_up_url":"https://app.getboon.ai/billing?open=agent"}';
    const payloads = buildPayloads({
      config: {
        agents: { defaults: { messaging: { audience: "consumer" } } },
      } as unknown as import("../../../config/types.openclaw.js").OpenClawConfig,
      assistantTexts: [body],
      lastAssistant: makeAssistant({ stopReason: "error", errorMessage: body, errorBody: body }),
    });

    // Token-exhaustion copy + button stay identical for consumers (not routed
    // into the generic consumer map).
    expect(payloads[0]?.text).toMatch(/out of Boon Agent tokens/i);
    expect(payloads[0]?.presentation?.blocks).toEqual([
      {
        type: "buttons",
        buttons: [
          {
            label: "Top up tokens",
            url: "https://app.getboon.ai/billing?open=agent",
            style: "primary",
          },
        ],
      },
    ]);
  });

  it("surfaces OpenAI model capacity errors instead of generic empty-response copy", () => {
    const payloads = buildPayloads({
      lastAssistant: makeAssistant({
        errorMessage: "Selected model is at capacity. Please try a different model.",
        content: [],
      }),
    });

    expectSinglePayloadSummary(payloads, {
      text: "⚠️ Selected model is at capacity. Try a different model, or wait and retry.",
      isError: true,
    });
  });

  it("suppresses aborted assistant partial text and surfaces a clean timeout error", () => {
    const payloads = buildPayloads({
      runAborted: true,
      assistantTexts: [
        "Need answer concise mention not fully E2E tested tomorrow.\n[[reply_to_current]] Final draft",
      ],
      lastAssistant: makeAssistant({
        stopReason: "aborted",
        errorMessage: "request timed out",
        content: [
          {
            type: "text",
            text: "Need answer concise mention not fully E2E tested tomorrow.\n[[reply_to_current]] Final draft",
          },
        ],
      }),
    });

    expectSinglePayloadSummary(payloads, {
      text: "LLM request timed out.",
      isError: true,
    });
    expectNoPayloadTextContaining(payloads, "Need answer concise");
    expectNoPayloadTextContaining(payloads, "[[reply_to_current]]");
  });

  it.each(["request timed out", "LLM request timed out."])(
    "defers assistant timeout %j to its terminal owner without changing tool-warning policy",
    (errorMessage) => {
      const payloads = buildPayloads({
        deferAssistantTimeoutError: true,
        runAborted: true,
        assistantTexts: [],
        lastAssistant: makeAssistant({
          stopReason: "aborted",
          errorMessage,
          content: [],
        }),
        lastToolError: {
          toolName: "exec",
          error: "command exited with code 1",
          middlewareError: true,
        },
      });

      expect(payloads).toEqual([]);
    },
  );

  it.each([
    {
      label: "connection failures",
      rawError: "connect ECONNREFUSED 127.0.0.1:443",
      visibleError: "connection refused",
    },
    {
      label: "authentication refresh timeouts",
      rawError:
        'OAuth refresh call "refreshProviderOAuthCredentialWithPlugin(openai)" exceeded hard timeout (120000ms)',
      visibleError: "Authentication refresh timed out",
    },
  ])(
    "preserves $label while terminal timeout handling is deferred",
    ({ rawError, visibleError }) => {
      const payloads = buildPayloads({
        deferAssistantTimeoutError: true,
        runAborted: true,
        assistantTexts: [],
        lastAssistant: makeAssistant({
          stopReason: "aborted",
          errorMessage: rawError,
          content: [],
        }),
      });

      expect(payloads).toEqual([{ text: expect.stringContaining(visibleError), isError: true }]);
    },
  );

  it("suppresses raw aborted assistant error messages in user-facing reply payloads", () => {
    const payloads = buildPayloads({
      runAborted: true,
      assistantTexts: [],
      lastAssistant: makeAssistant({
        stopReason: "aborted",
        errorMessage: "SECRET_CANARY_69737",
        content: [],
      }),
    });

    expectSinglePayloadSummary(payloads, {
      text: REDACTED_TEST_MODEL_FAILURE_TEXT,
      isError: true,
    });
    expectNoPayloadTextContaining(payloads, "SECRET_CANARY_69737");
  });

  it("suppresses aborted assistant reasoning text as well as partial answer text", () => {
    const payloads = buildPayloads({
      runAborted: true,
      assistantTexts: ["partial answer that should not leak"],
      lastAssistant: makeAssistant({
        stopReason: "aborted",
        errorMessage: "request timed out",
        content: [
          { type: "thinking", thinking: "partial hidden reasoning" },
          { type: "text", text: "partial answer that should not leak" },
        ],
      }),
      reasoningLevel: "on",
    });

    expectSinglePayloadSummary(payloads, {
      text: "LLM request timed out.",
      isError: true,
    });
    expectNoPayloadTextContaining(payloads, "partial hidden reasoning");
    expectNoPayloadTextContaining(payloads, "partial answer that should not leak");
  });

  it("preserves aborted-without-error behavior without adding a generic error payload", () => {
    const payloads = buildPayloads({
      runAborted: true,
      assistantTexts: [],
      lastAssistant: makeAssistant({
        stopReason: "aborted",
        errorMessage: undefined,
        content: [],
      }),
    });

    expect(payloads).toHaveLength(0);
  });

  it("does not replay a stale previous assistant when an aborted run has no new text", () => {
    const payloads = buildPayloads({
      runAborted: true,
      assistantTexts: [],
      lastAssistant: makeAssistant({
        stopReason: "stop",
        errorMessage: undefined,
        content: [{ type: "text", text: "Previous completed assistant reply" }],
      }),
    });

    expect(payloads).toHaveLength(0);
  });

  it("includes provider and model context for billing errors", () => {
    const payloads = buildPayloads({
      lastAssistant: makeAssistant({
        model: "claude-3-5-sonnet",
        errorMessage: "insufficient credits",
        content: [{ type: "text", text: "insufficient credits" }],
      }),
      provider: "Anthropic",
      model: "claude-3-5-sonnet",
    });

    expectSinglePayloadSummary(payloads, {
      text: formatBillingErrorMessage("Anthropic", "claude-3-5-sonnet"),
      isError: true,
    });
  });

  it("does not emit a synthetic billing error for successful turns with stale errorMessage", () => {
    // Some providers leave stale errorMessage fields on otherwise successful
    // assistant messages; stopReason/content decide user-facing output.
    const payloads = buildPayloads({
      lastAssistant: makeAssistant({
        stopReason: "stop",
        errorMessage: "insufficient credits for embedding model",
        content: [{ type: "text", text: "Handle payment required errors in your API." }],
      }),
    });

    expectSinglePayloadText(payloads, "Handle payment required errors in your API.");
  });

  it("suppresses raw error JSON even when errorMessage is missing", () => {
    const payloads = buildPayloads({
      assistantTexts: [errorJsonPretty],
      lastAssistant: makeAssistant({ errorMessage: undefined }),
    });

    expect(payloads).toHaveLength(1);
    expect(payloads[0]?.isError).toBe(true);
    expectNoPayloadTextContaining(payloads, "request_id");
  });

  it("does not suppress error-shaped JSON when the assistant did not error", () => {
    const payloads = buildPayloads({
      assistantTexts: [errorJsonPretty],
      lastAssistant: makeStoppedAssistant(),
    });

    expectSinglePayloadText(payloads, errorJsonPretty.trim());
  });

  it("adds a fallback error when a tool fails and no assistant output exists", () => {
    const payloads = buildPayloads({
      lastToolError: { toolName: "browser", error: "tab not found" },
    });

    expectSingleToolErrorPayload(payloads, {
      title: "Browser",
      absentDetail: "tab not found",
    });
  });

  it("does not add tool error fallback when assistant output exists", () => {
    const payloads = buildPayloads({
      assistantTexts: ["All good"],
      lastAssistant: makeStoppedAssistant(),
      lastToolError: { toolName: "browser", error: "tab not found" },
    });

    expectSinglePayloadText(payloads, "All good");
  });

  it("does not add synthetic completion text when tools run without final assistant text", () => {
    expectNoPayloads({
      sessionKey: "agent:main:discord:direct:u123",
      toolMetas: [{ toolName: "write", meta: "/tmp/out.md" }],
      lastAssistant: makeStoppedAssistant(),
    });
  });

  it("does not add synthetic completion text for channel sessions", () => {
    expectNoSyntheticCompletionForSession("agent:main:discord:channel:c123");
  });

  it("does not add synthetic completion text for group sessions", () => {
    expectNoSyntheticCompletionForSession("agent:main:telegram:group:g123");
  });

  it("does not add synthetic completion text when messaging tool already delivered output", () => {
    expectNoPayloads({
      sessionKey: "agent:main:discord:direct:u123",
      toolMetas: [{ toolName: "message_send", meta: "sent to #ops" }],
      didSendViaMessagingTool: true,
      lastAssistant: makeAssistant({
        stopReason: "stop",
        errorMessage: undefined,
        content: [],
      }),
    });
  });

  it("does not add synthetic completion text when the run still has a tool error", () => {
    expectNoPayloads({
      toolMetas: [{ toolName: "browser", meta: "open https://example.com" }],
      lastToolError: { toolName: "browser", error: "url required" },
    });
  });

  it("does not add synthetic completion text when no tools ran", () => {
    expectNoPayloads({
      lastAssistant: makeStoppedAssistant(),
    });
  });

  it("adds compact tool error fallback when the assistant only invoked tools and verbose mode is on", () => {
    const payloads = buildPayloads({
      lastAssistant: makeAssistant({
        stopReason: "toolUse",
        errorMessage: undefined,
        content: [
          {
            type: "toolCall",
            id: "toolu_01",
            name: "exec",
            arguments: { command: "echo hi" },
          },
        ],
      }),
      lastToolError: { toolName: "exec", error: "Command exited with code 1" },
      verboseLevel: "on",
    });

    expectSingleToolErrorPayload(payloads, {
      title: "Exec",
      absentDetail: "code 1",
    });
  });

  it("does not add tool error fallback when assistant text exists after tool calls", () => {
    const payloads = buildPayloads({
      assistantTexts: ["Checked the page and recovered with final answer."],
      lastAssistant: makeAssistant({
        stopReason: "toolUse",
        errorMessage: undefined,
        content: [
          {
            type: "toolCall",
            id: "toolu_01",
            name: "browser",
            arguments: { action: "search", query: "openclaw docs" },
          },
        ],
      }),
      lastToolError: { toolName: "browser", error: "connection timeout" },
    });

    expectSinglePayloadSummary(payloads, {
      text: "Checked the page and recovered with final answer.",
    });
  });

  it.each(["url required", "url missing", "invalid parameter: url"])(
    "suppresses recoverable non-mutating tool error: %s",
    (error) => {
      expectNoPayloads({
        lastToolError: { toolName: "browser", error },
      });
    },
  );
});
