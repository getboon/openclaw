// Covers AgentSession runtime ownership, getLastAssistantText, tree
// navigation, queued user turns, and attribution-header selection
// (provider/endpoint model overrides, auth source). Tool defaults, thinking
// level defaults, and retry behavior live in sdk.tool-defaults.test.ts.
// Shared test helpers (model/resource-loader/session factories) are
// duplicated into both files.
import path from "node:path";
import { registerSessionResourceCleanup } from "@openclaw/ai/internal/runtime";
import { createAssistantMessageEventStream, type AssistantMessage } from "openclaw/plugin-sdk/llm";
// Agent session SDK tests cover default tool wiring, prompt preservation, and
// session write-settlement behavior.
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { loadSessionEntry, loadTranscriptEvents } from "../../config/sessions/session-accessor.js";
import { getStreamLlmRuntime } from "../../llm/model-runtime-binding.js";
import type { ImageContent, Model, SimpleStreamOptions } from "../../llm/types.js";
import { readRuntimePromptImageOrder } from "../../media/media-facts.js";
import { finalizeRuntimePromptImages } from "../../media/runtime-prompt-image-provenance.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import { createTestUserTurnTranscriptTarget } from "../../sessions/user-turn-transcript.test-support.js";
import { disposeOpenClawAgentDatabaseByPath } from "../../state/openclaw-agent-db.js";

const thinkingMocks = vi.hoisted(() => ({
  resolveThinkingDefaultForModel: vi.fn(() => "medium"),
}));
const streamMocks = vi.hoisted(() => ({
  streamSimple: vi.fn(),
}));
const sdkSessionTempDirs = useAutoCleanupTempDirTracker(afterEach);

vi.mock("../../auto-reply/thinking.js", () => ({
  resolveThinkingDefaultForModel: thinkingMocks.resolveThinkingDefaultForModel,
}));
vi.mock("../../llm/stream.js", () => ({
  streamSimple: streamMocks.streamSimple,
}));
import { takeRuntimeUserTurnTranscriptContext } from "../../sessions/user-turn-transcript-runtime-context.js";
import { AuthStorage } from "./auth-storage.js";
import { createExtensionRuntime } from "./extensions/loader.js";
import type { LoadExtensionsResult } from "./extensions/types.js";
import * as publicSessionSdk from "./index.js";
import { getModelRegistryRuntime } from "./model-registry-runtime.js";
import { ModelRegistry } from "./model-registry.js";
import type { ResourceLoader } from "./resource-loader.js";
import { createAgentSession, createAgentSessionForEmbeddedRunner } from "./sdk.js";
import { CURRENT_SESSION_VERSION, SessionManager } from "./session-manager.js";
import { SettingsManager } from "./settings-manager.js";
import { createSyntheticSourceInfo } from "./source-info.js";

const testModel: Model = {
  id: "test-model",
  name: "Test Model",
  api: "openai-responses",
  provider: "test-provider",
  baseUrl: "https://example.test",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1000,
  maxTokens: 1000,
};

