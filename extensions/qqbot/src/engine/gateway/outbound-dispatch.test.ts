// Qqbot tests cover outbound dispatch plugin behavior: scoped outbound media
// root resolution/uploads, agent-workspace media path threading for block,
// route-default, sandbox-escape, QQBOT_PAYLOAD, and streaming media
// replies, and slow-provider timeout waiting. Voice-only/audioAsVoice
// synthesis, partial-streaming tool-progress delivery, tool-media
// fallback/flush timing, and silent-final handling live in
// outbound-dispatch.tool-fallback.test.ts.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import {
  DEFAULT_MEDIA_SEND_ERROR,
  sendMedia,
  sendText,
  setOutboundAudioPort,
} from "../messaging/outbound.js";
import type { InboundContext } from "./inbound-context.js";
import { dispatchOutbound } from "./outbound-dispatch.js";
import type { GatewayAccount, GatewayPluginRuntime } from "./types.js";

const sendVoiceMessageMock = vi.hoisted(() =>
  vi.fn(async (_params: unknown) => ({ id: "voice-1", timestamp: "2026-04-25T00:00:00.000Z" })),
);
const sendMediaMock = vi.hoisted(() =>
  vi.fn(
    async (
      _params: unknown,
    ): Promise<{ id: string; timestamp: string } | { channel: "qqbot"; error: string }> => ({
      id: "media-1",
      timestamp: "2026-04-25T00:00:00.000Z",
    }),
  ),
);
const sendTextMock = vi.hoisted(() =>
  vi.fn(async (..._params: unknown[]) => ({
    id: "text-1",
    timestamp: "2026-04-25T00:00:00.000Z",
  })),
);
const audioFileToSilkBase64Mock = vi.hoisted(() => vi.fn(async () => "silk-base64"));

vi.mock("../messaging/sender.js", async () => {
  // Real error class so prod `instanceof UploadDailyLimitExceededError` checks
  // in error paths don't trip vitest's missing-export guard on this mock.
  const { UploadDailyLimitExceededError } =
    await vi.importActual<typeof import("../api/media-chunked.js")>("../api/media-chunked.js");
  return {
    accountToCreds: (account: GatewayAccount) => ({
      appId: account.appId,
      clientSecret: account.clientSecret,
    }),
    buildDeliveryTarget: (target: { type: string; senderId: string; groupOpenid?: string }) => ({
      type: target.type === "group" ? "group" : target.type === "c2c" ? "c2c" : target.type,
      id: target.type === "group" ? target.groupOpenid : target.senderId,
    }),
    initApiConfig: vi.fn(),
    sendFileMessage: vi.fn(),
    sendImage: vi.fn(),
    sendText: sendTextMock,
    sendVideoMessage: vi.fn(),
    sendVoiceMessage: sendVoiceMessageMock,
    sendMedia: sendMediaMock,
    UploadDailyLimitExceededError,
    withTokenRetry: async (_creds: unknown, fn: () => Promise<unknown>) => await fn(),
  };
});

vi.mock("../utils/image-size.js", async () => {
  const actual =
    await vi.importActual<typeof import("../utils/image-size.js")>("../utils/image-size.js");
  return {
    ...actual,
    getImageSize: vi.fn(async () => ({ width: 640, height: 480 })),
  };
});

vi.mock("../utils/audio.js", () => ({
  audioFileToSilkBase64: audioFileToSilkBase64Mock,
}));

const account: GatewayAccount = {
  accountId: "qq-main",
  appId: "app",
  clientSecret: "secret",
  markdownSupport: false,
  config: {},
};

function makeInbound(overrides: Partial<InboundContext> = {}): InboundContext {
  return {
    event: {
      type: "c2c",
      senderId: "user-openid",
      messageId: "msg-1",
      content: "voice",
      timestamp: "2026-04-25T00:00:00.000Z",
    },
    route: { sessionKey: "qqbot:c2c:user-openid", accountId: "qq-main" },
    isGroupChat: false,
    peerId: "user-openid",
    qualifiedTarget: "qqbot:c2c:user-openid",
    fromAddress: "qqbot:c2c:user-openid",
    agentBody: "voice",
    body: "voice",
    localMediaPaths: [],
    localMediaTypes: [],
    remoteMediaUrls: [],
    uniqueVoicePaths: [],
    uniqueVoiceUrls: [],
    uniqueVoiceAsrReferTexts: [],
    voiceMediaTypes: [],
    hasAsrReferFallback: false,
    voiceTranscriptSources: [],
    commandAuthorized: false,
    blocked: false,
    skipped: false,
    typing: { keepAlive: null },
    ...overrides,
  };
}

