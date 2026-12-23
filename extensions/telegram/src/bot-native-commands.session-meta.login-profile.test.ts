// Telegram native-command session-meta tests cover /login codex profile
// handling (profile moves, partial-success reporting, device-login
// revalidation) and plugin-command transcript/fallback delivery.
// Session-meta recording and menu model resolution live in
// bot-native-commands.session-meta.test.ts; thinking-defaults resolution and
// approval/dispatch gating in
// bot-native-commands.session-meta.thinking-defaults.test.ts; topic/ACP
// routing in bot-native-commands.session-meta.topic-routing.test.ts.
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { getAgentScopedMediaLocalRoots } from "openclaw/plugin-sdk/media-runtime";
import { resolveChunkMode } from "openclaw/plugin-sdk/reply-dispatch-runtime";
import { resolveThreadSessionKeys } from "openclaw/plugin-sdk/routing";
import type { ResolvedAgentRoute } from "openclaw/plugin-sdk/routing";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { TelegramNativeCommandDeps } from "./bot-native-command-deps.runtime.js";
import {
  createNativeCommandTestParams,
  createTelegramPrivateCommandContext,
  type NativeCommandTestParams,
} from "./bot-native-commands.fixture-test-support.js";
import type { RegisterTelegramHandlerParams } from "./bot-native-commands.js";

// All mocks scoped to this file only — does not affect bot-native-commands.test.ts

type ResolveConfiguredBindingRouteFn =
  typeof import("openclaw/plugin-sdk/conversation-runtime").resolveConfiguredBindingRoute;
type EnsureConfiguredBindingRouteReadyFn =
  typeof import("openclaw/plugin-sdk/conversation-runtime").ensureConfiguredBindingRouteReady;
type DispatchReplyWithBufferedBlockDispatcherFn =
  typeof import("openclaw/plugin-sdk/reply-dispatch-runtime").dispatchReplyWithBufferedBlockDispatcher;
type DispatchReplyWithBufferedBlockDispatcherResult = Awaited<
  ReturnType<DispatchReplyWithBufferedBlockDispatcherFn>
>;
type ResolveCommandArgMenuFn =
  typeof import("openclaw/plugin-sdk/command-auth-native").resolveCommandArgMenu;
type DeliverRepliesFn = typeof import("./bot/delivery.js").deliverReplies;
type DeliverRepliesParams = Parameters<DeliverRepliesFn>[0];
type LoadModelCatalogFn = typeof import("openclaw/plugin-sdk/agent-runtime").loadModelCatalog;
type ResolveDefaultModelForAgentFn =
  typeof import("openclaw/plugin-sdk/agent-runtime").resolveDefaultModelForAgent;
type MatchPluginCommandFn = typeof import("./bot-native-commands.runtime.js").matchPluginCommand;

const dispatchReplyResult: DispatchReplyWithBufferedBlockDispatcherResult = {
  queuedFinal: false,
  counts: {} as DispatchReplyWithBufferedBlockDispatcherResult["counts"],
};

const persistentBindingMocks = vi.hoisted(() => ({
  resolveConfiguredBindingRoute: vi.fn<ResolveConfiguredBindingRouteFn>(({ route }) => ({
    bindingResolution: null,
    route,
  })),
  ensureConfiguredBindingRouteReady: vi.fn<EnsureConfiguredBindingRouteReadyFn>(async () => ({
    ok: true,
  })),
}));
const sessionMocks = vi.hoisted(() => ({
  getSessionEntry: vi.fn(),
  loadSessionStore: vi.fn(),
  recordSessionMetaFromInbound: vi.fn(),
  resolveSessionTranscriptLegacyFileTarget: vi.fn(),
  resolveStorePath: vi.fn(),
  updateSessionStoreEntry: vi.fn(),
}));
const commandAuthMocks = vi.hoisted(() => ({
  resolveCommandArgMenu: vi.fn<ResolveCommandArgMenuFn>(),
}));
const agentRuntimeMocks = vi.hoisted(() => ({
  loadModelCatalog: vi.fn<LoadModelCatalogFn>(async () => [
    {
      provider: "openai",
      id: "gpt-5.5",
      name: "GPT-5.5",
      reasoning: true,
    },
  ]),
  resolveDefaultModelForAgent: vi.fn<ResolveDefaultModelForAgentFn>(),
}));
const pluginRuntimeMocks = vi.hoisted(() => ({
  executePluginCommand: vi.fn(async () => ({ text: "ok" })),
  matchPluginCommand: vi.fn<MatchPluginCommandFn>(() => null),
}));
const replyMocks = vi.hoisted(() => ({
  dispatchReplyWithBufferedBlockDispatcher: vi.fn<DispatchReplyWithBufferedBlockDispatcherFn>(
    async () => dispatchReplyResult,
  ),
}));
const deliveryMocks = vi.hoisted(() => ({
  deliverReplies: vi.fn<DeliverRepliesFn>(async () => ({ delivered: true })),
}));
const sessionBindingMocks = vi.hoisted(() => ({
  resolveByConversation: vi.fn<
    (ref: unknown) => { bindingId: string; targetSessionKey: string } | null
  >(() => null),
  touch: vi.fn(),
}));
const conversationStoreMocks = vi.hoisted(() => ({
  readChannelAllowFromStore: vi.fn(async () => []),
  upsertChannelPairingRequest: vi.fn(async () => ({ code: "PAIRCODE", created: true })),
}));