describe("createAgentSession runtime ownership", () => {
  it("keeps embedded recovery construction out of the public sessions barrel", () => {
    expect(publicSessionSdk).not.toHaveProperty("createAgentSessionForEmbeddedRunner");
  });

  it("keeps durable provider resources when an embedded attempt session is disposed", async () => {
    const cleanup = vi.fn();
    const unregisterCleanup = registerSessionResourceCleanup(cleanup);
    try {
      const sessionManager = SessionManager.inMemory();
      const { session } = await createAgentSessionForEmbeddedRunner(
        {
          model: testModel,
          resourceLoader: createEmptyResourceLoader(),
          sessionManager,
          settingsManager: SettingsManager.inMemory(),
          modelRegistry: createTestModelRegistry(),
        },
        {},
      );

      session.dispose();

      expect(cleanup).not.toHaveBeenCalled();
    } finally {
      unregisterCleanup();
    }
  });

  it("binds the installed stream wrapper to the model-registry lifecycle", async () => {
    const modelRegistry = createTestModelRegistry();
    const { session } = await createAgentSession({
      model: testModel,
      resourceLoader: createEmptyResourceLoader(),
      sessionManager: SessionManager.inMemory(),
      settingsManager: SettingsManager.inMemory(),
      modelRegistry,
    });

    expect(getStreamLlmRuntime(session.agent.streamFn)).toBe(
      getModelRegistryRuntime(modelRegistry).llmRuntime,
    );
  });

  it("keeps the default SQLite session inside an explicit agent directory", async () => {
    const root = sdkSessionTempDirs.make("openclaw-sdk-session-");
    const agentDir = path.join(root, "isolated-agent");
    const cwd = path.join(root, "explicit-sdk-cwd");
    const databasePath = path.join(agentDir, "openclaw-agent.sqlite");
    try {
      const { session } = await createAgentSession({
        agentDir,
        cwd,
        model: testModel,
        resourceLoader: createEmptyResourceLoader(),
        settingsManager: SettingsManager.inMemory(),
        modelRegistry: createTestModelRegistry(),
      });

      const target = session.sessionManager.getSessionTarget();
      if (!target) {
        throw new Error("Expected the default SDK session to have a transcript target");
      }
      expect(target.storePath).toBe(databasePath);
      expect(loadSessionEntry(target)).toMatchObject({ sessionId: target.sessionId });
      await expect(loadTranscriptEvents(target)).resolves.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "session", id: target.sessionId, cwd }),
        ]),
      );
      session.dispose();
    } finally {
      disposeOpenClawAgentDatabaseByPath(databasePath);
    }
  });
});

function createModelWithoutBaseUrl(overrides: Partial<Model>): Model {
  const { baseUrl: _baseUrl, ...model } = { ...testModel, ...overrides };
  return model as unknown as Model;
}

function createAssistantResultStream(message: AssistantMessage) {
  const stream = createAssistantMessageEventStream();
  queueMicrotask(() => {
    if (message.stopReason === "error" || message.stopReason === "aborted") {
      stream.push({ type: "error", reason: message.stopReason, error: message });
    } else {
      stream.push({ type: "done", reason: message.stopReason, message });
    }
    stream.end();
  });
  return stream;
}

function createEmptyResourceLoader(): ResourceLoader {
  return createResourceLoaderWithHandlers(new Map());
}

function createTestModelRegistry(authStorage = AuthStorage.inMemory()): ModelRegistry {
  const modelRegistry = ModelRegistry.inMemory(authStorage);
  for (const api of ["openai-responses", "bedrock-converse-stream"] as const) {
    modelRegistry.registerProvider(`test-${api}`, {
      api,
      streamSimple: streamMocks.streamSimple,
    });
  }
  return modelRegistry;
}

function createResourceLoaderWithHandlers(
  handlers: Map<string, Array<(...args: unknown[]) => Promise<unknown>>>,
): ResourceLoader {
  const extensionsResult: LoadExtensionsResult = {
    extensions:
      handlers.size > 0
        ? [
            {
              path: "<test-extension>",
              resolvedPath: "<test-extension>",
              sourceInfo: createSyntheticSourceInfo("<test-extension>", { source: "temporary" }),
              handlers,
              tools: new Map(),
              messageRenderers: new Map(),
              commands: new Map(),
              flags: new Map(),
              shortcuts: new Map(),
            },
          ]
        : [],
    errors: [],
    runtime: createExtensionRuntime(),
  };
  return {
    getExtensions: () => extensionsResult,
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => undefined,
    getAppendSystemPrompt: () => [],
    extendResources: () => {},
    reload: async () => {},
  };
}

async function createSessionAndStreamModel(
  model: Model,
  optionsLocal: SimpleStreamOptions = {},
  modelRegistry: ModelRegistry = createTestModelRegistry(),
): Promise<SimpleStreamOptions> {
  streamMocks.streamSimple.mockClear();
  const { session } = await createAgentSession({
    model,
    resourceLoader: createEmptyResourceLoader(),
    sessionManager: SessionManager.inMemory(),
    settingsManager: SettingsManager.inMemory(),
    modelRegistry,
  });

  await session.agent.streamFn?.(
    model,
    {
      messages: [],
      systemPrompt: "",
      tools: [],
    },
    optionsLocal,
  );

  return streamMocks.streamSimple.mock.lastCall?.[2] ?? {};
}