function makeInboundRuntime(): GatewayPluginRuntime["channel"]["inbound"] {
  return {
    run: vi.fn(async (rawParams: unknown) => {
      const params = rawParams as {
        raw: unknown;
        adapter: {
          ingest: (raw: unknown) => unknown;
          resolveTurn: (...args: unknown[]) => unknown;
        };
      };
      const input = await params.adapter.ingest(params.raw);
      const turn = (await params.adapter.resolveTurn(
        input,
        {
          canStartAgentTurn: true,
          kind: "message",
        },
        {},
      )) as { runDispatch: () => Promise<unknown> };
      return { dispatchResult: await turn.runDispatch() };
    }),
  };
}

function makeRuntime(params: {
  onFinalize?: (ctx: Record<string, unknown>) => void;
  isControlCommandMessage?: (text?: string, cfg?: unknown) => boolean;
  skipFreshSettledDelivery?: boolean;
  onDispatch?: (dispatcherOptions: {
    deliver: (
      payload: { text?: string; mediaUrl?: string; mediaUrls?: string[]; audioAsVoice?: boolean },
      info: { kind: string },
    ) => Promise<void>;
    onSkip?: (
      payload: { text?: string; mediaUrl?: string; mediaUrls?: string[]; audioAsVoice?: boolean },
      info: { kind: string; reason: "empty" | "silent" | "heartbeat" },
    ) => void;
    onSettled?: () => unknown;
    onFreshSettledDelivery?: () => unknown;
  }) => Promise<void>;
  onDeliver?: (
    deliver: (
      payload: { text?: string; mediaUrl?: string; mediaUrls?: string[]; audioAsVoice?: boolean },
      info: { kind: string },
    ) => Promise<void>,
  ) => Promise<void>;
}): GatewayPluginRuntime {
  return {
    channel: {
      activity: { record: vi.fn() },
      routing: {
        resolveAgentRoute: vi.fn(() => ({
          sessionKey: "qqbot:c2c:user-openid",
          accountId: "qq-main",
        })),
      },
      reply: {
        dispatchReplyWithBufferedBlockDispatcher: vi.fn(async (rawParams: unknown) => {
          const dispatcherOptions = (
            rawParams as {
              dispatcherOptions: {
                deliver: (
                  payload: {
                    text?: string;
                    mediaUrl?: string;
                    mediaUrls?: string[];
                    audioAsVoice?: boolean;
                  },
                  info: { kind: string },
                ) => Promise<void>;
                onSkip?: (
                  payload: {
                    text?: string;
                    mediaUrl?: string;
                    mediaUrls?: string[];
                    audioAsVoice?: boolean;
                  },
                  info: { kind: string; reason: "empty" | "silent" | "heartbeat" },
                ) => void;
                onSettled?: () => unknown;
                onFreshSettledDelivery?: () => unknown;
              };
            }
          ).dispatcherOptions;
          if (params.onDispatch) {
            await params.onDispatch(dispatcherOptions);
          } else {
            await params.onDeliver?.(dispatcherOptions.deliver);
          }
          await dispatcherOptions.onSettled?.();
          if (!params.skipFreshSettledDelivery) {
            await dispatcherOptions.onFreshSettledDelivery?.();
          }
        }),
        finalizeInboundContext: vi.fn((rawCtx: Record<string, unknown>) => {
          params.onFinalize?.(rawCtx);
          return rawCtx;
        }),
        resolveEffectiveMessagesConfig: vi.fn(() => ({})),
      },
      session: {
        resolveStorePath: vi.fn(() => "/tmp/openclaw/qqbot-sessions.json"),
        recordInboundSession: vi.fn(async () => undefined),
      },
      inbound: makeInboundRuntime(),
      text: {
        chunkMarkdownText: (text: string) => [text],
      },
      commands: {
        isControlCommandMessage: params.isControlCommandMessage ?? (() => false),
      },
    },
    tts: {
      textToSpeech: vi.fn(async () => ({
        success: true,
        audioPath: "/tmp/openclaw-qqbot/tts.wav",
        provider: "test-tts",
        outputFormat: "wav",
      })),
    },
  };
}

