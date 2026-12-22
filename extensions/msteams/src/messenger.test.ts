// Msteams tests cover messenger plugin behavior: renderReplyPayloadsToMessages
// chunking, and the first half of sendMSTeamsMessages (thread/proactive send
// context, SharePoint file-link appending, undeliverable-media notices,
// local-preparation failure marking). The rest of sendMSTeamsMessages
// (retry/fallback/revocation paths), buildActivity AI metadata/media
// handling, and buildConversationReference tenant/aad forwarding live in
// messenger.resilience.test.ts.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { PlatformMessageNotDispatchedError } from "openclaw/plugin-sdk/error-runtime";
import { SILENT_REPLY_TOKEN } from "openclaw/plugin-sdk/reply-chunking";
import type { PluginRuntime } from "openclaw/plugin-sdk/runtime-store";
import { resolvePreferredOpenClawTmpDir } from "openclaw/plugin-sdk/temp-path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StoredConversationReference } from "./conversation-store.js";
const graphUploadMockState = vi.hoisted(() => ({
  uploadAndShareSharePoint: vi.fn(),
  getDriveItemProperties: vi.fn(),
}));

vi.mock("./graph-upload.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./graph-upload.js")>();
  return {
    ...actual,
    uploadAndShareSharePoint: graphUploadMockState.uploadAndShareSharePoint,
    getDriveItemProperties: graphUploadMockState.getDriveItemProperties,
  };
});

// Wraps the real loadWebMedia in a spy: local-path tests below exercise the
// real filesystem read unchanged, while remote-URL tests can override a
// single call with mockResolvedValueOnce/mockImplementationOnce to avoid a
// real network fetch.
const webMediaMockState = vi.hoisted(() => ({ loadWebMedia: undefined as unknown }));
vi.mock("openclaw/plugin-sdk/web-media", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/web-media")>();
  const spy = vi.fn(actual.loadWebMedia);
  webMediaMockState.loadWebMedia = spy;
  return { ...actual, loadWebMedia: spy };
});

import { renderReplyPayloadsToMessages, sendMSTeamsMessages } from "./messenger.js";
import { setMSTeamsRuntime } from "./runtime.js";
import type { MSTeamsApp } from "./sdk.js";

const chunkMarkdownText = (text: string, limit: number) => {
  if (!text) {
    return [];
  }
  if (limit <= 0 || text.length <= limit) {
    return [text];
  }
  const chunks: string[] = [];
  for (let index = 0; index < text.length; index += limit) {
    chunks.push(text.slice(index, index + limit));
  }
  return chunks;
};

const runtimeStub = {
  config: {
    loadConfig: () => ({}),
  },
  channel: {
    text: {
      chunkMarkdownText,
      chunkMarkdownTextWithMode: chunkMarkdownText,
      resolveMarkdownTableMode: () => "code",
      convertMarkdownTables: (text: string) => text,
    },
  },
} as unknown as PluginRuntime;

const createRecordedSendActivity = (
  sink: string[],
  failFirstWithStatusCode?: number,
): ((activity: unknown) => Promise<{ id: string }>) => {
  let attempts = 0;
  return async (activity: unknown) => {
    const { text } = activity as { text?: string };
    const content = text ?? "";
    sink.push(content);
    attempts += 1;
    if (failFirstWithStatusCode !== undefined && attempts === 1) {
      throw Object.assign(new Error("send failed"), { statusCode: failFirstWithStatusCode });
    }
    return { id: `id:${content}` };
  };
};

const REVOCATION_ERROR = "Cannot perform 'set' on a proxy that has been revoked";

function requireSentMessage(sent: Array<{ text?: string; entities?: unknown[] }>) {
  const firstSent = sent[0];
  if (!firstSent?.text) {
    throw new Error("expected Teams message send to include rendered text");
  }
  return firstSent;
}

function findEntity(
  entities: unknown,
  predicate: (entity: Record<string, unknown>) => boolean,
): Record<string, unknown> | undefined {
  return (entities as Array<Record<string, unknown>> | undefined)?.find(predicate);
}

function requireAiGeneratedEntity(entities: unknown): Record<string, unknown> {
  const entity = findEntity(
    entities,
    (candidate) =>
      Array.isArray(candidate.additionalType) &&
      candidate.additionalType.includes("AIGeneratedContent"),
  );
  if (!entity) {
    throw new Error("expected Teams AI-generated entity");
  }
  return entity;
}