vi.mock("openclaw/plugin-sdk/conversation-runtime", async () => {
  const actual = await vi.importActual<typeof import("openclaw/plugin-sdk/conversation-runtime")>(
    "openclaw/plugin-sdk/conversation-runtime",
  );
  return {
    ...actual,
    resolveConfiguredBindingRoute: persistentBindingMocks.resolveConfiguredBindingRoute,
    resolveRuntimeConversationBindingRoute: (
      params: Parameters<typeof actual.resolveRuntimeConversationBindingRoute>[0],
    ) => {
      const conversation =
        "conversation" in params
          ? params.conversation
          : {
              channel: params.channel,
              accountId: params.accountId,
              conversationId: params.conversationId,
              parentConversationId: params.parentConversationId,
            };
      const bindingRecord = sessionBindingMocks.resolveByConversation(conversation);
      const boundSessionKey = bindingRecord?.targetSessionKey?.trim();
      if (!bindingRecord || !boundSessionKey) {
        return { bindingRecord: null, route: params.route };
      }
      sessionBindingMocks.touch(bindingRecord.bindingId, undefined);
      return {
        bindingRecord,
        boundSessionKey,
        boundAgentId: params.route.agentId,
        route: {
          ...params.route,
          sessionKey: boundSessionKey,
          lastRoutePolicy: boundSessionKey === params.route.mainSessionKey ? "main" : "session",
          matchedBy: "binding.channel",
        },
      };
    },
    ensureConfiguredBindingRouteReady: persistentBindingMocks.ensureConfiguredBindingRouteReady,
    recordInboundSessionMetaSafe: vi.fn(
      async (params: {
        cfg: OpenClawConfig;
        agentId: string;
        sessionKey: string;
        ctx: unknown;
        onError?: (error: unknown) => void;
      }) => {
        const storePath = sessionMocks.resolveStorePath(params.cfg.session?.store, {
          agentId: params.agentId,
        });
        try {
          await sessionMocks.recordSessionMetaFromInbound({
            storePath,
            sessionKey: params.sessionKey,
            ctx: params.ctx,
          });
        } catch (error) {
          params.onError?.(error);
        }
      },
    ),
    readChannelAllowFromStore: conversationStoreMocks.readChannelAllowFromStore,
    upsertChannelPairingRequest: conversationStoreMocks.upsertChannelPairingRequest,
    getSessionBindingService: () => ({
      bind: vi.fn(),
      getCapabilities: vi.fn(),
      listBySession: vi.fn(),
      resolveByConversation: (ref: unknown) => sessionBindingMocks.resolveByConversation(ref),
      touch: (bindingId: string, at?: number) => sessionBindingMocks.touch(bindingId, at),
      unbind: vi.fn(),
    }),
  };
});
vi.mock("openclaw/plugin-sdk/session-store-runtime", async () => {
  const actual = await vi.importActual<typeof import("openclaw/plugin-sdk/session-store-runtime")>(
    "openclaw/plugin-sdk/session-store-runtime",
  );
  return {
    ...actual,
    getSessionEntry: sessionMocks.getSessionEntry,
    loadSessionStore: sessionMocks.loadSessionStore,
    resolveStorePath: sessionMocks.resolveStorePath,
    updateSessionStoreEntry: sessionMocks.updateSessionStoreEntry,
  };
});
vi.mock("openclaw/plugin-sdk/session-transcript-runtime", async () => {
  const actual = await vi.importActual<
    typeof import("openclaw/plugin-sdk/session-transcript-runtime")
  >("openclaw/plugin-sdk/session-transcript-runtime");
  return {
    ...actual,
    resolveSessionTranscriptLegacyFileTarget: sessionMocks.resolveSessionTranscriptLegacyFileTarget,
  };
});
vi.mock("openclaw/plugin-sdk/command-auth-native", async () => {
  const actual = await vi.importActual<typeof import("openclaw/plugin-sdk/command-auth-native")>(
    "openclaw/plugin-sdk/command-auth-native",
  );
  commandAuthMocks.resolveCommandArgMenu.mockImplementation(actual.resolveCommandArgMenu);
  return {
    ...actual,
    resolveCommandArgMenu: commandAuthMocks.resolveCommandArgMenu,
  };
});
vi.mock("openclaw/plugin-sdk/agent-runtime", async () => {
  const actual = await vi.importActual<typeof import("openclaw/plugin-sdk/agent-runtime")>(
    "openclaw/plugin-sdk/agent-runtime",
  );
  agentRuntimeMocks.resolveDefaultModelForAgent.mockImplementation(
    actual.resolveDefaultModelForAgent,
  );
  return {
    ...actual,
    loadModelCatalog: agentRuntimeMocks.loadModelCatalog,
    resolveDefaultModelForAgent: agentRuntimeMocks.resolveDefaultModelForAgent,
  };
});
vi.mock("./bot-native-commands.runtime.js", async () => {
  const actual = await vi.importActual<typeof import("./bot-native-commands.runtime.js")>(
    "./bot-native-commands.runtime.js",
  );
  return {
    ...actual,
    ensureConfiguredBindingRouteReady: persistentBindingMocks.ensureConfiguredBindingRouteReady,
    executePluginCommand: pluginRuntimeMocks.executePluginCommand,
    finalizeInboundContext: vi.fn((ctx: unknown) => ctx),
    getAgentScopedMediaLocalRoots,
    getPluginCommandSpecs: vi.fn(() => []),
    getSessionEntry: sessionMocks.getSessionEntry,
    matchPluginCommand: pluginRuntimeMocks.matchPluginCommand,
    recordInboundSessionMetaSafe: vi.fn(
      async (params: {
        cfg: OpenClawConfig;
        agentId: string;
        sessionKey: string;
        ctx: unknown;
        onError?: (error: unknown) => void;
      }) => {
        const storePath = sessionMocks.resolveStorePath(params.cfg.session?.store, {
          agentId: params.agentId,
        });
        try {
          await sessionMocks.recordSessionMetaFromInbound({
            storePath,
            sessionKey: params.sessionKey,
            ctx: params.ctx,
          });
        } catch (error) {
          params.onError?.(error);
        }
      },
    ),
    resolveChunkMode,
    resolveThreadSessionKeys,
    dispatchReplyWithBufferedBlockDispatcher: replyMocks.dispatchReplyWithBufferedBlockDispatcher,
  };
});
vi.mock("openclaw/plugin-sdk/plugin-runtime", async () => {
  const actual = await vi.importActual<typeof import("openclaw/plugin-sdk/plugin-runtime")>(
    "openclaw/plugin-sdk/plugin-runtime",
  );
  return {
    ...actual,
    getPluginCommandSpecs: vi.fn(() => []),
    matchPluginCommand: pluginRuntimeMocks.matchPluginCommand,
    executePluginCommand: pluginRuntimeMocks.executePluginCommand,
  };
});
vi.mock("./bot/delivery.js", () => ({
  deliverReplies: deliveryMocks.deliverReplies,
}));
vi.mock("./bot/delivery.replies.js", () => ({
  deliverReplies: deliveryMocks.deliverReplies,
}));

