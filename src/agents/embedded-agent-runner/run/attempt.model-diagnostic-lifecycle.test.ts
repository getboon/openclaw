import { readFileSync } from "node:fs";
import { join } from "node:path";
// Coverage for model-call diagnostic events around attempt stream functions.
import { notifyProviderStreamOpened } from "@openclaw/ai/transports";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import { createRequireRecord } from "openclaw/plugin-sdk/test-fixtures";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTempDirTracker } from "../../../../test/helpers/temp-dir.js";
import {
  onInternalDiagnosticEvent,
  resetDiagnosticEventsForTest,
  type DiagnosticEventPayload,
} from "../../../infra/diagnostic-events.js";
import { createDiagnosticTraceContext } from "../../../infra/diagnostic-trace-context.js";
import { registerDiagnosticTracePropagationBridge } from "../../../infra/diagnostic-trace-propagation.js";
import { flushDiagnosticsTimeline } from "../../../infra/diagnostics-timeline.js";
import {
  resetDiagnosticRunActivityForTest,
  startDiagnosticRunActivityTracking,
} from "../../../logging/diagnostic-run-activity.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../../plugins/hook-runner-global.js";
import { createHookRunnerWithRegistry } from "../../../plugins/hooks.test-fixtures.js";
import { withEnvAsync } from "../../../test-utils/env.js";
import { log } from "../logger.js";
import { wrapStreamFnWithDiagnosticModelCallEvents } from "./attempt.model-diagnostic-events.js";

const tempDirs = createTempDirTracker();

async function collectModelCallEvents(run: () => Promise<void>): Promise<DiagnosticEventPayload[]> {
  // Diagnostics are emitted asynchronously; collect only public model-call
  // events and flush one tick after the stream completes.
  const events: DiagnosticEventPayload[] = [];
  const stop = onInternalDiagnosticEvent((event) => {
    if (event.type.startsWith("model.call.")) {
      events.push(event);
    }
  });
  try {
    await run();
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    return events;
  } finally {
    stop();
  }
}

async function drain(stream: AsyncIterable<unknown>): Promise<void> {
  // Force stream iteration so completion events include response byte and timing
  // accounting.
  for await (const _ of stream) {
    // drain
  }
}

const requireRecord = createRequireRecord("record", "expected-label-object-capitalized");

function readRecordField(record: Record<string, unknown>, key: string, label: string) {
  const value = record[key];
  if (!isRecord(value)) {
    throw new Error(`Expected ${label} to be an object`);
  }
  return value;
}

function expectNumberField(record: Record<string, unknown>, key: string) {
  expect(typeof record[key]).toBe("number");
}

function getEvent(events: readonly DiagnosticEventPayload[], index: number) {
  return requireRecord(events[index], `event ${index}`);
}

function requireMockRecordArg(
  mock: ReturnType<typeof vi.fn>,
  callIndex: number,
  argIndex: number,
  label: string,
) {
  return requireRecord(mock.mock.calls[callIndex]?.[argIndex], label);
}

async function collectProviderTimelineEvents(run: () => Promise<void>) {
  const root = tempDirs.make("openclaw-provider-timeline-");
  const timelinePath = join(root, "timeline.jsonl");
  await withEnvAsync(
    {
      OPENCLAW_DIAGNOSTICS: "1",
      OPENCLAW_DIAGNOSTICS_TIMELINE_PATH: timelinePath,
    },
    run,
  );
  flushDiagnosticsTimeline();
  return readFileSync(timelinePath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => requireRecord(JSON.parse(line), "provider timeline event"))
    .filter((event) => event.type === "provider.request");
}