function requireMentionEntity(entities: unknown): Record<string, unknown> {
  const entity = findEntity(entities, (candidate) => candidate.type === "mention");
  if (!entity) {
    throw new Error("expected Teams mention entity");
  }
  return entity;
}

type MockAppOptions = {
  createFn?: (activity: unknown) => Promise<unknown>;
  onClientCreated?: (serviceUrl: string, conversationId: string) => void;
  onReference?: (ref: unknown) => void;
};

function createMockApp(opts?: MockAppOptions): MSTeamsApp {
  const createFn =
    opts?.createFn ??
    (async (activity: unknown) => {
      const text = (activity as Record<string, unknown>)?.text;
      return { id: typeof text === "string" ? `id:${text}` : "created" };
    });
  const apiServiceUrl = "https://smba.trafficmanager.net/amer";
  return {
    client: { request: vi.fn() },
    tokenManager: {
      getBotToken: async () => ({ toString: () => "bot-token" }),
      getGraphToken: async () => ({ toString: () => "graph-token" }),
    },
    send: async (conversationId: string, activity: unknown) => {
      opts?.onClientCreated?.("", conversationId);
      return await createFn(activity);
    },
    activitySender: {
      send: async (
        activity: unknown,
        ref: { serviceUrl?: string; conversation?: { id?: string } },
      ) => {
        opts?.onReference?.(ref);
        opts?.onClientCreated?.(ref.serviceUrl ?? "", ref.conversation?.id ?? "");
        return await createFn(activity);
      },
    },
    // Mirror the SDK's `app.reply` which internally calls
    // `app.send(toThreadedConversationId(channelId, msgId), activity)`. The
    // test capture sees the threaded conversationId so existing assertions
    // continue to work after we switched messenger.ts from manual URL
    // construction to `app.reply`.
    reply: async (conversationId: string, messageId: string, activity: unknown) => {
      const threaded = `${conversationId};messageid=${messageId}`;
      opts?.onClientCreated?.("", threaded);
      return await createFn(activity);
    },
    api: {
      serviceUrl: apiServiceUrl,
      conversations: {
        activities: (conversationId: string) => {
          opts?.onClientCreated?.(apiServiceUrl, conversationId);
          return {
            create: async (activity: unknown) => {
              opts?.onReference?.({ serviceUrl: apiServiceUrl, ...(activity as object) });
              return createFn(activity);
            },
            update: async (_id: string, activity: unknown) => ({
              id: (activity as Record<string, unknown>)?.id ?? "updated",
            }),
            delete: async () => {},
          };
        },
      },
    },
  } as unknown as MSTeamsApp;
}

function loadWebMediaSpy() {
  return webMediaMockState.loadWebMedia as ReturnType<typeof vi.fn>;
}

// messenger.ts keeps buildActivity module-private; drive it the same way
// production code does (through sendMSTeamsMessages) and capture the single
// resulting activity, so these tests don't depend on an export that doesn't
// exist.
async function buildActivity(
  message: Parameters<typeof sendMSTeamsMessages>[0]["messages"][number],
  conversationRef: StoredConversationReference,
  tokenProvider?: Parameters<typeof sendMSTeamsMessages>[0]["tokenProvider"],
  sharePointSiteId?: string,
  mediaMaxBytes?: number,
  options?: {
    feedbackLoopEnabled?: boolean;
    mediaAccess?: Parameters<typeof sendMSTeamsMessages>[0]["mediaAccess"];
  },
): Promise<Record<string, unknown>> {
  let captured: Record<string, unknown> | undefined;
  const app = createMockApp({
    createFn: async (activity) => {
      captured = activity as Record<string, unknown>;
      return { id: "captured" };
    },
  });
  await sendMSTeamsMessages({
    replyStyle: "top-level",
    app,
    appId: "app123",
    conversationRef,
    messages: [message],
    tokenProvider,
    sharePointSiteId,
    mediaMaxBytes,
    mediaAccess: options?.mediaAccess,
    feedbackLoopEnabled: options?.feedbackLoopEnabled,
  });
  if (!captured) {
    throw new Error("expected Teams activity to be sent");
  }
  return captured;
}