function createSessionManagerWithPersistedAssistantMessages(
  messages: Array<{
    content: unknown;
    stopReason?: "stop" | "aborted";
  }>,
): SessionManager {
  const timestamp = new Date().toISOString();
  return SessionManager.fromEntries([
    {
      type: "session",
      version: CURRENT_SESSION_VERSION,
      id: "sdk-persisted-content",
      timestamp,
      cwd: process.cwd(),
    },
    ...messages.map((message, index) => ({
      type: "message",
      id: `assistant-${String(index + 1)}`,
      parentId: index === 0 ? null : `assistant-${String(index)}`,
      timestamp,
      message: {
        role: "assistant",
        content: message.content,
        api: "messages",
        provider: "anthropic",
        model: "sonnet-4.6",
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: message.stopReason ?? "stop",
        timestamp: Date.now(),
      },
    })),
  ]);
}

async function createSessionFromManager(sessionManager: SessionManager) {
  const { session } = await createAgentSession({
    authStorage: AuthStorage.inMemory(),
    model: testModel,
    resourceLoader: createEmptyResourceLoader(),
    sessionManager,
    settingsManager: SettingsManager.inMemory(),
    modelRegistry: ModelRegistry.inMemory(AuthStorage.inMemory()),
  });
  return session;
}

async function createSessionWithPersistedAssistantContent(content: unknown) {
  return await createSessionFromManager(
    createSessionManagerWithPersistedAssistantMessages([{ content }]),
  );
}

describe("AgentSession getLastAssistantText", () => {
  it.each([
    {
      name: "legacy string content",
      content: " legacy assistant text ",
      expected: "legacy assistant text",
    },
    {
      name: "normal text blocks",
      content: [
        { type: "thinking", thinking: "hidden" },
        { type: "text", text: "visible " },
        { type: "text", text: "answer" },
      ],
      expected: "visible answer",
    },
    { name: "null content", content: null, expected: undefined },
    { name: "object content", content: { type: "text", text: "malformed" }, expected: undefined },
  ])("reads $name without throwing", async ({ content, expected }) => {
    const session = await createSessionWithPersistedAssistantContent(content);
    expect(session.getLastAssistantText()).toBe(expected);
  });

  it("skips aborted malformed content and returns the preceding assistant text", async () => {
    const sessionManager = createSessionManagerWithPersistedAssistantMessages([
      { content: "previous answer" },
      { content: null, stopReason: "aborted" },
    ]);
    const session = await createSessionFromManager(sessionManager);

    expect(session.getLastAssistantText()).toBe("previous answer");
  });
});

describe("AgentSession tree navigation", () => {
  it("leaves the tree unchanged when branch summarization returns reasoning only", async () => {
    const authStorage = AuthStorage.inMemory();
    authStorage.setRuntimeApiKey(testModel.provider, "test-api-key");
    const sessionManager = SessionManager.inMemory();
    const rootId = sessionManager.appendMessage({
      role: "user",
      content: "shared root",
      timestamp: 1,
    });
    const abandonedLeafId = sessionManager.appendMessage({
      role: "user",
      content: "abandoned branch",
      timestamp: 2,
    });
    sessionManager.branch(rootId);
    const targetId = sessionManager.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "target branch" }],
      api: testModel.api,
      provider: testModel.provider,
      model: testModel.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: 3,
    });
    sessionManager.branch(abandonedLeafId);
    streamMocks.streamSimple.mockReset();
    streamMocks.streamSimple.mockImplementation(() =>
      createAssistantResultStream({
        role: "assistant",
        content: [{ type: "thinking", thinking: "internal summary reasoning" }],
        api: testModel.api,
        provider: testModel.provider,
        model: testModel.id,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: 4,
      }),
    );
    const { session } = await createAgentSession({
      authStorage,
      model: testModel,
      resourceLoader: createEmptyResourceLoader(),
      sessionManager,
      settingsManager: SettingsManager.inMemory(),
      modelRegistry: createTestModelRegistry(authStorage),
    });
    const entriesBefore = sessionManager.getEntries();
    const leafBefore = sessionManager.getLeafId();

    await expect(session.navigateTree(targetId, { summarize: true })).rejects.toThrow(
      "Branch summary failed: model returned no summary text",
    );

    expect(streamMocks.streamSimple).toHaveBeenCalledOnce();
    expect(sessionManager.getEntries()).toEqual(entriesBefore);
    expect(sessionManager.getLeafId()).toBe(leafBefore);
    expect(sessionManager.getEntries().some((entry) => entry.type === "branch_summary")).toBe(
      false,
    );
    session.dispose();
  });
});

