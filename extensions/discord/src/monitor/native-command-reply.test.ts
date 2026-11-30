// Discord tests cover native command reply plugin behavior.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Container, TextDisplay } from "../internal/discord.js";
import {
  deliverDiscordInteractionReply,
  hasRenderableReplyPayload,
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
});
