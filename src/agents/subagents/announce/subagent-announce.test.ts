// Subagent announce flow tests cover the seam-level orchestration between wait
// outcomes, requester lookup, delivery, and cleanup.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { normalizeSessionDeliveryState } from "../../../utils/delivery-context.shared.js";
import type { EmbeddedAgentQueueMessageOutcome } from "../../embedded-agent-runner/runs.js";
import { createSubagentAnnounceDeliveryRuntimeMock } from "./subagent-announce.test-support.js";

type AgentCallRequest = { method?: string; params?: Record<string, unknown> };
type AgentCallResponse = {
  runId?: string;
  status: string;
  error?: string;
  disposition?: "ambiguous";
};

const agentSpy = vi.fn(
  async (_req: AgentCallRequest): Promise<AgentCallResponse> => ({
    runId: "run-main",
    status: "ok",
  }),
);
const sessionsDeleteSpy = vi.fn((_req: AgentCallRequest) => undefined);
const callGatewayMock = vi.fn(async (_request: unknown) => ({}));
const loadSessionStoreMock = vi.fn((_storePath: string) => ({}));
const resolveAgentIdFromSessionKeyMock = vi.fn((sessionKey: string) => {
  return sessionKey.match(/^agent:([^:]+)/)?.[1] ?? "main";
});
const resolveStorePathMock = vi.fn((_store: unknown, _options: unknown) => "/tmp/sessions.json");
const resolveMainSessionKeyMock = vi.fn((_cfg: unknown) => "agent:main:main");
const isEmbeddedAgentRunActiveMock = vi.fn((_sessionId: string) => false);
const queueEmbeddedAgentMessageWithOutcomeMock = vi.fn(
  (sessionId: string, _text: string, _options?: unknown): EmbeddedAgentQueueMessageOutcome => ({
    queued: false,
    sessionId,
    reason: "not_streaming" as const,
    gatewayHealth: "live" as const,
  }),
);
const waitForEmbeddedAgentRunEndMock = vi.fn(
  async (_sessionId: string, _timeoutMs?: number) => true,
);
const deliverSubagentAnnouncementArgsMock = vi.hoisted(() => vi.fn());
let mockConfig: ReturnType<(typeof import("../../../config/config.js"))["getRuntimeConfig"]> = {
  session: {
    mainKey: "main",
    scope: "per-sender",
  },
};

const { subagentRegistryRuntimeMock } = vi.hoisted(() => ({
  subagentRegistryRuntimeMock: {
    shouldIgnorePostCompletionAnnounceForSession: vi.fn(() => false),
    isSubagentSessionRunActive: vi.fn(() => true),
    countActiveDescendantRuns: vi.fn(() => 0),
    countPendingDescendantRuns: vi.fn(() => 0),
    hasDescendantRunAwaitingSettle: vi.fn(() => false),
    getLatestSubagentRunByChildSessionKey: vi.fn(() => undefined),
    listSubagentRunsForRequester: vi.fn(() => []),
    replaceSubagentRunAfterSteer: vi.fn(() => true),
    resolveRequesterForChildSession: vi.fn(() => null),
  },
}));

vi.mock("./subagent-announce.runtime.js", () => ({
  callGateway: (request: unknown) => callGatewayMock(request),
  dispatchGatewayMethodInProcess: (
    method: string,
    params: Record<string, unknown>,
    options?: { timeoutMs?: number },
  ) => callGatewayMock({ method, params, timeoutMs: options?.timeoutMs }),
  isEmbeddedAgentRunActive: (sessionId: string) => isEmbeddedAgentRunActiveMock(sessionId),
  getRuntimeConfig: () => mockConfig,
  loadSessionStore: (storePath: string) => loadSessionStoreMock(storePath),
  readSessionMessagesAsync: vi.fn(async () => []),
  readSubagentSessionEntry: (storePath: string, sessionKey: string) =>
    (loadSessionStoreMock(storePath) as Record<string, unknown>)[sessionKey],
  resolveAgentIdFromSessionKey: (sessionKey: string) =>
    resolveAgentIdFromSessionKeyMock(sessionKey),
  resolveMainSessionKey: (cfg: unknown) => resolveMainSessionKeyMock(cfg),
  resolveSessionStorePathCore: (store: unknown, options: unknown) =>
    resolveStorePathMock(store, options),
  waitForEmbeddedAgentRunEnd: (sessionId: string, timeoutMs?: number) =>
    waitForEmbeddedAgentRunEndMock(sessionId, timeoutMs),
}));

vi.mock("./subagent-announce-delivery.runtime.js", () =>
  createSubagentAnnounceDeliveryRuntimeMock({
    callGateway: (request: unknown) => callGatewayMock(request),
    getRuntimeConfig: () => mockConfig,
    loadSessionStore: (storePath: string) => loadSessionStoreMock(storePath),
    resolveAgentIdFromSessionKey: (sessionKey: string) =>
      resolveAgentIdFromSessionKeyMock(sessionKey),
    resolveMainSessionKey: (cfg: unknown) => resolveMainSessionKeyMock(cfg),
    resolveSessionStorePathCore: (store: unknown, options: unknown) =>
      resolveStorePathMock(store, options),
    isEmbeddedAgentRunActive: (sessionId: string) => isEmbeddedAgentRunActiveMock(sessionId),
    queueEmbeddedAgentMessageWithOutcome: (sessionId: string, text: string, options?: unknown) =>
      queueEmbeddedAgentMessageWithOutcomeMock(sessionId, text, options),
  }),
);