let registerTelegramNativeCommands: typeof import("./bot-native-commands.js").registerTelegramNativeCommands;

type TelegramCommandHandler = (ctx: unknown) => Promise<void>;
type TelegramPluginCommandSpecs = ReturnType<
  NonNullable<TelegramNativeCommandDeps["getPluginCommandSpecs"]>
>;
type TelegramLoginFlow = NonNullable<TelegramNativeCommandDeps["runModelsAuthLoginFlow"]>;

function registerAndResolveCommandHandlerBase(params: {
  commandName: string;
  cfg: OpenClawConfig;
  allowFrom: string[];
  groupAllowFrom: string[];
  storeAllowFrom?: string[];
  useAccessGroups: boolean;
  telegramCfg?: NativeCommandTestParams["telegramCfg"];
  resolveTelegramGroupConfig?: RegisterTelegramHandlerParams["resolveTelegramGroupConfig"];
  pluginCommandSpecs?: TelegramPluginCommandSpecs;
  runModelsAuthLoginFlow?: TelegramLoginFlow;
}): {
  handler: TelegramCommandHandler;
  sendMessage: ReturnType<typeof vi.fn>;
} {
  const {
    commandName,
    cfg,
    allowFrom,
    groupAllowFrom,
    storeAllowFrom,
    useAccessGroups,
    telegramCfg,
    resolveTelegramGroupConfig,
    pluginCommandSpecs,
    runModelsAuthLoginFlow,
  } = params;
  const commandHandlers = new Map<string, TelegramCommandHandler>();
  const sendMessage = vi.fn().mockResolvedValue(undefined);
  const telegramDeps: TelegramNativeCommandDeps = {
    getRuntimeConfig: vi.fn(() => cfg),
    readChannelAllowFromStore: vi.fn(async () => storeAllowFrom ?? []),
    dispatchReplyWithBufferedBlockDispatcher: replyMocks.dispatchReplyWithBufferedBlockDispatcher,
    getPluginCommandSpecs: vi.fn(() => pluginCommandSpecs ?? []),
    listSkillCommandsForAgents: vi.fn(() => []),
    syncTelegramMenuCommands: vi.fn(),
    editMessageTelegram: vi.fn(async () => ({
      ok: true as const,
      messageId: "999",
      chatId: "100",
    })),
    sendMessageTelegram: vi.fn(async () => ({ messageId: "999", chatId: "100" })),
    ...(runModelsAuthLoginFlow ? { runModelsAuthLoginFlow } : {}),
  };
  registerTelegramNativeCommands({
    ...createNativeCommandTestParams({
      bot: {
        api: {
          setMyCommands: vi.fn().mockResolvedValue(undefined),
          sendMessage,
        },
        command: vi.fn((name: string, cb: TelegramCommandHandler) => {
          commandHandlers.set(name, cb);
        }),
      } as unknown as NativeCommandTestParams["bot"],
      cfg,
      allowFrom,
      groupAllowFrom,
      useAccessGroups,
      telegramCfg,
      resolveTelegramGroupConfig,
      telegramDeps,
    }),
  });

  const handler = commandHandlers.get(commandName);
  if (!handler) {
    throw new Error(`expected ${commandName} command handler to be registered`);
  }
  return { handler, sendMessage };
}

