import { SYSTEM_PROMPT_CACHE_BOUNDARY } from "@openclaw/ai/internal/shared";
import "./ai-transport-runtime-host.js";
import {
  applyAnthropicPayloadPolicyToParams,
  resolveAnthropicPayloadPolicy,
} from "@openclaw/ai/transports";
/**
 * Tests Anthropic payload policy mutation.
 * Covers service tier, cache-control retention, prompt cache boundaries, and
 * deprecated marker compatibility.
 */
import { describe, expect, it } from "vitest";

type TestPayload = {
  context_management?: unknown;
  messages: Array<{ role: string; content: unknown }>;
  service_tier?: string;
  system?: unknown;
  tools?: unknown;
};

function textBlock(text: string, cache_control?: { type: "ephemeral"; ttl?: "1h" }) {
  return {
    type: "text",
    text,
    ...(cache_control ? { cache_control } : {}),
  };
}

function boundarySystemPayload(): TestPayload {
  return {
    system: [
      {
        type: "text",
        text: `Stable prefix${SYSTEM_PROMPT_CACHE_BOUNDARY}Dynamic lab suffix`,
      },
    ],
    messages: [{ role: "user", content: "Hello" }],
  };
}

function simpleTextPayload(): TestPayload {
  return {
    system: [{ type: "text", text: "Follow policy." }],
    messages: [{ role: "user", content: "Hello" }],
  };
}

function expectShortEphemeralTextPayload(payload: TestPayload) {
  expect(payload.system).toEqual([textBlock("Follow policy.", { type: "ephemeral" })]);
  expect(payload.messages[0]).toEqual({
    role: "user",
    content: [{ type: "text", text: "Hello", cache_control: { type: "ephemeral" } }],
  });
}

