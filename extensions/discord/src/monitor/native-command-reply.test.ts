// Discord tests cover native command reply plugin behavior.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Container, TextDisplay } from "../internal/discord.js";
import { createDiscordLoopbackRest } from "../send.test-harness.js";
import {
  deliverDiscordInteractionReply,
  hasRenderableReplyPayload,
  settleDiscordInteractionWithoutVisibleReply,
} from "./native-command-reply.js";

const webMediaMocks = vi.hoisted(() => ({
  loadWebMedia: vi.fn(),
}));

vi.mock("openclaw/plugin-sdk/web-media", async () => {
  const actual = await vi.importActual<typeof import("openclaw/plugin-sdk/web-media")>(
    "openclaw/plugin-sdk/web-media",
  );
  // Default to the real loader so the real-filesystem workspace test below
  // exercises the actual allowed-directory check; individual tests can still
  // override with mockResolvedValueOnce/mockImplementationOnce.
  webMediaMocks.loadWebMedia.mockImplementation(actual.loadWebMedia);
  return {
    ...actual,
    loadWebMedia: (...args: Parameters<typeof actual.loadWebMedia>) =>
      webMediaMocks.loadWebMedia(...args),
  };
});

function createInteraction() {
  return {
    reply: vi.fn().mockResolvedValue({ ok: true }),
    followUp: vi.fn().mockResolvedValue({ ok: true }),
  };
}

