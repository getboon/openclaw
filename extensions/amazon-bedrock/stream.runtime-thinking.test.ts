// Amazon Bedrock tests cover stream plugin behavior: thinking-budget request
// composition, the Fable contract, messageStop enforcement, and canonical
// Claude aliases. Inbound image base64 decoding, tool-result replay
// attachment handling, profile endpoint resolution, and stop-reason/tool-call
// error handling live in stream.runtime.test.ts.
import {
  BedrockRuntimeClient,
  ConversationRole,
  StopReason as BedrockStopReason,
} from "@aws-sdk/client-bedrock-runtime";
import { onLlmRequestActivity } from "openclaw/plugin-sdk/provider-stream-shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BedrockOptions } from "./bedrock-options.js";
import { streamSimpleBedrock } from "./stream.runtime.js";

function bedrockModel(overrides: Record<string, unknown>) {
  return {
    api: "bedrock-converse-stream",
    provider: "amazon-bedrock",
    id: "amazon.nova-micro-v1:0",
    name: "Nova Micro",
    baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 4096,
    ...overrides,
  } as never;
}

async function* streamEvents(events: unknown[]) {
  for (const event of events) {
    yield event;
  }
}

function streamBedrockForTest(
  model: Parameters<typeof streamSimpleBedrock>[0],
  context: Parameters<typeof streamSimpleBedrock>[1],
  options: BedrockOptions = {},
) {
  return streamSimpleBedrock(model, context, options as never);
}