vi.mock("./subagent-announce-delivery.js", () => ({
  deliverSubagentAnnouncement: async (params: {
    targetRequesterSessionKey: string;
    triggerMessage: string;
    requesterIsSubagent?: boolean;
    requesterOrigin?: { channel?: string; to?: string; accountId?: string; threadId?: string };
    completionDirectOrigin?: {
      channel?: string;
      to?: string;
      accountId?: string;
      threadId?: string;
    };
    directOrigin?: { channel?: string; to?: string; accountId?: string; threadId?: string };
    requesterSessionOrigin?: { provider?: string; channel?: string };
    bestEffortDeliver?: boolean;
    isSourceSessionEffectsAllowed?: () => boolean;
  }) => {
    deliverSubagentAnnouncementArgsMock(params);
    if (params.isSourceSessionEffectsAllowed?.() === false) {
      return {
        delivered: false,
        path: "none",
        reason: "source_owner_changed",
        terminal: true,
        disposition: "intentional_non_delivery",
      };
    }
    // The delivery mock preserves the key branch: active Discord requester
    // sessions are steered in-process, while inactive/direct paths call agent.
    const store = loadSessionStoreMock("/tmp/sessions.json") as Record<string, unknown>;
    const requesterEntry = (store?.[params.targetRequesterSessionKey] ?? {}) as
      | { sessionId?: string; origin?: { provider?: string; channel?: string } }
      | undefined;
    const sessionId = requesterEntry?.sessionId?.trim();
    const queueChannel =
      requesterEntry?.origin?.provider ??
      requesterEntry?.origin?.channel ??
      params.requesterSessionOrigin?.provider ??
      params.requesterSessionOrigin?.channel;

    if (sessionId && queueChannel === "discord" && isEmbeddedAgentRunActiveMock(sessionId)) {
      queueEmbeddedAgentMessageWithOutcomeMock(
        sessionId,
        `[Internal task completion event]\n${params.triggerMessage}`,
        { steeringMode: "all" },
      );
      return { delivered: true, path: "steered" };
    }

    const effectiveOrigin =
      params.completionDirectOrigin ?? params.requesterOrigin ?? params.directOrigin;

    const response = (await callGatewayMock({
      method: "agent",
      params: {
        sessionKey: params.targetRequesterSessionKey,
        message: params.triggerMessage,
        deliver:
          !params.requesterIsSubagent &&
          effectiveOrigin?.channel !== "webchat" &&
          Boolean(effectiveOrigin?.channel && effectiveOrigin?.to),
        bestEffortDeliver: params.bestEffortDeliver,
        ...(params.requesterIsSubagent
          ? {}
          : {
              channel: effectiveOrigin?.channel,
              to: effectiveOrigin?.to,
              accountId: effectiveOrigin?.accountId,
              threadId: effectiveOrigin?.threadId,
            }),
      },
    })) as { status?: string; error?: string; disposition?: "ambiguous" };

    if (response.status === "error") {
      return {
        delivered: false,
        path: "direct",
        error: response.error ?? "agent delivery failed",
        ...(response.disposition ? { disposition: response.disposition } : {}),
      };
    }

    return { delivered: true, path: "direct" };
  },
  loadRequesterSessionEntry: (sessionKey: string) => {
    const store = loadSessionStoreMock("/tmp/sessions.json") as Record<string, unknown>;
    const entry = store?.[sessionKey];
    return { entry };
  },
  loadSessionEntryByKey: (sessionKey: string) => {
    const store = loadSessionStoreMock("/tmp/sessions.json") as Record<string, unknown>;
    return store?.[sessionKey] ?? { sessionId: sessionKey };
  },
  resolveAnnounceOrigin: (
    entry:
      | {
          lastChannel?: string;
          lastTo?: string;
          lastAccountId?: string;
          lastThreadId?: string;
          origin?: { provider?: string; channel?: string; accountId?: string };
        }
      | undefined,
    requesterOrigin?: { channel?: string; to?: string; accountId?: string; threadId?: string },
  ) => ({
    channel:
      requesterOrigin?.channel ??
      entry?.lastChannel ??
      entry?.origin?.provider ??
      entry?.origin?.channel,
    to: requesterOrigin?.to ?? entry?.lastTo,
    accountId: requesterOrigin?.accountId ?? entry?.lastAccountId ?? entry?.origin?.accountId,
    threadId: requesterOrigin?.threadId ?? entry?.lastThreadId,
  }),
  resolveSubagentCompletionOrigin: async (params: { requesterOrigin?: unknown }) =>
    params.requesterOrigin,
  resolveSubagentAnnounceTimeoutMs: () => 10_000,
  runAnnounceDeliveryWithRetry: async <T>(params: { run: () => Promise<T> }) => await params.run(),
}));

vi.mock("../registry/subagent-registry-read.js", () => subagentRegistryRuntimeMock);
vi.mock("../registry/subagent-registry-runtime.js", () => subagentRegistryRuntimeMock);
import { defaultRuntime } from "../../../runtime.js";
import {
  registerSubagentCompletionOwner,
  resetSubagentCompletionOwnersForTest,
} from "../../subagent-completion-owner.js";
import { applySubagentWaitOutcome } from "./subagent-announce-output.js";
import { runSubagentAnnounceFlow } from "./subagent-announce.js";

function requireQueuedMessageCall() {
  const call = queueEmbeddedAgentMessageWithOutcomeMock.mock.calls[0];
  if (!call) {
    throw new Error("expected queued message call");
  }
  return call;
}

function requireAgentCall() {
  const call = agentSpy.mock.calls[0]?.[0];
  if (!call) {
    throw new Error("expected agent call");
  }
  return call;
}

