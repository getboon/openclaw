// Tests ACP dispatch delivery: TTS bypass, direct block visibility/delivery
// tracking, outbound hook rewrites, cancellation, and reply lifecycle
// start/suppression. Routed ACP delivery (destination accounts, thread
// metadata, cancellation, partial-failure handling) lives in
// dispatch-acp-delivery.routing.test.ts.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createAcpDispatchDeliveryCoordinator } from "./dispatch-acp-delivery.js";
import { createReplyDispatcher } from "./reply-dispatcher.js";
import type { ReplyDispatcher } from "./reply-dispatcher.types.js";
import { buildTestCtx } from "./test-ctx.js";
import {
  createAcpTestConfig,
  createAcpTestReplyDispatcher as createDispatcher,
} from "./test-fixtures/acp-runtime.js";

const ttsMocks = vi.hoisted(() => ({
  maybeApplyTtsToPayload: vi.fn(async (paramsUnknown: unknown) => {
    const params = paramsUnknown as { payload: unknown };
    return params.payload;
  }),
}));

const deliveryMocks = vi.hoisted(() => ({
  routeReply: vi.fn(
    async (
      _params: unknown,
    ): Promise<{
      ok: boolean;
      delivered: boolean;
      messageId?: string;
      partialFailure?: boolean;
      suppressed?: boolean;
      reason?: string;
      error?: string;
    }> => ({ ok: true, delivered: true, messageId: "mock-message" }),
  ),
  runMessageAction: vi.fn(async (_params: unknown) => ({ ok: true as const })),
}));

const channelPluginMocks = vi.hoisted(() => ({
  accountIds: ["default"] as string[],
  defaultAccountId: undefined as string | undefined,
  replyToModeForAccount: undefined as
    | ((accountId: string | null | undefined) => "all" | "off")
    | undefined,
  shouldTreatDeliveredTextAsVisible: (({
    kind,
    text,
  }: {
    kind: "tool" | "block" | "final";
    text?: string;
  }) => kind === "block" && typeof text === "string" && text.trim().length > 0) as
    | ((params: { kind: "tool" | "block" | "final"; text?: string }) => boolean)
    | undefined,
  shouldTreatRoutedTextAsVisible: undefined as
    | ((params: { kind: "tool" | "block" | "final"; text?: string }) => boolean)
    | undefined,
  getChannelPlugin: vi.fn((channelId: string) => {
    if (channelId !== "visiblechat") {
      return undefined;
    }
    return {
      config: {
        listAccountIds: () => channelPluginMocks.accountIds,
        resolveAccount: () => ({}),
        ...(channelPluginMocks.defaultAccountId
          ? { defaultAccountId: () => channelPluginMocks.defaultAccountId ?? "default" }
          : {}),
      },
      ...(channelPluginMocks.replyToModeForAccount
        ? {
            threading: {
              resolveReplyToMode: ({ accountId }: { accountId?: string | null }) =>
                channelPluginMocks.replyToModeForAccount?.(accountId) ?? "all",
            },
          }
        : {}),
      outbound: {
        shouldTreatDeliveredTextAsVisible: channelPluginMocks.shouldTreatDeliveredTextAsVisible,
        shouldTreatRoutedTextAsVisible: channelPluginMocks.shouldTreatRoutedTextAsVisible,
      },
    };
  }),
}));

vi.mock("../../tts/tts.runtime.js", () => ({
  maybeApplyTtsToPayload: (params: unknown) => ttsMocks.maybeApplyTtsToPayload(params),
}));

vi.mock("./route-reply.runtime.js", () => ({
  routeReply: (params: unknown) => deliveryMocks.routeReply(params),
}));

vi.mock("../../channels/plugins/index.js", () => ({
  getChannelPlugin: (channelId: string) => channelPluginMocks.getChannelPlugin(channelId),
  normalizeChannelId: (channelId?: string | null) => channelId?.trim().toLowerCase() || null,
}));

vi.mock("../../infra/outbound/message-action-runner.js", () => ({
  runMessageAction: (params: unknown) => deliveryMocks.runMessageAction(params),
}));