describe("msteams messenger", () => {
  beforeEach(() => {
    setMSTeamsRuntime(runtimeStub);
    graphUploadMockState.uploadAndShareSharePoint.mockReset();
    graphUploadMockState.getDriveItemProperties.mockReset();
    graphUploadMockState.uploadAndShareSharePoint.mockResolvedValue({
      itemId: "item123",
      webUrl: "https://sp.example.com/item123",
      shareUrl: "https://sp.example.com/share/item123",
      name: "upload.txt",
    });
    loadWebMediaSpy().mockClear();
  });

  describe("renderReplyPayloadsToMessages", () => {
    it("filters silent replies", () => {
      const messages = renderReplyPayloadsToMessages([{ text: SILENT_REPLY_TOKEN }], {
        textChunkLimit: 4000,
        tableMode: "code",
      });
      expect(messages).toStrictEqual([]);
    });

    it("does not filter non-exact silent reply prefixes", () => {
      const messages = renderReplyPayloadsToMessages(
        [{ text: `${SILENT_REPLY_TOKEN} -- ignored` }],
        { textChunkLimit: 4000, tableMode: "code" },
      );
      expect(messages).toEqual([{ text: `${SILENT_REPLY_TOKEN} -- ignored` }]);
    });

    it("splits media into separate messages by default", () => {
      const messages = renderReplyPayloadsToMessages(
        [{ text: "hi", mediaUrl: "https://example.com/a.png" }],
        { textChunkLimit: 4000, tableMode: "code" },
      );
      expect(messages).toEqual([{ text: "hi" }, { mediaUrl: "https://example.com/a.png" }]);
    });

    it("supports inline media mode", () => {
      const messages = renderReplyPayloadsToMessages(
        [{ text: "hi", mediaUrl: "https://example.com/a.png" }],
        { textChunkLimit: 4000, mediaMode: "inline", tableMode: "code" },
      );
      expect(messages).toEqual([{ text: "hi", mediaUrl: "https://example.com/a.png" }]);
    });

    it("chunks long text when enabled", () => {
      const long = "hello ".repeat(200);
      const messages = renderReplyPayloadsToMessages([{ text: long }], {
        textChunkLimit: 50,
        tableMode: "code",
      });
      expect(messages.length).toBeGreaterThan(1);
    });
  });

  describe("sendMSTeamsMessages", () => {
    function createRevokedThreadContext(params?: { failAfterAttempt?: number; sent?: string[] }) {
      let attempt = 0;
      return {
        sendActivity: async (activity: unknown) => {
          const { text } = activity as { text?: string };
          const content = text ?? "";
          attempt += 1;
          if (params?.failAfterAttempt && attempt < params.failAfterAttempt) {
            params.sent?.push(content);
            return { id: `id:${content}` };
          }
          throw new TypeError(REVOCATION_ERROR);
        },
      };
    }

    const baseRef: StoredConversationReference = {
      activityId: "activity123",
      user: { id: "user123", name: "User" },
      agent: { id: "bot123", name: "Bot" },
      conversation: { id: "19:abc@thread.tacv2;messageid=deadbeef" },
      channelId: "msteams",
      serviceUrl: "https://smba.trafficmanager.net/amer/",
    };

    it("sends thread messages via the provided context", async () => {
      const sent: string[] = [];
      const ctx = {
        sendActivity: createRecordedSendActivity(sent),
      };
      const ids = await sendMSTeamsMessages({
        replyStyle: "thread",
        app: createMockApp(),
        appId: "app123",
        conversationRef: baseRef,
        context: ctx,
        messages: [{ text: "one" }, { text: "two" }],
      });

      expect(sent).toEqual(["one", "two"]);
      expect(ids).toEqual(["id:one", "id:two"]);
    });

    it("sends top-level messages via proactive send context", async () => {
      const texts: string[] = [];
      let capturedConversationId: string | undefined;

      const ids = await sendMSTeamsMessages({
        replyStyle: "top-level",
        app: createMockApp({
          createFn: async (activity: unknown) => {
            const text = (activity as Record<string, unknown>)?.text;
            texts.push(typeof text === "string" ? text : "");
            return { id: typeof text === "string" ? `id:${text}` : "created" };
          },
          onClientCreated: (_serviceUrl, conversationId) => {
            capturedConversationId = conversationId;
          },
        }),
        appId: "app123",
        conversationRef: baseRef,
        messages: [{ text: "hello" }],
      });

      expect(texts).toEqual(["hello"]);
      expect(ids).toEqual(["id:hello"]);
      expect(capturedConversationId).toBe("19:abc@thread.tacv2");
    });

    it("preserves parsed mentions when appending an uploaded SharePoint file link", async () => {
      const tmpDir = await mkdtemp(path.join(resolvePreferredOpenClawTmpDir(), "msteams-mention-"));
      const localFile = path.join(tmpDir, "note.txt");
      await writeFile(localFile, "hello");

      try {
        const sent: Array<{ text?: string; entities?: unknown[] }> = [];
        const ctx = {
          sendActivity: async (activity: unknown) => {
            sent.push(activity as { text?: string; entities?: unknown[] });
            return { id: "id:one" };
          },
        };

        const ids = await sendMSTeamsMessages({
          replyStyle: "thread",
          app: createMockApp(),
          appId: "app123",
          conversationRef: {
            ...baseRef,
            conversation: {
              ...baseRef.conversation,
              conversationType: "channel",
            },
          },
          context: ctx,
          messages: [{ text: "Hello @[John](29:08q2j2o3jc09au90eucae)", mediaUrl: localFile }],
          tokenProvider: {
            getAccessToken: async () => "token",
          },
          sharePointSiteId: "contoso.sharepoint.com,guid1,guid2",
        });

        expect(ids).toEqual(["id:one"]);
        expect(graphUploadMockState.uploadAndShareSharePoint).toHaveBeenCalledOnce();
        expect(sent).toHaveLength(1);
        const firstSent = requireSentMessage(sent);
        expect(firstSent.text).toContain("Hello <at>John</at>");
        expect(firstSent.text).toContain("📎 [upload.txt](https://sp.example.com/share/item123)");
        const mentionEntity = requireMentionEntity(sent[0]?.entities);
        expect(mentionEntity.text).toBe("<at>John</at>");
        expect(mentionEntity.mentioned).toEqual({
          id: "29:08q2j2o3jc09au90eucae",
          name: "John",
        });
        expect(requireAiGeneratedEntity(sent[0]?.entities).additionalType).toEqual([
          "AIGeneratedContent",
        ]);
      } finally {
        await rm(tmpDir, { recursive: true, force: true });
      }
    });

    it("produces an explicit undeliverable notice for a non-image file with no SharePoint site configured", async () => {
      // Without sharePointSiteId there is no working upload path for a
      // non-image in a group chat/channel (a bot has no personal OneDrive).
      // The user must see this in-thread instead of the agent being told an
      // opaque failure and paraphrasing it as "I cannot".
      const tmpDir = await mkdtemp(
        path.join(resolvePreferredOpenClawTmpDir(), "msteams-undeliverable-"),
      );
      const localFile = path.join(tmpDir, "proposal.pdf");
      await writeFile(localFile, "hello");

      try {
        const sent: Array<{ text?: string }> = [];
        const ctx = {
          sendActivity: async (activity: unknown) => {
            sent.push(activity as { text?: string });
            return { id: "id:one" };
          },
        };

        await sendMSTeamsMessages({
          replyStyle: "thread",
          app: createMockApp(),
          appId: "app123",
          conversationRef: {
            ...baseRef,
            conversation: { ...baseRef.conversation, conversationType: "channel" },
          },
          context: ctx,
          messages: [{ text: "here's the file", mediaUrl: localFile }],
          tokenProvider: { getAccessToken: async () => "token" },
        });

        expect(graphUploadMockState.uploadAndShareSharePoint).not.toHaveBeenCalled();
        const firstSent = requireSentMessage(sent);
        expect(firstSent.text).toContain('I can\'t attach "proposal.pdf" directly here');
        expect(firstSent.text).toContain("sharePointSiteId");
      } finally {
        await rm(tmpDir, { recursive: true, force: true });
      }
    });

    it("marks local activity preparation failures as never dispatched", async () => {
      const sendActivity = vi.fn(async () => ({ id: "should-not-send" }));
      const missingPath = path.join(resolvePreferredOpenClawTmpDir(), "missing-msteams-file.txt");

      await expect(
        sendMSTeamsMessages({
          replyStyle: "thread",
          app: createMockApp(),
          appId: "app123",
          conversationRef: baseRef,
          context: { sendActivity },
          messages: [{ mediaUrl: missingPath }],
        }),
      ).rejects.toBeInstanceOf(PlatformMessageNotDispatchedError);
      expect(sendActivity).not.toHaveBeenCalled();
    });

    it("loads uppercase file URLs before sending personal images", async () => {
      const tmpDir = await mkdtemp(
        path.join(resolvePreferredOpenClawTmpDir(), "msteams-file-url-"),
      );
      const localFile = path.join(tmpDir, "café image.png");
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
        "base64",
      );
      await writeFile(localFile, png);

      try {
        const mediaUrl = pathToFileURL(localFile).href.replace(/^file:/u, "FILE:");
        const activity = await buildActivity(
          { mediaUrl },
          {
            ...baseRef,
            conversation: { ...baseRef.conversation, conversationType: "personal" },
          },
        );
        const attachment = (activity.attachments as Array<Record<string, unknown>>)[0];

        expect(attachment).toMatchObject({
          name: "café image.png",
          contentType: "image/png",
          contentUrl: `data:image/png;base64,${png.toString("base64")}`,
        });
      } finally {
        await rm(tmpDir, { recursive: true, force: true });
      }
    });

    it("includes the source URL in the undeliverable notice for remote media", async () => {
      loadWebMediaSpy().mockResolvedValueOnce({
        buffer: Buffer.from("pdf-bytes"),
        contentType: "application/pdf",
        fileName: "report.pdf",
        kind: "file",
      });

      const sent: Array<{ text?: string }> = [];
      const ctx = {
        sendActivity: async (activity: unknown) => {
          sent.push(activity as { text?: string });
          return { id: "id:one" };
        },
      };

      await sendMSTeamsMessages({
        replyStyle: "thread",
        app: createMockApp(),
        appId: "app123",
        conversationRef: {
          ...baseRef,
          conversation: { ...baseRef.conversation, conversationType: "channel" },
        },
        context: ctx,
        messages: [{ mediaUrl: "https://app.getboon.ai/projects/123/report.pdf" }],
        tokenProvider: { getAccessToken: async () => "token" },
      });

      const firstSent = requireSentMessage(sent);
      expect(firstSent.text).toContain(
        "You can open it here instead: https://app.getboon.ai/projects/123/report.pdf",
      );
    });

    it("does not claim no dispatch after an earlier batch message was sent", async () => {
      const sendActivity = vi.fn(async () => ({ id: "sent-first" }));
      const missingPath = path.join(resolvePreferredOpenClawTmpDir(), "missing-second-file.txt");

      const error = await sendMSTeamsMessages({
        replyStyle: "thread",
        app: createMockApp(),
        appId: "app123",
        conversationRef: baseRef,
        context: { sendActivity },
        messages: [{ text: "first" }, { mediaUrl: missingPath }],
      }).catch((cause: unknown) => cause);

      expect(sendActivity).toHaveBeenCalledTimes(1);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(PlatformMessageNotDispatchedError);
    });

    it("does not claim no dispatch when proactive fallback preparation fails after a send", async () => {
      const threadSent: string[] = [];
      const error = await sendMSTeamsMessages({
        replyStyle: "thread",
        app: createMockApp(),
        appId: "app123",
        conversationRef: {
          ...baseRef,
          user: undefined,
        },
        context: createRevokedThreadContext({ failAfterAttempt: 2, sent: threadSent }),
        messages: [{ text: "first" }, { text: "second" }],
      }).catch((cause: unknown) => cause);

      expect(threadSent).toEqual(["first"]);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(PlatformMessageNotDispatchedError);
      expect((error as Error).message).toContain("missing user.id");
    });

    it("marks invalid proactive conversation references as never dispatched", async () => {
      await expect(
        sendMSTeamsMessages({
          replyStyle: "top-level",
          app: createMockApp(),
          appId: "app123",
          conversationRef: {
            ...baseRef,
            conversation: { id: "" },
          },
          messages: [{ text: "hello" }],
        }),
      ).rejects.toBeInstanceOf(PlatformMessageNotDispatchedError);
    });

    it("retries thread sends after a replay-safe HTTP 429", async () => {
      const attempts: string[] = [];
      const retryEvents: Array<{ nextAttempt: number; delayMs: number }> = [];

      const ctx = {
        sendActivity: createRecordedSendActivity(attempts, 429),
      };
      const ids = await sendMSTeamsMessages({
        replyStyle: "thread",
        app: createMockApp(),
        appId: "app123",
        conversationRef: baseRef,
        context: ctx,
        messages: [{ text: "one" }],
        retry: { maxAttempts: 2, baseDelayMs: 0, maxDelayMs: 0 },
        onRetry: (e) => retryEvents.push({ nextAttempt: e.nextAttempt, delayMs: e.delayMs }),
      });

      expect(attempts).toEqual(["one", "one"]);
      expect(ids).toEqual(["id:one"]);
      expect(retryEvents).toEqual([{ nextAttempt: 2, delayMs: 0 }]);
    });

    it("retries full activity preparation when media upload fails transiently", async () => {
      const tmpDir = await mkdtemp(path.join(resolvePreferredOpenClawTmpDir(), "msteams-retry-"));
      const localFile = path.join(tmpDir, "retry.txt");
      await writeFile(localFile, "hello");

      try {
        const attempts: string[] = [];
        const retryEvents: Array<{ nextAttempt: number; delayMs: number }> = [];
        let uploadAttempts = 0;
        graphUploadMockState.uploadAndShareSharePoint.mockImplementation(async () => {
          uploadAttempts += 1;
          if (uploadAttempts === 1) {
            throw Object.assign(new Error("transient upload failure"), { statusCode: 429 });
          }
          return {
            itemId: "item123",
            webUrl: "https://sp.example.com/item123",
            shareUrl: "https://sp.example.com/share/item123",
            name: "retry.txt",
          };
        });

        const ctx = {
          sendActivity: createRecordedSendActivity(attempts),
        };
        const ids = await sendMSTeamsMessages({
          replyStyle: "thread",
          app: createMockApp(),
          appId: "app123",
          conversationRef: {
            ...baseRef,
            conversation: {
              ...baseRef.conversation,
              conversationType: "channel",
            },
          },
          context: ctx,
          messages: [{ text: "one", mediaUrl: localFile }],
          tokenProvider: {
            getAccessToken: async () => "token",
          },
          sharePointSiteId: "contoso.sharepoint.com,guid1,guid2",
          retry: { maxAttempts: 2, baseDelayMs: 0, maxDelayMs: 0 },
          onRetry: (e) => retryEvents.push({ nextAttempt: e.nextAttempt, delayMs: e.delayMs }),
        });

        expect(uploadAttempts).toBe(2);
        expect(attempts).toHaveLength(1);
        expect(attempts[0]).toContain("📎 [retry.txt]");
        expect(ids).toEqual([`id:${attempts[0]}`]);
        expect(retryEvents).toEqual([{ nextAttempt: 2, delayMs: 0 }]);
      } finally {
        await rm(tmpDir, { recursive: true, force: true });
      }
    });

    it("retries media preparation but reuses it after provider dispatch starts", async () => {
      const tmpDir = await mkdtemp(path.join(resolvePreferredOpenClawTmpDir(), "msteams-retry-"));
      const localFile = path.join(tmpDir, "retry.txt");
      await writeFile(localFile, "hello");

      try {
        const attempts: string[] = [];
        const providerPayloads: string[] = [];
        const retryEvents: Array<{ nextAttempt: number; delayMs: number }> = [];
        let uploadAttempts = 0;
        graphUploadMockState.uploadAndShareSharePoint.mockImplementation(async () => {
          uploadAttempts += 1;
          if (uploadAttempts === 1) {
            throw Object.assign(new Error("transient upload failure"), { statusCode: 429 });
          }
          return {
            itemId: "item123",
            webUrl: "https://sharepoint.example.com/item123",
            shareUrl: "https://sharepoint.example.com/share/item123",
            name: "retry.txt",
          };
        });
        graphUploadMockState.getDriveItemProperties.mockResolvedValue({
          eTag: '"{ITEM-123},1"',
          webDavUrl: "https://sharepoint.example.com/item123",
          name: "retry.txt",
        });

        const sendActivity = createRecordedSendActivity(attempts, 429);
        const ctx = {
          sendActivity: async (activity: unknown) => {
            providerPayloads.push(JSON.stringify(activity));
            return await sendActivity(activity);
          },
        };
        const ids = await sendMSTeamsMessages({
          replyStyle: "thread",
          app: createMockApp(),
          appId: "app123",
          conversationRef: {
            ...baseRef,
            conversation: {
              ...baseRef.conversation,
              conversationType: "channel",
            },
          },
          context: ctx,
          messages: [{ text: "one", mediaUrl: localFile }],
          tokenProvider: {
            getAccessToken: async () => "token",
          },
          sharePointSiteId: "site-123",
          retry: { maxAttempts: 3, baseDelayMs: 0, maxDelayMs: 0 },
          onRetry: (e) => retryEvents.push({ nextAttempt: e.nextAttempt, delayMs: e.delayMs }),
        });

        expect(uploadAttempts).toBe(2);
        expect(attempts).toEqual(["one", "one"]);
        expect(providerPayloads[1]).toBe(providerPayloads[0]);
        expect(ids).toEqual(["id:one"]);
        expect(retryEvents).toEqual([
          { nextAttempt: 2, delayMs: 0 },
          { nextAttempt: 3, delayMs: 0 },
        ]);
      } finally {
        await rm(tmpDir, { recursive: true, force: true });
      }
    });
  });
});