async function captureCommandInput(
  model: Parameters<typeof streamSimpleBedrock>[0],
  context: Parameters<typeof streamSimpleBedrock>[1],
  options: BedrockOptions = {},
): Promise<Record<string, unknown>> {
  const send = vi.spyOn(BedrockRuntimeClient.prototype, "send").mockResolvedValue({
    $metadata: { httpStatusCode: 200 },
    stream: streamEvents([
      { messageStart: { role: ConversationRole.ASSISTANT } },
      { messageStop: { stopReason: BedrockStopReason.END_TURN } },
    ]),
  } as never);
  await streamBedrockForTest(model, context, options).result();
  const command = send.mock.calls.at(-1)?.[0] as { input?: Record<string, unknown> } | undefined;
  if (!command?.input) {
    throw new Error("expected ConverseStreamCommand input");
  }
  return command.input;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
describe("Bedrock thinking request composition", () => {
  const context = {
    messages: [{ role: "user", content: "Think carefully.", timestamp: 0 }],
  } as never;

  it.each([
    {
      name: "Opus 5 default",
      model: () =>
        bedrockModel({
          id: "global.anthropic.claude-opus-5",
          name: "Claude Opus 5",
          contextWindow: 1_000_000,
          maxTokens: 128_000,
          thinkingLevelMap: { xhigh: "xhigh", max: "max" },
        }),
      reasoning: undefined,
      expectedMaxTokens: 128_000,
      expectedEffort: "high",
    },
    {
      name: "Opus 5 explicit off",
      model: () =>
        bedrockModel({
          id: "global.anthropic.claude-opus-5",
          name: "Claude Opus 5",
          contextWindow: 1_000_000,
          maxTokens: 128_000,
          thinkingLevelMap: { xhigh: "xhigh", max: "max" },
        }),
      reasoning: "off" as const,
      expectedMaxTokens: 128_000,
      expectedEffort: undefined,
    },
    {
      name: "Sonnet 5 default",
      model: () =>
        bedrockModel({
          id: "us.anthropic.claude-sonnet-5",
          name: "Claude Sonnet 5",
          contextWindow: 1_000_000,
          maxTokens: 128_000,
          thinkingLevelMap: { off: "low", minimal: "low", xhigh: "xhigh", max: "max" },
        }),
      reasoning: undefined,
      expectedMaxTokens: 128_000,
      expectedEffort: "high",
    },
    {
      name: "Sonnet 5 explicit off",
      model: () =>
        bedrockModel({
          id: "us.anthropic.claude-sonnet-5",
          name: "Claude Sonnet 5",
          contextWindow: 1_000_000,
          maxTokens: 128_000,
          thinkingLevelMap: { off: "low", minimal: "low", xhigh: "xhigh", max: "max" },
        }),
      reasoning: "off" as const,
      expectedMaxTokens: 128_000,
      expectedEffort: "low",
    },
  ])("sends $name policy in the final request", async (testCase) => {
    const options = testCase.reasoning === undefined ? {} : { reasoning: testCase.reasoning };
    const input = await captureCommandInput(testCase.model(), context, options);

    expect(input.inferenceConfig).toEqual(
      testCase.expectedMaxTokens === undefined ? {} : { maxTokens: testCase.expectedMaxTokens },
    );
    expect(input.additionalModelRequestFields).toEqual(
      testCase.expectedEffort === undefined
        ? undefined
        : {
            thinking: { type: "adaptive", display: "summarized" },
            output_config: { effort: testCase.expectedEffort },
          },
    );
  });

  it("does not force thinking when an optional Claude model omits reasoning", async () => {
    const input = await captureCommandInput(
      bedrockModel({ id: "anthropic.claude-sonnet-4-6", name: "Claude Sonnet 4.6" }),
      context,
    );

    expect(input.additionalModelRequestFields).toBeUndefined();
  });

  it.each([
    { reasoning: "minimal" as const, maxTokens: 1024 },
    { reasoning: "low" as const, maxTokens: 1500 },
  ])("disables legacy $reasoning thinking beyond a $maxTokens cap", async (testCase) => {
    const input = await captureCommandInput(
      bedrockModel({
        id: "anthropic.claude-haiku-4-5-v1:0",
        name: "Claude Haiku 4.5",
        maxTokens: testCase.maxTokens,
      }),
      context,
      { reasoning: testCase.reasoning },
    );

    expect(input.inferenceConfig).toEqual({ maxTokens: testCase.maxTokens });
    expect(input.additionalModelRequestFields).toBeUndefined();
  });

  it.each([
    {
      name: "native model cap",
      modelMaxTokens: 128_000,
      requestedMaxTokens: undefined,
      expected: 128_000,
      reasoning: "high" as const,
    },
    {
      name: "fallback model cap",
      modelMaxTokens: 4096,
      requestedMaxTokens: undefined,
      expected: undefined,
      reasoning: "high" as const,
    },
    {
      name: "explicit request cap",
      modelMaxTokens: 128_000,
      requestedMaxTokens: 32_000,
      expected: 32_000,
      reasoning: "high" as const,
    },
    {
      name: "native model cap with thinking disabled",
      modelMaxTokens: 128_000,
      requestedMaxTokens: undefined,
      expected: 128_000,
      reasoning: "off" as const,
    },
    {
      name: "native model cap with default thinking",
      modelMaxTokens: 128_000,
      requestedMaxTokens: undefined,
      expected: 128_000,
      reasoning: undefined,
    },
    {
      name: "fallback model cap with thinking disabled",
      modelMaxTokens: 4096,
      requestedMaxTokens: undefined,
      expected: undefined,
      reasoning: "off" as const,
    },
    {
      name: "fallback model cap with default thinking",
      modelMaxTokens: 4096,
      requestedMaxTokens: undefined,
      expected: undefined,
      reasoning: undefined,
    },
    {
      name: "medium fallback model cap with thinking disabled",
      modelMaxTokens: 8192,
      requestedMaxTokens: undefined,
      expected: undefined,
      reasoning: "off" as const,
    },
    {
      name: "large fallback model cap with thinking disabled",
      modelMaxTokens: 16_384,
      requestedMaxTokens: undefined,
      expected: undefined,
      reasoning: "off" as const,
    },
    {
      name: "explicit request cap with thinking disabled",
      modelMaxTokens: 128_000,
      requestedMaxTokens: 4096,
      expected: 4096,
      reasoning: "off" as const,
    },
  ])("uses the $name for adaptive-capable models", async (testCase) => {
    const input = await captureCommandInput(
      bedrockModel({
        id: "us.anthropic.claude-opus-4-8",
        name: "Claude Opus 4.8",
        contextWindow: 1_000_000,
        maxTokens: testCase.modelMaxTokens,
      }),
      context,
      {
        ...(testCase.reasoning === undefined ? {} : { reasoning: testCase.reasoning }),
        ...(testCase.requestedMaxTokens === undefined
          ? {}
          : { maxTokens: testCase.requestedMaxTokens }),
      },
    );

    expect(input.inferenceConfig).toEqual(
      testCase.expected === undefined ? {} : { maxTokens: testCase.expected },
    );
    expect(input.additionalModelRequestFields).toEqual(
      testCase.reasoning !== "high"
        ? undefined
        : {
            thinking: { type: "adaptive", display: "summarized" },
            output_config: { effort: "high" },
          },
    );
  });

  it.each([
    { reasoning: undefined, expectedEffort: "high" },
    { reasoning: "off" as const, expectedEffort: "low" },
  ])("sends Mythos 5 effort $expectedEffort for reasoning=$reasoning", async (testCase) => {
    const options = testCase.reasoning === undefined ? {} : { reasoning: testCase.reasoning };
    const input = await captureCommandInput(
      bedrockModel({
        id: "us.anthropic.claude-mythos-5",
        name: "Claude Mythos 5",
        contextWindow: 1_000_000,
        maxTokens: 128_000,
      }),
      context,
      options,
    );

    expect(input.inferenceConfig).toEqual({ maxTokens: 128_000 });
    expect(input.additionalModelRequestFields).toEqual({
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort: testCase.expectedEffort },
    });
  });

  it("uses descriptive Claude names for opaque profile effort", async () => {
    const input = await captureCommandInput(
      bedrockModel({
        id: "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/profile-abc",
        name: "Claude Production Opus 4.8",
      }),
      context,
      { reasoning: "xhigh" },
    );

    expect(input.additionalModelRequestFields).toEqual({
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort: "xhigh" },
    });
  });
});