function createCoordinator(onReplyStart?: (...args: unknown[]) => Promise<void>) {
  return createAcpDispatchDeliveryCoordinator({
    cfg: createAcpTestConfig(),
    ctx: buildTestCtx({
      Provider: "visiblechat",
      Surface: "visiblechat",
      SessionKey: "agent:codex-acp:session-1",
    }),
    dispatcher: createDispatcher(),
    inboundAudio: false,
    shouldRouteToOriginating: false,
    ...(onReplyStart ? { onReplyStart } : {}),
  });
}

describe("createAcpDispatchDeliveryCoordinator", () => {
  beforeEach(() => {
    deliveryMocks.routeReply.mockClear();
    deliveryMocks.routeReply.mockResolvedValue({
      ok: true,
      delivered: true,
      messageId: "mock-message",
    });
    deliveryMocks.runMessageAction.mockClear();
    deliveryMocks.runMessageAction.mockResolvedValue({ ok: true as const });
    channelPluginMocks.getChannelPlugin.mockClear();
    channelPluginMocks.accountIds = ["default"];
    channelPluginMocks.defaultAccountId = undefined;
    channelPluginMocks.replyToModeForAccount = undefined;
    channelPluginMocks.shouldTreatDeliveredTextAsVisible = ({
      kind,
      text,
    }: {
      kind: "tool" | "block" | "final";
      text?: string;
    }) => kind === "block" && typeof text === "string" && text.trim().length > 0;
    channelPluginMocks.shouldTreatRoutedTextAsVisible = undefined;
  });

  it("bypasses TTS when skipTts is requested", async () => {
    const dispatcher = createDispatcher();
    const coordinator = createAcpDispatchDeliveryCoordinator({
      cfg: createAcpTestConfig(),
      ctx: buildTestCtx({
        Provider: "visiblechat",
        Surface: "visiblechat",
        SessionKey: "agent:codex-acp:session-1",
      }),
      dispatcher,
      inboundAudio: false,
      shouldRouteToOriginating: false,
    });

    await coordinator.deliver("final", { text: "hello" }, { skipTts: true });
    await coordinator.settleVisibleText();

    expect(ttsMocks.maybeApplyTtsToPayload).not.toHaveBeenCalled();
    expect(dispatcher.sendFinalReply).toHaveBeenCalledWith({ text: "hello" });
  });

  it("bypasses TTS for final status notices", async () => {
    const dispatcher = createDispatcher();
    const coordinator = createAcpDispatchDeliveryCoordinator({
      cfg: createAcpTestConfig({
        tts: { enabled: true },
      }),
      ctx: buildTestCtx({
        Provider: "visiblechat",
        Surface: "visiblechat",
        SessionKey: "agent:codex-acp:session-1",
      }),
      dispatcher,
      inboundAudio: false,
      shouldRouteToOriginating: false,
    });

    const notice = { text: "Compacting conversation…", isStatusNotice: true };
    await coordinator.deliver("final", notice);

    expect(ttsMocks.maybeApplyTtsToPayload).not.toHaveBeenCalled();
    expect(dispatcher.sendFinalReply).toHaveBeenCalledWith(notice);
    expect(coordinator.hasDeliveredAnswerFinalToUser()).toBe(false);
  });

  it("tracks successful final delivery separately from routed counters", async () => {
    const coordinator = createCoordinator();

    expect(coordinator.hasDeliveredFinalReply()).toBe(false);
    expect(coordinator.hasDeliveredVisibleText()).toBe(false);
    expect(coordinator.hasFailedVisibleTextDelivery()).toBe(false);

    await coordinator.deliver("final", { text: "hello" }, { skipTts: true });
    await coordinator.settleVisibleText();

    expect(coordinator.hasDeliveredFinalReply()).toBe(true);
    expect(coordinator.hasDeliveredVisibleText()).toBe(true);
    expect(coordinator.hasFailedVisibleTextDelivery()).toBe(false);
    expect(coordinator.getRoutedCounts().final).toBe(0);
  });

  it("tracks visible direct block text for dispatcher-backed delivery", async () => {
    const coordinator = createAcpDispatchDeliveryCoordinator({
      cfg: createAcpTestConfig(),
      ctx: buildTestCtx({
        Provider: "visiblechat",
        Surface: "visiblechat",
        SessionKey: "agent:codex-acp:session-1",
      }),
      dispatcher: createDispatcher(),
      inboundAudio: false,
      shouldRouteToOriginating: false,
    });

    await coordinator.deliver("block", { text: "hello" }, { skipTts: true });
    await coordinator.settleVisibleText();

    expect(coordinator.hasDeliveredFinalReply()).toBe(false);
    expect(coordinator.hasDeliveredVisibleText()).toBe(true);
    expect(coordinator.hasFailedVisibleTextDelivery()).toBe(false);
    expect(coordinator.getRoutedCounts().block).toBe(0);
  });

  it("does not wait for direct block dispatcher delivery before resolving block delivery", async () => {
    const delivered: unknown[] = [];
    let releaseDelivery: (() => void) | undefined;
    let markDeliveryStarted: (() => void) | undefined;
    const deliveryStarted = new Promise<void>((resolve) => {
      markDeliveryStarted = resolve;
    });
    const deliveryGate = new Promise<void>((resolve) => {
      releaseDelivery = resolve;
    });
    const dispatcher = createReplyDispatcher({
      deliver: async (payload) => {
        delivered.push(payload);
        markDeliveryStarted?.();
        await deliveryGate;
      },
    });
    const coordinator = createAcpDispatchDeliveryCoordinator({
      cfg: createAcpTestConfig(),
      ctx: buildTestCtx({
        Provider: "visiblechat",
        Surface: "visiblechat",
        SessionKey: "agent:codex-acp:session-1",
      }),
      dispatcher,
      inboundAudio: false,
      shouldRouteToOriginating: false,
    });

    let deliverySettled = false;
    const deliveryPromise = coordinator.deliver("block", { text: "hello" }, { skipTts: true });
    void deliveryPromise.then(() => {
      deliverySettled = true;
    });

    await deliveryStarted;
    await Promise.resolve();

    expect(delivered).toEqual([{ text: "hello" }]);
    expect(deliverySettled).toBe(true);

    let transcriptSettled = false;
    const transcriptPromise = coordinator
      .resolveAccumulatedDeliveredTranscriptText()
      .then((text) => {
        transcriptSettled = true;
        return text;
      });
    await Promise.resolve();
    expect(transcriptSettled).toBe(false);

    releaseDelivery?.();
    await expect(deliveryPromise).resolves.toBe(true);
    await expect(transcriptPromise).resolves.toBe("hello");
    expect(deliverySettled).toBe(true);
    await dispatcher.waitForIdle();
  });

  it("excludes direct output cancelled by a core before-delivery hook", async () => {
    const dispatcher = createReplyDispatcher({ deliver: vi.fn(async () => {}) });
    dispatcher.appendBeforeDeliver?.(() => null);
    const coordinator = createAcpDispatchDeliveryCoordinator({
      cfg: createAcpTestConfig(),
      ctx: buildTestCtx({
        Provider: "visiblechat",
        Surface: "visiblechat",
        SessionKey: "agent:codex-acp:session-1",
      }),
      dispatcher,
      inboundAudio: false,
      shouldRouteToOriginating: false,
    });

    await expect(
      coordinator.deliver("block", { text: "cancelled output" }, { skipTts: true }),
    ).resolves.toBe(true);
    await dispatcher.waitForIdle();

    await expect(coordinator.resolveAccumulatedDeliveredTranscriptText()).resolves.toBe("");
  });

  it("keeps canonical ACP text after an outbound hook rewrites the payload", async () => {
    const delivered: unknown[] = [];
    const dispatcher = createReplyDispatcher({
      deliver: async (payload) => {
        delivered.push(payload);
      },
    });
    dispatcher.appendBeforeDeliver?.((payload) => ({ ...payload, text: "transport rewrite" }));
    const coordinator = createAcpDispatchDeliveryCoordinator({
      cfg: createAcpTestConfig(),
      ctx: buildTestCtx({
        Provider: "visiblechat",
        Surface: "visiblechat",
        SessionKey: "agent:codex-acp:session-1",
      }),
      dispatcher,
      inboundAudio: false,
      shouldRouteToOriginating: false,
    });

    await expect(
      coordinator.deliver("block", { text: "canonical runtime text" }, { skipTts: true }),
    ).resolves.toBe(true);
    await dispatcher.waitForIdle();

    expect(delivered).toEqual([{ text: "transport rewrite" }]);
    await expect(coordinator.resolveAccumulatedDeliveredTranscriptText()).resolves.toBe(
      "canonical runtime text",
    );
  });

  it("does not treat custom dispatcher enqueue acceptance as confirmed delivery", async () => {
    const coordinator = createCoordinator();

    await expect(
      coordinator.deliver("block", { text: "unconfirmed" }, { skipTts: true }),
    ).resolves.toBe(true);

    await expect(coordinator.resolveAccumulatedDeliveredTranscriptText()).resolves.toBe("");
  });

  it("excludes status notices from delivered transcript text", async () => {
    const coordinator = createCoordinator();

    await coordinator.deliver(
      "block",
      { text: "runtime status", isStatusNotice: true },
      { skipTts: true },
    );

    await expect(coordinator.resolveAccumulatedDeliveredTranscriptText()).resolves.toBe("");
  });

  it("waits for pending direct block delivery before resolving tool delivery", async () => {
    const delivered: unknown[] = [];
    let releaseDelivery: (() => void) | undefined;
    let markDeliveryStarted: (() => void) | undefined;
    const deliveryStarted = new Promise<void>((resolve) => {
      markDeliveryStarted = resolve;
    });
    const deliveryGate = new Promise<void>((resolve) => {
      releaseDelivery = resolve;
    });
    const dispatcher = createReplyDispatcher({
      deliver: async (payload) => {
        delivered.push(payload);
        markDeliveryStarted?.();
        await deliveryGate;
      },
    });
    const coordinator = createAcpDispatchDeliveryCoordinator({
      cfg: createAcpTestConfig(),
      ctx: buildTestCtx({
        Provider: "visiblechat",
        Surface: "visiblechat",
        SessionKey: "agent:codex-acp:session-1",
      }),
      dispatcher,
      inboundAudio: false,
      shouldRouteToOriginating: false,
    });

    await expect(coordinator.deliver("block", { text: "hello" }, { skipTts: true })).resolves.toBe(
      true,
    );
    await deliveryStarted;

    let toolDeliverySettled = false;
    const toolDeliveryPromise = coordinator
      .deliver("tool", { text: "tool result" }, { skipTts: true })
      .then((result) => {
        toolDeliverySettled = true;
        return result;
      });

    await Promise.resolve();

    expect(delivered).toEqual([{ text: "hello" }]);
    expect(toolDeliverySettled).toBe(false);

    releaseDelivery?.();
    await expect(toolDeliveryPromise).resolves.toBe(true);
    expect(toolDeliverySettled).toBe(true);
    expect(delivered).toEqual([{ text: "hello" }, { text: "tool result" }]);
  });

  it("stops waiting for direct block delivery when the ACP dispatch aborts", async () => {
    const delivered: unknown[] = [];
    const controller = new AbortController();
    let releaseDelivery: (() => void) | undefined;
    let markDeliveryStarted: (() => void) | undefined;
    const deliveryStarted = new Promise<void>((resolve) => {
      markDeliveryStarted = resolve;
    });
    const deliveryGate = new Promise<void>((resolve) => {
      releaseDelivery = resolve;
    });
    const dispatcher = createReplyDispatcher({
      deliver: async (payload) => {
        delivered.push(payload);
        markDeliveryStarted?.();
        await deliveryGate;
      },
    });
    const coordinator = createAcpDispatchDeliveryCoordinator({
      cfg: createAcpTestConfig(),
      ctx: buildTestCtx({
        Provider: "visiblechat",
        Surface: "visiblechat",
        SessionKey: "agent:codex-acp:session-1",
      }),
      dispatcher,
      inboundAudio: false,
      shouldRouteToOriginating: false,
      abortSignal: controller.signal,
    });

    const deliveryPromise = coordinator.deliver("block", { text: "hello" }, { skipTts: true });
    await deliveryStarted;
    controller.abort();

    await expect(deliveryPromise).resolves.toBe(true);
    expect(delivered).toEqual([{ text: "hello" }]);

    releaseDelivery?.();
    await dispatcher.waitForIdle();
  });

  it("strips split TTS directives from visible ACP block delivery", async () => {
    const dispatcher = createDispatcher();
    const coordinator = createAcpDispatchDeliveryCoordinator({
      cfg: createAcpTestConfig({
        tts: { enabled: true },
      }),
      ctx: buildTestCtx({
        Provider: "visiblechat",
        Surface: "visiblechat",
        SessionKey: "agent:codex-acp:session-1",
      }),
      dispatcher,
      inboundAudio: false,
      shouldRouteToOriginating: false,
    });

    await coordinator.deliver("block", { text: "Intro [[tts:te" }, { skipTts: true });
    await coordinator.deliver(
      "block",
      { text: "xt]]hidden[[/tts:text]] visible" },
      { skipTts: true },
    );

    expect(dispatcher.sendBlockReply).toHaveBeenNthCalledWith(1, { text: "Intro " });
    expect(dispatcher.sendBlockReply).toHaveBeenNthCalledWith(2, { text: " visible" });
    expect(coordinator.getAccumulatedVisibleBlockText()).toBe("Intro \n visible");
    expect(coordinator.getAccumulatedBlockTtsText()).toBe(
      "Intro [[tts:text]]hidden[[/tts:text]] visible",
    );
  });

  it("keeps status notices out of ACP block TTS accumulation", async () => {
    const dispatcher = createDispatcher();
    const coordinator = createAcpDispatchDeliveryCoordinator({
      cfg: createAcpTestConfig({
        tts: { enabled: true },
      }),
      ctx: buildTestCtx({
        Provider: "visiblechat",
        Surface: "visiblechat",
        SessionKey: "agent:codex-acp:session-1",
      }),
      dispatcher,
      inboundAudio: false,
      shouldRouteToOriginating: false,
    });

    await coordinator.deliver("block", {
      text: "Compacting conversation…",
      isStatusNotice: true,
    });
    await coordinator.deliver("block", { text: "Visible answer" });

    expect(dispatcher.sendBlockReply).toHaveBeenNthCalledWith(1, {
      text: "Compacting conversation…",
      isStatusNotice: true,
    });
    expect(dispatcher.sendBlockReply).toHaveBeenNthCalledWith(2, { text: "Visible answer" });
    expect(coordinator.getAccumulatedBlockText()).toBe("Visible answer");
    expect(coordinator.getAccumulatedBlockTtsText()).toBe("Visible answer");
    expect(coordinator.getBlockCount()).toBe(1);
  });

  it("keeps final status notices out of ACP transcript accumulation", async () => {
    const dispatcher = createDispatcher();
    const coordinator = createAcpDispatchDeliveryCoordinator({
      cfg: createAcpTestConfig(),
      ctx: buildTestCtx({
        Provider: "visiblechat",
        Surface: "visiblechat",
        SessionKey: "agent:codex-acp:session-1",
      }),
      dispatcher,
      inboundAudio: false,
      shouldRouteToOriginating: false,
    });

    const delivered = await coordinator.deliver("final", {
      text: "Compacting conversation…",
      isStatusNotice: true,
    });

    expect(delivered).toBe(true);
    expect(dispatcher.sendFinalReply).toHaveBeenCalledWith({
      text: "Compacting conversation…",
      isStatusNotice: true,
    });
    expect(coordinator.getAccumulatedFinalText()).toBe("");
  });

  it("prefers provider over surface when detecting direct channel visibility", async () => {
    const coordinator = createAcpDispatchDeliveryCoordinator({
      cfg: createAcpTestConfig(),
      ctx: buildTestCtx({
        Provider: "visiblechat",
        Surface: "webchat",
        SessionKey: "agent:codex-acp:session-1",
      }),
      dispatcher: createDispatcher(),
      inboundAudio: false,
      shouldRouteToOriginating: false,
    });

    await coordinator.deliver("block", { text: "hello" }, { skipTts: true });
    await coordinator.settleVisibleText();

    expect(coordinator.hasDeliveredVisibleText()).toBe(true);
    expect(coordinator.hasFailedVisibleTextDelivery()).toBe(false);
  });

  it("does not treat channels without a visibility override as visible for direct block delivery", async () => {
    const coordinator = createAcpDispatchDeliveryCoordinator({
      cfg: createAcpTestConfig(),
      ctx: buildTestCtx({
        Provider: "plainchat",
        Surface: "plainchat",
        SessionKey: "agent:codex-acp:session-1",
      }),
      dispatcher: createDispatcher(),
      inboundAudio: false,
      shouldRouteToOriginating: false,
    });

    await coordinator.deliver("block", { text: "hello" }, { skipTts: true });
    await coordinator.settleVisibleText();

    expect(coordinator.hasDeliveredFinalReply()).toBe(false);
    expect(coordinator.hasDeliveredVisibleText()).toBe(false);
    expect(coordinator.hasFailedVisibleTextDelivery()).toBe(false);
    expect(coordinator.getRoutedCounts().block).toBe(0);
  });

  it("treats direct plugin-owned block text as visible", async () => {
    const coordinator = createCoordinator();

    await coordinator.deliver("block", { text: "hello" }, { skipTts: true });
    await coordinator.settleVisibleText();

    expect(coordinator.hasDeliveredVisibleText()).toBe(true);
    expect(coordinator.hasFailedVisibleTextDelivery()).toBe(false);
  });

  it("honors the legacy routed visibility hook name for plugin compatibility", async () => {
    channelPluginMocks.shouldTreatDeliveredTextAsVisible = undefined;
    channelPluginMocks.shouldTreatRoutedTextAsVisible = ({
      kind,
      text,
    }: {
      kind: "tool" | "block" | "final";
      text?: string;
    }) => kind === "block" && typeof text === "string" && text.trim().length > 0;
    const coordinator = createCoordinator();

    await coordinator.deliver("block", { text: "hello" }, { skipTts: true });
    await coordinator.settleVisibleText();

    expect(coordinator.hasDeliveredVisibleText()).toBe(true);
    expect(coordinator.hasFailedVisibleTextDelivery()).toBe(false);
  });

  it("tracks failed visible block delivery separately", async () => {
    const dispatcher: ReplyDispatcher = {
      sendToolResult: vi.fn(() => true),
      sendBlockReply: vi.fn(() => false),
      sendFinalReply: vi.fn(() => true),
      waitForIdle: vi.fn(async () => {}),
      getQueuedCounts: vi.fn(() => ({ tool: 0, block: 0, final: 0 })),
      getFailedCounts: vi.fn(() => ({ tool: 0, block: 0, final: 0 })),
      markComplete: vi.fn(),
    };
    const coordinator = createAcpDispatchDeliveryCoordinator({
      cfg: createAcpTestConfig(),
      ctx: buildTestCtx({
        Provider: "visiblechat",
        Surface: "visiblechat",
        SessionKey: "agent:codex-acp:session-1",
      }),
      dispatcher,
      inboundAudio: false,
      shouldRouteToOriginating: false,
    });

    await coordinator.deliver("block", { text: "hello" }, { skipTts: true });

    expect(coordinator.hasDeliveredVisibleText()).toBe(false);
    expect(coordinator.hasFailedVisibleTextDelivery()).toBe(true);
  });
});