describe("anthropic payload policy", () => {
  it.each([
    {
      name: "uses 70 percent of the context window by default",
      contextWindow: 200_000,
      extraParams: { anthropicServerCompaction: true },
      expectedThreshold: 140_000,
    },
    {
      name: "uses an explicit threshold",
      contextWindow: 200_000,
      extraParams: {
        anthropicServerCompaction: true,
        anthropicCompactThreshold: 120_000,
      },
      expectedThreshold: 120_000,
    },
    {
      name: "clamps an explicit threshold to the API minimum",
      contextWindow: 200_000,
      extraParams: {
        anthropicServerCompaction: true,
        anthropicCompactThreshold: 42_000,
      },
      expectedThreshold: 50_000,
    },
    {
      name: "uses the API minimum for a small context window",
      contextWindow: 32_000,
      extraParams: { anthropicServerCompaction: true },
      expectedThreshold: 50_000,
    },
  ])("$name", ({ contextWindow, extraParams, expectedThreshold }) => {
    const policy = resolveAnthropicPayloadPolicy({
      provider: "anthropic",
      api: "anthropic-messages",
      baseUrl: "https://api.anthropic.com/v1",
      contextWindow,
      enableServerCompaction: true,
      extraParams,
    });
    const payload = simpleTextPayload();

    applyAnthropicPayloadPolicyToParams(payload, policy, new Set());

    expect(payload.context_management).toEqual({
      edits: [
        {
          type: "compact_20260112",
          trigger: { type: "input_tokens", value: expectedThreshold },
        },
      ],
    });
  });

  it("keeps compaction opt-in and preserves authored context management", () => {
    const disabledPolicy = resolveAnthropicPayloadPolicy({
      contextWindow: 200_000,
      enableServerCompaction: true,
      extraParams: {},
    });
    const disabledPayload = simpleTextPayload();
    applyAnthropicPayloadPolicyToParams(disabledPayload, disabledPolicy, new Set());
    expect(disabledPayload).not.toHaveProperty("context_management");

    const configuredPolicy = resolveAnthropicPayloadPolicy({
      contextWindow: 200_000,
      enableServerCompaction: true,
      extraParams: { anthropicServerCompaction: true },
    });
    const existing = { edits: [{ type: "clear_tool_uses_20250919" }] };
    const configuredPayload = { ...simpleTextPayload(), context_management: existing };
    applyAnthropicPayloadPolicyToParams(configuredPayload, configuredPolicy, new Set());
    expect(configuredPayload.context_management).toBe(existing);
  });

  it("applies native Anthropic service tier and cache markers without widening cache scope", () => {
    const policy = resolveAnthropicPayloadPolicy({
      provider: "anthropic",
      api: "anthropic-messages",
      baseUrl: "https://api.anthropic.com/v1",
      cacheRetention: "long",
      enableCacheControl: true,
      serviceTier: "standard_only",
    });
    const payload: TestPayload = {
      system: [
        { type: "text", text: "Follow policy." },
        { type: "text", text: "Use tools carefully." },
      ],
      messages: [
        {
          role: "assistant",
          content: [{ type: "text", text: "Working." }],
        },
        {
          role: "user",
          content: [
            { type: "text", text: "Hello" },
            { type: "tool_result", tool_use_id: "tool_1", content: "done" },
          ],
        },
      ],
    };

    applyAnthropicPayloadPolicyToParams(payload, policy, new Set());

    expect(payload.service_tier).toBe("standard_only");
    expect(payload.system).toEqual([
      textBlock("Follow policy.", { type: "ephemeral", ttl: "1h" }),
      textBlock("Use tools carefully.", { type: "ephemeral", ttl: "1h" }),
    ]);
    expect(payload.messages[0]).toEqual({
      role: "assistant",
      content: [{ type: "text", text: "Working." }],
    });
    expect(payload.messages[1]).toEqual({
      role: "user",
      content: [
        { type: "text", text: "Hello", cache_control: { type: "ephemeral", ttl: "1h" } },
        {
          type: "tool_result",
          tool_use_id: "tool_1",
          content: "done",
          cache_control: { type: "ephemeral", ttl: "1h" },
        },
      ],
    });
  });

  it("anchors the cache marker on the last stable user turn, skipping a trailing runtime-context carrier", () => {
    const policy = resolveAnthropicPayloadPolicy({
      provider: "anthropic",
      api: "anthropic-messages",
      baseUrl: "https://api.anthropic.com/v1",
      cacheRetention: "long",
      enableCacheControl: true,
    });
    const stableUser = { role: "user", content: [{ type: "text", text: "stable question" }] };
    const carrier = { role: "user", content: "volatile current-turn metadata" };
    const payload: TestPayload = {
      system: [{ type: "text", text: "system" }],
      messages: [stableUser, carrier],
    };

    applyAnthropicPayloadPolicyToParams(payload, policy, new Set([1]));

    // Deepest breakpoint anchors on the stable user turn...
    expect(payload.messages[0]).toEqual({
      role: "user",
      content: [
        { type: "text", text: "stable question", cache_control: { type: "ephemeral", ttl: "1h" } },
      ],
    });
    // ...and NOT on the trailing volatile carrier (left uncached as a plain string).
    expect(payload.messages[1]).toEqual({
      role: "user",
      content: "volatile current-turn metadata",
    });
  });

  it("skips opted-out carrier blocks merged into the active user turn", () => {
    const policy = resolveAnthropicPayloadPolicy({
      provider: "anthropic",
      api: "anthropic-messages",
      baseUrl: "https://api.anthropic.com/v1",
      cacheRetention: "short",
      enableCacheControl: true,
    });
    const carrierBlock = textBlock("volatile current-turn metadata");
    const payload: TestPayload = {
      system: [{ type: "text", text: "system" }],
      messages: [{ role: "user", content: [textBlock("stable question"), carrierBlock] }],
    };

    applyAnthropicPayloadPolicyToParams(payload, policy, new Set(), new Set([carrierBlock]));

    expect(payload.messages).toEqual([
      {
        role: "user",
        content: [
          textBlock("stable question", { type: "ephemeral" }),
          textBlock("volatile current-turn metadata"),
        ],
      },
    ]);
  });

  it("keeps tool_result and user markers when a carrier block trails the tool results", () => {
    const policy = resolveAnthropicPayloadPolicy({
      provider: "anthropic",
      api: "anthropic-messages",
      baseUrl: "https://api.anthropic.com/v1",
      cacheRetention: "short",
      enableCacheControl: true,
    });
    const buildPayload = (trailing: Array<Record<string, unknown>>): TestPayload => ({
      system: [{ type: "text", text: "system" }],
      messages: [
        { role: "user", content: [textBlock("Investigate the cache writes.")] },
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "tool_1", name: "read", input: {} }],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "tool_1", content: "log chunk" },
            ...trailing,
          ],
        },
      ],
    });
    const carrierBlock = textBlock("volatile current-turn metadata");
    const withCarrier = buildPayload([carrierBlock]);
    const withoutCarrier = buildPayload([]);

    applyAnthropicPayloadPolicyToParams(withCarrier, policy, new Set(), new Set([carrierBlock]));
    applyAnthropicPayloadPolicyToParams(withoutCarrier, policy, new Set());

    expect(withCarrier.messages[2]?.content).toEqual([
      {
        type: "tool_result",
        tool_use_id: "tool_1",
        content: "log chunk",
        cache_control: { type: "ephemeral" },
      },
      textBlock("volatile current-turn metadata"),
    ]);
    expect(withCarrier.messages[0]?.content).toEqual([
      textBlock("Investigate the cache writes.", { type: "ephemeral" }),
    ]);
    expect(withCarrier.messages.slice(0, 2)).toEqual(withoutCarrier.messages.slice(0, 2));
    expect(withoutCarrier.messages[2]?.content).toEqual([
      {
        type: "tool_result",
        tool_use_id: "tool_1",
        content: "log chunk",
        cache_control: { type: "ephemeral" },
      },
    ]);
  });

  it("keeps a stable user marker while advancing through trailing tool results", () => {
    const policy = resolveAnthropicPayloadPolicy({
      provider: "anthropic",
      api: "anthropic-messages",
      baseUrl: "https://api.anthropic.com/v1",
      cacheRetention: "short",
      enableCacheControl: true,
    });
    const payload: TestPayload = {
      system: [{ type: "text", text: "Follow policy." }],
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: "Investigate the cache writes." }],
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "I'll inspect the logs." }],
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tool_1", content: "log chunk" }],
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "I'll inspect the next log." }],
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tool_2", content: "next chunk" }],
        },
      ],
    };

    applyAnthropicPayloadPolicyToParams(payload, policy, new Set());

    expect(payload.messages[0]).toEqual({
      role: "user",
      content: [
        {
          type: "text",
          text: "Investigate the cache writes.",
          cache_control: { type: "ephemeral" },
        },
      ],
    });
    expect(payload.messages[2]).toEqual({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "tool_1", content: "log chunk" }],
    });
    expect(payload.messages[4]).toEqual({
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "tool_2",
          content: "next chunk",
          cache_control: { type: "ephemeral" },
        },
      ],
    });
  });

  it("falls back to the latest tool result when no user text or image exists", () => {
    const policy = resolveAnthropicPayloadPolicy({
      provider: "anthropic",
      api: "anthropic-messages",
      baseUrl: "https://api.anthropic.com/v1",
      cacheRetention: "short",
      enableCacheControl: true,
    });
    const payload: TestPayload = {
      system: [{ type: "text", text: "Follow policy." }],
      messages: [
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tool_1", content: "first" }],
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "Continue." }],
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tool_2", content: "second" }],
        },
      ],
    };

    applyAnthropicPayloadPolicyToParams(payload, policy, new Set());

    expect(payload.messages[0]).toEqual({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "tool_1", content: "first" }],
    });
    expect(payload.messages[2]).toEqual({
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "tool_2",
          content: "second",
          cache_control: { type: "ephemeral" },
        },
      ],
    });
  });

  it("uses the latest tool result when only one message cache marker remains", () => {
    const policy = resolveAnthropicPayloadPolicy({
      provider: "anthropic",
      api: "anthropic-messages",
      baseUrl: "https://api.anthropic.com/v1",
      cacheRetention: "short",
      enableCacheControl: true,
    });
    const payload: TestPayload = {
      system: [
        { type: "text", text: "Claude Code identity." },
        { type: "text", text: "Follow policy." },
      ],
      tools: [{ name: "Read", cache_control: { type: "ephemeral" } }],
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: "Investigate the cache writes." }],
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "I'll inspect the logs." }],
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tool_1", content: "log chunk" }],
        },
      ],
    };

    applyAnthropicPayloadPolicyToParams(payload, policy, new Set());

    expect(payload.messages[0]).toEqual({
      role: "user",
      content: [{ type: "text", text: "Investigate the cache writes." }],
    });
    expect(payload.messages[2]).toEqual({
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "tool_1",
          content: "log chunk",
          cache_control: { type: "ephemeral" },
        },
      ],
    });
  });

  describe("previous user turn anchor", () => {
    const shortPolicy = () =>
      resolveAnthropicPayloadPolicy({
        provider: "anthropic",
        api: "anthropic-messages",
        baseUrl: "https://api.anthropic.com/v1",
        cacheRetention: "short",
        enableCacheControl: true,
      });
    const ephemeral = { type: "ephemeral" as const };

    function toolLoop(steps: number): TestPayload["messages"] {
      return Array.from({ length: steps }, (_, step) => [
        {
          role: "assistant",
          content: [{ type: "tool_use", id: `tool_${step}`, name: "exec", input: {} }],
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: `tool_${step}`, content: `out ${step}` }],
        },
      ]).flat();
    }

    function allBlocks(payload: TestPayload): Array<Record<string, unknown>> {
      const blocks = (Array.isArray(payload.system) ? [...payload.system] : []) as Array<
        Record<string, unknown>
      >;
      for (const message of payload.messages) {
        if (!Array.isArray(message.content)) {
          continue;
        }
        for (const block of message.content as Array<Record<string, unknown>>) {
          blocks.push(block);
          if (block.type === "tool_result" && Array.isArray(block.content)) {
            blocks.push(...block.content);
          }
        }
      }
      return blocks;
    }

    function countMarkers(payload: TestPayload): number {
      return allBlocks(payload).filter((block) => block.cache_control !== undefined).length;
    }

    function messageTexts(payload: TestPayload): string[] {
      return payload.messages.flatMap((message) =>
        typeof message.content === "string"
          ? [message.content]
          : (message.content as Array<Record<string, unknown>>).flatMap((block) =>
              typeof block.text === "string" ? [block.text] : [],
            ),
      );
    }

    function longLoopPayload(carrierBlock: Record<string, unknown>): TestPayload {
      return {
        system: [{ type: "text", text: "system" }],
        messages: [
          { role: "user", content: "Read the logs." },
          ...toolLoop(12),
          { role: "assistant", content: [{ type: "text", text: "Done." }] },
          { role: "user", content: [textBlock("Thanks"), carrierBlock] },
        ],
      };
    }

    it("anchors the previous user turn on the first call after a long tool loop", () => {
      const carrierBlock = textBlock("volatile current-turn metadata");
      const payload = longLoopPayload(carrierBlock);

      applyAnthropicPayloadPolicyToParams(
        payload,
        shortPolicy(),
        new Set(),
        new Set([carrierBlock]),
      );

      expect(payload.messages[0]).toEqual({
        role: "user",
        content: [textBlock("Read the logs.", ephemeral)],
      });
      expect(payload.messages.at(-1)).toEqual({
        role: "user",
        content: [textBlock("Thanks", ephemeral), textBlock("volatile current-turn metadata")],
      });
      const toolResults = allBlocks(payload).filter((block) => block.type === "tool_result");
      expect(toolResults).toHaveLength(12);
      expect(toolResults.filter((block) => block.cache_control !== undefined)).toEqual([]);
      expect(countMarkers(payload)).toBe(3);
    });

    it("keeps message text bytes unchanged when anchoring the previous user turn", () => {
      const payload = longLoopPayload(textBlock("Merged later."));
      payload.messages.push({ role: "user", content: "volatile carrier message" });
      const before = messageTexts(payload);

      applyAnthropicPayloadPolicyToParams(
        payload,
        shortPolicy(),
        new Set([payload.messages.length - 1]),
      );

      expect(payload.messages[0]?.content).toEqual([textBlock("Read the logs.", ephemeral)]);
      expect(payload.messages.at(-1)).toEqual({
        role: "user",
        content: "volatile carrier message",
      });
      expect(messageTexts(payload)).toEqual(before);
    });

    it.each([
      {
        name: "the last stable block before an opted-out block",
        previousContent: [textBlock("first"), textBlock("second"), textBlock("opted out")],
        optOutBlock: 2,
        markedBlock: 1,
      },
      {
        name: "a trailing image block",
        previousContent: [
          textBlock("look at this"),
          { type: "image", source: { type: "base64", media_type: "image/png", data: "aGk=" } },
        ],
        optOutBlock: undefined,
        markedBlock: 1,
      },
    ])(
      "anchors the previous user turn on $name",
      ({ previousContent, optOutBlock, markedBlock }) => {
        const optOutBlocks = new Set<object>(
          optOutBlock === undefined ? [] : [previousContent[optOutBlock]!],
        );
        const payload: TestPayload = {
          system: [{ type: "text", text: "system" }],
          messages: [
            { role: "user", content: previousContent },
            { role: "assistant", content: [{ type: "text", text: "Answer." }] },
            { role: "user", content: "Next question" },
          ],
        };

        applyAnthropicPayloadPolicyToParams(payload, shortPolicy(), new Set(), optOutBlocks);

        expect(payload.messages[0]?.content).toBe(previousContent);
        const marked = previousContent.map((block) => "cache_control" in block);
        expect(marked).toEqual(previousContent.map((_, index) => index === markedBlock));
        expect(payload.messages[2]?.content).toEqual([textBlock("Next question", ephemeral)]);
      },
    );

    it.each([
      {
        name: "a mid-loop call",
        trailing: [
          {
            role: "assistant",
            content: [{ type: "tool_use", id: "tool_1", name: "exec", input: {} }],
          },
          {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "tool_1", content: "out" }],
          },
        ],
        expectedTrailing: [
          {
            role: "assistant",
            content: [{ type: "tool_use", id: "tool_1", name: "exec", input: {} }],
          },
          {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "tool_1",
                content: "out",
                cache_control: ephemeral,
              },
            ],
          },
        ],
      },
      {
        name: "a trailing assistant prefill",
        trailing: [{ role: "assistant", content: [{ type: "text", text: "Sure" }] }],
        expectedTrailing: [{ role: "assistant", content: [{ type: "text", text: "Sure" }] }],
      },
    ])("does not anchor the previous user turn for $name", ({ trailing, expectedTrailing }) => {
      const payload: TestPayload = {
        system: [{ type: "text", text: "system" }],
        messages: [
          { role: "user", content: "Q1" },
          { role: "assistant", content: [{ type: "text", text: "A1" }] },
          { role: "user", content: "Q2" },
          ...trailing,
        ],
      };

      applyAnthropicPayloadPolicyToParams(payload, shortPolicy(), new Set());

      expect(payload.messages).toEqual([
        { role: "user", content: "Q1" },
        { role: "assistant", content: [{ type: "text", text: "A1" }] },
        { role: "user", content: [textBlock("Q2", ephemeral)] },
        ...expectedTrailing,
      ]);
    });

    it("marks only the active user turn when one message marker remains", () => {
      const payload: TestPayload = {
        system: [
          { type: "text", text: "one" },
          { type: "text", text: "two" },
          { type: "text", text: "three" },
        ],
        messages: [
          { role: "user", content: "Q1" },
          { role: "assistant", content: [{ type: "text", text: "A1" }] },
          { role: "user", content: "Q2" },
        ],
      };

      applyAnthropicPayloadPolicyToParams(payload, shortPolicy(), new Set());

      expect(payload.messages[0]).toEqual({ role: "user", content: "Q1" });
      expect(payload.messages[2]).toEqual({ role: "user", content: [textBlock("Q2", ephemeral)] });
      expect(countMarkers(payload)).toBe(4);
    });

    it("keeps an existing previous user marker without adding another", () => {
      const longMarker = { type: "ephemeral" as const, ttl: "1h" as const };
      const payload: TestPayload = {
        system: [{ type: "text", text: "system" }],
        messages: [
          { role: "user", content: [textBlock("Q1", longMarker)] },
          { role: "assistant", content: [{ type: "text", text: "A1" }] },
          { role: "user", content: "Q2" },
        ],
      };

      applyAnthropicPayloadPolicyToParams(payload, shortPolicy(), new Set());

      expect(payload.messages[0]).toEqual({ role: "user", content: [textBlock("Q1", longMarker)] });
      expect(payload.messages[2]).toEqual({ role: "user", content: [textBlock("Q2", ephemeral)] });
      expect(countMarkers(payload)).toBe(3);
    });

    it.each([
      {
        name: "an assistant block",
        history: [
          { role: "user", content: "Q0" },
          { role: "assistant", content: [textBlock("A0", ephemeral)] },
        ],
      },
      {
        name: "nested tool_result content",
        history: [
          {
            role: "assistant",
            content: [{ type: "tool_use", id: "tool_0", name: "exec", input: {} }],
          },
          {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "tool_0",
                content: [textBlock("out", ephemeral)],
              },
            ],
          },
        ],
      },
    ])("skips the previous user anchor when $name already uses the last marker", ({ history }) => {
      const payload: TestPayload = {
        system: [
          { type: "text", text: "one" },
          { type: "text", text: "two" },
        ],
        messages: [
          ...history,
          { role: "user", content: "Q1" },
          { role: "assistant", content: [{ type: "text", text: "A1" }] },
          { role: "user", content: "Q2" },
        ],
      };

      applyAnthropicPayloadPolicyToParams(payload, shortPolicy(), new Set());

      expect(payload.messages[2]).toEqual({ role: "user", content: "Q1" });
      expect(payload.messages[4]).toEqual({ role: "user", content: [textBlock("Q2", ephemeral)] });
      expect(countMarkers(payload)).toBe(4);
    });

    it.each([
      {
        name: "uses the last two free markers",
        system: [textBlock("one"), textBlock("two")],
        messages: [
          { role: "user", content: "Q1" },
          { role: "assistant", content: [textBlock("A1")] },
          { role: "user", content: "Q2" },
        ],
        optOutIndexes: [],
        expected: [
          { role: "user", content: [textBlock("Q1", ephemeral)] },
          { role: "assistant", content: [textBlock("A1")] },
          { role: "user", content: [textBlock("Q2", ephemeral)] },
        ],
        markers: 4,
      },
      {
        name: "skips an opted-out message between the user turns",
        system: [textBlock("system")],
        messages: [
          { role: "user", content: "Q1" },
          { role: "assistant", content: [textBlock("A1")] },
          { role: "user", content: "stale carrier" },
          { role: "user", content: "Q2" },
        ],
        optOutIndexes: [2],
        expected: [
          { role: "user", content: [textBlock("Q1", ephemeral)] },
          { role: "assistant", content: [textBlock("A1")] },
          { role: "user", content: "stale carrier" },
          { role: "user", content: [textBlock("Q2", ephemeral)] },
        ],
        markers: 3,
      },
      {
        name: "skips the tool_result of a previous turn that ended mid-loop",
        system: [textBlock("system")],
        messages: [
          { role: "user", content: "Q0" },
          {
            role: "assistant",
            content: [{ type: "tool_use", id: "tool_0", name: "exec", input: {} }],
          },
          {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "tool_0", content: "out" }],
          },
          { role: "user", content: "Q1" },
        ],
        optOutIndexes: [],
        expected: [
          { role: "user", content: [textBlock("Q0", ephemeral)] },
          {
            role: "assistant",
            content: [{ type: "tool_use", id: "tool_0", name: "exec", input: {} }],
          },
          {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "tool_0", content: "out" }],
          },
          { role: "user", content: [textBlock("Q1", ephemeral)] },
        ],
        markers: 3,
      },
    ])(
      "anchors the previous user turn and $name",
      ({ system, messages, optOutIndexes, expected, markers }) => {
        const payload: TestPayload = { system, messages };

        applyAnthropicPayloadPolicyToParams(payload, shortPolicy(), new Set(optOutIndexes));

        expect(payload.messages).toEqual(expected);
        expect(countMarkers(payload)).toBe(markers);
      },
    );
  });

  it("denies proxied Anthropic service tier but honors explicit long TTL for custom hosts", () => {
    const policy = resolveAnthropicPayloadPolicy({
      provider: "anthropic",
      api: "anthropic-messages",
      baseUrl: "https://proxy.example.com/anthropic",
      cacheRetention: "long",
      enableCacheControl: true,
      serviceTier: "auto",
    });
    const payload = simpleTextPayload();

    applyAnthropicPayloadPolicyToParams(payload, policy, new Set());

    expect(payload).not.toHaveProperty("service_tier");
    expect(payload.system).toEqual([textBlock("Follow policy.", { type: "ephemeral", ttl: "1h" })]);
    expect(payload.messages[0]).toEqual({
      role: "user",
      content: [{ type: "text", text: "Hello", cache_control: { type: "ephemeral", ttl: "1h" } }],
    });
  });

  it("keeps implicit env-driven long retention conservative for custom hosts", () => {
    const previous = process.env.OPENCLAW_CACHE_RETENTION;
    process.env.OPENCLAW_CACHE_RETENTION = "long";
    try {
      const policy = resolveAnthropicPayloadPolicy({
        provider: "anthropic",
        api: "anthropic-messages",
        baseUrl: "https://proxy.example.com/anthropic",
        enableCacheControl: true,
      });
      const payload = simpleTextPayload();

      applyAnthropicPayloadPolicyToParams(payload, policy, new Set());

      expectShortEphemeralTextPayload(payload);
    } finally {
      if (previous === undefined) {
        delete process.env.OPENCLAW_CACHE_RETENTION;
      } else {
        process.env.OPENCLAW_CACHE_RETENTION = previous;
      }
    }
  });

  it("keeps explicit short retention unchanged for custom hosts", () => {
    const policy = resolveAnthropicPayloadPolicy({
      provider: "anthropic",
      api: "anthropic-messages",
      baseUrl: "https://proxy.example.com/anthropic",
      cacheRetention: "short",
      enableCacheControl: true,
    });
    const payload = simpleTextPayload();

    applyAnthropicPayloadPolicyToParams(payload, policy, new Set());

    expectShortEphemeralTextPayload(payload);
  });

  it("splits cached stable system content from uncached dynamic content", () => {
    const policy = resolveAnthropicPayloadPolicy({
      provider: "anthropic",
      api: "anthropic-messages",
      baseUrl: "https://api.anthropic.com/v1",
      cacheRetention: "long",
      enableCacheControl: true,
    });
    const payload = boundarySystemPayload();

    applyAnthropicPayloadPolicyToParams(payload, policy, new Set());

    expect(payload.system).toEqual([
      textBlock("Stable prefix", { type: "ephemeral", ttl: "1h" }),
      textBlock("Dynamic lab suffix"),
    ]);
  });

  it("applies 1h TTL for Vertex AI endpoints with long cache retention", () => {
    const policy = resolveAnthropicPayloadPolicy({
      provider: "anthropic-vertex",
      api: "anthropic-messages",
      baseUrl: "https://us-east5-aiplatform.googleapis.com",
      cacheRetention: "long",
      enableCacheControl: true,
    });
    const payload: TestPayload = {
      system: [
        { type: "text", text: "Follow policy." },
        { type: "text", text: "Use tools carefully." },
      ],
      messages: [{ role: "user", content: "Hello" }],
    };

    applyAnthropicPayloadPolicyToParams(payload, policy, new Set());

    expect(payload.system).toEqual([
      textBlock("Follow policy.", { type: "ephemeral", ttl: "1h" }),
      textBlock("Use tools carefully.", { type: "ephemeral", ttl: "1h" }),
    ]);
    expect(payload.messages[0]).toEqual({
      role: "user",
      content: [{ type: "text", text: "Hello", cache_control: { type: "ephemeral", ttl: "1h" } }],
    });
  });

  it("applies 5m ephemeral cache for Vertex AI endpoints with short cache retention", () => {
    const policy = resolveAnthropicPayloadPolicy({
      provider: "anthropic-vertex",
      api: "anthropic-messages",
      baseUrl: "https://us-east5-aiplatform.googleapis.com",
      cacheRetention: "short",
      enableCacheControl: true,
    });
    const payload = simpleTextPayload();

    applyAnthropicPayloadPolicyToParams(payload, policy, new Set());

    expect(payload.system).toEqual([textBlock("Follow policy.", { type: "ephemeral" })]);
  });

  it("strips the boundary even when cache retention is disabled", () => {
    const policy = resolveAnthropicPayloadPolicy({
      provider: "anthropic",
      api: "anthropic-messages",
      baseUrl: "https://api.anthropic.com/v1",
      cacheRetention: "none",
      enableCacheControl: true,
    });
    const payload = boundarySystemPayload();

    applyAnthropicPayloadPolicyToParams(payload, policy, new Set());

    expect(payload.system).toEqual([textBlock("Stable prefix\nDynamic lab suffix")]);
  });
});