describe("Bedrock Fable contract", () => {
  function fableModel() {
    return bedrockModel({
      id: "production-fable",
      name: "Production deployment",
      reasoning: false,
      params: { canonicalModelId: "claude-fable-5" },
      contextWindow: 1_000_000,
      maxTokens: 128_000,
    });
  }

  function context() {
    return {
      messages: [{ role: "user", content: "Reply briefly.", timestamp: 0 }],
      tools: [
        {
          name: "lookup",
          description: "Lookup",
          parameters: { type: "object", properties: {} },
        },
      ],
    } as never;
  }

  it("sends always-adaptive high effort without unsupported request controls", async () => {
    const send = vi.spyOn(BedrockRuntimeClient.prototype, "send").mockResolvedValue({
      $metadata: { httpStatusCode: 200 },
      stream: streamEvents([
        { messageStart: { role: ConversationRole.ASSISTANT } },
        { messageStop: { stopReason: "end_turn" } },
      ]),
    } as never);

    const stream = streamBedrockForTest(fableModel(), context(), {
      reasoning: "high",
      temperature: 0.2,
      toolChoice: "any",
    });
    await stream.result();

    const command = send.mock.calls[0]?.[0] as { input?: Record<string, unknown> };
    expect(command.input).toMatchObject({
      modelId: "production-fable",
      inferenceConfig: {},
      messages: [
        {
          role: "user",
          content: [{ text: "Reply briefly." }, { cachePoint: { type: "default" } }],
        },
      ],
      toolConfig: { toolChoice: { auto: {} } },
      additionalModelRequestFields: {
        thinking: { type: "adaptive", display: "summarized" },
        output_config: { effort: "high" },
      },
      additionalModelResponseFieldPaths: ["/stop_details"],
    });
  });

  it("preserves explicit tool disabling", async () => {
    const send = vi.spyOn(BedrockRuntimeClient.prototype, "send").mockResolvedValue({
      $metadata: { httpStatusCode: 200 },
      stream: streamEvents([
        { messageStart: { role: ConversationRole.ASSISTANT } },
        { messageStop: { stopReason: "end_turn" } },
      ]),
    } as never);

    const stream = streamBedrockForTest(fableModel(), context(), {
      reasoning: "high",
      toolChoice: "none",
    });
    await stream.result();

    const command = send.mock.calls[0]?.[0] as { input?: Record<string, unknown> };
    expect(command.input?.toolConfig).toBeUndefined();
  });

  it.each([
    ["Fable", () => fableModel()],
    [
      "Mythos 5",
      () =>
        bedrockModel({
          id: "production-mythos",
          name: "Production deployment",
          params: { canonicalModelId: "claude-mythos-5" },
          contextWindow: 1_000_000,
          maxTokens: 128_000,
        }),
    ],
  ])("quarantines partial output when %s returns a terminal refusal", async (_name, model) => {
    vi.spyOn(BedrockRuntimeClient.prototype, "send").mockResolvedValue({
      $metadata: { httpStatusCode: 200 },
      stream: streamEvents([
        {
          contentBlockDelta: {
            contentBlockIndex: 0,
            delta: { text: "discard this partial output" },
          },
        },
        {
          messageStop: {
            stopReason: "refusal",
            additionalModelResponseFields: {
              stop_details: {
                category: "cyber",
                explanation: "This request is not allowed.",
              },
            },
          },
        },
      ]),
    } as never);

    const stream = streamSimpleBedrock(model(), context());
    const eventTypes: string[] = [];
    for await (const event of stream) {
      eventTypes.push(event.type);
    }
    const result = await stream.result();

    expect(eventTypes).toEqual(["error"]);
    expect(result.content).toEqual([]);
    expect(result.errorMessage).toBe(
      "Anthropic refusal (category: cyber): This request is not allowed.",
    );
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        type: "provider_refusal",
        details: {
          provider: "amazon-bedrock",
          category: "cyber",
          explanation: "This request is not allowed.",
        },
      }),
    ]);
  });

  it("discards partial output when the Fable stream ends without messageStop", async () => {
    vi.spyOn(BedrockRuntimeClient.prototype, "send").mockResolvedValue({
      $metadata: { httpStatusCode: 200 },
      stream: streamEvents([
        { messageStart: { role: ConversationRole.ASSISTANT } },
        {
          contentBlockDelta: {
            contentBlockIndex: 0,
            delta: { text: "unsafe partial output" },
          },
        },
      ]),
    } as never);

    const stream = streamSimpleBedrock(fableModel(), context());
    const eventTypes: string[] = [];
    for await (const event of stream) {
      eventTypes.push(event.type);
    }
    const result = await stream.result();

    expect(eventTypes).toEqual(["error"]);
    expect(result.content).toEqual([]);
    expect(result.errorMessage).toContain("ended before messageStop");
  });

  it("reports activity while Fable events are buffered", async () => {
    vi.spyOn(BedrockRuntimeClient.prototype, "send").mockResolvedValue({
      $metadata: { httpStatusCode: 200 },
      stream: streamEvents([
        { messageStart: { role: ConversationRole.ASSISTANT } },
        {
          contentBlockDelta: {
            contentBlockIndex: 0,
            delta: { text: "buffered output" },
          },
        },
        { messageStop: { stopReason: "end_turn" } },
      ]),
    } as never);
    const controller = new AbortController();
    let activityCount = 0;
    const unsubscribe = onLlmRequestActivity(controller.signal, () => {
      activityCount += 1;
    });

    try {
      const stream = streamSimpleBedrock(fableModel(), context(), {
        signal: controller.signal,
      });
      await stream.result();
    } finally {
      unsubscribe();
    }

    expect(activityCount).toBeGreaterThan(0);
  });
});