describe("AgentSession queued user turns", () => {
  it("rechecks captured steering ownership after transcript preparation", async () => {
    const session = await createSessionFromManager(SessionManager.inMemory());
    let resolveInput!: () => void;
    const inputReady = new Promise<void>((resolve) => {
      resolveInput = resolve;
    });
    const recorder = createUserTurnTranscriptRecorder({
      resolveInput: async () => {
        await inputReady;
        return { text: "visible prompt" };
      },
      target: createTestUserTurnTranscriptTarget(),
    });
    const steer = vi.spyOn(session.agent, "steer").mockImplementation(() => undefined);
    let canInject = true;
    const queued = session.steer(
      "runtime prompt",
      undefined,
      recorder,
      undefined,
      undefined,
      "queue-identity",
      () => canInject,
    );
    canInject = false;
    resolveInput();

    await expect(queued).rejects.toThrow("active session is finalizing");
    expect(steer).not.toHaveBeenCalled();
  });

  it("carries prepared transcript context on the exact steered message", async () => {
    const session = await createSessionFromManager(SessionManager.inMemory());
    const recorder = createUserTurnTranscriptRecorder({
      input: {
        text: "visible group prompt",
        sender: { id: "user-42", name: "Ada" },
      },
      target: createTestUserTurnTranscriptTarget(),
    });
    const steer = vi.spyOn(session.agent, "steer").mockImplementation(() => undefined);

    await session.steer("runtime group prompt", undefined, recorder);

    const runtimeMessage = steer.mock.calls[0]?.[0];
    expect(runtimeMessage).toMatchObject({
      role: "user",
      content: [{ type: "text", text: "runtime group prompt" }],
    });
    if (!runtimeMessage) {
      throw new Error("expected queued runtime message");
    }
    expect(takeRuntimeUserTurnTranscriptContext(runtimeMessage)).toMatchObject({
      message: {
        role: "user",
        content: "visible group prompt",
        __openclaw: { senderId: "user-42", senderName: "Ada" },
      },
      recorder,
    });
  });

  it("preserves prompt image ownership across steered and follow-up messages", async () => {
    const session = await createSessionFromManager(SessionManager.inMemory());
    const steer = vi.spyOn(session.agent, "steer").mockImplementation(() => undefined);
    const followUp = vi.spyOn(session.agent, "followUp").mockImplementation(() => undefined);
    const media = [{ path: "/tmp/a.png", contentType: "image/png" }];
    const imageOrder = ["inline"] as const;
    const image: ImageContent = { type: "image", data: "aW1hZ2U=", mimeType: "image/png" };
    const { images } = finalizeRuntimePromptImages([{ image, factIndex: 0 }]);

    await session.steer("[media attached: /tmp/a.png (image/png)]", images, undefined, media, [
      ...imageOrder,
    ]);

    const runtimeMessage = steer.mock.calls[0]?.[0];
    expect(runtimeMessage).toBeDefined();
    const mediaSymbol = Object.getOwnPropertySymbols(runtimeMessage ?? {}).find(
      (symbol) => Symbol.keyFor(symbol) === "openclaw.runtimePromptMediaFacts",
    );
    expect(mediaSymbol).toBeDefined();
    if (!runtimeMessage || !mediaSymbol) {
      throw new Error("expected runtime prompt media message and symbol");
    }
    expect((runtimeMessage as unknown as Record<PropertyKey, unknown>)[mediaSymbol]).toEqual([
      expect.objectContaining({ path: "/tmp/a.png", contentType: "image/png", kind: "image" }),
    ]);
    expect(readRuntimePromptImageOrder(runtimeMessage)).toEqual(imageOrder);
    expect((runtimeMessage as unknown as Record<string, unknown>)["__openclaw"]).toEqual({
      mediaImageBlockFactIndexes: [0],
    });
    expect(JSON.stringify(runtimeMessage)).not.toContain("runtimePromptMediaFacts");
    await session.followUp("inspect queued attachment", images);
    expect(followUp.mock.calls[0]?.[0]).toMatchObject({
      __openclaw: { mediaImageBlockFactIndexes: [0] },
    });
  });
});