async function runCompletionFixture(overrides: Record<string, unknown> = {}) {
  return await runSubagentAnnounceFlow({
    childSessionKey: "agent:main:subagent:fixture",
    childRunId: "run-channel-isolation-fixture",
    requesterSessionKey: "agent:main:main",
    requesterDisplayKey: "main",
    requesterOrigin: { channel: "telegram", to: "-100123" },
    task: "deliver completion",
    timeoutMs: 10,
    cleanup: "keep",
    waitForCompletion: false,
    outcome: { status: "ok" },
    roundOneReply: "done",
    expectsCompletionMessage: true,
    ...overrides,
  });
}

describe("subagent wait outcome timing", () => {
  it.each([
    { wait: { status: "ok" }, expected: { status: "ok" } },
    { wait: { status: "timeout" }, expected: { status: "timeout" } },
    {
      wait: { status: "error", error: "boom" },
      expected: { status: "error", error: "boom" },
    },
  ] as const)("adds timing to $wait.status outcomes", ({ wait, expected }) => {
    const result = applySubagentWaitOutcome({
      wait,
      outcome: undefined,
      startedAt: 1_000,
      endedAt: 1_250,
    });

    expect(result.outcome).toEqual({
      ...expected,
      startedAt: 1_000,
      endedAt: 1_250,
      elapsedMs: 250,
    });
  });
});

