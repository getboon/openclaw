// Msteams tests cover message handler media recovery behavior.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../runtime-api.js";
import type { resolveMSTeamsInboundMedia } from "./inbound-media.js";
// Preserve module setup before modules that consume it.
// oxfmt-ignore
import { getRuntimeApiMockState } from "./message-handler-mock-support.test-support.js";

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

const runtimeApiMockState = getRuntimeApiMockState();
const taglessHtmlAttachment = {
  contentType: "text/html",
  content: "<div><at>Bot</at></div>",
};

function firstDispatchedContext(): Record<string, unknown> {
  const call = runtimeApiMockState.dispatchReplyWithBufferedBlockDispatcher.mock.calls[0];
  const params = call?.[0] as { ctx?: unknown } | undefined;
  if (!params?.ctx || typeof params.ctx !== "object") {
    throw new Error("expected dispatched Teams context");
  }
  return params.ctx as Record<string, unknown>;
}

describe("msteams message handler Graph media recovery", () => {
  const cfg = {
    channels: {
      msteams: { groupPolicy: "open", requireMention: false, graphMediaFallback: true },
    },
  } as OpenClawConfig;

  beforeEach(() => {
    inboundMediaMockState.resolve.mockReset();
    runtimeApiMockState.dispatchReplyWithBufferedBlockDispatcher.mockClear();
  });

  it.each([
    {
      label: "channel",
      conversation: { id: "19:channel@thread.tacv2", conversationType: "channel" },
      channelData: {
        team: { id: "19:team@thread.skype" },
        channel: { id: "19:channel@thread.tacv2" },
      },
    },
    {
      label: "group chat",
      conversation: { id: "19:group@thread.v2", conversationType: "groupChat" },
      channelData: {},
    },
  ])(
    "dispatches a tagless $label file with instruction text after Graph recovery",
    async (entry) => {
      inboundMediaMockState.resolve.mockResolvedValue({
        media: [
          {
            path: "/tmp/from-graph.pdf",
            contentType: "application/pdf",
            kind: "document",
          },
        ],
        failures: [],
      });
      const { deps, getTeamDetails } = createMessageHandlerDeps(cfg);
      const handler = createMSTeamsMessageHandler(deps);

      await handler({
        activity: buildChannelActivity({
          text: "<at>Bot</at> Describe the attached image file",
          conversation: entry.conversation,
          channelData: entry.channelData,
          attachments: [taglessHtmlAttachment],
        }),
        getTeamDetails,
        sendActivity: vi.fn(async () => undefined),
      } as unknown as Parameters<typeof handler>[0]);

      expect(inboundMediaMockState.resolve).toHaveBeenCalledTimes(1);
      expect(getTeamDetails).toHaveBeenCalledTimes(entry.label === "channel" ? 1 : 0);
      expect(inboundMediaMockState.resolve).toHaveBeenCalledWith(
        expect.objectContaining({
          graphMediaFallback: true,
          teamAadGroupId: undefined,
          resolveTeamAadGroupId: expect.any(Function),
        }),
      );
      expect(runtimeApiMockState.dispatchReplyWithBufferedBlockDispatcher).toHaveBeenCalledTimes(1);
      expect(firstDispatchedContext()).toMatchObject({
        BodyForAgent: "Describe the attached image file",
        media: [
          expect.objectContaining({
            path: "/tmp/from-graph.pdf",
            contentType: "application/pdf",
            kind: "document",
          }),
        ],
        NativeChannelId:
          entry.label === "channel" ? "team-aad-group/19:channel@thread.tacv2" : undefined,
      });
    },
  );

  it("keeps explicit attachment markers working without the opt-in fallback", async () => {
    inboundMediaMockState.resolve.mockResolvedValue({
      media: [
        {
          path: "/tmp/explicit.pdf",
          contentType: "application/pdf",
          kind: "document",
        },
      ],
      failures: [],
    });
    const defaultCfg = {
      channels: { msteams: { groupPolicy: "open", requireMention: false } },
    } as OpenClawConfig;
    const { deps, getTeamDetails } = createMessageHandlerDeps(defaultCfg);
    const handler = createMSTeamsMessageHandler(deps);

    await handler({
      activity: buildChannelActivity({
        text: "<at>Bot</at>",
        channelData: {
          team: { id: "19:team@thread.skype", aadGroupId: "team-aad" },
          channel: { id: "19:channel@thread.tacv2" },
        },
        attachments: [
          {
            contentType: "text/html",
            content: '<div><attachment id="file-1"></attachment></div>',
          },
        ],
      }),
      getTeamDetails,
      sendActivity: vi.fn(async () => undefined),
    } as unknown as Parameters<typeof handler>[0]);

    // Boon fork default-on (graph-fallback-default.ts): an unset config key
    // still resolves to `true` fleet-wide, unlike upstream's opt-in `false`.
    expect(inboundMediaMockState.resolve).toHaveBeenCalledWith(
      expect.objectContaining({ graphMediaFallback: true }),
    );
    expect(firstDispatchedContext()).toMatchObject({
      BodyForAgent: "",
      media: [
        expect.objectContaining({
          path: "/tmp/explicit.pdf",
          contentType: "application/pdf",
          kind: "document",
        }),
      ],
    });
  });

  it("does not dispatch or enqueue a ghost event when Graph recovery is empty", async () => {
    inboundMediaMockState.resolve.mockResolvedValue({ media: [], failures: [] });
    const { deps, enqueueSystemEvent, getTeamDetails } = createMessageHandlerDeps(cfg);
    const handler = createMSTeamsMessageHandler(deps);

    await handler({
      activity: buildChannelActivity({
        text: "<at>Bot</at>",
        channelData: {
          team: { id: "19:team@thread.skype", aadGroupId: "team-aad" },
          channel: { id: "19:channel@thread.tacv2" },
        },
        attachments: [taglessHtmlAttachment],
      }),
      getTeamDetails,
      sendActivity: vi.fn(async () => undefined),
    } as unknown as Parameters<typeof handler>[0]);

    expect(inboundMediaMockState.resolve).toHaveBeenCalledTimes(1);
    expect(getTeamDetails).not.toHaveBeenCalled();
    expect(runtimeApiMockState.dispatchReplyWithBufferedBlockDispatcher).not.toHaveBeenCalled();
    expect(enqueueSystemEvent).not.toHaveBeenCalled();
  });

  it("dispatches the exact unavailable notice for a Graph-discovered failed attachment", async () => {
    inboundMediaMockState.resolve.mockResolvedValue({
      media: [{ kind: "document" }],
      failures: [],
    });
    const { deps, getTeamDetails } = createMessageHandlerDeps(cfg);
    const handler = createMSTeamsMessageHandler(deps);

    await handler({
      activity: buildChannelActivity({
        text: "<at>Bot</at>",
        channelData: {
          team: { id: "19:team@thread.skype", aadGroupId: "team-aad" },
          channel: { id: "19:channel@thread.tacv2" },
        },
        attachments: [taglessHtmlAttachment],
      }),
      getTeamDetails,
      sendActivity: vi.fn(async () => undefined),
    } as unknown as Parameters<typeof handler>[0]);

    expect(firstDispatchedContext()).toMatchObject({
      BodyForAgent: "[msteams attachment unavailable]",
      media: [expect.objectContaining({ kind: "document" })],
    });
  });

  it("keeps ordinary text when the Teams API cannot resolve the channel AAD group ID", async () => {
    inboundMediaMockState.resolve.mockResolvedValue({ media: [], failures: [] });
    const getTeamDetails = vi.fn(async () => {
      throw new Error("Teams API unavailable");
    });
    const { deps } = createMessageHandlerDeps(cfg, { getTeamDetails });
    const handler = createMSTeamsMessageHandler(deps);

    await handler({
      activity: buildChannelActivity({
        text: "<at>Bot</at> keep this text",
        channelData: {
          team: { id: "19:team-unresolved@thread.skype" },
          channel: { id: "19:channel@thread.tacv2" },
        },
        attachments: [taglessHtmlAttachment],
      }),
      getTeamDetails,
      sendActivity: vi.fn(async () => undefined),
    } as unknown as Parameters<typeof handler>[0]);

    expect(getTeamDetails).toHaveBeenCalledWith("19:team-unresolved@thread.skype");
    expect(inboundMediaMockState.resolve).toHaveBeenCalledWith(
      expect.objectContaining({ teamAadGroupId: undefined }),
    );
    expect(firstDispatchedContext()).toMatchObject({
      BodyForAgent: "keep this text",
      NativeChannelId: undefined,
    });
  });

  it("uses canonical Graph team and channel IDs for ordinary channel action context", async () => {
    inboundMediaMockState.resolve.mockResolvedValue({ media: [], failures: [] });
    const { deps, getTeamDetails } = createMessageHandlerDeps(cfg);
    const handler = createMSTeamsMessageHandler(deps);

    await handler({
      activity: buildChannelActivity({
        text: "ordinary channel message",
        channelData: {
          team: { id: "19:raw-team@thread.skype" },
          channel: { id: "19:channel@thread.tacv2" },
        },
        attachments: [],
      }),
      getTeamDetails,
      sendActivity: vi.fn(async () => undefined),
    } as unknown as Parameters<typeof handler>[0]);

    expect(getTeamDetails).toHaveBeenCalledWith("19:raw-team@thread.skype");
    expect(firstDispatchedContext()).toMatchObject({
      NativeChannelId: "team-aad-group/19:channel@thread.tacv2",
    });
    expect(JSON.stringify(firstDispatchedContext())).not.toContain("19:raw-team@thread.skype/");
  });

  it("does not create a ghost event for unmentioned empty HTML", async () => {
    const mentionCfg = {
      channels: { msteams: { groupPolicy: "open", requireMention: true } },
    } as OpenClawConfig;
    inboundMediaMockState.resolve.mockResolvedValue({ media: [], failures: [] });
    const { deps, enqueueSystemEvent, getTeamDetails } = createMessageHandlerDeps(mentionCfg);
    const handler = createMSTeamsMessageHandler(deps);

    await handler({
      activity: buildChannelActivity({
        text: "",
        entities: [],
        attachments: [{ contentType: "text/html", content: "<div></div>" }],
      }),
      getTeamDetails,
      sendActivity: vi.fn(async () => undefined),
    } as unknown as Parameters<typeof handler>[0]);

    expect(getTeamDetails).not.toHaveBeenCalled();
    expect(inboundMediaMockState.resolve).not.toHaveBeenCalled();
    expect(enqueueSystemEvent).not.toHaveBeenCalled();
    expect(runtimeApiMockState.dispatchReplyWithBufferedBlockDispatcher).not.toHaveBeenCalled();
  });
});