describe("createAgentSession attribution headers", () => {
  it("tolerates Bedrock models that do not expose baseUrl", async () => {
    const options = await createSessionAndStreamModel(
      createModelWithoutBaseUrl({
        id: "global.anthropic.claude-sonnet-4-6",
        provider: "amazon-bedrock",
        api: "bedrock-converse-stream",
      }),
    );

    expect(streamMocks.streamSimple).toHaveBeenCalledOnce();
    expect(options.headers).toBeUndefined();
  });

  it("keeps OpenRouter attribution headers for provider and endpoint matches", async () => {
    const providerOptions = await createSessionAndStreamModel({
      ...testModel,
      provider: "openrouter",
      baseUrl: "https://example.test",
    });
    const endpointOptions = await createSessionAndStreamModel({
      ...testModel,
      provider: "custom-openai",
      baseUrl: "https://openrouter.ai/api/v1",
    });

    expect(providerOptions.headers).toMatchObject({
      "HTTP-Referer": "https://openclaw.ai",
      "X-OpenRouter-Title": "OpenClaw",
      "X-OpenRouter-Categories": "cli-agent",
    });
    expect(endpointOptions.headers).toMatchObject({
      "HTTP-Referer": "https://openclaw.ai",
      "X-OpenRouter-Title": "OpenClaw",
      "X-OpenRouter-Categories": "cli-agent",
    });
  });

  it("keeps Cloudflare attribution headers for provider and endpoint matches", async () => {
    const providerOptions = await createSessionAndStreamModel({
      ...testModel,
      provider: "cloudflare-workers-ai",
      baseUrl: "https://example.test",
    });
    const endpointOptions = await createSessionAndStreamModel({
      ...testModel,
      provider: "custom-openai",
      baseUrl: "https://gateway.ai.cloudflare.com/v1/account/gateway/openai",
    });

    expect(providerOptions.headers).toMatchObject({ "User-Agent": "openclaw" });
    expect(endpointOptions.headers).toMatchObject({ "User-Agent": "openclaw" });
  });

  it("keeps provider-authenticated headers when attribution uses different casing", async () => {
    const options = await createSessionAndStreamModel(
      {
        ...testModel,
        headers: {
          "X-Boon-Session-ID": "provisioning-smoke-run",
        },
      },
      {
        headers: {
          "x-boon-session-id": "thread-ordinary",
        },
      },
    );

    expect(options.headers).toEqual({
      "X-Boon-Session-ID": "provisioning-smoke-run",
    });
  });

  it("keeps ordinary runtime headers ahead of ordinary model headers", async () => {
    const options = await createSessionAndStreamModel(
      {
        ...testModel,
        headers: {
          Authorization: "Bearer model-token",
          "X-Boon-Session-ID": "ordinary-model-session",
        },
      },
      {
        headers: {
          Authorization: "Bearer runtime-token",
          "x-boon-session-id": "ordinary-runtime-session",
        },
      },
    );

    expect(options.headers).toEqual({
      Authorization: "Bearer runtime-token",
      "x-boon-session-id": "ordinary-runtime-session",
    });
  });

  it("keeps resolved model headers when the registry has stale session attribution", async () => {
    const modelRegistry = createTestModelRegistry();
    vi.spyOn(modelRegistry, "getApiKeyAndHeaders").mockResolvedValue({
      ok: true,
      headers: {
        "x-boon-session-id": "thread-ordinary",
      },
    });
    const options = await createSessionAndStreamModel(
      {
        ...testModel,
        headers: {
          "X-Boon-Session-ID": "provisioning-smoke-run",
          "X-Boon-Provisioning-Smoke-Run-ID": "smoke-run-1",
        },
      },
      {
        headers: {
          "x-boon-session-id": "thread-ordinary",
        },
      },
      modelRegistry,
    );

    expect(streamMocks.streamSimple.mock.lastCall?.[0]).toMatchObject({
      headers: {
        "X-Boon-Session-ID": "provisioning-smoke-run",
        "X-Boon-Provisioning-Smoke-Run-ID": "smoke-run-1",
      },
    });
    expect(options.headers).toEqual({
      "X-Boon-Session-ID": "provisioning-smoke-run",
      "X-Boon-Provisioning-Smoke-Run-ID": "smoke-run-1",
    });
  });
});