// messageStop enforcement used to be gated on the Fable-5 refusal buffer
// only — every other Bedrock model accepted a stream that ended without
// messageStop as a successful completion.
describe("Bedrock messageStop enforcement", () => {
  function context() {
    return { messages: [{ role: "user", content: "hi", timestamp: 0 }] } as never;
  }

  it("throws when a non-Fable stream ends before messageStop after streaming content", async () => {
    vi.spyOn(BedrockRuntimeClient.prototype, "send").mockResolvedValue({
      $metadata: { httpStatusCode: 200 },
      stream: streamEvents([
        { messageStart: { role: ConversationRole.ASSISTANT } },
        {
          contentBlockDelta: {
            contentBlockIndex: 0,
            delta: { text: "There" },
          },
        },
        // No messageStop — the connection simply ends here.
      ]),
    } as never);

    const stream = streamSimpleBedrock(bedrockModel({}), context());
    const result = await stream.result();

    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toContain("ended before messageStop");
  });

  it("completes normally when a non-Fable stream sends messageStop", async () => {
    vi.spyOn(BedrockRuntimeClient.prototype, "send").mockResolvedValue({
      $metadata: { httpStatusCode: 200 },
      stream: streamEvents([
        { messageStart: { role: ConversationRole.ASSISTANT } },
        {
          contentBlockDelta: {
            contentBlockIndex: 0,
            delta: { text: "no" },
          },
        },
        { contentBlockStop: { contentBlockIndex: 0 } },
        { messageStop: { stopReason: "end_turn" } },
      ]),
    } as never);

    const stream = streamSimpleBedrock(bedrockModel({}), context());
    const result = await stream.result();

    expect(result.stopReason).toBe("stop");
  });

  // Shape B (ENG-19233): messageStop DOES arrive, but a content block
  // opened via contentBlockStart was never closed with a matching
  // contentBlockStop. The messageStop-only check above accepted this as a
  // successful "toolUse" turn with no actual tool call in content.
  it("throws when messageStop arrives with an unclosed content block", async () => {
    vi.spyOn(BedrockRuntimeClient.prototype, "send").mockResolvedValue({
      $metadata: { httpStatusCode: 200 },
      stream: streamEvents([
        { messageStart: { role: ConversationRole.ASSISTANT } },
        {
          contentBlockStart: {
            contentBlockIndex: 0,
            start: { toolUse: { toolUseId: "tool_1", name: "send_message" } },
          },
        },
        {
          contentBlockDelta: {
            contentBlockIndex: 0,
            delta: { toolUse: { input: '{"to":"chan' } },
          },
        },
        // No contentBlockStop for index 0 — the block is left open.
        { messageStop: { stopReason: "tool_use" } },
      ]),
    } as never);

    const stream = streamSimpleBedrock(bedrockModel({}), context());
    const result = await stream.result();

    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toContain("unclosed content block");
  });

  // Regression guard: handleContentBlockStop resolves via
  // blocks.findIndex(b => b.index === contentBlockIndex), which always
  // matches the FIRST block pushed for a given index. So a duplicate
  // contentBlockStart reusing an index closes the first (original) block
  // when contentBlockStop arrives, leaving the second (duplicate) block
  // orphaned with its `index` still set — the opposite direction from
  // Anthropic's Map-based tracking, where the duplicate start overwrites
  // the map entry and orphans the first block instead. Either direction,
  // scanning `blocks` directly (rather than trusting a side-table) still
  // detects the leftover open block.
  it("throws when a duplicate contentBlockStart orphans the duplicate block", async () => {
    vi.spyOn(BedrockRuntimeClient.prototype, "send").mockResolvedValue({
      $metadata: { httpStatusCode: 200 },
      stream: streamEvents([
        { messageStart: { role: ConversationRole.ASSISTANT } },
        {
          contentBlockStart: {
            contentBlockIndex: 0,
            start: { toolUse: { toolUseId: "tool_1", name: "first_call" } },
          },
        },
        {
          contentBlockDelta: {
            contentBlockIndex: 0,
            delta: { toolUse: { input: '{"a":1' } },
          },
        },
        // Duplicate contentBlockStart for the same index, no
        // contentBlockStop for the first block in between.
        {
          contentBlockStart: {
            contentBlockIndex: 0,
            start: { toolUse: { toolUseId: "tool_2", name: "second_call" } },
          },
        },
        {
          contentBlockDelta: {
            contentBlockIndex: 0,
            delta: { toolUse: { input: '{"b":2}' } },
          },
        },
        { contentBlockStop: { contentBlockIndex: 0 } },
        { messageStop: { stopReason: "tool_use" } },
      ]),
    } as never);

    const stream = streamSimpleBedrock(bedrockModel({}), context());
    const result = await stream.result();

    expect(result.stopReason).toBe("error");
    expect(result.errorMessage).toContain("unclosed content block");
  });
});

