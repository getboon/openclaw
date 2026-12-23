// Whatsapp tests cover send plugin behavior: upload filename/MIME
// resolution, forceDocument branches, account-aware media caps, polls, and
// reactions. Text delivery, composing presence, send readiness,
// newsletter/account routing, whitespace handling, and basic media mapping
// live in send.test.ts.
import crypto from "node:crypto";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { PlatformMessageNotDispatchedError } from "openclaw/plugin-sdk/error-runtime";
import { redactIdentifier } from "openclaw/plugin-sdk/logging-core";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAcceptedWhatsAppSendResult } from "./inbound/send-result.test-helper.js";
import type { ActiveWebListener } from "./inbound/types.js";

const hoisted = vi.hoisted(() => ({
  loadOutboundMediaFromUrl: vi.fn(),
  controllerListeners: new Map<string, ActiveWebListener>(),
  transcodeAudioBufferToOpus: vi.fn(),
}));
const loadWebMediaMock = vi.fn();
let sendMessageWhatsApp: typeof import("./send.js").sendMessageWhatsApp;
let sendWhatsAppUploadFile: typeof import("./send.js").sendWhatsAppUploadFile;
let sendPollWhatsApp: typeof import("./send.js").sendPollWhatsApp;
let sendReactionWhatsApp: typeof import("./send.js").sendReactionWhatsApp;
let resetLogger: typeof import("openclaw/plugin-sdk/runtime-env").resetLogger;
let setLoggerOverride: typeof import("openclaw/plugin-sdk/runtime-env").setLoggerOverride;

const WHATSAPP_TEST_CFG: OpenClawConfig = {
  channels: { whatsapp: {} },
};

vi.mock("./connection-controller-runtime-context.js", async () => {
  const actual = await vi.importActual<typeof import("./connection-controller-runtime-context.js")>(
    "./connection-controller-runtime-context.js",
  );
  return {
    ...actual,
    getWhatsAppConnectionController: vi.fn((accountId: string) => {
      const listener = hoisted.controllerListeners.get(accountId) ?? null;
      return listener
        ? {
            getActiveListener: () => listener,
          }
        : null;
    }),
  };
});

vi.mock("openclaw/plugin-sdk/outbound-media", async () => {
  const actual = await vi.importActual<typeof import("openclaw/plugin-sdk/outbound-media")>(
    "openclaw/plugin-sdk/outbound-media",
  );
  return {
    ...actual,
    loadOutboundMediaFromUrl: hoisted.loadOutboundMediaFromUrl,
  };
});

vi.mock("openclaw/plugin-sdk/media-runtime", async () => {
  const actual = await vi.importActual<typeof import("openclaw/plugin-sdk/media-runtime")>(
    "openclaw/plugin-sdk/media-runtime",
  );
  return {
    ...actual,
    transcodeAudioBufferToOpus: hoisted.transcodeAudioBufferToOpus,
  };
});

vi.mock("./text-runtime.js", async () => {
  const actual = await vi.importActual<typeof import("./text-runtime.js")>("./text-runtime.js");
  return {
    ...actual,
    sleep: vi.fn(async () => {}),
  };
});

