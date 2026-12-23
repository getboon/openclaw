import type { Context, Model, SimpleStreamOptions } from "openclaw/plugin-sdk/llm";
import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import type { CompactionProvider } from "../../plugins/compaction-provider.js";
import { requireActivePluginRegistry } from "../../plugins/runtime.js";
import {
  getCompactionSafeguardRuntime,
  setCompactionSafeguardRuntime,
} from "../agent-hooks/compaction-safeguard-runtime.js";
import compactionSafeguardExtension from "../agent-hooks/compaction-safeguard.js";
import { compactWithSafetyTimeout } from "../embedded-agent-runner/compaction-safety-timeout.js";
import { subscribeEmbeddedAgentSession } from "../embedded-agent-subscribe.js";
import { estimateContextTokens } from "../runtime/index.js";
import { agentSessionSetContextReplacementHook } from "./agent-session-compaction.js";
import {
  createResultHandlers,
  collectCompactionEnds,
} from "./agent-session-compaction.test-support.js";
import {
  createAssistant,
  createAssistantResultStream,
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
  streamMocks,
  testModel,
} from "./agent-session-loop-correctness.test-support.js";
import {
  createCompactionHandlers,
  createResourceLoader,
} from "./agent-session-loop-resource-loader.test-support.js";
import { createEventBus } from "./event-bus.js";
import { loadExtensionFromFactory } from "./extensions/loader.js";
import { SessionManager } from "./session-manager.js";
import { SettingsManager } from "./settings-manager.js";

registerAgentSessionLoopTestLifecycle();