describe("Bedrock canonical Claude aliases", () => {
  it.each([
    {
      canonicalModelId: "claude-opus-4-8",
      reasoning: "xhigh" as const,
      thinkingLevelMap: { xhigh: "xhigh" as const, max: "max" as const },
      expectedEffort: "xhigh",
    },
    {
      canonicalModelId: "claude-opus-4-6",
      reasoning: "max" as const,
      thinkingLevelMap: { xhigh: null, max: "max" as const },
      expectedEffort: "max",
    },
    {
      canonicalModelId: "claude-opus-4-6",
      reasoning: "max" as const,
      thinkingLevelMap: { xhigh: null, max: null },
      expectedEffort: "high",
    },
  ])(
    "uses adaptive thinking and omits temperature for $canonicalModelId aliases",
    async ({ canonicalModelId, reasoning, thinkingLevelMap, expectedEffort }) => {
      const send = vi.spyOn(BedrockRuntimeClient.prototype, "send").mockResolvedValue({
        $metadata: { httpStatusCode: 200 },
        stream: streamEvents([
          { messageStart: { role: ConversationRole.ASSISTANT } },
          { messageStop: { stopReason: "end_turn" } },
        ]),
      } as never);
      const model = bedrockModel({
        id: "production-claude",
        name: "Production Claude",
        reasoning: false,
        params: { canonicalModelId },
        thinkingLevelMap,
      });

      await streamSimpleBedrock(
        model,
        { messages: [{ role: "user", content: "Reply briefly.", timestamp: 0 }] } as never,
        {
          reasoning,
          temperature: 0.2,
        },
      ).result();

      const command = send.mock.calls[0]?.[0] as { input?: Record<string, unknown> };
      expect(command.input).toMatchObject({
        modelId: "production-claude",
        inferenceConfig: {},
        additionalModelRequestFields: {
          thinking: { type: "adaptive", display: "summarized" },
          output_config: { effort: expectedEffort },
        },
      });
    },
  );
});