function registerAndResolveCommandHandler(params: {
  commandName: string;
  cfg: OpenClawConfig;
  allowFrom?: string[];
  groupAllowFrom?: string[];
  storeAllowFrom?: string[];
  useAccessGroups?: boolean;
  telegramCfg?: NativeCommandTestParams["telegramCfg"];
  resolveTelegramGroupConfig?: RegisterTelegramHandlerParams["resolveTelegramGroupConfig"];
  pluginCommandSpecs?: TelegramPluginCommandSpecs;
  runModelsAuthLoginFlow?: TelegramLoginFlow;
}): {
  handler: TelegramCommandHandler;
  sendMessage: ReturnType<typeof vi.fn>;
} {
  const {
    commandName,
    cfg,
    allowFrom,
    groupAllowFrom,
    storeAllowFrom,
    useAccessGroups,
    telegramCfg,
    resolveTelegramGroupConfig,
    pluginCommandSpecs,
    runModelsAuthLoginFlow,
  } = params;
  return registerAndResolveCommandHandlerBase({
    commandName,
    cfg,
    allowFrom: allowFrom ?? [],
    groupAllowFrom: groupAllowFrom ?? [],
    storeAllowFrom,
    useAccessGroups: useAccessGroups ?? true,
    telegramCfg,
    resolveTelegramGroupConfig,
    pluginCommandSpecs,
    runModelsAuthLoginFlow,
  });
}

function createConfiguredAcpTopicBinding(boundSessionKey: string) {
  return {
    spec: {
      channel: "telegram",
      accountId: "default",
      conversationId: "-1001234567890:topic:42",
      parentConversationId: "-1001234567890",
      agentId: "codex",
      mode: "persistent",
    },
    record: {
      bindingId: "config:acp:telegram:default:-1001234567890:topic:42",
      targetSessionKey: boundSessionKey,
      targetKind: "session",
      conversation: {
        channel: "telegram",
        accountId: "default",
        conversationId: "-1001234567890:topic:42",
        parentConversationId: "-1001234567890",
      },
      status: "active",
      boundAt: 0,
    },
  } as const;
}