describe("AgentSession compaction (manual)", () => {
  it.each([
    { name: "provider timeout", errorName: "TimeoutError", cancelCaller: false, recovers: false },
    {
      name: "provider timeout recovery",
      errorName: "TimeoutError",
      cancelCaller: false,
      recovers: true,
    },
    { name: "ordinary provider failure", errorName: "Error", cancelCaller: false, recovers: false },
    { name: "provider-side abort", errorName: "AbortError", cancelCaller: false, recovers: true },
    { name: "caller cancellation", errorName: "AbortError", cancelCaller: true, recovers: false },
  ])(
    "preserves the safeguard boundary after $name",
    async ({ errorName, cancelCaller, recovers }) => {
      // A synthetic API plus the registered stream keep both real summarizers offline.
      const model = {
        ...testModel,
        api: "compaction-test-api",
        contextWindow: 4_096,
        maxTokens: 128,
      };
      const summary = recovers
        ? [
            "## Decisions\nThe old prompt was answered.",
            "## Open TODOs\nNone.",
            "## Constraints/Rules\nPreserve the session history.",
            "## Pending user asks\nNone.",
            "## Exact identifiers\nNone.",
          ].join("\n\n")
        : "Core summary without required safeguard headings";
      const recoveredSummary = [
        "## Latest user request context",
        JSON.stringify("old prompt"),
        "",
        summary,
      ].join("\n");
      const sessionManager = SessionManager.inMemory();
      sessionManager.appendMessage({ role: "user", content: "old prompt", timestamp: 1 });
      sessionManager.appendMessage({
        ...createAssistant(model, [{ type: "text", text: "old answer" }]),
        timestamp: 2,
      });
      sessionManager.appendMessage({ role: "user", content: "latest prompt", timestamp: 3 });
      const providerStarted = createDeferred();
      const releaseProvider = createDeferred();
      const summarize = vi.fn<CompactionProvider["summarize"]>(async () => {
        providerStarted.resolve();
        await releaseProvider.promise;
        throw Object.assign(new Error("synthetic custom-provider failure"), { name: errorName });
      });
      const registration = {
        provider: { id: "session-compaction-test", label: "Session compaction test", summarize },
      };
      const registry = requireActivePluginRegistry();
      registry.compactionProviders.push(registration);
      setCompactionSafeguardRuntime(sessionManager, {
        provider: registration.provider.id,
        model,
        recentTurnsPreserve: 0,
        qualityGuardEnabled: true,
        qualityGuardMaxRetries: 0,
      });
      const network = vi
        .spyOn(globalThis, "fetch")
        .mockRejectedValue(new Error("Unexpected network request in compaction test"));
      const eventBus = createEventBus();
      try {
        const resourceLoader = createResourceLoader();
        const extensions = resourceLoader.getExtensions();
        extensions.extensions.push(
          await loadExtensionFromFactory(
            compactionSafeguardExtension,
            sessionManager.getCwd(),
            eventBus,
            extensions.runtime,
          ),
        );
        streamMocks.streamSimple.mockImplementation(
          (activeModel: Model, _context: Context, options?: SimpleStreamOptions) =>
            createAssistantResultStream(
              createAssistant(
                activeModel,
                [{ type: "text", text: summary }],
                options?.signal?.aborted ? "aborted" : "stop",
              ),
            ),
        );
        const { session } = await createTestSession({
          model,
          sessionManager,
          resourceLoader,
          settingsManager: SettingsManager.inMemory({
            compaction: { enabled: false, reserveTokens: 64, keepRecentTokens: 1 },
            retry: { enabled: false },
          }),
        });
        const subscription = subscribeEmbeddedAgentSession({
          session,
          runId: "run-safeguard-summary-usage",
        });
        const entriesBefore = structuredClone(sessionManager.getEntries());
        const messagesBefore = structuredClone(session.messages);
        const compactionEnds = collectCompactionEnds(session);
        const compaction = session.compact().then(
          (result) => ({ status: "resolved", summary: result.summary }),
          (error: unknown) => ({
            status: "rejected",
            error: error instanceof Error ? error.message : String(error),
          }),
        );
        // Cancel through the public session API while the custom provider is in flight.
        await Promise.race([providerStarted.promise, compaction]);
        const callerSignal = summarize.mock.calls[0]?.[0].signal;
        const callerAbortedAtProviderEntry = callerSignal?.aborted;
        if (cancelCaller) {
          session.abortCompaction();
        }
        releaseProvider.resolve();
        const result = await compaction;
        const appended = sessionManager
          .getEntries()
          .filter((entry) => entry.type === "compaction")
          .map(({ summary: text, fromHook }) => ({ summary: text, fromHook }));

        const observation = {
          providerCalls: summarize.mock.calls.length,
          callerAbortedAtProviderEntry,
          callerAborted: callerSignal?.aborted,
          result,
          outcomes: compactionEnds.map((event) => event.outcome.status),
          appended,
        };
        expect(subscription.getUsageTotals()?.total ?? 0).toBe(
          streamMocks.streamSimple.mock.calls.length * 2,
        );
        subscription.unsubscribe();
        expect.soft(observation).toMatchObject({
          providerCalls: 1,
          callerAbortedAtProviderEntry: false,
          callerAborted: cancelCaller,
          result: recovers
            ? { status: "resolved", summary: recoveredSummary }
            : { status: "rejected" },
          outcomes: [recovers ? "completed" : "aborted"],
          appended: recovers ? [{ summary: recoveredSummary, fromHook: true }] : [],
        });
        // The guarded pipeline may chunk the history; do not pin its request count.
        if (!cancelCaller) {
          expect(streamMocks.streamSimple).toHaveBeenCalled();
        }
        if (!recovers) {
          expect.soft(sessionManager.getEntries()).toEqual(entriesBefore);
          expect.soft(session.messages).toEqual(messagesBefore);
        }
        if (!cancelCaller && !recovers) {
          expect(getCompactionSafeguardRuntime(sessionManager)?.cancellation?.reason).toContain(
            "failed quality checks",
          );
        }
        expect(network.mock.calls.length).toBe(0);
      } finally {
        releaseProvider.resolve();
        setCompactionSafeguardRuntime(sessionManager, null);
        registry.compactionProviders.splice(registry.compactionProviders.indexOf(registration), 1);
        eventBus.clear();
        network.mockRestore();
      }
    },
  );

  it.each([
    {
      name: "long untrusted focus",
      instructions: `\nKeep <API>\r\n\u0000‮${"😀".repeat(900)}  `,
      expectedFocus: `Keep &lt;API&gt;\n${"😀".repeat(786)}`,
    },
    { name: "blank focus", instructions: " \n\t ", expectedFocus: undefined },
    { name: "absent focus", instructions: undefined, expectedFocus: undefined },
  ])(
    "prepares $name for core without changing the extension input",
    async ({ instructions, expectedFocus }) => {
      const sessionManager = SessionManager.inMemory();
      sessionManager.appendMessage({ role: "user", content: "old prompt", timestamp: 1 });
      sessionManager.appendMessage({
        ...createAssistant(testModel, [{ type: "text", text: "old answer" }]),
        timestamp: 2,
      });
      sessionManager.appendMessage({ role: "user", content: "split prompt", timestamp: 3 });
      sessionManager.appendMessage({
        ...createAssistant(testModel, [{ type: "text", text: "retained answer" }]),
        timestamp: 4,
      });
      const observedInstructions: Array<string | undefined> = [];
      const prompts: string[] = [];
      const eventBus = createEventBus();
      const network = vi
        .spyOn(globalThis, "fetch")
        .mockRejectedValue(new Error("Unexpected network request in compaction test"));
      try {
        const resourceLoader = createResourceLoader();
        const extensions = resourceLoader.getExtensions();
        extensions.extensions.push(
          await loadExtensionFromFactory(
            (api) => {
              api.on("session_before_compact", (event) => {
                observedInstructions.push(event.customInstructions);
              });
            },
            sessionManager.getCwd(),
            eventBus,
            extensions.runtime,
          ),
        );
        streamMocks.streamSimple.mockImplementation((model: Model, context: Context) => {
          const message = context.messages[0];
          if (message?.role !== "user") {
            throw new Error("expected a user summary prompt");
          }
          prompts.push(
            typeof message.content === "string"
              ? message.content
              : message.content.map((block) => (block.type === "text" ? block.text : "")).join(""),
          );
          return createAssistantResultStream(
            createAssistant(model, [{ type: "text", text: "compacted summary" }]),
          );
        });
        const { session } = await createTestSession({
          sessionManager,
          resourceLoader,
          settingsManager: SettingsManager.inMemory({
            compaction: { enabled: false, reserveTokens: 1_000, keepRecentTokens: 1 },
            retry: { enabled: false },
          }),
        });

        await session.compact(instructions);

        expect(observedInstructions).toEqual([instructions]);
        expect(prompts).toHaveLength(2);
        for (const prompt of prompts) {
          if (expectedFocus) {
            expect.soft(prompt).toContain(`<untrusted-text>\n${expectedFocus}\n</untrusted-text>`);
            expect.soft(prompt).not.toContain("\u0000");
            expect.soft(prompt).not.toContain("‮");
          } else {
            expect.soft(prompt).not.toContain("Additional focus:");
          }
        }
        expect(
          sessionManager
            .getEntries()
            .filter((entry) => entry.type === "compaction")
            .map((entry) => entry.fromHook),
        ).toEqual([false]);
        expect(network.mock.calls.length).toBe(0);
      } finally {
        eventBus.clear();
        network.mockRestore();
      }
    },
  );

  it("projects a rejected manual cancellation as aborted without recording compaction", async () => {
    const sessionManager = SessionManager.inMemory();
    sessionManager.appendMessage({ role: "user", content: "old prompt", timestamp: 1 });
    sessionManager.appendMessage({
      ...createAssistant(testModel, [{ type: "text", text: "old answer" }]),
      timestamp: 2,
    });
    const handlers = createCompactionHandlers();
    const syntheticError = new Error("synthetic manual cancellation rejection");
    const abortActiveCompaction = () => session.abortCompaction();
    handlers.set("session_before_compact", [
      async () => {
        abortActiveCompaction();
        throw syntheticError;
      },
    ]);
    streamMocks.streamSimple.mockImplementation(
      (_activeModel: Model, _context: Context, options?: SimpleStreamOptions) => {
        if (options?.signal?.aborted) {
          throw syntheticError;
        }
        return createAssistantResultStream(
          createAssistant(testModel, [{ type: "text", text: "unexpected compaction" }]),
        );
      },
    );
    const { session } = await createTestSession({
      sessionManager,
      resourceLoader: createResourceLoader(handlers),
    });
    const onAgentEvent = vi.fn();
    const subscription = subscribeEmbeddedAgentSession({
      session,
      runId: "run-rejected-manual-cancellation",
      onAgentEvent,
    });

    await expect(session.compact()).rejects.toBe(syntheticError);

    const compactionEvents = onAgentEvent.mock.calls
      .map(([event]) => event)
      .filter((event) => event.stream === "compaction");
    expect(compactionEvents).toHaveLength(2);
    expect(compactionEvents.at(-1)).toEqual({
      stream: "compaction",
      data: {
        phase: "end",
        outcome: "aborted",
        completed: false,
        willRetry: false,
      },
    });
    expect(subscription.getCompactionCount()).toBe(0);
    expect(subscription.getLastCompactionTokensAfter()).toBeUndefined();
    expect(sessionManager.getEntries().some((entry) => entry.type === "compaction")).toBe(false);
    subscription.unsubscribe();
  });

  it("caps extension summaries before persistence and manual return", async () => {
    const sessionManager = SessionManager.inMemory();
    sessionManager.appendMessage({ role: "user", content: "old prompt", timestamp: 1 });
    sessionManager.appendMessage({
      ...createAssistant(testModel, [{ type: "text", text: "old answer" }]),
      timestamp: 2,
    });
    const oversizedSummary = "summary detail ".repeat(2_000);
    let manualRequestState: string | undefined;
    const { session } = await createTestSession({
      sessionManager,
      resourceLoader: createResourceLoader(
        createResultHandlers(oversizedSummary, undefined, (preparation) => {
          manualRequestState = preparation.latestUnresolvedUserRequest;
        }),
      ),
    });

    const result = await session.compact();
    const persisted = sessionManager.getBranch().findLast((entry) => entry.type === "compaction");

    expect(result.summary.length).toBeLessThanOrEqual(16_000);
    expect(result.summary).toContain("[Compaction summary truncated to fit budget]");
    expect(persisted).toMatchObject({ type: "compaction", summary: result.summary });
    expect(manualRequestState).toBeUndefined();
  });

  it("collapses manual compaction to the summary when keepRecentTokens is unset", async () => {
    const sessionManager = SessionManager.inMemory();
    sessionManager.appendMessage({
      role: "user",
      content: "MARKER_OLD_1 ".repeat(4_000),
      timestamp: 1,
    });
    sessionManager.appendMessage(createAssistant(testModel, [{ type: "text", text: "ack 1" }]));
    sessionManager.appendMessage({
      role: "user",
      content: "MARKER_OLD_2 ".repeat(4_000),
      timestamp: 2,
    });
    sessionManager.appendMessage(createAssistant(testModel, [{ type: "text", text: "ack 2" }]));
    const recentId = sessionManager.appendMessage({
      role: "user",
      content: "MARKER_RECENT most recent question",
      timestamp: 3,
    });
    let observedFirstKeptEntryId: string | undefined;
    const { session } = await createTestSession({
      sessionManager,
      resourceLoader: createResourceLoader(
        createResultHandlers("condensed", undefined, (preparation) => {
          observedFirstKeptEntryId = preparation.firstKeptEntryId;
        }),
      ),
      settingsManager: SettingsManager.inMemory({ retry: { enabled: false } }),
    });

    await session.compact();

    expect(observedFirstKeptEntryId).toBe(recentId);
  });

  it("respects an explicitly configured keepRecentTokens on manual compaction", async () => {
    const sessionManager = SessionManager.inMemory();
    sessionManager.appendMessage({
      role: "user",
      content: "MARKER_OLD_0 ".repeat(4_000),
      timestamp: 1,
    });
    sessionManager.appendMessage(createAssistant(testModel, [{ type: "text", text: "ack 0" }]));
    sessionManager.appendMessage({
      role: "user",
      content: "MARKER_OLD_1 ".repeat(4_000),
      timestamp: 2,
    });
    sessionManager.appendMessage(createAssistant(testModel, [{ type: "text", text: "ack 1" }]));
    sessionManager.appendMessage({
      role: "user",
      content: "MARKER_OLD_2 ".repeat(4_000),
      timestamp: 3,
    });
    sessionManager.appendMessage(createAssistant(testModel, [{ type: "text", text: "ack 2" }]));
    const recentId = sessionManager.appendMessage({
      role: "user",
      content: "MARKER_RECENT most recent question",
      timestamp: 4,
    });
    let observedFirstKeptEntryId: string | undefined;
    const { session } = await createTestSession({
      sessionManager,
      resourceLoader: createResourceLoader(
        createResultHandlers("condensed", undefined, (preparation) => {
          observedFirstKeptEntryId = preparation.firstKeptEntryId;
        }),
      ),
      settingsManager: SettingsManager.inMemory({
        compaction: { keepRecentTokens: 20_000 },
        retry: { enabled: false },
      }),
    });

    await session.compact();

    expect(observedFirstKeptEntryId).not.toBe(recentId);
  });

  it("reports replacement tokens and the exact equal-summary entry before a post-commit hook finishes", async () => {
    const sessionManager = SessionManager.inMemory();
    const summary = "The same bounded summary";
    const oldUserId = sessionManager.appendMessage({
      role: "user",
      content: "old prompt",
      timestamp: 1,
    });
    sessionManager.appendMessage({
      ...createAssistant(testModel, [{ type: "text", text: "old answer" }]),
      timestamp: 2,
    });
    const oldCompactionId = sessionManager.appendCompaction(summary, oldUserId, 100);
    const recentUserId = sessionManager.appendMessage({
      role: "user",
      content: "recent prompt",
      timestamp: 3,
    });
    sessionManager.appendMessage({
      ...createAssistant(testModel, [{ type: "text", text: "recent answer" }]),
      timestamp: 4,
    });
    const hookEntered = createDeferred();
    const releaseHook = createDeferred();
    const eventBus = createEventBus();
    let reportedCompactionId: string | undefined;
    const replacementTokens: Array<number | undefined> = [];
    const resourceLoader = createResourceLoader(createResultHandlers(summary, recentUserId));
    const extensions = resourceLoader.getExtensions();
    extensions.extensions.push(
      await loadExtensionFromFactory(
        (api) => {
          api.on("session_compact", async (event) => {
            reportedCompactionId = event.compactionEntry.id;
            hookEntered.resolve();
            await releaseHook.promise;
          });
        },
        sessionManager.getCwd(),
        eventBus,
        extensions.runtime,
      ),
    );
    try {
      const { session } = await createTestSession({
        sessionManager,
        resourceLoader,
        settingsManager: SettingsManager.inMemory({
          compaction: { enabled: false, reserveTokens: 0, keepRecentTokens: 1 },
          retry: { enabled: false },
        }),
      });
      session[agentSessionSetContextReplacementHook]((tokensAfter?: number) => {
        replacementTokens.push(tokensAfter);
      });
      const compactionEnds = collectCompactionEnds(session);
      const controller = new AbortController();
      const cancelled = new Error("caller stopped after the transcript replacement");
      const work = session.compact();
      const bounded = compactWithSafetyTimeout(() => work, 30_000, {
        abortSignal: controller.signal,
        onCancel: () => session.abortCompaction(),
      });
      try {
        await Promise.race([hookEntered.promise, bounded]);
        const committed = sessionManager
          .getBranch()
          .findLast((entry) => entry.type === "compaction");
        if (!committed) {
          throw new Error("expected the replacement compaction entry");
        }
        const contextTokens = estimateContextTokens(session.messages).tokens;
        expect(contextTokens).toBeGreaterThan(0);
        expect(committed).toMatchObject({ summary });
        expect(committed.id).not.toBe(oldCompactionId);
        expect.soft(reportedCompactionId).toBe(committed.id);
        expect.soft(replacementTokens).toEqual([contextTokens]);
        expect(compactionEnds).toEqual([]);

        controller.abort(cancelled);
        await expect(bounded).rejects.toBe(cancelled);

        expect(sessionManager.getEntry(committed.id)).toMatchObject({ summary });
        expect.soft(replacementTokens).toEqual([contextTokens]);
        expect(compactionEnds).toEqual([]);
      } finally {
        releaseHook.resolve();
        await Promise.allSettled([work, bounded]);
      }
      await expect(work).resolves.toMatchObject({ summary });
      expect(compactionEnds).toHaveLength(1);
      expect(compactionEnds[0]?.outcome.status).toBe("completed");
    } finally {
      eventBus.clear();
    }
  });
});