describe("wrapStreamFnWithDiagnosticModelCallEvents lifecycle", () => {
  beforeEach(() => {
    resetDiagnosticEventsForTest();
    resetDiagnosticRunActivityForTest();
    startDiagnosticRunActivityTracking();
    resetGlobalHookRunner();
  });

  afterEach(() => {
    flushDiagnosticsTimeline();
    tempDirs.cleanup();
    resetDiagnosticEventsForTest();
    resetGlobalHookRunner();
    resetDiagnosticRunActivityForTest();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("emits one successful provider timeline event for result and iterator completion", async () => {
    let now = Date.parse("2026-07-09T18:30:00.000Z");
    vi.spyOn(Date, "now").mockImplementation(() => now);
    async function* stream() {
      yield { type: "text", text: "ok" };
    }
    const originalStream = stream() as unknown as AsyncIterable<unknown> & {
      result: () => Promise<string>;
    };
    originalStream.result = async () => {
      now += 125;
      return "kept";
    };
    const wrapped = wrapStreamFnWithDiagnosticModelCallEvents(
      (() => originalStream) as unknown as StreamFn,
      {
        runId: "run-timeline-success",
        provider: "openai",
        model: "gpt-5.5",
        api: "openai-responses",
        transport: "http",
        trace: createDiagnosticTraceContext(),
        nextCallId: () => "call-timeline-success",
      },
    );

    const events = await collectProviderTimelineEvents(async () => {
      const returned = wrapped(
        {} as never,
        {} as never,
        {} as never,
      ) as unknown as typeof originalStream;
      await returned.result();
      await drain(returned);
    });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "provider.request",
      name: "provider.request",
      timestamp: "2026-07-09T18:30:00.000Z",
      runId: "run-timeline-success",
      spanId: "call-timeline-success",
      durationMs: 125,
      provider: "openai",
      operation: "openai-responses",
      ok: true,
      attributes: {
        model: "gpt-5.5",
        api: "openai-responses",
        transport: "http",
      },
    });
    expect(events[0]?.status).toBeUndefined();
  });

  it("records legacy response status without inferring provider acceptance", async () => {
    const originalOnResponse = vi.fn(async () => undefined);
    const wrapped = wrapStreamFnWithDiagnosticModelCallEvents(
      ((
        model: Parameters<StreamFn>[0],
        _context: Parameters<StreamFn>[1],
        options: Parameters<StreamFn>[2],
      ) => {
        return options?.onResponse?.({ status: 200, headers: { "x-request-id": "req-1" } }, model);
      }) as unknown as StreamFn,
      {
        runId: "run-timeline-status",
        provider: "openai",
        model: "gpt-5.6",
        api: "openai-responses",
        transport: "http",
        trace: createDiagnosticTraceContext(),
        nextCallId: () => "call-timeline-status",
      },
    );

    const events = await collectProviderTimelineEvents(async () => {
      await wrapped(
        { id: "gpt-5.6" } as never,
        {} as never,
        {
          onResponse: originalOnResponse,
        } as never,
      );
    });

    expect(originalOnResponse).toHaveBeenCalledWith(
      { status: 200, headers: { "x-request-id": "req-1" } },
      { id: "gpt-5.6" },
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "provider.request",
      ok: true,
      status: 200,
      attributes: {
        providerAccepted: false,
      },
    });
  });

  it("records provider acceptance when an SDK hides HTTP metadata", async () => {
    const wrapped = wrapStreamFnWithDiagnosticModelCallEvents(
      ((
        _model: Parameters<StreamFn>[0],
        _context: Parameters<StreamFn>[1],
        options: Parameters<StreamFn>[2],
      ) => notifyProviderStreamOpened({ options, cancelStream: vi.fn() })) as unknown as StreamFn,
      {
        runId: "run-timeline-accepted",
        provider: "google",
        model: "gemini-2.5-pro",
        api: "google-generative-ai",
        trace: createDiagnosticTraceContext(),
        nextCallId: () => "call-timeline-accepted",
      },
    );

    const events = await collectProviderTimelineEvents(async () => {
      await wrapped({ id: "gemini-2.5-pro" } as never, {} as never, {});
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "provider.request",
      ok: true,
      attributes: {
        providerAccepted: true,
        providerAcceptanceKind: "provider_stream_opened",
      },
    });
    expect(events[0]?.status).toBeUndefined();
  });

  it("writes Unicode-safe bounded attributes to the provider timeline JSONL", async () => {
    const modelPrefix = "m".repeat(255);
    const exactBoundary = "b".repeat(256);
    const events = await collectProviderTimelineEvents(async () => {
      const cases: Array<{ callId: string; model: string }> = [
        { callId: "call-timeline-unicode-boundary", model: `${modelPrefix}😀tail` },
        { callId: "call-timeline-exact-boundary", model: exactBoundary },
      ];
      for (const { callId, model } of cases) {
        const wrapped = wrapStreamFnWithDiagnosticModelCallEvents(
          (() => undefined) as unknown as StreamFn,
          {
            runId: "run-timeline-unicode-boundary",
            provider: "openai",
            model,
            trace: createDiagnosticTraceContext(),
            nextCallId: () => callId,
          },
        );
        await wrapped({} as never, {} as never, {} as never);
      }
    });

    expect(events).toHaveLength(2);
    const splitBoundaryModel = readRecordField(events[0]!, "attributes", "attributes").model;
    expect(splitBoundaryModel).toBe(modelPrefix);
    expect(splitBoundaryModel).toHaveLength(255);
    expect(splitBoundaryModel).not.toContain("�");
    expect(splitBoundaryModel).not.toMatch(/[\uD800-\uDFFF]/u);
    const exactBoundaryModel = readRecordField(events[1]!, "attributes", "attributes").model;
    expect(exactBoundaryModel).toBe(exactBoundary);
    expect(exactBoundaryModel).toHaveLength(256);
  });

  it("emits one failed provider timeline event for a thrown model call", async () => {
    let now = Date.parse("2026-07-09T18:31:00.000Z");
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const wrapped = wrapStreamFnWithDiagnosticModelCallEvents(
      (() => {
        now += 75;
        throw new Error("provider failed");
      }) as unknown as StreamFn,
      {
        runId: "run-timeline-error",
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        transport: "sse",
        trace: createDiagnosticTraceContext(),
        nextCallId: () => "call-timeline-error",
      },
    );

    const events = await collectProviderTimelineEvents(async () => {
      expect(() => wrapped({} as never, {} as never, {} as never)).toThrow("provider failed");
    });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "provider.request",
      name: "provider.request",
      timestamp: "2026-07-09T18:31:00.000Z",
      runId: "run-timeline-error",
      spanId: "call-timeline-error",
      durationMs: 75,
      provider: "anthropic",
      operation: "sse",
      ok: false,
      attributes: {
        model: "claude-sonnet-4-6",
        transport: "sse",
      },
    });
  });

  it("records a non-2xx provider response on a failed model call", async () => {
    const wrapped = wrapStreamFnWithDiagnosticModelCallEvents(
      (() => {
        throw Object.assign(new Error("rate limited"), { status: 429 });
      }) as unknown as StreamFn,
      {
        runId: "run-timeline-http-error",
        provider: "openai",
        model: "gpt-5.6",
        api: "openai-responses",
        transport: "http",
        trace: createDiagnosticTraceContext(),
        nextCallId: () => "call-timeline-http-error",
      },
    );

    const events = await collectProviderTimelineEvents(async () => {
      expect(() => wrapped({} as never, {} as never, {} as never)).toThrow("rate limited");
    });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "provider.request",
      ok: false,
      status: 429,
    });
  });

  it("keeps an observed response status when the terminal error has another status", async () => {
    const wrapped = wrapStreamFnWithDiagnosticModelCallEvents(
      ((
        model: Parameters<StreamFn>[0],
        _context: Parameters<StreamFn>[1],
        options: Parameters<StreamFn>[2],
      ) => {
        void options?.onResponse?.({ status: 503, headers: {} }, model);
        throw Object.assign(new Error("retry failed"), { status: 429 });
      }) as unknown as StreamFn,
      {
        runId: "run-timeline-observed-http-error",
        provider: "openai",
        model: "gpt-5.6",
        api: "openai-responses",
        transport: "http",
        trace: createDiagnosticTraceContext(),
        nextCallId: () => "call-timeline-observed-http-error",
      },
    );

    const events = await collectProviderTimelineEvents(async () => {
      expect(() => wrapped({} as never, {} as never, {} as never)).toThrow("retry failed");
    });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "provider.request",
      ok: false,
      status: 503,
    });
  });

  it("propagates the trusted model-call traceparent without mutating caller headers", async () => {
    async function* stream() {
      yield { type: "text", text: "ok" };
    }
    const capturedOptions: Array<Parameters<StreamFn>[2]> = [];
    const callerOptions = {
      headers: {
        "X-Custom": "kept",
        TraceParent: "00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01",
      },
      sessionId: "provider-session",
    };
    const exportedTrace = createDiagnosticTraceContext({
      traceId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      spanId: "bbbbbbbbbbbbbbbb",
      traceFlags: "01",
    });
    registerDiagnosticTracePropagationBridge({
      resolveTraceContext: () => exportedTrace,
    });
    const wrapped = wrapStreamFnWithDiagnosticModelCallEvents(
      ((
        _model: Parameters<StreamFn>[0],
        _context: Parameters<StreamFn>[1],
        options: Parameters<StreamFn>[2],
      ) => {
        capturedOptions.push(options);
        return stream();
      }) as unknown as StreamFn,
      {
        runId: "run-1",
        provider: "openai",
        model: "gpt-5.4",
        trace: createDiagnosticTraceContext({
          traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
          spanId: "00f067aa0ba902b7",
          traceFlags: "01",
        }),
        nextCallId: () => "call-traceparent",
      },
    );

    await drain(
      wrapped({} as never, {} as never, callerOptions) as unknown as AsyncIterable<unknown>,
    );

    expect(capturedOptions).toHaveLength(1);
    expect(capturedOptions[0]).not.toBe(callerOptions);
    const capturedOption = requireRecord(capturedOptions[0], "captured stream options");
    expect(capturedOption.sessionId).toBe("provider-session");
    expect(capturedOption.requestId).toBe("call-traceparent");
    const headers = readRecordField(capturedOption, "headers", "captured stream headers");
    expect(headers["X-Custom"]).toBe("kept");
    expect(headers.traceparent).toBe(`00-${exportedTrace.traceId}-${exportedTrace.spanId}-01`);
    expect(capturedOptions[0]?.headers).not.toHaveProperty("TraceParent");
    expect(callerOptions.headers).toEqual({
      "X-Custom": "kept",
      TraceParent: "00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01",
    });
  });

  it("removes caller traceparent when the active exporter cannot resolve a span", async () => {
    async function* stream() {
      yield { type: "text", text: "ok" };
    }
    const capturedOptions: Array<Parameters<StreamFn>[2]> = [];
    registerDiagnosticTracePropagationBridge({
      resolveTraceContext: () => undefined,
    });
    const wrapped = wrapStreamFnWithDiagnosticModelCallEvents(
      ((
        _model: Parameters<StreamFn>[0],
        _context: Parameters<StreamFn>[1],
        options: Parameters<StreamFn>[2],
      ) => {
        capturedOptions.push(options);
        return stream();
      }) as unknown as StreamFn,
      {
        runId: "run-1",
        provider: "openai",
        model: "gpt-5.4",
        trace: createDiagnosticTraceContext(),
        nextCallId: () => "call-no-exported-span",
      },
    );

    await drain(
      wrapped({} as never, {} as never, {
        headers: {
          "X-Custom": "kept",
          TraceParent: "00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01",
        },
      }) as unknown as AsyncIterable<unknown>,
    );

    expect(capturedOptions[0]?.headers).toEqual({ "X-Custom": "kept" });
  });

  it("adds failure kind and memory diagnostics for terminated model calls", async () => {
    const stream = {
      [Symbol.asyncIterator]() {
        return {
          async next(): Promise<IteratorResult<unknown>> {
            throw new Error("terminated");
          },
        };
      },
    };
    const wrapped = wrapStreamFnWithDiagnosticModelCallEvents(
      (() => stream) as unknown as StreamFn,
      {
        runId: "run-1",
        provider: "lmstudio",
        model: "qwen/qwen3.5-9b",
        trace: createDiagnosticTraceContext(),
        nextCallId: () => "call-terminated",
      },
    );

    const events = await collectModelCallEvents(async () => {
      await expect(
        drain(wrapped({} as never, {} as never, {} as never) as AsyncIterable<unknown>),
      ).rejects.toThrow("terminated");
    });

    expect(events.map((event) => event.type)).toEqual(["model.call.started", "model.call.error"]);
    const errorEvent = getEvent(events, 1);
    expect(errorEvent.type).toBe("model.call.error");
    expect(errorEvent.callId).toBe("call-terminated");
    expect(errorEvent.errorCategory).toBe("Error");
    expect(errorEvent.failureKind).toBe("terminated");
    const memory = readRecordField(errorEvent, "memory", "error event memory");
    expectNumberField(memory, "rssBytes");
    expectNumberField(memory, "heapTotalBytes");
    expectNumberField(memory, "heapUsedBytes");
    expectNumberField(memory, "externalBytes");
    expectNumberField(memory, "arrayBuffersBytes");
  });

  it("fires frozen sanitized model-call plugin hooks", async () => {
    const started = vi.fn();
    const ended = vi.fn();
    const { registry } = createHookRunnerWithRegistry([
      { hookName: "model_call_started", handler: started },
      { hookName: "model_call_ended", handler: ended },
    ]);
    initializeGlobalHookRunner(registry);
    const secretChunk = "secret response with Bearer sk-test-secret-value";

    async function* stream() {
      yield { type: "text", text: secretChunk };
    }
    const wrapped = wrapStreamFnWithDiagnosticModelCallEvents(
      (() => stream()) as unknown as StreamFn,
      {
        runId: "run-1",
        sessionKey: "session-key",
        sessionId: "session-id",
        provider: "openai",
        model: "gpt-5.4",
        api: "openai-responses",
        transport: "http",
        contextTokenBudget: 150_000,
        contextWindowSource: "modelsConfig",
        contextWindowReferenceTokens: 200_000,
        trace: createDiagnosticTraceContext(),
        nextCallId: () => "call-hook",
      },
    );

    const events = await collectModelCallEvents(async () => {
      await drain(wrapped({} as never, {} as never, {} as never) as AsyncIterable<unknown>);
    });
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });

    expect(events.map((event) => event.type)).toEqual([
      "model.call.started",
      "model.call.completed",
    ]);
    const startedEvent = requireMockRecordArg(started, 0, 0, "started hook event");
    expect(startedEvent.runId).toBe("run-1");
    expect(startedEvent.callId).toBe("call-hook");
    expect(startedEvent.sessionKey).toBe("session-key");
    expect(startedEvent.sessionId).toBe("session-id");
    expect(startedEvent.provider).toBe("openai");
    expect(startedEvent.model).toBe("gpt-5.4");
    expect(startedEvent.api).toBe("openai-responses");
    expect(startedEvent.transport).toBe("http");
    expect(startedEvent.contextTokenBudget).toBe(150_000);
    expect(startedEvent.contextWindowSource).toBe("modelsConfig");
    expect(startedEvent.contextWindowReferenceTokens).toBe(200_000);
    const startedCtx = requireMockRecordArg(started, 0, 1, "started hook context");
    expect(startedCtx.runId).toBe("run-1");
    expect(startedCtx.sessionKey).toBe("session-key");
    expect(startedCtx.sessionId).toBe("session-id");
    expect(startedCtx.modelProviderId).toBe("openai");
    expect(startedCtx.modelId).toBe("gpt-5.4");
    expect(startedCtx.contextTokenBudget).toBe(150_000);
    expect(startedCtx.contextWindowSource).toBe("modelsConfig");
    expect(startedCtx.contextWindowReferenceTokens).toBe(200_000);
    const endedEvent = requireMockRecordArg(ended, 0, 0, "ended hook event");
    expect(endedEvent.runId).toBe("run-1");
    expect(endedEvent.callId).toBe("call-hook");
    expect(endedEvent.outcome).toBe("completed");
    expect(endedEvent.contextTokenBudget).toBe(150_000);
    expect(endedEvent.contextWindowSource).toBe("modelsConfig");
    expect(endedEvent.contextWindowReferenceTokens).toBe(200_000);
    expectNumberField(endedEvent, "durationMs");
    expectNumberField(endedEvent, "responseStreamBytes");
    expectNumberField(endedEvent, "timeToFirstByteMs");
    const endedCtx = requireMockRecordArg(ended, 0, 1, "ended hook context");
    expect(endedCtx.runId).toBe("run-1");
    expect(Object.isFrozen(startedEvent)).toBe(true);
    expect(Object.isFrozen(startedCtx)).toBe(true);
    expect(Object.isFrozen(startedCtx.trace)).toBe(true);
    expect(JSON.stringify([started.mock.calls, ended.mock.calls])).not.toContain(secretChunk);
  });

  it("keeps core model-call diagnostics while suppressing finalization plugin hooks", async () => {
    const started = vi.fn();
    const ended = vi.fn();
    const { registry } = createHookRunnerWithRegistry([
      { hookName: "model_call_started", handler: started },
      { hookName: "model_call_ended", handler: ended },
    ]);
    initializeGlobalHookRunner(registry);
    async function* stream() {
      yield { type: "text", text: "final answer" };
    }
    const wrapped = wrapStreamFnWithDiagnosticModelCallEvents(
      (() => stream()) as unknown as StreamFn,
      {
        runId: "run-finalization",
        provider: "openai",
        model: "gpt-5.4",
        trace: createDiagnosticTraceContext(),
        nextCallId: () => "call-finalization",
        suppressPluginHooks: true,
      },
    );

    const events = await collectModelCallEvents(async () => {
      await drain(wrapped({} as never, {} as never, {} as never) as AsyncIterable<unknown>);
    });
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });

    expect(events.map((event) => event.type)).toEqual([
      "model.call.started",
      "model.call.completed",
    ]);
    expect(started).not.toHaveBeenCalled();
    expect(ended).not.toHaveBeenCalled();
  });

  it("emits Boon usage headers (session + user) from ctx without mutating caller headers", async () => {
    async function* stream() {
      yield { type: "text", text: "ok" };
    }
    const capturedOptions: Array<Parameters<StreamFn>[2]> = [];
    const callerOptions = { headers: { "X-Custom": "kept" } };
    const wrapped = wrapStreamFnWithDiagnosticModelCallEvents(
      ((
        _model: Parameters<StreamFn>[0],
        _context: Parameters<StreamFn>[1],
        options: Parameters<StreamFn>[2],
      ) => {
        capturedOptions.push(options);
        return stream();
      }) as unknown as StreamFn,
      {
        runId: "run-boon",
        sessionId: "thread-42",
        senderId: "U0123ABCD",
        senderName: "Alice",
        senderSource: "slack",
        threadId: "4242",
        provider: "anthropic",
        model: "claude",
        trace: createDiagnosticTraceContext({
          traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
          spanId: "00f067aa0ba902b7",
          traceFlags: "01",
        }),
        nextCallId: () => "call-boon",
      },
    );

    await drain(
      wrapped({} as never, {} as never, callerOptions) as unknown as AsyncIterable<unknown>,
    );

    const headers = readRecordField(
      requireRecord(capturedOptions[0], "captured stream options"),
      "headers",
      "captured stream headers",
    );
    expect(headers["x-boon-session-id"]).toBe("thread-42");
    expect(headers["x-boon-user-id"]).toBe("U0123ABCD");
    expect(headers["x-boon-user-name"]).toBe("Alice");
    expect(headers["x-boon-user-source"]).toBe("slack");
    expect(headers["x-boon-thread-id"]).toBe("4242");
    expect(headers["X-Custom"]).toBe("kept"); // caller header preserved
    expect(typeof headers.traceparent).toBe("string"); // composes with traceparent
    // Caller's original headers object is not mutated.
    expect(callerOptions.headers).toEqual({ "X-Custom": "kept" });
  });

  it("preserves a preexisting smoke session header over ordinary attribution", async () => {
    async function* stream() {
      yield { type: "text", text: "ok" };
    }
    const capturedOptions: Array<Parameters<StreamFn>[2]> = [];
    const wrapped = wrapStreamFnWithDiagnosticModelCallEvents(
      ((
        _model: Parameters<StreamFn>[0],
        _context: Parameters<StreamFn>[1],
        options: Parameters<StreamFn>[2],
      ) => {
        capturedOptions.push(options);
        return stream();
      }) as unknown as StreamFn,
      {
        runId: "run-smoke",
        sessionId: "thread-42",
        provider: "anthropic",
        model: "claude",
        trace: createDiagnosticTraceContext({
          traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
          spanId: "00f067aa0ba902b7",
          traceFlags: "01",
        }),
        nextCallId: () => "call-smoke",
      },
    );

    await drain(
      wrapped({} as never, {} as never, {
        headers: {
          "X-Boon-Session-ID": "provisioning-smoke-run",
        },
      }) as unknown as AsyncIterable<unknown>,
    );

    const headers = readRecordField(
      requireRecord(capturedOptions[0], "captured stream options"),
      "headers",
      "captured stream headers",
    );
    expect(headers["X-Boon-Session-ID"]).toBe("provisioning-smoke-run");
    expect(headers["x-boon-session-id"]).toBeUndefined();
  });

  it("omits Boon usage headers when ctx has neither session nor sender", async () => {
    async function* stream() {
      yield { type: "text", text: "ok" };
    }
    const capturedOptions: Array<Parameters<StreamFn>[2]> = [];
    const wrapped = wrapStreamFnWithDiagnosticModelCallEvents(
      ((
        _model: Parameters<StreamFn>[0],
        _context: Parameters<StreamFn>[1],
        options: Parameters<StreamFn>[2],
      ) => {
        capturedOptions.push(options);
        return stream();
      }) as unknown as StreamFn,
      {
        runId: "run-none",
        provider: "anthropic",
        model: "claude",
        trace: createDiagnosticTraceContext({
          traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
          spanId: "00f067aa0ba902b7",
          traceFlags: "01",
        }),
        nextCallId: () => "call-none",
      },
    );

    await drain(
      wrapped({} as never, {} as never, { headers: {} }) as unknown as AsyncIterable<unknown>,
    );

    const headers = readRecordField(
      requireRecord(capturedOptions[0], "captured stream options"),
      "headers",
      "captured stream headers",
    );
    expect(headers).not.toHaveProperty("x-boon-session-id");
    expect(headers).not.toHaveProperty("x-boon-user-id");
    expect(headers).not.toHaveProperty("x-boon-user-name");
    expect(headers).not.toHaveProperty("x-boon-user-source");
    expect(headers).not.toHaveProperty("x-boon-thread-id");
  });

  // Capture the outbound headers for a given partial diagnostic ctx.
  async function boonHeadersFor(
    partialCtx: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    async function* stream() {
      yield { type: "text", text: "ok" };
    }
    const captured: Array<Parameters<StreamFn>[2]> = [];
    const wrapped = wrapStreamFnWithDiagnosticModelCallEvents(
      ((
        _m: Parameters<StreamFn>[0],
        _c: Parameters<StreamFn>[1],
        options: Parameters<StreamFn>[2],
      ) => {
        captured.push(options);
        return stream();
      }) as unknown as StreamFn,
      {
        runId: "run-x",
        provider: "anthropic",
        model: "claude",
        trace: createDiagnosticTraceContext({
          traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
          spanId: "00f067aa0ba902b7",
          traceFlags: "01",
        }),
        nextCallId: () => "call-x",
        ...partialCtx,
      },
    );
    await drain(
      wrapped({} as never, {} as never, { headers: {} }) as unknown as AsyncIterable<unknown>,
    );
    return readRecordField(
      requireRecord(captured[0], "captured stream options"),
      "headers",
      "captured stream headers",
    );
  }

  it("emits each usage header independently of the others", async () => {
    const sessionOnly = await boonHeadersFor({ sessionId: "thread-1" });
    expect(sessionOnly["x-boon-session-id"]).toBe("thread-1");
    expect(sessionOnly).not.toHaveProperty("x-boon-user-id");
    expect(sessionOnly).not.toHaveProperty("x-boon-user-name");

    const userOnly = await boonHeadersFor({ senderId: "U9", senderName: "Bob" });
    expect(userOnly["x-boon-user-id"]).toBe("U9");
    expect(userOnly["x-boon-user-name"]).toBe("Bob");
    expect(userOnly).not.toHaveProperty("x-boon-session-id");

    const threadOnly = await boonHeadersFor({ threadId: "4242" });
    expect(threadOnly["x-boon-thread-id"]).toBe("4242");
    expect(threadOnly).not.toHaveProperty("x-boon-session-id");
    expect(threadOnly).not.toHaveProperty("x-boon-user-id");
  });

  it("falls back to usageAttribution for the user headers when the run has no sender", async () => {
    // Subagent children and plugin-started runs have no inbound sender of their own.
    const headers = await boonHeadersFor({
      sessionId: "child-session",
      usageAttribution: { userId: "U-ALICE", userName: "Alice", userSource: "slack" },
    });
    expect(headers["x-boon-user-id"]).toBe("U-ALICE");
    expect(headers["x-boon-user-name"]).toBe("Alice");
    expect(headers["x-boon-user-source"]).toBe("slack");
    expect(headers["x-boon-session-id"]).toBe("child-session");
  });

  it("prefers the turn sender over usageAttribution without mixing identities", async () => {
    const headers = await boonHeadersFor({
      senderId: "U-BOB",
      usageAttribution: { userId: "U-ALICE", userName: "Alice", userSource: "slack" },
    });
    expect(headers["x-boon-user-id"]).toBe("U-BOB");
    // Bob has no name/source on this turn; Alice's must not be attached to Bob's id.
    expect(headers).not.toHaveProperty("x-boon-user-name");
    expect(headers).not.toHaveProperty("x-boon-user-source");
  });

  it("emits x-boon-gateway-obo-token from oboToken and omits it when absent", async () => {
    // ENG-19115 — the gateway-audience OBO (set on MsgContext.OboToken by
    // anychat-boon-web, ENG-19116) rides to x-boon-gateway-obo-token so the
    // gateway can verify it and skip metering internal-test traffic. The header
    // name is pinned by the gateway verifier (boon-llm-gateway obo.go); mirrors
    // x-boon-user-id.
    const withObo = await boonHeadersFor({ oboToken: "eyJ.gateway-aud.tok" });
    expect(withObo["x-boon-gateway-obo-token"]).toBe("eyJ.gateway-aud.tok");

    const withoutObo = await boonHeadersFor({ senderId: "U9" });
    expect(withoutObo).not.toHaveProperty("x-boon-gateway-obo-token");
  });

  it("emits the OBO header for a sender-less child run and logs only presence, never the value", async () => {
    const token = "eyJ.child-run.secret-obo";
    const debugSpy = vi.spyOn(log, "debug");
    try {
      const child = await boonHeadersFor({
        sessionId: "child-session",
        oboToken: token,
        usageAttribution: { userId: "U-ALICE", userName: "Alice", userSource: "slack" },
      });
      expect(child["x-boon-gateway-obo-token"]).toBe(token);
      expect(child["x-boon-user-id"]).toBe("U-ALICE");

      const noToken = await boonHeadersFor({
        sessionId: "child-session",
        usageAttribution: { userId: "U-ALICE" },
      });
      expect(noToken).not.toHaveProperty("x-boon-gateway-obo-token");

      const lines = debugSpy.mock.calls.map((args) => args.map(String).join(" "));
      expect(lines.some((line) => line.includes("obo=present"))).toBe(true);
      expect(lines.some((line) => line.includes("obo=absent"))).toBe(true);
      expect(lines.join("\n")).not.toContain(token);
    } finally {
      debugSpy.mockRestore();
    }
  });

  it("strips control characters from header values and omits all-control values", async () => {
    const headers = await boonHeadersFor({
      senderId: "U1",
      senderName: "Alice\r\nX-Injected: evil",
      senderSource: "\n\r\t", // only control chars → omitted
    });
    // CR/LF removed so no header injection / no rejected control chars.
    expect(headers["x-boon-user-name"]).toBe("AliceX-Injected: evil");
    expect(String(headers["x-boon-user-name"])).not.toMatch(/[\r\n]/);
    expect(headers).not.toHaveProperty("x-boon-user-source");
  });

  it("strips non-ASCII (emoji / U+2028) that the header layer can't carry", async () => {
    const headers = await boonHeadersFor({
      senderId: "U1",
      senderName: "Alice\u{1F600}Cooper", // emoji embedded, no surrounding spaces
      senderSource: "\u{1F680}", // only an emoji → nothing printable → omitted
    });
    expect(headers["x-boon-user-name"]).toBe("AliceCooper");
    // Only printable ASCII survives.
    expect(String(headers["x-boon-user-name"])).toMatch(/^[ -~]*$/);
    expect(headers).not.toHaveProperty("x-boon-user-source");
  });
});
