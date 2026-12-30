// Msteams tests cover personal-chat media identifier routing.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../runtime-api.js";
import type { resolveMSTeamsInboundMedia } from "./inbound-media.js";
import "./message-handler-mock-support.test-support.js";

const inboundMediaMockState = vi.hoisted(() => ({
  resolve: vi.fn<typeof resolveMSTeamsInboundMedia>(),
}));

vi.mock("./inbound-media.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./inbound-media.js")>();
  // resolveMSTeamsInboundMediaForDispatch calls resolveMSTeamsInboundMedia as
  // a same-module reference, which bypasses a mocked export of the latter.
  // Mock the former (the export message-handler.ts actually calls) instead,
  // reusing the real, pure post-processing helpers so every assertion below
  // still sees the same shape the production code produces.
  const { buildMSTeamsMediaPayload, resolveMSTeamsInboundAttachmentPresentation } =
    await import("../attachments.js");
  return {
    ...actual,
    resolveMSTeamsInboundMedia: inboundMediaMockState.resolve,
    resolveMSTeamsInboundMediaForDispatch: async (
      params: Parameters<typeof actual.resolveMSTeamsInboundMediaForDispatch>[0],
    ) => {
      const { body, mediaPlaceholder, expectedMediaCount, ...mediaParams } = params;
      const { media: mediaList, failures: mediaFailures } =
        await inboundMediaMockState.resolve(mediaParams);
      const resolvedMedia = mediaList.filter((media) => Boolean(media.path));
      const mediaPayload = buildMSTeamsMediaPayload(
        resolvedMedia.map((media) => ({ path: media.path, contentType: media.contentType })),
        mediaFailures,
      );
      const materializedMediaPlaceholder = resolveMSTeamsInboundAttachmentPresentation(
        resolvedMedia.map((media) => ({ contentType: media.contentType, name: media.path })),
      ).placeholder;
      const agentBody = actual.resolveMSTeamsInboundMediaBody({
        body,
        mediaPlaceholder,
        materializedMediaPlaceholder,
        expectedMediaCount,
        mediaCount: resolvedMedia.length,
      });
      return { agentBody, mediaPayload };
    },
  };
});

import { createMSTeamsMessageHandler } from "./message-handler.js";
import { buildChannelActivity, createMessageHandlerDeps } from "./message-handler.test-support.js";

const cfg = {
  channels: { msteams: { dmPolicy: "open", allowFrom: ["*"] } },
} as OpenClawConfig;

function buildPersonalAttachmentActivity() {
  return buildChannelActivity({
    text: "please inspect this file",
    conversation: { id: "a:bot-framework-dm", conversationType: "personal" },
    channelData: {},
    attachments: [
      {
        contentType: "text/html",
        content: '<div><attachment id="attachment-1"></attachment></div>',
      },
    ],
    entities: [],
  });
}

function firstInboundMediaParams(): Record<string, unknown> {
  const [call] = inboundMediaMockState.resolve.mock.calls;
  if (!call?.[0] || typeof call[0] !== "object") {
    throw new Error("expected inbound media parameters");
  }
  return call[0] as Record<string, unknown>;
}

describe("msteams personal media identifier routing", () => {
  beforeEach(() => {
    inboundMediaMockState.resolve.mockReset();
    inboundMediaMockState.resolve.mockResolvedValue({ media: [], failures: [] });
  });

  it("preserves the raw Bot Framework ID for personal attachment recovery", async () => {
    const { deps } = createMessageHandlerDeps(cfg);
    const handler = createMSTeamsMessageHandler(deps);

    await handler({
      activity: buildPersonalAttachmentActivity(),
      sendActivity: vi.fn(async () => undefined),
    } as unknown as Parameters<typeof handler>[0]);

    const params = firstInboundMediaParams();
    expect(params).toMatchObject({ conversationId: "a:bot-framework-dm" });
    expect(params).not.toHaveProperty("graphChatId");
  });
});