describe("subagent announce seam flow", () => {
  beforeEach(() => {
    resetSubagentCompletionOwnersForTest();
    agentSpy.mockClear();
    deliverSubagentAnnouncementArgsMock.mockClear();
    sessionsDeleteSpy.mockClear();
    callGatewayMock.mockReset().mockImplementation(async (req: unknown) => {
      const typed = req as AgentCallRequest;
      if (typed.method === "agent") {
        return await agentSpy(typed);
      }
      if (typed.method === "agent.wait") {
        return { status: "ok", startedAt: 10, endedAt: 20 };
      }
      if (typed.method === "chat.history") {
        return { messages: [] as Array<unknown> };
      }
      if (typed.method === "sessions.delete") {
        sessionsDeleteSpy(typed);
        return {};
      }
      return {};
    });
    loadSessionStoreMock.mockReset().mockImplementation(() => ({}));
    resolveAgentIdFromSessionKeyMock.mockReset().mockImplementation(() => "main");
    resolveStorePathMock.mockReset().mockImplementation(() => "/tmp/sessions.json");
    resolveMainSessionKeyMock.mockReset().mockImplementation(() => "agent:main:main");
    isEmbeddedAgentRunActiveMock.mockReset().mockReturnValue(false);
    queueEmbeddedAgentMessageWithOutcomeMock
      .mockReset()
      .mockImplementation((sessionId: string) => ({
        queued: false,
        sessionId,
        reason: "not_streaming",
        gatewayHealth: "live",
      }));
    waitForEmbeddedAgentRunEndMock.mockReset().mockResolvedValue(true);
    mockConfig = {
      session: {
        mainKey: "main",
        scope: "per-sender",
      },
    };
    subagentRegistryRuntimeMock.shouldIgnorePostCompletionAnnounceForSession.mockReset();
    subagentRegistryRuntimeMock.shouldIgnorePostCompletionAnnounceForSession.mockReturnValue(false);
    subagentRegistryRuntimeMock.isSubagentSessionRunActive.mockReset();
    subagentRegistryRuntimeMock.isSubagentSessionRunActive.mockReturnValue(true);
    subagentRegistryRuntimeMock.countActiveDescendantRuns.mockReset();
    subagentRegistryRuntimeMock.countActiveDescendantRuns.mockReturnValue(0);
    subagentRegistryRuntimeMock.countPendingDescendantRuns.mockReset();
    subagentRegistryRuntimeMock.countPendingDescendantRuns.mockReturnValue(0);
    subagentRegistryRuntimeMock.hasDescendantRunAwaitingSettle.mockReset();
    subagentRegistryRuntimeMock.hasDescendantRunAwaitingSettle.mockReturnValue(false);
    subagentRegistryRuntimeMock.listSubagentRunsForRequester.mockReset();
    subagentRegistryRuntimeMock.listSubagentRunsForRequester.mockReturnValue([]);
    subagentRegistryRuntimeMock.replaceSubagentRunAfterSteer.mockReset();
    subagentRegistryRuntimeMock.replaceSubagentRunAfterSteer.mockReturnValue(true);
    subagentRegistryRuntimeMock.resolveRequesterForChildSession.mockReset();
    subagentRegistryRuntimeMock.resolveRequesterForChildSession.mockReturnValue(null);
  });

  it("suppresses ANNOUNCE_SKIP delivery while still deleting the child session", async () => {
    loadSessionStoreMock.mockReturnValue({
      "agent:main:subagent:test": {
        sessionId: "child-session-id",
        lifecycleRevision: "child-lifecycle-revision",
      },
    });
    const didAnnounce = await runSubagentAnnounceFlow({
      childSessionKey: "agent:main:subagent:test",
      childRunId: "run-direct-skip-whitespace",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "do thing",
      timeoutMs: 10,
      cleanup: "delete",
      waitForCompletion: false,
      startedAt: 10,
      endedAt: 20,
      outcome: { status: "ok" },
      roundOneReply: "  ANNOUNCE_SKIP  ",
    });

    expect(didAnnounce).toBe("delivered");
    expect(agentSpy).not.toHaveBeenCalled();
    expect(sessionsDeleteSpy).toHaveBeenCalledTimes(1);
    expect(sessionsDeleteSpy).toHaveBeenCalledWith({
      method: "sessions.delete",
      params: {
        key: "agent:main:subagent:test",
        deleteTranscript: true,
        emitLifecycleHooks: false,
        expectedSessionId: "child-session-id",
        expectedLifecycleRevision: "child-lifecycle-revision",
      },
      timeoutMs: 10_000,
    });
  });

  it("suppresses a captured visible ANNOUNCE_SKIP instead of using stale fallback", async () => {
    const didAnnounce = await runSubagentAnnounceFlow({
      childSessionKey: "agent:main:subagent:test",
      childRunId: "run-captured-skip",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "do thing",
      timeoutMs: 10,
      cleanup: "keep",
      waitForCompletion: false,
      outcome: { status: "ok" },
      terminalReply: { disposition: "visible", text: "ANNOUNCE_SKIP" },
      fallbackReply: "stale result",
    });
    expect(didAnnounce).toBe("delivered");
    expect(agentSpy).not.toHaveBeenCalled();
  });

  it("skips delete cleanup when the lifecycle owner invalidates the attempt", async () => {
    const didAnnounce = await runSubagentAnnounceFlow({
      childSessionKey: "agent:main:subagent:test",
      childRunId: "run-invalidated-delete",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "do thing",
      timeoutMs: 10,
      cleanup: "delete",
      waitForCompletion: false,
      outcome: { status: "ok" },
      roundOneReply: "ANNOUNCE_SKIP",
      onBeforeDeleteChildSession: () => false,
    });

    expect(didAnnounce).toBe("delivered");
    expect(sessionsDeleteSpy).not.toHaveBeenCalled();
  });

  it("delivers frozen terminal facts while child-session effects stay suppressed", async () => {
    const didAnnounce = await runSubagentAnnounceFlow({
      childSessionKey: "agent:main:subagent:retired",
      childRunId: "run-retired-recovery",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "recover interrupted work",
      timeoutMs: 10,
      cleanup: "delete",
      waitForCompletion: false,
      outcome: { status: "error", error: "interrupted by restart" },
      roundOneReply: "frozen terminal result",
      suppressChildSessionEffects: true,
      isChildSessionEffectsAllowed: () => false,
      isCompletionDeliveryAllowed: () => true,
    });

    expect(didAnnounce).toBe("delivered");
    expect(agentSpy).toHaveBeenCalledTimes(1);
    expect(sessionsDeleteSpy).not.toHaveBeenCalled();
  });

  it("drops requester delivery after the cleanup owner changes", async () => {
    const didAnnounce = await runSubagentAnnounceFlow({
      childSessionKey: "agent:main:subagent:retired",
      childRunId: "run-retired-owner",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "recover interrupted work",
      timeoutMs: 10,
      cleanup: "keep",
      waitForCompletion: false,
      outcome: { status: "error", error: "interrupted by restart" },
      roundOneReply: "stale frozen terminal result",
      suppressChildSessionEffects: true,
      isCompletionDeliveryAllowed: () => false,
    });

    expect(didAnnounce).toBe("intentional_non_delivery");
    expect(agentSpy).not.toHaveBeenCalled();
  });

  it("warns when ANNOUNCE_SKIP suppresses a cron job completion", async () => {
    const logSpy = vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});

    const didAnnounce = await runSubagentAnnounceFlow({
      childSessionKey: "agent:main:subagent:cron-worker",
      childRunId: "run-cron-announce-skip",
      requesterSessionKey: "agent:main:cron:daily-report",
      requesterDisplayKey: "cron:daily-report",
      task: "cron job",
      timeoutMs: 10,
      cleanup: "keep",
      waitForCompletion: false,
      startedAt: 10,
      endedAt: 20,
      outcome: { status: "ok" },
      roundOneReply: "ANNOUNCE_SKIP",
    });

    expect(didAnnounce).toBe("delivered");
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining("cron job completion for session=agent:main:cron:daily-report"),
    );
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("suppressed by ANNOUNCE_SKIP"));
    logSpy.mockRestore();
  });

  it("does not warn when fallback reply is delivered for a cron ANNOUNCE_SKIP", async () => {
    const logSpy = vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});

    const didAnnounce = await runSubagentAnnounceFlow({
      childSessionKey: "agent:main:subagent:cron-worker",
      childRunId: "run-cron-announce-skip-fallback",
      requesterSessionKey: "agent:main:cron:daily-report",
      requesterDisplayKey: "cron:daily-report",
      task: "cron job",
      timeoutMs: 10,
      cleanup: "keep",
      waitForCompletion: false,
      startedAt: 10,
      endedAt: 20,
      outcome: { status: "ok" },
      roundOneReply: "ANNOUNCE_SKIP",
      fallbackReply: "an actual fallback result",
    });

    expect(didAnnounce).toBe("delivered");
    expect(logSpy).not.toHaveBeenCalled();
    logSpy.mockRestore();
  });

  it("keeps lifecycle hooks enabled when deleting a completed session-mode child session", async () => {
    loadSessionStoreMock.mockReturnValue({
      "agent:main:subagent:test": {
        sessionId: "child-session-id",
        lifecycleRevision: "child-lifecycle-revision",
      },
    });
    const didAnnounce = await runSubagentAnnounceFlow({
      childSessionKey: "agent:main:subagent:test",
      childRunId: "run-session-delete-cleanup",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "thread-bound cleanup",
      timeoutMs: 10,
      cleanup: "delete",
      waitForCompletion: false,
      startedAt: 10,
      endedAt: 20,
      outcome: { status: "ok" },
      roundOneReply: "completed",
      spawnMode: "session",
      expectsCompletionMessage: true,
    });

    expect(didAnnounce).toBe("delivered");
    expect(sessionsDeleteSpy).toHaveBeenCalledTimes(1);
    expect(sessionsDeleteSpy).toHaveBeenCalledWith({
      method: "sessions.delete",
      params: {
        key: "agent:main:subagent:test",
        deleteTranscript: true,
        emitLifecycleHooks: true,
        expectedSessionId: "child-session-id",
        expectedLifecycleRevision: "child-lifecycle-revision",
      },
      timeoutMs: 10_000,
    });
  });

  it("steers active announcements despite channel-specific followup mode", async () => {
    mockConfig = {
      session: {
        mainKey: "main",
        scope: "per-sender",
      },
      messages: {
        queue: {
          byChannel: {
            discord: "followup",
          },
        },
      },
    };
    loadSessionStoreMock.mockImplementation(() => ({
      "agent:main:main": {
        sessionId: "session-origin-provider-steer",
        updatedAt: Date.now(),
        delivery: { kind: "none" },
      },
    }));
    isEmbeddedAgentRunActiveMock.mockReturnValue(true);
    queueEmbeddedAgentMessageWithOutcomeMock.mockImplementation((sessionId: string) => ({
      queued: true,
      sessionId,
      target: "embedded_run",
      gatewayHealth: "live",
    }));

    const didAnnounce = await runSubagentAnnounceFlow({
      childSessionKey: "agent:main:subagent:test",
      childRunId: "run-origin-provider-steer",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      requesterOrigin: { channel: "discord" },
      task: "do thing",
      timeoutMs: 10,
      cleanup: "keep",
      waitForCompletion: false,
      startedAt: 10,
      endedAt: 20,
      outcome: { status: "ok" },
    });

    expect(didAnnounce).toBe("delivered");
    const queuedCall = requireQueuedMessageCall();
    expect(queuedCall?.[0]).toBe("session-origin-provider-steer");
    expect(queuedCall?.[1]).toContain("[Internal task completion event]");
    expect(queuedCall?.[1]).toContain("task: do thing");
    expect(queuedCall?.[2]).toEqual({ steeringMode: "all" });
    expect(agentSpy).not.toHaveBeenCalled();
  });

  it("keeps completion direct announce session-only when requester origin is webchat", async () => {
    const didAnnounce = await runSubagentAnnounceFlow({
      childSessionKey: "agent:main:subagent:webchat",
      childRunId: "run-webchat-direct-announce",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      requesterOrigin: {
        channel: "webchat",
        to: "chat:123",
        accountId: "default",
      },
      task: "deliver completion",
      timeoutMs: 10,
      cleanup: "keep",
      waitForCompletion: false,
      startedAt: 10,
      endedAt: 20,
      outcome: { status: "ok" },
      roundOneReply: "done",
      expectsCompletionMessage: true,
      bestEffortDeliver: true,
    });

    expect(didAnnounce).toBe("delivered");
    expect(agentSpy).toHaveBeenCalledTimes(1);
    const agentCall = requireAgentCall();
    expect(agentCall.method).toBe("agent");
    expect(agentCall.params?.sessionKey).toBe("agent:main:main");
    expect(agentCall.params?.deliver).toBe(false);
    expect(agentCall.params?.bestEffortDeliver).toBe(true);
    expect(agentCall.params?.accountId).toBe("default");
  });

  it("keeps nested subagent completion announces channel-less in session-only mode", async () => {
    const didAnnounce = await runSubagentAnnounceFlow({
      childSessionKey: "agent:main:subagent:worker",
      childRunId: "run-nested-subagent-direct-announce",
      requesterSessionKey: "agent:main:subagent:orchestrator",
      requesterDisplayKey: "orchestrator",
      requesterOrigin: {
        channel: "telegram",
        to: "-100123",
        accountId: "default",
      },
      task: "deliver nested completion",
      timeoutMs: 10,
      cleanup: "keep",
      waitForCompletion: false,
      startedAt: 10,
      endedAt: 20,
      outcome: { status: "ok" },
      roundOneReply: "done",
      expectsCompletionMessage: true,
      bestEffortDeliver: true,
    });

    expect(didAnnounce).toBe("delivered");
    expect(agentSpy).toHaveBeenCalledTimes(1);
    const params = requireAgentCall().params ?? {};
    expect(params.sessionKey).toBe("agent:main:subagent:orchestrator");
    expect(params.deliver).toBe(false);
    expect(params.bestEffortDeliver).toBe(true);
    expect(params.channel).toBeUndefined();
    expect(params.to).toBeUndefined();
    expect(params.accountId).toBeUndefined();
    expect(params.threadId).toBeUndefined();
  });

  it("uses the stored canonical delivery target when mocked completion origins omit to", async () => {
    loadSessionStoreMock.mockImplementation(() => ({
      "agent:main:main": {
        sessionId: "session-tg-group",
        updatedAt: Date.now(),
        delivery: normalizeSessionDeliveryState({
          context: {
            channel: "telegram",
            to: "-1001234567890",
            accountId: "bot:123",
          },
        }),
      },
    }));

    const didAnnounce = await runSubagentAnnounceFlow({
      childSessionKey: "agent:main:subagent:tg",
      childRunId: "run-tg-group-completion",
      requesterSessionKey: "agent:main:main",
      requesterOrigin: { channel: "telegram" },
      requesterDisplayKey: "main",
      task: "telegram group task",
      timeoutMs: 10,
      cleanup: "keep",
      waitForCompletion: false,
      startedAt: 10,
      endedAt: 20,
      outcome: { status: "ok" },
      roundOneReply: "task done",
      expectsCompletionMessage: true,
    });

    expect(didAnnounce).toBe("delivered");
    expect(agentSpy).toHaveBeenCalledTimes(1);
    const agentCall = requireAgentCall();
    expect(agentCall.params?.deliver).toBe(true);
    expect(agentCall.params?.channel).toBe("telegram");
    expect(agentCall.params?.accountId).toBe("bot-123");
    expect(agentCall.params?.to).toBe("-1001234567890");
  });

  it("uses a registered completion owner before legacy delivery", async () => {
    const deliver = vi.fn(async () => ({ status: "delivered" as const, deliveredAt: 42 }));
    const accepts = vi.fn(() => true);
    const registration = registerSubagentCompletionOwner({
      channel: "anychat-boon-web",
      accepts,
      deliver,
    });

    const onDeliveryResult = vi.fn();
    const didAnnounce = await runSubagentAnnounceFlow({
      childSessionKey: "agent:main:subagent:anychat",
      childRunId: "run-anychat-owner",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      requesterOrigin: { channel: "anychat-boon-web", to: "thread-1", threadId: "1" },
      task: "deliver completion",
      timeoutMs: 10,
      cleanup: "keep",
      waitForCompletion: false,
      outcome: { status: "ok" },
      roundOneReply: "done",
      expectsCompletionMessage: true,
      onDeliveryResult,
    });

    expect(didAnnounce).toBe("delivered");
    expect(accepts).toHaveBeenCalledOnce();
    expect(deliver).toHaveBeenCalledOnce();
    expect(agentSpy).not.toHaveBeenCalled();
    expect(onDeliveryResult).toHaveBeenCalledWith(
      expect.objectContaining({ delivered: true, path: "owner", ownerChannel: "anychat-boon-web" }),
    );
    registration.dispose();
  });

  it.each([true, false])(
    "tells the completion owner finalAttempt=%s as passed by the lifecycle",
    async (finalAttempt) => {
      const deliver = vi.fn(async () => ({ status: "delivered" as const }));
      registerSubagentCompletionOwner({
        channel: "anychat-boon-web",
        accepts: () => true,
        deliver,
      });

      await runSubagentAnnounceFlow({
        childSessionKey: "agent:main:subagent:anychat",
        childRunId: "run-anychat-owner-final-attempt",
        requesterSessionKey: "agent:main:main",
        requesterDisplayKey: "main",
        requesterOrigin: { channel: "anychat-boon-web", to: "thread-1", threadId: "1" },
        task: "deliver completion",
        timeoutMs: 10,
        cleanup: "keep",
        waitForCompletion: false,
        outcome: { status: "ok" },
        roundOneReply: "done",
        expectsCompletionMessage: true,
        finalAttempt,
      });

      expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ finalAttempt }));
    },
  );

  it("returns owner pending without legacy delivery", async () => {
    const deliver = vi.fn(async () => ({ status: "pending" as const, error: "busy" }));
    registerSubagentCompletionOwner({
      channel: "anychat-boon-web",
      accepts: () => true,
      deliver,
    });

    const onDeliveryResult = vi.fn();
    const didAnnounce = await runSubagentAnnounceFlow({
      childSessionKey: "agent:main:subagent:anychat",
      childRunId: "run-anychat-owner-pending",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      requesterOrigin: { channel: "anychat-boon-web", to: "thread-1", threadId: "1" },
      task: "deliver completion",
      timeoutMs: 10,
      cleanup: "keep",
      waitForCompletion: false,
      outcome: { status: "ok" },
      roundOneReply: "done",
      expectsCompletionMessage: true,
      onDeliveryResult,
    });

    expect(didAnnounce).toBe("retryable");
    expect(deliver).toHaveBeenCalledOnce();
    expect(agentSpy).not.toHaveBeenCalled();
    expect(onDeliveryResult).toHaveBeenCalledWith(
      expect.objectContaining({ delivered: false, path: "owner", error: "busy" }),
    );
  });

  it("uses legacy delivery when the owner declines the request", async () => {
    const deliver = vi.fn(async () => ({ status: "delivered" as const }));
    registerSubagentCompletionOwner({
      channel: "anychat-boon-web",
      accepts: () => false,
      deliver,
    });

    const didAnnounce = await runSubagentAnnounceFlow({
      childSessionKey: "agent:main:subagent:anychat",
      childRunId: "run-anychat-owner-declined",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      requesterOrigin: { channel: "anychat-boon-web", to: "thread-1", threadId: "1" },
      task: "deliver completion",
      timeoutMs: 10,
      cleanup: "keep",
      waitForCompletion: false,
      outcome: { status: "ok" },
      roundOneReply: "done",
      expectsCompletionMessage: true,
    });

    expect(didAnnounce).toBe("delivered");
    expect(deliver).not.toHaveBeenCalled();
    expect(agentSpy).toHaveBeenCalledOnce();
  });

  it("returns owner failure without legacy delivery", async () => {
    registerSubagentCompletionOwner({
      channel: "anychat-boon-web",
      accepts: () => true,
      deliver: async () => ({ status: "failed", retryable: false, error: "callback failed" }),
    });

    const onDeliveryResult = vi.fn();
    const didAnnounce = await runSubagentAnnounceFlow({
      childSessionKey: "agent:main:subagent:anychat",
      childRunId: "run-anychat-owner-failed",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      requesterOrigin: { channel: "anychat-boon-web", to: "thread-1", threadId: "1" },
      task: "deliver completion",
      timeoutMs: 10,
      cleanup: "keep",
      waitForCompletion: false,
      outcome: { status: "ok" },
      roundOneReply: "done",
      expectsCompletionMessage: true,
      onDeliveryResult,
    });

    // A non-retryable owner failure is terminal: nothing further will deliver
    // it, so the announce flow is done and must not be retried.
    expect(didAnnounce).toBe("retryable");
    expect(agentSpy).not.toHaveBeenCalled();
    expect(onDeliveryResult).toHaveBeenCalledWith(
      expect.objectContaining({
        delivered: false,
        path: "owner",
        terminal: true,
        reason: "visible_reply_missing",
      }),
    );
  });

  it("falls back when the owner does not handle the completion", async () => {
    registerSubagentCompletionOwner({
      channel: "anychat-boon-web",
      accepts: () => true,
      deliver: async () => ({ status: "not_handled" }),
    });

    const didAnnounce = await runSubagentAnnounceFlow({
      childSessionKey: "agent:main:subagent:anychat",
      childRunId: "run-anychat-owner-fallback",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      requesterOrigin: { channel: "anychat-boon-web", to: "thread-1", threadId: "1" },
      task: "deliver completion",
      timeoutMs: 10,
      cleanup: "keep",
      waitForCompletion: false,
      outcome: { status: "ok" },
      roundOneReply: "done",
      expectsCompletionMessage: true,
    });

    expect(didAnnounce).toBe("delivered");
    expect(agentSpy).toHaveBeenCalledOnce();
  });

  it("returns unavailable for a durable owner claim", async () => {
    const onDeliveryResult = vi.fn();
    const didAnnounce = await runSubagentAnnounceFlow({
      childSessionKey: "agent:main:subagent:anychat",
      childRunId: "run-anychat-owner-unavailable",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      requesterOrigin: { channel: "anychat-boon-web", to: "thread-1", threadId: "1" },
      task: "deliver completion",
      timeoutMs: 10,
      cleanup: "keep",
      waitForCompletion: false,
      outcome: { status: "ok" },
      roundOneReply: "done",
      expectsCompletionMessage: true,
      claimedOwnerChannel: "anychat-boon-web",
      onDeliveryResult,
    });

    expect(didAnnounce).toBe("retryable");
    expect(agentSpy).not.toHaveBeenCalled();
    expect(onDeliveryResult).toHaveBeenCalledWith(
      expect.objectContaining({
        path: "owner",
        error: "completion owner unavailable: anychat-boon-web",
      }),
    );
  });

  it("keeps legacy announce params byte-identical when no owner is registered", async () => {
    await runCompletionFixture();
    const legacyParams = deliverSubagentAnnouncementArgsMock.mock.calls[0]?.[0];
    expect(legacyParams).toBeDefined();

    resetSubagentCompletionOwnersForTest();
    const accepts = vi.fn(() => true);
    registerSubagentCompletionOwner({
      channel: "anychat-boon-web",
      accepts,
      deliver: vi.fn(async () => ({ status: "delivered" as const })),
    });
    deliverSubagentAnnouncementArgsMock.mockClear();

    await runCompletionFixture();
    expect(accepts).not.toHaveBeenCalled();
    // onDeliveryResult and isSourceSessionEffectsAllowed are fresh per-call
    // closures (a one-shot delivery reporter and a lazy session-mutability
    // check), so their identity always differs between calls; every other
    // field must still be byte-identical.
    const {
      onDeliveryResult: _firstReporter,
      isSourceSessionEffectsAllowed: _firstEffectsCheck,
      ...firstParams
    } = legacyParams as Record<string, unknown>;
    const secondCallParams = deliverSubagentAnnouncementArgsMock.mock.calls[0]?.[0];
    expect(secondCallParams).toBeDefined();
    const {
      onDeliveryResult: _secondReporter,
      isSourceSessionEffectsAllowed: _secondEffectsCheck,
      ...secondParams
    } = secondCallParams as Record<string, unknown>;
    expect(secondParams).toEqual(firstParams);
  });

  it("never calls the owner when the requester is a subagent", async () => {
    const logSpy = vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
    const accepts = vi.fn(() => true);
    registerSubagentCompletionOwner({
      channel: "telegram",
      accepts,
      deliver: vi.fn(async () => ({ status: "delivered" as const })),
    });

    await runCompletionFixture({ requesterSessionKey: "agent:main:subagent:orchestrator" });

    expect(accepts).not.toHaveBeenCalled();
    expect(deliverSubagentAnnouncementArgsMock).toHaveBeenCalledOnce();
    // A nested subagent completion is an internal injection to the parent, not
    // a channel-owner route, so this by-design exclusion must stay silent.
    expect(logSpy).not.toHaveBeenCalledWith(expect.stringContaining("route_target_missing"));
    logSpy.mockRestore();
  });

  it("never calls the owner when expectsCompletionMessage is false", async () => {
    const logSpy = vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
    const accepts = vi.fn(() => true);
    registerSubagentCompletionOwner({
      channel: "telegram",
      accepts,
      deliver: vi.fn(async () => ({ status: "delivered" as const })),
    });

    await runCompletionFixture({ expectsCompletionMessage: false });

    expect(accepts).not.toHaveBeenCalled();
    expect(deliverSubagentAnnouncementArgsMock).toHaveBeenCalledOnce();
    // No completion message exists to route, so this by-design exclusion must
    // stay silent too.
    expect(logSpy).not.toHaveBeenCalledWith(expect.stringContaining("route_target_missing"));
    logSpy.mockRestore();
  });

  it("warns and falls back to legacy delivery when a registered owner has no route target", async () => {
    const logSpy = vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
    const accepts = vi.fn(() => true);
    registerSubagentCompletionOwner({
      channel: "anychat-boon-web",
      accepts,
      deliver: vi.fn(async () => ({ status: "delivered" as const })),
    });

    const didAnnounce = await runCompletionFixture({
      requesterOrigin: { channel: "anychat-boon-web" },
    });

    expect(didAnnounce).toBe(true);
    expect(accepts).not.toHaveBeenCalled();
    expect(deliverSubagentAnnouncementArgsMock).toHaveBeenCalledOnce();
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        "subagent completion owner bypassed: reason=route_target_missing",
      ),
    );
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("channel=anychat-boon-web"));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("claimed=no"));
    logSpy.mockRestore();
  });

  it("warns claimed=yes when a prior attempt already claimed owner delivery", async () => {
    const logSpy = vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
    const accepts = vi.fn(() => true);
    registerSubagentCompletionOwner({
      channel: "anychat-boon-web",
      accepts,
      deliver: vi.fn(async () => ({ status: "delivered" as const })),
    });

    const didAnnounce = await runCompletionFixture({
      requesterOrigin: { channel: "anychat-boon-web" },
      claimedOwnerChannel: "anychat-boon-web",
    });

    expect(didAnnounce).toBe(true);
    expect(accepts).not.toHaveBeenCalled();
    expect(deliverSubagentAnnouncementArgsMock).toHaveBeenCalledOnce();
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("claimed=yes"));
    logSpy.mockRestore();
  });

  it.each(["slack", "telegram", "msteams", "discord"] as const)(
    "routes %s completions through legacy delivery with another owner registered",
    async (channel) => {
      const accepts = vi.fn(() => true);
      registerSubagentCompletionOwner({
        channel: "anychat-boon-web",
        accepts,
        deliver: vi.fn(async () => ({ status: "delivered" as const })),
      });

      await runCompletionFixture({ requesterOrigin: { channel, to: "target" } });

      expect(accepts).not.toHaveBeenCalled();
      expect(deliverSubagentAnnouncementArgsMock).toHaveBeenCalledOnce();
    },
  );

  it("logs direct completion announce delivery failures through the gateway log path", async () => {
    const logSpy = vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
    agentSpy.mockResolvedValueOnce({ status: "error", error: "Outbound not configured for slack" });

    const didAnnounce = await runSubagentAnnounceFlow({
      childSessionKey: "agent:main:subagent:slack",
      childRunId: "run-direct-failure-log",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      requesterOrigin: {
        channel: "slack",
        to: "C123",
      },
      task: "deliver completion",
      timeoutMs: 10,
      cleanup: "keep",
      waitForCompletion: false,
      startedAt: 10,
      endedAt: 20,
      outcome: { status: "ok" },
      roundOneReply: "done",
      expectsCompletionMessage: true,
    });

    expect(didAnnounce).toBe("retryable");
    expect(logSpy).toHaveBeenCalledWith(
      "[warn] Subagent completion direct announce failed for run run-direct-failure-log: Outbound not configured for slack",
    );
    logSpy.mockRestore();
  });

  it("does not treat ambiguous direct completion failures as announced", async () => {
    let deliveryResult:
      | {
          delivered: boolean;
          path: string;
          error?: string;
          disposition?: string;
        }
      | undefined;
    agentSpy.mockResolvedValueOnce({
      status: "error",
      error: "prompt lock failed after visible send",
      disposition: "ambiguous",
    });

    const didAnnounce = await runSubagentAnnounceFlow({
      childSessionKey: "agent:main:subagent:slack",
      childRunId: "run-terminal-direct-failure",
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      requesterOrigin: {
        channel: "slack",
        to: "C123",
      },
      task: "deliver completion",
      timeoutMs: 10,
      cleanup: "keep",
      waitForCompletion: false,
      startedAt: 10,
      endedAt: 20,
      outcome: { status: "ok" },
      roundOneReply: "done",
      expectsCompletionMessage: true,
      onDeliveryResult: (delivery) => {
        deliveryResult = delivery;
      },
    });

    expect(didAnnounce).toBe("ambiguous");
    expect(deliveryResult).toMatchObject({
      delivered: false,
      path: "direct",
      error: "prompt lock failed after visible send",
      disposition: "ambiguous",
    });
  });

  describe("completion usage attribution", () => {
    const childKey = "agent:main:subagent:attributed";
    const childAttribution = { userId: "U-child", userName: "Ada", userSource: "slack" };
    const requesterAttribution = { userId: "U-requester", userSource: "msteams" };

    async function runOwnerCompletion() {
      const deliver = vi.fn(async () => ({ status: "delivered" as const }));
      registerSubagentCompletionOwner({
        channel: "anychat-boon-web",
        accepts: () => true,
        deliver,
      });
      await runCompletionFixture({
        childSessionKey: childKey,
        requesterOrigin: { channel: "anychat-boon-web", to: "thread-1", threadId: "1" },
      });
      expect(deliver).toHaveBeenCalledOnce();
      return (deliver.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    }

    it("hands the owner the user the child was spawned for", async () => {
      loadSessionStoreMock.mockImplementation(() => ({
        [childKey]: { sessionId: "child-1", usageAttribution: childAttribution },
        "agent:main:main": { sessionId: "main-1", usageAttribution: requesterAttribution },
      }));

      const request = await runOwnerCompletion();

      expect(request.usageAttribution).toEqual(childAttribution);
    });

    it("falls back to the requester session's inherited user", async () => {
      loadSessionStoreMock.mockImplementation(() => ({
        [childKey]: { sessionId: "child-1" },
        "agent:main:main": { sessionId: "main-1", usageAttribution: requesterAttribution },
      }));

      const request = await runOwnerCompletion();

      expect(request.usageAttribution).toEqual(requesterAttribution);
    });

    it("invents no identity when neither session carries one", async () => {
      loadSessionStoreMock.mockImplementation(() => ({
        [childKey]: { sessionId: "child-1" },
        "agent:main:main": { sessionId: "main-1" },
      }));

      const request = await runOwnerCompletion();

      expect(request).not.toHaveProperty("usageAttribution");
    });

    it("passes the same user to built-in channel delivery", async () => {
      loadSessionStoreMock.mockImplementation(() => ({
        [childKey]: { sessionId: "child-1", usageAttribution: childAttribution },
      }));

      await runCompletionFixture({
        childSessionKey: childKey,
        requesterOrigin: { channel: "slack", to: "C123" },
      });

      expect(deliverSubagentAnnouncementArgsMock).toHaveBeenCalledWith(
        expect.objectContaining({ usageAttribution: childAttribution }),
      );
    });
  });
});