describe("deliverDiscordInteractionReply", () => {
  it("sends component-only native command replies as follow-ups", async () => {
    const interaction = createInteraction();
    const components = [new Container([new TextDisplay("Pick a model")])];
    const payload = {
      channelData: {
        discord: {
          components,
        },
      },
    };

    expect(hasRenderableReplyPayload(payload)).toBe(true);

    await deliverDiscordInteractionReply({
      interaction: interaction as never,
      payload,
      textLimit: 2000,
      preferFollowUp: true,
      responseEphemeral: true,
      chunkMode: "length",
    });

    expect(interaction.followUp).toHaveBeenCalledWith({
      components,
      ephemeral: true,
    });
    expect(interaction.reply).not.toHaveBeenCalled();
  });

  it("sends component-only native command replies through the initial reply when not deferred", async () => {
    const interaction = createInteraction();
    const components = [new Container([new TextDisplay("Choose an action")])];

    await deliverDiscordInteractionReply({
      interaction: interaction as never,
      payload: {
        channelData: {
          discord: {
            components,
          },
        },
      },
      textLimit: 2000,
      preferFollowUp: false,
      chunkMode: "length",
    });

    expect(interaction.reply).toHaveBeenCalledWith({
      components,
    });
    expect(interaction.followUp).not.toHaveBeenCalled();
  });

  it("forwards the full mediaAccess (workspaceDir, localRoots, readFile) to loadWebMedia", async () => {
    webMediaMocks.loadWebMedia.mockResolvedValueOnce({
      buffer: Buffer.from("report"),
      fileName: "report.pdf",
    });
    const interaction = createInteraction();
    const readFile = vi.fn();

    await deliverDiscordInteractionReply({
      interaction: interaction as never,
      payload: { text: "here", mediaUrl: "projects/lazo-lodge/report.pdf" },
      mediaAccess: {
        localRoots: ["/tmp/agent-root"],
        workspaceDir: "/tmp/agent-root/workspace",
        readFile,
      },
      textLimit: 2000,
      preferFollowUp: false,
      chunkMode: "length",
    });

    expect(webMediaMocks.loadWebMedia).toHaveBeenCalledTimes(1);
    const [mediaUrl, options] = webMediaMocks.loadWebMedia.mock.calls[0] as [
      string,
      { localRoots?: readonly string[]; workspaceDir?: string; readFile?: unknown },
    ];
    expect(mediaUrl).toBe("projects/lazo-lodge/report.pdf");
    expect(options.workspaceDir).toBe("/tmp/agent-root/workspace");
    expect(options.localRoots).toEqual(["/tmp/agent-root"]);
    expect(options.readFile).toBe(readFile);
  });

  describe("relative attachment paths against a real agent workspace", () => {
    let fixtureRoot = "";
    let workspaceDir = "";
    let outsideFile = "";

    beforeAll(async () => {
      const mkdtempRoot = await fs.mkdtemp(
        path.join(os.tmpdir(), "openclaw-discord-native-reply-"),
      );
      // macOS os.tmpdir() is a /var -> /private/var symlink; realpath it so
      // the resolved path matches what the production allowed-directory
      // check (which canonicalizes paths) compares against.
      fixtureRoot = await fs.realpath(mkdtempRoot);
      workspaceDir = path.join(fixtureRoot, "workspace");
      await fs.mkdir(workspaceDir, { recursive: true });
      await fs.writeFile(path.join(workspaceDir, "estimate.pdf"), "pdf-bytes");
      outsideFile = path.join(fixtureRoot, "outside", "secret.pdf");
      await fs.mkdir(path.dirname(outsideFile), { recursive: true });
      await fs.writeFile(outsideFile, "pdf-bytes");
    });

    afterAll(async () => {
      await fs.rm(fixtureRoot, { recursive: true, force: true });
    });

    it("loads a relative path that resolves against workspaceDir", async () => {
      const interaction = createInteraction();

      await deliverDiscordInteractionReply({
        interaction: interaction as never,
        payload: { text: "here", mediaUrl: "estimate.pdf" },
        mediaAccess: { localRoots: [workspaceDir], workspaceDir },
        textLimit: 2000,
        preferFollowUp: false,
        chunkMode: "length",
      });

      expect(interaction.reply).toHaveBeenCalledTimes(1);
      const [payload] = interaction.reply.mock.calls[0] as [{ files?: Array<{ name?: string }> }];
      expect(payload.files?.map((file) => file.name)).toEqual(["estimate.pdf"]);
    });

    it("still rejects a path outside the allowed roots", async () => {
      const interaction = createInteraction();

      await expect(
        deliverDiscordInteractionReply({
          interaction: interaction as never,
          payload: { text: "here", mediaUrl: outsideFile },
          mediaAccess: { localRoots: [workspaceDir], workspaceDir },
          textLimit: 2000,
          preferFollowUp: false,
          chunkMode: "length",
        }),
      ).rejects.toThrow(/not under an allowed directory/);
    });
  });

  it.each([true, false])(
    "sends embed-only native command replies with preferFollowUp=%s",
    async (preferFollowUp) => {
      const interaction = createInteraction();
      const embeds = [{ title: "Status", description: "All systems operational" }];
      const payload = { channelData: { discord: { embeds } } };

      expect(hasRenderableReplyPayload(payload)).toBe(true);
      await expect(
        deliverDiscordInteractionReply({
          interaction: interaction as never,
          payload,
          textLimit: 2000,
          preferFollowUp,
          responseEphemeral: true,
          chunkMode: "length",
        }),
      ).resolves.toBe(true);

      const sender = preferFollowUp ? interaction.followUp : interaction.reply;
      expect(sender).toHaveBeenCalledWith({ embeds, ephemeral: true });
    },
  );

  it.each([false, true])(
    "keeps native reply embeds on the first chunk with media=%s",
    async (includeMedia) => {
      const interaction = createInteraction();
      const embeds = [{ title: "Status" }];
      if (includeMedia) {
        webMediaMocks.loadWebMedia.mockResolvedValueOnce({
          buffer: Buffer.from("image"),
          fileName: "status.png",
          contentType: "image/png",
        });
      }

      await deliverDiscordInteractionReply({
        interaction: interaction as never,
        payload: {
          text: "x".repeat(2_100),
          ...(includeMedia ? { mediaUrls: ["file:///tmp/status.png"] } : {}),
          channelData: { discord: { embeds } },
        },
        textLimit: 2000,
        preferFollowUp: false,
        chunkMode: "length",
      });

      expect(interaction.reply).toHaveBeenCalledWith(
        expect.objectContaining({ embeds, ...(includeMedia ? { files: expect.any(Array) } : {}) }),
      );
      expect(interaction.followUp).toHaveBeenCalledWith({ content: "x".repeat(100) });
    },
  );

  it("omits legacy content and embeds from native Components V2 replies", async () => {
    const interaction = createInteraction();
    const components = [{ type: 17, components: [{ type: 10, content: "Choose" }] }];

    await deliverDiscordInteractionReply({
      interaction: interaction as never,
      payload: {
        text: "legacy fallback",
        channelData: {
          discord: { components, embeds: [{ title: "legacy embed" }] },
        },
      },
      textLimit: 2000,
      preferFollowUp: false,
      chunkMode: "length",
    });

    expect(interaction.reply).toHaveBeenCalledWith({ components });
    expect(interaction.followUp).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "plural media URLs",
      media: { mediaUrls: ["file:///tmp/sticker.webp"] },
    },
    {
      name: "singular media URL after blank plural URLs",
      media: { mediaUrls: ["   "], mediaUrl: "file:///tmp/sticker.webp" },
    },
  ])(
    "sends detected WebP media across a real interaction multipart request ($name)",
    async ({ media }) => {
      const loopback = await createDiscordLoopbackRest();
      webMediaMocks.loadWebMedia.mockResolvedValueOnce({
        buffer: Buffer.from("webp"),
        fileName: "sticker.webp",
        contentType: "image/webp",
        kind: "image",
      });
      const interaction = {
        reply: vi.fn(async (data: unknown) =>
          loopback.rest.post("/interactions/123/token/callback", {
            body: { type: 4, data },
          }),
        ),
        followUp: vi.fn(),
      };

      try {
        const payload = { text: "sticker", ...media };
        expect(hasRenderableReplyPayload(payload)).toBe(true);

        await deliverDiscordInteractionReply({
          interaction: interaction as never,
          payload,
          textLimit: 2000,
          preferFollowUp: false,
          chunkMode: "length",
        });

        expect(webMediaMocks.loadWebMedia).toHaveBeenCalledWith("file:///tmp/sticker.webp", {
          localRoots: undefined,
        });
        const upload = loopback.requests.find((request) => request.method === "POST");
        expect(upload?.path).toContain("/interactions/123/token/callback");
        expect(upload?.contentType).toMatch(/^multipart\/form-data; boundary=/);
        expect(upload?.body).toContain('name="files[0]"; filename="sticker.webp"');
        expect(upload?.body).toContain("Content-Type: image/webp");
      } finally {
        await loopback.close();
      }
    },
  );
});

describe("settleDiscordInteractionWithoutVisibleReply", () => {
  it("deletes a deferred slash-command loading response", async () => {
    const interaction = {
      responseState: "deferred",
      deleteReply: vi.fn().mockResolvedValue(undefined),
    };

    await settleDiscordInteractionWithoutVisibleReply(interaction as never);

    expect(interaction.deleteReply).toHaveBeenCalledTimes(1);
  });

  it.each(["unacknowledged", "deferred-update", "replied"])(
    "does not delete an interaction in the %s state",
    async (responseState) => {
      const interaction = {
        responseState,
        deleteReply: vi.fn().mockResolvedValue(undefined),
      };

      await settleDiscordInteractionWithoutVisibleReply(interaction as never);

      expect(interaction.deleteReply).not.toHaveBeenCalled();
    },
  );
});