function createConfiguredBindingRoute(
  route: ResolvedAgentRoute,
  binding: ReturnType<typeof createConfiguredAcpTopicBinding> | null,
) {
  return {
    bindingResolution: binding
      ? {
          conversation: binding.record.conversation,
          compiledBinding: {
            channel: "telegram" as const,
            binding: {
              type: "acp" as const,
              agentId: binding.spec.agentId,
              match: {
                channel: "telegram",
                accountId: binding.spec.accountId,
                peer: {
                  kind: "group" as const,
                  id: binding.spec.conversationId,
                },
              },
              acp: {
                mode: binding.spec.mode,
              },
            },
            bindingConversationId: binding.spec.conversationId,
            target: {
              conversationId: binding.spec.conversationId,
              ...(binding.spec.parentConversationId
                ? { parentConversationId: binding.spec.parentConversationId }
                : {}),
            },
            agentId: binding.spec.agentId,
            provider: {
              compileConfiguredBinding: () => ({
                conversationId: binding.spec.conversationId,
                ...(binding.spec.parentConversationId
                  ? { parentConversationId: binding.spec.parentConversationId }
                  : {}),
              }),
              matchInboundConversation: () => ({
                conversationId: binding.spec.conversationId,
                ...(binding.spec.parentConversationId
                  ? { parentConversationId: binding.spec.parentConversationId }
                  : {}),
              }),
            },
            targetFactory: {
              driverId: "acp" as const,
              materialize: () => ({
                record: binding.record,
                statefulTarget: {
                  kind: "stateful" as const,
                  driverId: "acp" as const,
                  sessionKey: binding.record.targetSessionKey,
                  agentId: binding.spec.agentId,
                },
              }),
            },
          },
          match: {
            conversationId: binding.spec.conversationId,
            ...(binding.spec.parentConversationId
              ? { parentConversationId: binding.spec.parentConversationId }
              : {}),
          },
          record: binding.record,
          statefulTarget: {
            kind: "stateful" as const,
            driverId: "acp" as const,
            sessionKey: binding.record.targetSessionKey,
            agentId: binding.spec.agentId,
          },
        }
      : null,
    ...(binding ? { boundSessionKey: binding.record.targetSessionKey } : {}),
    route,
  };
}

function requireValue<T>(value: T | null | undefined, label: string): T {
  if (value == null) {
    throw new Error(`expected ${label}`);
  }
  return value;
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`expected ${label} to be an object`);
  }
  return value as Record<string, unknown>;
}

function firstMockArg(mockFn: ReturnType<typeof vi.fn>, label: string, callIndex = 0): unknown {
  const call = mockFn.mock.calls.at(callIndex);
  if (!call) {
    throw new Error(`expected ${label} call ${callIndex}`);
  }
  return call.at(0);
}

function expectRecordFields(
  value: unknown,
  expected: Record<string, unknown>,
  label: string,
): Record<string, unknown> {
  const record = requireRecord(value, label);
  for (const [key, expectedValue] of Object.entries(expected)) {
    expect(record[key], `${label}.${key}`).toEqual(expectedValue);
  }
  return record;
}

function resetSessionMetaMocks() {
  persistentBindingMocks.resolveConfiguredBindingRoute.mockClear();
  persistentBindingMocks.resolveConfiguredBindingRoute.mockImplementation(({ route }) =>
    createConfiguredBindingRoute(route, null),
  );
  persistentBindingMocks.ensureConfiguredBindingRouteReady.mockClear();
  persistentBindingMocks.ensureConfiguredBindingRouteReady.mockResolvedValue({ ok: true });
  commandAuthMocks.resolveCommandArgMenu.mockClear().mockImplementation(({ command, args }) => {
    if (args?.raw || (args?.values && Object.keys(args.values).length > 0)) {
      return null;
    }
    const arg = command.args?.[0];
    if (!arg) {
      return null;
    }
    if (command.key === "think") {
      return {
        arg,
        choices: ["low", "medium", "high"].map((value) => ({ label: value, value })),
      };
    }
    if (command.key === "fast") {
      const choices = ["on", "off", "auto (30 sec)", "default", "status"];
      return {
        arg,
        choices: choices.map((value) => ({ label: value, value })),
      };
    }
    return null;
  });
  agentRuntimeMocks.loadModelCatalog.mockClear().mockResolvedValue([
    {
      provider: "openai",
      id: "gpt-5.5",
      name: "GPT-5.5",
      reasoning: true,
    },
  ]);
  sessionMocks.getSessionEntry.mockClear().mockReturnValue(undefined);
  sessionMocks.loadSessionStore.mockClear().mockReturnValue({});
  sessionMocks.getSessionEntry.mockImplementation(
    ({ storePath, sessionKey }: { storePath: string; sessionKey: string }) =>
      sessionMocks.loadSessionStore(storePath)[sessionKey],
  );
  sessionMocks.updateSessionStoreEntry.mockClear().mockImplementation(async (params) => {
    const current = sessionMocks.loadSessionStore(params.storePath)[params.sessionKey];
    if (!current) {
      return null;
    }
    const patch = await params.update({ ...current });
    return patch ? { ...current, ...patch } : current;
  });
  sessionMocks.recordSessionMetaFromInbound.mockClear().mockResolvedValue(undefined);
  sessionMocks.resolveSessionTranscriptLegacyFileTarget.mockClear().mockResolvedValue({
    agentId: "main",
    memoryKey: "transcript:main:sess-topic",
    sessionId: "sess-topic",
    sessionKey: "agent:main:telegram:group:-1001234567890:topic:42",
    sessionFile: "/tmp/openclaw-sessions/sess-topic-topic-42.jsonl",
    targetKind: "runtime-session",
  });
  sessionMocks.resolveStorePath.mockClear().mockReturnValue("/tmp/openclaw-sessions.json");
  pluginRuntimeMocks.executePluginCommand.mockClear().mockResolvedValue({ text: "ok" });
  pluginRuntimeMocks.matchPluginCommand.mockClear().mockReturnValue(null);
  replyMocks.dispatchReplyWithBufferedBlockDispatcher
    .mockClear()
    .mockResolvedValue(dispatchReplyResult);
  sessionBindingMocks.resolveByConversation.mockReset().mockReturnValue(null);
  sessionBindingMocks.touch.mockReset();
  deliveryMocks.deliverReplies.mockClear().mockResolvedValue({ delivered: true });
}