describe("web outbound", () => {
  const sendComposingTo = vi.fn(async () => {});
  const sendMessage = vi.fn(async () => createAcceptedWhatsAppSendResult("text", "msg123"));
  const sendPoll = vi.fn(async () => createAcceptedWhatsAppSendResult("poll", "poll123"));
  const sendReaction = vi.fn(async () =>
    createAcceptedWhatsAppSendResult("reaction", "reaction123"),
  );

  beforeAll(async () => {
    ({ sendMessageWhatsApp, sendWhatsAppUploadFile, sendPollWhatsApp, sendReactionWhatsApp } =
      await import("./send.js"));
    const { resetLogger: loadedResetLogger, setLoggerOverride: loadedSetLoggerOverride } =
      await import("openclaw/plugin-sdk/runtime-env");
    resetLogger = loadedResetLogger;
    setLoggerOverride = loadedSetLoggerOverride;
  });

  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.transcodeAudioBufferToOpus.mockReset().mockResolvedValue(Buffer.from("opus-output"));
    hoisted.loadOutboundMediaFromUrl.mockReset().mockImplementation(
      async (
        mediaUrl: string,
        options?: {
          maxBytes?: number;
          mediaAccess?: {
            localRoots?: readonly string[];
            readFile?: (filePath: string) => Promise<Buffer>;
          };
          mediaLocalRoots?: readonly string[];
          mediaReadFile?: (filePath: string) => Promise<Buffer>;
          optimizeImages?: boolean;
        },
      ) =>
        await loadWebMediaMock(mediaUrl, {
          maxBytes: options?.maxBytes,
          localRoots: options?.mediaAccess?.localRoots ?? options?.mediaLocalRoots,
          readFile: options?.mediaAccess?.readFile ?? options?.mediaReadFile,
          hostReadCapability: Boolean(options?.mediaAccess?.readFile ?? options?.mediaReadFile),
        }),
    );
    hoisted.controllerListeners.clear();
    hoisted.controllerListeners.set("default", {
      sendComposingTo,
      sendMessage,
      sendPoll,
      sendReaction,
    });
  });

  afterEach(() => {
    resetLogger();
    setLoggerOverride(null);
    hoisted.controllerListeners.clear();
  });

  it("falls back to the first mediaUrls entry when mediaUrl is omitted", async () => {
    const buf = Buffer.from("img");
    loadWebMediaMock.mockResolvedValueOnce({
      buffer: buf,
      contentType: "image/jpeg",
      kind: "image",
    });
    await sendMessageWhatsApp("+1555", "pic", {
      verbose: false,
      cfg: WHATSAPP_TEST_CFG,
      mediaUrls: ["   ", " /tmp/pic.jpg "],
    });
    expect(loadWebMediaMock).toHaveBeenCalledWith("/tmp/pic.jpg", {
      maxBytes: 50 * 1024 * 1024,
    });
    expect(sendMessage).toHaveBeenLastCalledWith("+1555", "pic", buf, "image/jpeg");
  });

  it("maps other kinds to document with filename", async () => {
    const buf = Buffer.from("pdf");
    loadWebMediaMock.mockResolvedValueOnce({
      buffer: buf,
      contentType: "application/pdf",
      kind: "document",
      fileName: "file.pdf",
    });
    await sendMessageWhatsApp("+1555", "doc", {
      verbose: false,
      cfg: WHATSAPP_TEST_CFG,
      mediaUrl: "/tmp/file.pdf",
    });
    expect(sendMessage).toHaveBeenLastCalledWith("+1555", "doc", buf, "application/pdf", {
      fileName: "file.pdf",
    });
  });

  it.each([
    {
      name: "a loaded document",
      source: "/tmp/generated-attachment.bin",
      loadedMedia: {
        contentType: "application/pdf",
        kind: "document",
        fileName: "generated-attachment.bin",
      },
      requestedFileName: "Quarterly Report.pdf",
      expectedFileName: "Quarterly Report.pdf",
      expectedMimeType: "application/pdf",
      forceDocument: false,
    },
    {
      name: "a forced image document",
      source: "https://example.com/download?id=42",
      loadedMedia: {
        contentType: "image/png",
        kind: "image",
        fileName: "download",
      },
      requestedFileName: "Photo.png",
      expectedFileName: "Photo.png",
      expectedMimeType: "image/png",
      forceDocument: true,
    },
    {
      name: "an opaque image inferred from its requested filename",
      source: "https://example.com/blob",
      loadedMedia: {
        contentType: "application/octet-stream",
        kind: "document",
        fileName: "blob",
      },
      requestedFileName: "Receipt.png",
      expectedFileName: "Receipt.png",
      expectedMimeType: "image/png",
      forceDocument: true,
    },
    {
      name: "a requested document filename with control characters",
      source: "/tmp/generated-attachment.bin",
      loadedMedia: {
        contentType: "application/pdf",
        kind: "document",
        fileName: "generated-attachment.bin",
      },
      requestedFileName: "Quarterly\r\nReport.pdf",
      expectedFileName: "QuarterlyReport.pdf",
      expectedMimeType: "application/pdf",
      forceDocument: false,
    },
  ])(
    "preserves the requested upload filename for $name",
    async ({
      source,
      loadedMedia,
      requestedFileName,
      expectedFileName,
      expectedMimeType,
      forceDocument,
    }) => {
      const buffer = Buffer.from("attachment");
      const mediaReadFile = vi.fn(async () => buffer);
      loadWebMediaMock.mockResolvedValueOnce({ buffer, ...loadedMedia });

      await sendWhatsAppUploadFile("+1555", "attachment", {
        verbose: false,
        cfg: WHATSAPP_TEST_CFG,
        mediaUrl: source,
        fileName: requestedFileName,
        forceDocument,
        mediaLocalRoots: ["/tmp/approved"],
        mediaReadFile,
      });

      expect(loadWebMediaMock).toHaveBeenCalledWith(source, {
        maxBytes: 50 * 1024 * 1024,
        localRoots: ["/tmp/approved"],
        readFile: mediaReadFile,
        hostReadCapability: true,
      });
      expect(sendMessage).toHaveBeenLastCalledWith(
        "+1555",
        "attachment",
        buffer,
        expectedMimeType,
        {
          ...(forceDocument ? { asDocument: true } : {}),
          fileName: expectedFileName,
        },
      );
    },
  );

  it.each([
    {
      name: "a local image despite a misleading document filename",
      source: "/tmp/upload.bin",
      contentType: "image/png",
      fileName: "misleading.pdf",
      expectedSendOptions: undefined,
    },
    {
      name: "a remote video despite its generic loader classification",
      source: "https://example.com/opaque-video",
      contentType: "video/mp4",
      fileName: "video.bin",
      expectedSendOptions: undefined,
    },
    {
      name: "a remote PDF as a document",
      source: "https://example.com/opaque-document",
      contentType: "application/pdf",
      fileName: "report.pdf",
      expectedSendOptions: { fileName: "report.pdf" },
    },
    {
      name: "a forced local image document",
      source: "/tmp/upload.bin",
      contentType: "image/png",
      fileName: "photo.png",
      forceDocument: true,
      expectedSendOptions: { asDocument: true, fileName: "photo.png" },
    },
  ])(
    "uses explicit upload MIME metadata to deliver $name",
    async ({ source, contentType, fileName, forceDocument, expectedSendOptions }) => {
      const buffer = Buffer.from("attachment");
      loadWebMediaMock.mockResolvedValueOnce({
        buffer,
        contentType: "application/octet-stream",
        kind: "document",
        fileName: "download.bin",
      });

      await sendWhatsAppUploadFile("+1555", "attachment", {
        verbose: false,
        cfg: WHATSAPP_TEST_CFG,
        mediaUrl: source,
        contentType,
        fileName,
        forceDocument,
      });

      if (expectedSendOptions) {
        expect(sendMessage).toHaveBeenLastCalledWith(
          "+1555",
          "attachment",
          buffer,
          contentType,
          expectedSendOptions,
        );
      } else {
        expect(sendMessage).toHaveBeenLastCalledWith("+1555", "attachment", buffer, contentType);
      }
    },
  );

  it("keeps data-URL image bytes on the native image transport", async () => {
    const buffer = Buffer.from("image");

    await sendWhatsAppUploadFile("+1555", "image caption", {
      verbose: false,
      cfg: WHATSAPP_TEST_CFG,
      mediaPayload: { buffer, contentType: "image/png" },
    });

    expect(hoisted.loadOutboundMediaFromUrl).not.toHaveBeenCalled();
    expect(sendMessage).toHaveBeenLastCalledWith("+1555", "image caption", buffer, "image/png");
  });

  it.each([
    { contentType: "image/png", fileName: "photo.png" },
    { contentType: "video/mp4", fileName: "clip.mp4" },
  ])("keeps explicit document delivery for prehydrated $contentType payloads", async (media) => {
    const buf = Buffer.from("visual-as-document");

    await sendMessageWhatsApp("+1555", "doc", {
      verbose: false,
      cfg: WHATSAPP_TEST_CFG,
      mediaPayload: {
        buffer: buf,
        ...media,
        kind: "document",
      },
    });

    expect(sendMessage).toHaveBeenLastCalledWith("+1555", "doc", buf, media.contentType, {
      asDocument: true,
      fileName: media.fileName,
    });
  });

  it("maps documents without fileName to MIME-aware default filename", async () => {
    const buf = Buffer.from("pdf");
    loadWebMediaMock.mockResolvedValueOnce({
      buffer: buf,
      contentType: "application/pdf",
      kind: "document",
    });
    await sendMessageWhatsApp("+1555", "doc", {
      verbose: false,
      cfg: WHATSAPP_TEST_CFG,
      mediaUrl: "media://generated",
    });
    expect(sendMessage).toHaveBeenLastCalledWith("+1555", "doc", buf, "application/pdf", {
      fileName: "file.pdf",
    });
  });

  it("forces document branch when forceDocument is true with image media", async () => {
    const buf = Buffer.from("img");
    loadWebMediaMock.mockResolvedValueOnce({
      buffer: buf,
      contentType: "image/jpeg",
      kind: "image",
      fileName: "promo.jpg",
    });
    await sendMessageWhatsApp("+1555", "look", {
      verbose: false,
      cfg: WHATSAPP_TEST_CFG,
      mediaUrl: "/tmp/pic.jpg",
      forceDocument: true,
    });
    expect(sendMessage).toHaveBeenLastCalledWith("+1555", "look", buf, "image/jpeg", {
      asDocument: true,
      fileName: "promo.jpg",
    });
    expect(hoisted.loadOutboundMediaFromUrl).toHaveBeenCalledWith(
      "/tmp/pic.jpg",
      expect.objectContaining({ optimizeImages: false }),
    );
  });

  it("forces document branch when forceDocument is true with video media", async () => {
    const buf = Buffer.from("video");
    loadWebMediaMock.mockResolvedValueOnce({
      buffer: buf,
      contentType: "video/mp4",
      kind: "video",
      fileName: "clip.mp4",
    });
    await sendMessageWhatsApp("+1555", "watch", {
      verbose: false,
      cfg: WHATSAPP_TEST_CFG,
      mediaUrl: "/tmp/clip.mp4",
      forceDocument: true,
    });
    expect(sendMessage).toHaveBeenLastCalledWith("+1555", "watch", buf, "video/mp4", {
      asDocument: true,
      fileName: "clip.mp4",
    });
  });

  it("falls back to a default filename when forceDocument media has no fileName", async () => {
    const buf = Buffer.from("img");
    loadWebMediaMock.mockResolvedValueOnce({
      buffer: buf,
      contentType: "image/png",
      kind: "image",
    });
    await sendMessageWhatsApp("+1555", "promo", {
      verbose: false,
      cfg: WHATSAPP_TEST_CFG,
      mediaUrl: "/tmp/pic.png",
      forceDocument: true,
    });
    expect(sendMessage).toHaveBeenLastCalledWith("+1555", "promo", buf, "image/png", {
      asDocument: true,
      fileName: "file.png",
    });
  });

  it("keeps audio on the voice-note path when forceDocument is true", async () => {
    const buf = Buffer.from("audio");
    loadWebMediaMock.mockResolvedValueOnce({
      buffer: buf,
      contentType: "audio/ogg",
      kind: "audio",
      fileName: "voice.ogg",
    });

    await sendMessageWhatsApp("+1555", "voice note", {
      verbose: false,
      cfg: WHATSAPP_TEST_CFG,
      mediaUrl: "/tmp/voice.ogg",
      forceDocument: true,
    });

    expect(sendMessage).toHaveBeenNthCalledWith(1, "+1555", "", buf, "audio/ogg; codecs=opus");
    expect(sendMessage).toHaveBeenNthCalledWith(2, "+1555", "voice note", undefined, undefined);
  });

  it("uses account-aware WhatsApp media caps for outbound uploads", async () => {
    hoisted.controllerListeners.set("work", {
      sendComposingTo,
      sendMessage,
      sendPoll,
      sendReaction,
    });
    loadWebMediaMock.mockResolvedValueOnce({
      buffer: Buffer.from("img"),
      contentType: "image/jpeg",
      kind: "image",
    });

    const cfg = {
      channels: {
        whatsapp: {
          mediaMaxMb: 25,
          accounts: {
            work: {
              mediaMaxMb: 100,
            },
          },
        },
      },
    } as OpenClawConfig;

    await sendMessageWhatsApp("+1555", "pic", {
      verbose: false,
      accountId: "work",
      cfg,
      mediaUrl: "/tmp/pic.jpg",
      mediaLocalRoots: ["/tmp/workspace"],
    });

    expect(loadWebMediaMock).toHaveBeenCalledWith("/tmp/pic.jpg", {
      maxBytes: 100 * 1024 * 1024,
      localRoots: ["/tmp/workspace"],
    });
  });

  it("sends polls via active listener", async () => {
    const result = await sendPollWhatsApp(
      "+1555",
      { question: "Lunch?", options: ["Pizza", "Sushi"], maxSelections: 2 },
      { verbose: false, cfg: WHATSAPP_TEST_CFG },
    );
    expect(result).toEqual({
      messageId: "poll123",
      toJid: "1555@s.whatsapp.net",
    });
    expect(sendPoll).toHaveBeenCalledWith("+1555", {
      question: "Lunch?",
      options: ["Pizza", "Sushi"],
      maxSelections: 2,
      durationSeconds: undefined,
      durationHours: undefined,
    });
  });

  it("rejects polls without an accepted provider message key", async () => {
    sendPoll.mockResolvedValueOnce({
      kind: "poll",
      messageId: "unknown",
      keys: [],
      providerAccepted: false,
    });

    await expect(
      sendPollWhatsApp(
        "+1555",
        { question: "Lunch?", options: ["Pizza", "Sushi"] },
        { verbose: false, cfg: WHATSAPP_TEST_CFG },
      ),
    ).rejects.toBeInstanceOf(PlatformMessageNotDispatchedError);

    expect(sendPoll).toHaveBeenCalledOnce();
  });

  it("returns the actual outbound poll key when Baileys resolves a LID target", async () => {
    sendPoll.mockResolvedValueOnce({
      kind: "poll",
      messageId: "poll-lid",
      keys: [
        {
          id: "poll-lid",
          remoteJid: "123456789@lid",
          fromMe: true,
        },
      ],
      providerAccepted: true,
    });

    await expect(
      sendPollWhatsApp(
        "+1555",
        { question: "Lunch?", options: ["Pizza", "Sushi"] },
        { verbose: false, cfg: WHATSAPP_TEST_CFG },
      ),
    ).resolves.toEqual({
      messageId: "poll-lid",
      toJid: "123456789@lid",
    });
  });

  it("checks send readiness before sending direct polls", async () => {
    const assertSendReady = vi.fn(async () => {
      throw new Error("WhatsApp reachout timelock is active");
    });
    hoisted.controllerListeners.set("default", {
      assertSendReady,
      sendComposingTo,
      sendMessage,
      sendPoll,
      sendReaction,
    });

    await expect(
      sendPollWhatsApp(
        "+1555",
        { question: "Lunch?", options: ["Pizza", "Sushi"] },
        { verbose: false, cfg: WHATSAPP_TEST_CFG },
      ),
    ).rejects.toThrow("WhatsApp reachout timelock is active");

    expect(assertSendReady).toHaveBeenCalledWith("+1555");
    expect(sendPoll).not.toHaveBeenCalled();
  });

  it("redacts recipients and poll text in outbound logs", async () => {
    const logPath = path.join(os.tmpdir(), `openclaw-outbound-${crypto.randomUUID()}.log`);
    setLoggerOverride({ level: "trace", file: logPath });

    await sendPollWhatsApp(
      "+1555",
      { question: "Lunch?", options: ["Pizza", "Sushi"], maxSelections: 1 },
      { verbose: false, cfg: WHATSAPP_TEST_CFG },
    );

    const redactedTarget = redactIdentifier("+1555");
    const redactedJid = redactIdentifier("1555@s.whatsapp.net");
    let content = "";
    await vi.waitFor(
      () => {
        content = fsSync.existsSync(logPath) ? fsSync.readFileSync(logPath, "utf-8") : "";
        expect(content).toContain(redactedTarget);
        expect(content).toContain(redactedJid);
        expect(content).toContain("sent poll");
      },
      { timeout: 2_000, interval: 5 },
    );

    expect(content).not.toContain(`"to":"+1555"`);
    expect(content).not.toContain(`"jid":"1555@s.whatsapp.net"`);
    expect(content).not.toContain("Lunch?");
  });

  it("sends reactions via active listener", async () => {
    await sendReactionWhatsApp("1555@s.whatsapp.net", "msg123", "✅", {
      verbose: false,
      cfg: WHATSAPP_TEST_CFG,
      fromMe: false,
    });
    expect(sendReaction).toHaveBeenCalledWith(
      "1555@s.whatsapp.net",
      "msg123",
      "✅",
      false,
      undefined,
    );
  });
});