describe("dispatchOutbound", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setOutboundAudioPort({
      audioFileToSilkBase64: audioFileToSilkBase64Mock,
      isAudioFile: (pathOrUrl) => /\.(wav|mp3|ogg|silk)$/i.test(pathOrUrl),
      shouldTranscodeVoice: () => true,
      waitForFile: vi.fn(async (filePath: string) => {
        await fs.mkdir(path.dirname(filePath), { recursive: true });
        await fs.writeFile(filePath, Buffer.from("voice"));
        return 128;
      }),
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("uploads local media from scoped outbound media roots", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "qqbot-scoped-media-"));
    try {
      const filePath = path.join(tmpRoot, "report.docx");
      await fs.writeFile(filePath, Buffer.from("report"));
      const realFilePath = await fs.realpath(filePath);

      const result = await sendMedia({
        to: "qqbot:c2c:user-openid",
        text: "",
        mediaUrl: filePath,
        accountId: "qq-main",
        account,
        mediaAccess: { localRoots: [tmpRoot] },
      });

      expect(result.error).toBeUndefined();
      expect(sendMediaMock).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "file",
          source: { localPath: realFilePath },
          target: { id: "user-openid", type: "c2c" },
        }),
      );
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("uploads qqmedia text tags from scoped outbound media roots", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "qqbot-scoped-media-"));
    try {
      const filePath = path.join(tmpRoot, "tagged-report.docx");
      await fs.writeFile(filePath, Buffer.from("report"));
      const realFilePath = await fs.realpath(filePath);

      const result = await sendText({
        to: "qqbot:c2c:user-openid",
        text: `<qqmedia>${filePath}</qqmedia>`,
        accountId: "qq-main",
        account,
        mediaAccess: { localRoots: [tmpRoot] },
      });

      expect(result.error).toBeUndefined();
      expect(sendMediaMock).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "file",
          source: { localPath: realFilePath },
          target: { id: "user-openid", type: "c2c" },
        }),
      );
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("loads scoped media through host read callbacks", async () => {
    // realpath: macOS tmpdir is a /var -> /private/var symlink and root
    // containment checks compare against canonicalized roots.
    const tmpRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "qqbot-host-read-")));
    try {
      const mediaPath = path.join(tmpRoot, "host-report.txt");
      const mediaReadFile = vi.fn(async () => Buffer.from("host report"));

      const result = await sendMedia({
        to: "qqbot:c2c:user-openid",
        text: "",
        mediaUrl: "host-report.txt",
        accountId: "qq-main",
        account,
        mediaAccess: { localRoots: [tmpRoot], workspaceDir: tmpRoot, readFile: mediaReadFile },
      });

      expect(result.error).toBeUndefined();
      expect(mediaReadFile).toHaveBeenCalledWith(mediaPath);
      expect(sendMediaMock).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "file",
          source: expect.objectContaining({
            buffer: Buffer.from("host report"),
            fileName: "host-report.txt",
          }),
          target: { id: "user-openid", type: "c2c" },
        }),
      );
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("resolves relative media paths from the scoped outbound media workspace", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "qqbot-scoped-workspace-"));
    try {
      const filePath = path.join(tmpRoot, "relative-report.docx");
      await fs.writeFile(filePath, Buffer.from("report"));
      const realFilePath = await fs.realpath(filePath);

      const result = await sendMedia({
        to: "qqbot:c2c:user-openid",
        text: "",
        mediaUrl: "relative-report.docx",
        accountId: "qq-main",
        account,
        mediaAccess: { localRoots: [tmpRoot], workspaceDir: tmpRoot },
      });

      expect(result.error).toBeUndefined();
      expect(sendMediaMock).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "file",
          source: { localPath: realFilePath },
          target: { id: "user-openid", type: "c2c" },
        }),
      );
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("lets missing voice files inside scoped outbound roots reach the voice wait path", async () => {
    // realpath: missing-path resolution returns canonicalized-root joins, so a
    // symlinked macOS tmpdir root would change the asserted voice path.
    const tmpRoot = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "qqbot-scoped-voice-")),
    );
    try {
      const missingVoicePath = path.join(tmpRoot, "pending.wav");
      const runtime = makeRuntime({
        onDeliver: async (deliver) => {
          await deliver({ text: `<qqvoice>${missingVoicePath}</qqvoice>` }, { kind: "block" });
        },
      });

      await dispatchOutbound(
        makeInbound({
          route: { sessionKey: "qqbot:c2c:user-openid", accountId: "qq-main", agentId: "agent-1" },
        }),
        {
          runtime,
          cfg: { agents: { list: [{ id: "agent-1", workspace: tmpRoot }] } },
          account,
        },
      );

      expect(audioFileToSilkBase64Mock).toHaveBeenCalledWith(missingVoicePath, undefined);
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("threads agent scoped media roots through gateway qqmedia block replies", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "qqbot-agent-root-"));
    try {
      const filePath = path.join(tmpRoot, "gateway-report.docx");
      await fs.writeFile(filePath, Buffer.from("report"));
      const realFilePath = await fs.realpath(filePath);
      const runtime = makeRuntime({
        onDeliver: async (deliver) => {
          await deliver({ text: `<qqmedia>${filePath}</qqmedia>` }, { kind: "block" });
        },
      });

      await dispatchOutbound(
        makeInbound({
          route: { sessionKey: "qqbot:c2c:user-openid", accountId: "qq-main", agentId: "agent-1" },
        }),
        {
          runtime,
          cfg: { agents: { list: [{ id: "agent-1", workspace: tmpRoot }] } },
          account,
        },
      );

      expect(sendMediaMock).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "file",
          source: { localPath: realFilePath },
          target: { id: "user-openid", type: "c2c" },
        }),
      );
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("resolves relative gateway qqmedia block replies against the agent workspace", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "qqbot-agent-workspace-"));
    try {
      const filePath = path.join(tmpRoot, "relative-report.docx");
      await fs.writeFile(filePath, Buffer.from("report"));
      const realFilePath = await fs.realpath(filePath);
      const runtime = makeRuntime({
        onDeliver: async (deliver) => {
          await deliver({ text: `<qqmedia>relative-report.docx</qqmedia>` }, { kind: "block" });
        },
      });

      await dispatchOutbound(
        makeInbound({
          route: { sessionKey: "qqbot:c2c:user-openid", accountId: "qq-main", agentId: "agent-1" },
        }),
        {
          runtime,
          cfg: { agents: { list: [{ id: "agent-1", workspace: tmpRoot }] } },
          account,
        },
      );

      expect(sendMediaMock).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "file",
          source: { localPath: realFilePath },
          target: { id: "user-openid", type: "c2c" },
        }),
      );
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("resolves relative block mediaUrl payloads against the agent workspace", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "qqbot-block-mediaurl-workspace-"));
    try {
      const filePath = path.join(tmpRoot, "relative-report.docx");
      await fs.writeFile(filePath, Buffer.from("report"));
      const realFilePath = await fs.realpath(filePath);
      const runtime = makeRuntime({
        onDeliver: async (deliver) => {
          await deliver({ mediaUrl: "relative-report.docx" }, { kind: "block" });
        },
      });

      await dispatchOutbound(
        makeInbound({
          route: { sessionKey: "qqbot:c2c:user-openid", accountId: "qq-main", agentId: "agent-1" },
        }),
        {
          runtime,
          cfg: { agents: { list: [{ id: "agent-1", workspace: tmpRoot }] } },
          account,
        },
      );

      expect(sendMediaMock).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "file",
          source: { localPath: realFilePath },
          target: { id: "user-openid", type: "c2c" },
        }),
      );
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("resolves default main route mediaUrl payloads against the main agent workspace", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "qqbot-main-workspace-"));
    try {
      const filePath = path.join(tmpRoot, "main-report.docx");
      await fs.writeFile(filePath, Buffer.from("report"));
      const realFilePath = await fs.realpath(filePath);
      const runtime = makeRuntime({
        onDeliver: async (deliver) => {
          await deliver({ mediaUrl: "main-report.docx" }, { kind: "block" });
        },
      });

      await dispatchOutbound(makeInbound(), {
        runtime,
        cfg: { agents: { list: [{ id: "main", workspace: tmpRoot }] } },
        account,
      });

      expect(sendMediaMock).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "file",
          source: { localPath: realFilePath },
          target: { id: "user-openid", type: "c2c" },
        }),
      );
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("resolves missing route agent mediaUrl payloads against the configured default agent workspace", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "qqbot-default-agent-workspace-"));
    try {
      const filePath = path.join(tmpRoot, "default-report.docx");
      await fs.writeFile(filePath, Buffer.from("report"));
      const realFilePath = await fs.realpath(filePath);
      let finalized: Record<string, unknown> | undefined;
      const runtime = makeRuntime({
        onFinalize: (ctx) => (finalized = ctx),
        onDeliver: async (deliver) => {
          await deliver({ mediaUrl: "default-report.docx" }, { kind: "block" });
        },
      });

      await dispatchOutbound(makeInbound(), {
        runtime,
        cfg: { agents: { list: [{ id: "assistant", default: true, workspace: tmpRoot }] } },
        account,
      });

      expect(sendMediaMock).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "file",
          source: { localPath: realFilePath },
          target: { id: "user-openid", type: "c2c" },
        }),
      );
      expect(runtime.channel.reply.resolveEffectiveMessagesConfig).toHaveBeenCalledWith(
        expect.anything(),
        "assistant",
      );
      expect(runtime.channel.session.resolveStorePath).toHaveBeenCalledWith(undefined, {
        agentId: "assistant",
      });
      expect(finalized?.AgentId).toBe("assistant");
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("maps sandbox /workspace qqmedia block replies to the agent workspace", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "qqbot-agent-virtual-workspace-"));
    try {
      const filePath = path.join(tmpRoot, "sandbox-report.docx");
      await fs.writeFile(filePath, Buffer.from("report"));
      const realFilePath = await fs.realpath(filePath);
      const runtime = makeRuntime({
        onDeliver: async (deliver) => {
          await deliver(
            { text: `<qqmedia>/workspace/sandbox-report.docx</qqmedia>` },
            { kind: "block" },
          );
        },
      });

      await dispatchOutbound(
        makeInbound({
          route: { sessionKey: "qqbot:c2c:user-openid", accountId: "qq-main", agentId: "agent-1" },
        }),
        {
          runtime,
          cfg: { agents: { list: [{ id: "agent-1", workspace: tmpRoot }] } },
          account,
        },
      );

      expect(sendMediaMock).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "file",
          source: { localPath: realFilePath },
          target: { id: "user-openid", type: "c2c" },
        }),
      );
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("blocks sandbox /workspace qqmedia paths that escape the agent workspace", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "qqbot-agent-virtual-root-"));
    try {
      const workspaceDir = path.join(tmpRoot, "workspace");
      await fs.mkdir(workspaceDir);
      await fs.writeFile(path.join(tmpRoot, "outside-report.docx"), Buffer.from("outside"));
      const runtime = makeRuntime({
        onDeliver: async (deliver) => {
          await deliver(
            { text: `<qqmedia>/workspace/../outside-report.docx</qqmedia>` },
            { kind: "block" },
          );
        },
      });

      await dispatchOutbound(
        makeInbound({
          route: { sessionKey: "qqbot:c2c:user-openid", accountId: "qq-main", agentId: "agent-1" },
        }),
        {
          runtime,
          cfg: { agents: { list: [{ id: "agent-1", workspace: workspaceDir }] } },
          account,
        },
      );

      expect(sendMediaMock).not.toHaveBeenCalled();
      expect(sendTextMock.mock.calls.map((call) => call[1])).toEqual([DEFAULT_MEDIA_SEND_ERROR]);
      const sentText = String(sendTextMock.mock.calls[0]?.[1]);
      expect(sentText).not.toContain("<qqmedia>");
      expect(sentText).not.toContain("/workspace/../outside-report.docx");
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("sends sanitized fallback when media-only block payload forwarding fails", async () => {
    sendMediaMock.mockResolvedValueOnce({ channel: "qqbot", error: "upload failed" });
    const runtime = makeRuntime({
      onDeliver: async (deliver) => {
        await deliver({ mediaUrl: "missing-report.pdf" }, { kind: "block" });
      },
    });

    await dispatchOutbound(makeInbound(), {
      runtime,
      cfg: {},
      account,
    });

    expect(sendTextMock.mock.calls.map((call) => call[1])).toEqual([DEFAULT_MEDIA_SEND_ERROR]);
    const sentText = String(sendTextMock.mock.calls[0]?.[1]);
    expect(sentText).not.toContain("missing-report.pdf");
  });

  it("does not expose default sandbox roots through gateway qqmedia replies", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "qqbot-agent-root-boundary-"));
    const originalStateDir = process.env.OPENCLAW_STATE_DIR;
    try {
      const workspaceDir = path.join(tmpRoot, "workspace");
      const stateSandboxDir = path.join(tmpRoot, "state", "sandboxes", "other-agent");
      const stateSandboxFile = path.join(stateSandboxDir, "outside-report.docx");
      await fs.mkdir(workspaceDir, { recursive: true });
      await fs.mkdir(stateSandboxDir, { recursive: true });
      await fs.writeFile(stateSandboxFile, Buffer.from("outside"));
      process.env.OPENCLAW_STATE_DIR = path.join(tmpRoot, "state");
      const runtime = makeRuntime({
        onDeliver: async (deliver) => {
          await deliver({ text: `<qqmedia>${stateSandboxFile}</qqmedia>` }, { kind: "block" });
        },
      });

      await dispatchOutbound(
        makeInbound({
          route: { sessionKey: "qqbot:c2c:user-openid", accountId: "qq-main", agentId: "agent-1" },
        }),
        {
          runtime,
          cfg: { agents: { list: [{ id: "agent-1", workspace: workspaceDir }] } },
          account,
        },
      );

      expect(sendMediaMock).not.toHaveBeenCalled();
    } finally {
      if (originalStateDir === undefined) {
        delete process.env.OPENCLAW_STATE_DIR;
      } else {
        process.env.OPENCLAW_STATE_DIR = originalStateDir;
      }
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("threads agent scoped media roots through gateway tool media forwarding", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "qqbot-tool-root-"));
    try {
      const filePath = path.join(tmpRoot, "tool-report.docx");
      await fs.writeFile(filePath, Buffer.from("report"));
      const realFilePath = await fs.realpath(filePath);
      const runtime = makeRuntime({
        onDispatch: async ({ deliver }) => {
          await deliver({ text: "final answer" }, { kind: "block" });
          await deliver({ mediaUrl: filePath }, { kind: "tool" });
        },
      });

      await dispatchOutbound(
        makeInbound({
          route: { sessionKey: "qqbot:c2c:user-openid", accountId: "qq-main", agentId: "agent-1" },
        }),
        {
          runtime,
          cfg: { agents: { list: [{ id: "agent-1", workspace: tmpRoot }] } },
          account,
        },
      );

      expect(sendMediaMock).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "file",
          source: { localPath: realFilePath },
          target: { id: "user-openid", type: "c2c" },
        }),
      );
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("threads agent scoped media roots through gateway QQBOT_PAYLOAD replies", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "qqbot-payload-root-"));
    try {
      const filePath = path.join(tmpRoot, "payload-report.pdf");
      await fs.writeFile(filePath, Buffer.from("report"));
      const realFilePath = await fs.realpath(filePath);
      const runtime = makeRuntime({
        onDeliver: async (deliver) => {
          await deliver(
            {
              text: `QQBOT_PAYLOAD:${JSON.stringify({
                type: "media",
                mediaType: "file",
                source: "file",
                path: filePath,
              })}`,
            },
            { kind: "block" },
          );
        },
      });

      await dispatchOutbound(
        makeInbound({
          route: { sessionKey: "qqbot:c2c:user-openid", accountId: "qq-main", agentId: "agent-1" },
        }),
        {
          runtime,
          cfg: { agents: { list: [{ id: "agent-1", workspace: tmpRoot }] } },
          account,
        },
      );

      expect(sendMediaMock).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "file",
          source: { localPath: realFilePath },
          target: { id: "user-openid", type: "c2c" },
        }),
      );
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("maps sandbox /workspace QQBOT_PAYLOAD media paths to the agent workspace", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "qqbot-payload-virtual-workspace-"));
    try {
      const filePath = path.join(tmpRoot, "payload-workspace-report.pdf");
      await fs.writeFile(filePath, Buffer.from("report"));
      const realFilePath = await fs.realpath(filePath);
      const runtime = makeRuntime({
        onDeliver: async (deliver) => {
          await deliver(
            {
              text: `QQBOT_PAYLOAD:${JSON.stringify({
                type: "media",
                mediaType: "file",
                source: "file",
                path: "/workspace/payload-workspace-report.pdf",
              })}`,
            },
            { kind: "block" },
          );
        },
      });

      await dispatchOutbound(
        makeInbound({
          route: { sessionKey: "qqbot:c2c:user-openid", accountId: "qq-main", agentId: "agent-1" },
        }),
        {
          runtime,
          cfg: { agents: { list: [{ id: "agent-1", workspace: tmpRoot }] } },
          account,
        },
      );

      expect(sendMediaMock).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "file",
          source: { localPath: realFilePath },
          target: { id: "user-openid", type: "c2c" },
        }),
      );
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("threads agent scoped media roots through official C2C streaming media tags", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "qqbot-stream-root-"));
    try {
      const filePath = path.join(tmpRoot, "stream-report.docx");
      await fs.writeFile(filePath, Buffer.from("report"));
      const realFilePath = await fs.realpath(filePath);
      const runtime = makeRuntime({
        onDeliver: async (deliver) => {
          await deliver({ text: `<qqmedia>${filePath}</qqmedia>` }, { kind: "block" });
        },
      });

      await dispatchOutbound(
        makeInbound({
          route: { sessionKey: "qqbot:c2c:user-openid", accountId: "qq-main", agentId: "agent-1" },
        }),
        {
          runtime,
          cfg: { agents: { list: [{ id: "agent-1", workspace: tmpRoot }] } },
          account: { ...account, config: { streaming: true } },
        },
      );

      expect(sendMediaMock).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "file",
          source: { localPath: realFilePath },
          target: { id: "user-openid", type: "c2c" },
        }),
      );
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("keeps waiting past 300s when a slow provider timeout is configured", async () => {
    vi.useFakeTimers();
    try {
      const runtime = makeRuntime({
        onDeliver: async (deliver) => {
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 301_000);
          });
          await deliver({ text: "late answer" }, { kind: "block" });
        },
      });
      let settled = false;

      const dispatchPromise = dispatchOutbound(makeInbound(), {
        runtime,
        cfg: {
          models: { providers: { ollama: { timeoutSeconds: 1800 } } },
        },
        account,
      }).finally(() => {
        settled = true;
      });

      await vi.advanceTimersByTimeAsync(300_000);

      expect(settled).toBe(false);
      expect(sendTextMock).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1_000);
      await dispatchPromise;

      expect(sendTextMock).toHaveBeenCalledWith(
        expect.anything(),
        "late answer",
        expect.anything(),
        expect.anything(),
      );
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("marks voice-only inbound as audio without adding voice paths to MediaPaths", async () => {
    let finalized: Record<string, unknown> | undefined;
    const runtime = makeRuntime({ onFinalize: (ctx) => (finalized = ctx) });

    await dispatchOutbound(
      makeInbound({
        uniqueVoicePaths: ["/tmp/qqbot/voice.wav"],
        voiceMediaTypes: ["audio/wav"],
      }),
      { runtime, cfg: {}, account },
    );

    expect(finalized?.MediaType).toBe("audio/wav");
    expect(finalized?.MediaTypes).toEqual(["audio/wav"]);
    expect(finalized?.QQVoiceAttachmentPaths).toEqual(["/tmp/qqbot/voice.wav"]);
    expect(finalized).not.toHaveProperty("MediaPath");
    expect(finalized).not.toHaveProperty("MediaPaths");
  });
});