describe("registerTelegramNativeCommands — session metadata", () => {
  beforeAll(async () => {
    const commandModule = await import("./bot-native-commands.js");
    registerTelegramNativeCommands = commandModule.registerTelegramNativeCommands;
    await commandModule.testing.loadNativeCommandRuntime();
    agentRuntimeMocks.resolveDefaultModelForAgent({ cfg: {}, agentId: "main" });
  });

  beforeEach(resetSessionMetaMocks);

  it("moves the target session to the profile returned by Telegram /login codex", async () => {
    sessionMocks.loadSessionStore.mockReturnValue({
      "agent:main:main": {
        authProfileOverride: "openai:owner@example.com",
        sessionId: "sess-main",
        updatedAt: 1,
      },
    });
    const runModelsAuthLoginFlow = vi.fn<TelegramLoginFlow>(async (opts) => {
      await opts.prompter.note?.(
        "URL: https://auth.openai.com/codex/device\nCode: ABCD-EFGH",
        "OpenAI Codex device code",
      );
      return {
        providerId: "openai",
        methodId: "device-code",
        profiles: [
          { profileId: "openai:new-owner@example.com", provider: "openai", mode: "oauth" },
        ],
      };
    });

    const { handler } = registerAndResolveCommandHandler({
      commandName: "login",
      cfg: {
        commands: { native: true, ownerAllowFrom: ["200"] },
      } as OpenClawConfig,
      allowFrom: ["200"],
      runModelsAuthLoginFlow,
    });

    await handler(createTelegramPrivateCommandContext({ match: "codex", userId: 200 }));

    expect(runModelsAuthLoginFlow).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "openai",
        method: "device-code",
        agent: "main",
      }),
    );
    expect(
      (runModelsAuthLoginFlow.mock.calls[0]?.[0] as { profileId?: string } | undefined)?.profileId,
    ).toBeUndefined();
    expect(sessionMocks.updateSessionStoreEntry).toHaveBeenCalledWith({
      sessionKey: "agent:main:main",
      storePath: "/tmp/openclaw-sessions.json",
      requireWriteSuccess: true,
      skipMaintenance: true,
      update: expect.any(Function),
    });
    const patchUpdate = (
      sessionMocks.updateSessionStoreEntry.mock.calls[0]?.[0] as {
        update?: (entry: Record<string, unknown>) => Record<string, unknown>;
      }
    )?.update?.({
      authProfileOverride: "openai:owner@example.com",
      sessionId: "sess-main",
      updatedAt: 1,
    });
    expect(patchUpdate).toEqual({
      authProfileOverride: "openai:new-owner@example.com",
      authProfileOverrideSource: "user",
      authProfileOverrideCompactionCount: undefined,
    });
  });

  it("marks a same-profile Telegram login as user-selected", async () => {
    sessionMocks.loadSessionStore.mockReturnValue({
      "agent:main:main": {
        authProfileOverride: "openai:owner@example.com",
        authProfileOverrideSource: "auto",
        authProfileOverrideCompactionCount: 2,
        sessionId: "sess-main",
        updatedAt: 1,
      },
    });
    const runModelsAuthLoginFlow = vi.fn<TelegramLoginFlow>(async () => ({
      providerId: "openai",
      methodId: "device-code",
      profiles: [{ profileId: "openai:owner@example.com", provider: "openai", mode: "oauth" }],
    }));
    const { handler } = registerAndResolveCommandHandler({
      commandName: "login",
      cfg: {
        commands: { native: true, ownerAllowFrom: ["200"] },
      } as OpenClawConfig,
      allowFrom: ["200"],
      runModelsAuthLoginFlow,
    });

    await handler(createTelegramPrivateCommandContext({ match: "codex", userId: 200 }));

    const update = (
      sessionMocks.updateSessionStoreEntry.mock.calls[0]?.[0] as {
        update?: (entry: Record<string, unknown>) => Record<string, unknown>;
      }
    )?.update;
    expect(update).toBeTypeOf("function");
    expect(
      update?.({
        authProfileOverride: "openai:owner@example.com",
        authProfileOverrideSource: "auto",
        authProfileOverrideCompactionCount: 2,
        sessionId: "sess-main",
        updatedAt: 1,
      }),
    ).toEqual({
      authProfileOverride: "openai:owner@example.com",
      authProfileOverrideSource: "user",
      authProfileOverrideCompactionCount: undefined,
    });
    expect(
      update?.({
        authProfileOverride: "openai:owner@example.com",
        authProfileOverrideSource: "user",
        sessionId: "sess-main",
        updatedAt: 2,
      }),
    ).toBeNull();
  });

  it("reports partial success when Telegram cannot persist the returned profile", async () => {
    sessionMocks.loadSessionStore.mockReturnValue({
      "agent:main:main": {
        authProfileOverride: "openai:old-owner@example.com",
        sessionId: "sess-main",
        updatedAt: 1,
      },
    });
    sessionMocks.updateSessionStoreEntry.mockRejectedValueOnce(new Error("write failed"));
    const runModelsAuthLoginFlow = vi.fn<TelegramLoginFlow>(async () => ({
      providerId: "openai",
      methodId: "device-code",
      profiles: [{ profileId: "openai:new-owner@example.com", provider: "openai", mode: "oauth" }],
    }));
    const { handler, sendMessage } = registerAndResolveCommandHandler({
      commandName: "login",
      cfg: {
        commands: { native: true, ownerAllowFrom: ["200"] },
      } as OpenClawConfig,
      allowFrom: ["200"],
      runModelsAuthLoginFlow,
    });

    await handler(createTelegramPrivateCommandContext({ match: "codex", userId: 200 }));

    expect(sendMessage).toHaveBeenCalledWith(
      100,
      "Codex login completed, but this Telegram session could not switch to the newly authenticated profile. Retry `/login codex`, or select the profile manually.",
      {},
    );
    expect(sendMessage).not.toHaveBeenCalledWith(
      100,
      "Codex login complete. Try your request again now.",
      expect.any(Object),
    );
  });

  it("reports partial success when Telegram login returns no OpenAI profile", async () => {
    const runModelsAuthLoginFlow = vi.fn<TelegramLoginFlow>(async () => ({
      providerId: "openai",
      methodId: "device-code",
      profiles: [],
    }));
    const { handler, sendMessage } = registerAndResolveCommandHandler({
      commandName: "login",
      cfg: {
        commands: { native: true, ownerAllowFrom: ["200"] },
      } as OpenClawConfig,
      allowFrom: ["200"],
      runModelsAuthLoginFlow,
    });

    await handler(createTelegramPrivateCommandContext({ match: "codex", userId: 200 }));

    expect(sendMessage).toHaveBeenCalledWith(
      100,
      "Codex login completed, but this Telegram session could not switch to the newly authenticated profile. Retry `/login codex`, or select the profile manually.",
      {},
    );
    expect(sendMessage).not.toHaveBeenCalledWith(
      100,
      "Codex login complete. Try your request again now.",
      expect.any(Object),
    );
  });

  it("revalidates an unchanged Telegram profile after device login", async () => {
    const previousEntry = {
      authProfileOverride: "openai:owner@example.com",
      authProfileOverrideSource: "user",
      sessionId: "sess-main",
      updatedAt: 1,
    };
    sessionMocks.loadSessionStore.mockReturnValue({
      "agent:main:main": previousEntry,
    });
    sessionMocks.updateSessionStoreEntry.mockImplementationOnce(async (params) => {
      const concurrentEntry = {
        ...previousEntry,
        authProfileOverride: "openai:concurrent-owner@example.com",
        updatedAt: 2,
      };
      const patch = await params.update({ ...concurrentEntry });
      return patch ? { ...concurrentEntry, ...patch } : concurrentEntry;
    });
    const runModelsAuthLoginFlow = vi.fn<TelegramLoginFlow>(async () => ({
      providerId: "openai",
      methodId: "device-code",
      profiles: [{ profileId: "openai:owner@example.com", provider: "openai", mode: "oauth" }],
    }));
    const { handler, sendMessage } = registerAndResolveCommandHandler({
      commandName: "login",
      cfg: {
        commands: { native: true, ownerAllowFrom: ["200"] },
      } as OpenClawConfig,
      allowFrom: ["200"],
      runModelsAuthLoginFlow,
    });

    await handler(createTelegramPrivateCommandContext({ match: "codex", userId: 200 }));

    expect(sendMessage).toHaveBeenCalledWith(
      100,
      "Codex login completed, but this Telegram session could not switch to the newly authenticated profile. Retry `/login codex`, or select the profile manually.",
      {},
    );
    expect(sendMessage).not.toHaveBeenCalledWith(
      100,
      "Codex login complete. Try your request again now.",
      expect.any(Object),
    );
  });

  it("passes a resolved transcript file to plugin commands when the entry has no file", async () => {
    sessionMocks.resolveStorePath.mockReturnValue("/tmp/openclaw-sessions/sessions.json");
    sessionMocks.getSessionEntry.mockReturnValue({
      sessionId: "sess-main",
      updatedAt: 1,
    });
    sessionMocks.resolveSessionTranscriptLegacyFileTarget.mockResolvedValue({
      agentId: "main",
      memoryKey: "transcript:main:sess-main",
      sessionFile: "/tmp/openclaw-sessions/sess-main.jsonl",
      sessionId: "sess-main",
      sessionKey: "agent:main:main",
      targetKind: "runtime-session",
    });

    const { handler } = registerAndResolveCommandHandler({
      commandName: "codex",
      cfg: { commands: { allowFrom: { telegram: ["200"] } } } as OpenClawConfig,
      useAccessGroups: false,
      pluginCommandSpecs: [
        {
          name: "codex",
          description: "Codex",
          acceptsArgs: true,
        },
      ] as TelegramPluginCommandSpecs,
    });
    pluginRuntimeMocks.matchPluginCommand.mockReturnValue({
      command: {
        name: "codex",
        description: "Codex",
        handler: vi.fn(),
        pluginId: "openclaw-codex-app-server",
        pluginName: "Codex",
        requireAuth: true,
      },
      args: "status",
    });

    await handler(createTelegramPrivateCommandContext({ match: "status" }));

    expectRecordFields(
      firstMockArg(
        sessionMocks.resolveSessionTranscriptLegacyFileTarget,
        "resolveSessionTranscriptLegacyFileTarget",
      ),
      {
        agentId: "main",
        sessionId: "sess-main",
        sessionKey: "agent:main:main",
        storePath: "/tmp/openclaw-sessions/sessions.json",
      },
      "resolved transcript target params",
    );
    expectRecordFields(
      (pluginRuntimeMocks.executePluginCommand.mock.calls as unknown as Array<[unknown]>)[0]?.[0],
      {
        sessionKey: "agent:main:main",
        sessionId: "sess-main",
        sessionFile: "/tmp/openclaw-sessions/sess-main.jsonl",
      },
      "plugin command params",
    );
  });

  it("sends an empty-response fallback when a plugin command returns undefined", async () => {
    pluginRuntimeMocks.executePluginCommand.mockResolvedValue(undefined as never);

    const { handler } = registerAndResolveCommandHandler({
      commandName: "codex",
      cfg: { commands: { allowFrom: { telegram: ["200"] } } } as OpenClawConfig,
      useAccessGroups: false,
      pluginCommandSpecs: [
        {
          name: "codex",
          description: "Codex",
          acceptsArgs: true,
        },
      ] as TelegramPluginCommandSpecs,
    });
    pluginRuntimeMocks.matchPluginCommand.mockReturnValue({
      command: {
        name: "codex",
        description: "Codex",
        handler: vi.fn(),
        pluginId: "openclaw-codex-app-server",
        pluginName: "Codex",
        requireAuth: true,
      },
      args: "status",
    });

    await handler(createTelegramPrivateCommandContext({ match: "status" }));

    const deliveryCall = requireValue(
      firstMockArg(deliveryMocks.deliverReplies, "deliverReplies") as
        | DeliverRepliesParams
        | undefined,
      "empty response delivery params",
    );
    expect(deliveryCall.replies).toEqual([{ text: "No response generated. Please try again." }]);
  });
});
