// Synology Chat tests cover channel plugin behavior: target classification,
// meta, session-route messaging, capabilities, lifecycle status, config,
// security, and pairing. Outbound send/sanitize behavior and gateway
// start/stop account lifecycle live in channel.outbound-gateway.test.ts.
import { createPluginSetupWizardStatus } from "openclaw/plugin-sdk/plugin-test-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ResolvedSynologyChatAccount } from "./types.js";

const securityAccountDefaults: ResolvedSynologyChatAccount = {
  accountId: "default",
  enabled: true,
  token: "t",
  incomingUrl: "https://nas/incoming",
  webhookUrl: "https://gateway.example.com/w",
  nasHost: "h",
  webhookPath: "/w",
  webhookPathSource: "default" as const,
  dangerouslyAllowNameMatching: false,
  dangerouslyAllowInheritedWebhookPath: false,
  dmPolicy: "allowlist" as const,
  allowedUserIds: [],
  rateLimitPerMinute: 30,
  botName: "Bot",
  allowInsecureSsl: false,
};

const { preparedCapabilityUrl, prepareSynologyHostedMediaMock } = vi.hoisted(() => ({
  preparedCapabilityUrl:
    "https://gateway.example.com/w?__openclaw_synology_media_token_aaaaaaaaaaaaaaaaaaaaaaaa=secret",
  prepareSynologyHostedMediaMock: vi.fn(),
}));

vi.mock("./outbound-media.js", () => ({
  prepareSynologyHostedMedia: prepareSynologyHostedMediaMock,
  resolveSynologyHostedMediaRoute: vi.fn(() => ({
    localRoutePath: "/w/",
    publicBaseUrl: "https://gateway.example.com",
    publicRoutePath: "/w",
    publicSearch: "",
  })),
  tryHandleSynologyHostedMediaRequest: vi.fn(async () => false),
}));

function makeSecurityAccount(
  overrides: Partial<ResolvedSynologyChatAccount> = {},
): ResolvedSynologyChatAccount {
  return { ...securityAccountDefaults, ...overrides };
}

function expectIncludesSubstring(values: unknown[], text: string, severity?: string): void {
  expect(JSON.stringify(values)).toContain(text);
  if (severity) {
    expect(values).toContainEqual(expect.objectContaining({ severity }));
  }
}

const clientModule = await import("./client.js");
const gatewayRuntimeModule = await import("./gateway-runtime.js");
const mockSendMessage = vi.spyOn(clientModule, "sendMessage").mockResolvedValue(true);
const mockSendHostedFileUrl = vi
  .spyOn(clientModule, "sendHostedFileUrl")
  .mockResolvedValue({ status: "accepted" });
const registerSynologyWebhookRouteMock = vi
  .spyOn(gatewayRuntimeModule, "registerSynologyWebhookRoute")
  .mockImplementation(async () => vi.fn(async () => undefined));

vi.mock("./webhook-handler.js", () => ({
  createWebhookHandler: vi.fn(() => vi.fn()),
}));

const { synologyChatPlugin } = await import("./channel.js");
const getSynologyChatSetupStatus = createPluginSetupWizardStatus(synologyChatPlugin);

describe("synology chat target classification", () => {
  it("accepts numeric chat user ids as direct", () => {
    expect(synologyChatPlugin.messaging?.inferTargetChatType?.({ to: "42" })).toBe("direct");
    expect(synologyChatPlugin.messaging?.inferTargetChatType?.({ to: "room" })).toBeUndefined();
  });
});

describe("createSynologyChatPlugin", () => {
  beforeEach(() => {
    vi.stubEnv("SYNOLOGY_CHAT_TOKEN", "");
    vi.stubEnv("SYNOLOGY_CHAT_INCOMING_URL", "");
    mockSendMessage.mockClear();
    mockSendHostedFileUrl.mockClear();
    prepareSynologyHostedMediaMock.mockReset();
    registerSynologyWebhookRouteMock.mockClear();
    mockSendMessage.mockResolvedValue(true);
    mockSendHostedFileUrl.mockResolvedValue({ status: "accepted" });
    prepareSynologyHostedMediaMock.mockImplementation(async ({ account }) => {
      if (!account.webhookUrl) {
        throw new Error("Synology Chat attachments require webhookUrl");
      }
      return { url: preparedCapabilityUrl, cleanup: vi.fn(async () => undefined) };
    });
    registerSynologyWebhookRouteMock.mockImplementation(async () => vi.fn(async () => undefined));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe("meta", () => {
    it("has correct id and label", () => {
      const plugin = synologyChatPlugin;
      expect(plugin.meta.id).toBe("synology-chat");
      expect(plugin.meta.label).toBe("Synology Chat");
      expect(plugin.meta.docsPath).toBe("/channels/synology-chat");
    });
  });

  describe("messaging", () => {
    it("isolates stable Chat API recipients from inbound webhook identities", async () => {
      const plugin = synologyChatPlugin;
      const route = await plugin.messaging?.resolveOutboundSessionRoute?.({
        cfg: {},
        agentId: "ops",
        accountId: "work",
        target: "synology-chat:42",
      });

      expect(route).toEqual({
        sessionKey: "agent:ops:synology-chat:work:direct:chat-api-42",
        baseSessionKey: "agent:ops:synology-chat:work:direct:chat-api-42",
        recipientSessionExact: "delivery-identity",
        peer: { kind: "direct", id: "chat-api-42" },
        chatType: "direct",
        from: "synology-chat:chat-api:42",
        to: "42",
      });
    });

    it("rejects non-numeric Chat API recipients for session routing", async () => {
      const plugin = synologyChatPlugin;
      const route = await plugin.messaging?.resolveOutboundSessionRoute?.({
        cfg: {},
        agentId: "ops",
        target: "synology-chat:alice",
      });

      expect(route).toBeNull();
    });

    it("canonicalizes safe Chat API recipient IDs", async () => {
      const plugin = synologyChatPlugin;
      const route = await plugin.messaging?.resolveOutboundSessionRoute?.({
        cfg: {},
        agentId: "ops",
        target: "synology_chat:+00042",
      });

      expect(route).toMatchObject({
        sessionKey: "agent:ops:synology-chat:default:direct:chat-api-42",
        peer: { kind: "direct", id: "chat-api-42" },
        to: "42",
      });
    });

    it("rejects Chat API recipient IDs beyond the safe integer range", async () => {
      const plugin = synologyChatPlugin;
      const route = await plugin.messaging?.resolveOutboundSessionRoute?.({
        cfg: {},
        agentId: "ops",
        target: "9007199254740992",
      });

      expect(route).toBeNull();
    });
  });

  describe("capabilities", () => {
    it("supports direct chat with media", () => {
      const plugin = synologyChatPlugin;
      expect(plugin.capabilities.chatTypes).toEqual(["direct"]);
      expect(plugin.capabilities.media).toBe(true);
      expect(plugin.capabilities.threads).toBe(false);
    });
  });

  it("projects lifecycle through the computed status adapter", async () => {
    const cfg = {
      channels: {
        "synology-chat": {
          token: "test-token",
          incomingUrl: "https://nas/incoming",
          webhookUrl: "https://gateway.example.com/webhook/synology?proxy-token=redacted",
        },
      },
    };
    const account = synologyChatPlugin.config.resolveAccount(cfg, "default");

    const snapshot = await synologyChatPlugin.status?.buildAccountSnapshot?.({
      account,
      cfg,
      runtime: { accountId: "default", lifecycle: "ready" },
    });

    expect(snapshot).toMatchObject({
      accountId: "default",
      configured: true,
      lifecycle: "ready",
      webhookPath: "/webhook/synology",
      attachmentsReady: true,
    });
    expect(snapshot).not.toHaveProperty("webhookUrl");
  });

  it.each([
    "http://gateway.example.com/webhook/synology",
    "https://gateway.example.com/webhook/synology#fragment",
    "https://gateway.example.com/webhook/synology?__openclaw_synology_media_token_fixture=value",
  ])("reports attachments unready when webhookUrl is invalid: %s", async (webhookUrl) => {
    const cfg = {
      channels: {
        "synology-chat": {
          token: "test-token",
          incomingUrl: "https://nas/incoming",
          webhookUrl,
        },
      },
    };
    const account = synologyChatPlugin.config.resolveAccount(cfg, "default");

    const snapshot = await synologyChatPlugin.status?.buildAccountSnapshot?.({
      account,
      cfg,
      runtime: { accountId: "default", lifecycle: "ready" },
    });

    expect(snapshot).toMatchObject({ configured: true, attachmentsReady: false });
  });

  describe("config", () => {
    it("listAccountIds includes default and named accounts when configured", () => {
      const plugin = synologyChatPlugin;
      const result = plugin.config.listAccountIds({
        channels: {
          "synology-chat": {
            token: "base-token",
            accounts: {
              office: { token: "office-token" },
            },
          },
        },
      });
      expect(result).toEqual(["default", "office"]);
    });

    it("resolveAccount merges account overrides with base config defaults", () => {
      const cfg = {
        channels: {
          "synology-chat": {
            token: "base-token",
            incomingUrl: "https://nas/base",
            nasHost: "nas-base",
            allowedUserIds: ["base-user"],
            rateLimitPerMinute: 45,
            botName: "Base Bot",
            accounts: {
              office: {
                token: "office-token",
                allowInsecureSsl: true,
              },
            },
          },
        },
      };
      const plugin = synologyChatPlugin;
      const account = plugin.config.resolveAccount(cfg, "office");
      expect(account.accountId).toBe("office");
      expect(account.token).toBe("office-token");
      expect(account.incomingUrl).toBe("https://nas/base");
      expect(account.nasHost).toBe("nas-base");
      expect(account.allowedUserIds).toEqual(["base-user"]);
      expect(account.rateLimitPerMinute).toBe(45);
      expect(account.botName).toBe("Base Bot");
      expect(account.allowInsecureSsl).toBe(true);
    });

    it("defaultAccountId returns 'default'", () => {
      const plugin = synologyChatPlugin;
      expect(plugin.config.defaultAccountId?.({})).toBe("default");
    });

    it("setup status honors the selected named account", async () => {
      const status = await getSynologyChatSetupStatus({
        cfg: {
          channels: {
            "synology-chat": {
              accounts: {
                ops: {
                  token: "ops-token",
                  incomingUrl: "https://nas/ops",
                },
                work: {
                  token: "work-token",
                },
              },
            },
          },
        },
        accountOverrides: {
          "synology-chat": "work",
        },
      });

      expect(status.configured).toBe(false);
      expect(status.statusLines).toEqual([
        "Synology Chat: needs token + incoming webhook",
        "Accounts: 2",
      ]);
    });

    it("formats allowFrom entries through the shared adapter", () => {
      const plugin = synologyChatPlugin;
      expect(
        plugin.config.formatAllowFrom?.({
          cfg: {},
          allowFrom: ["  USER1  ", 42],
        }),
      ).toEqual(["user1", "42"]);
    });
  });

  describe("security", () => {
    it("resolveDmPolicy returns policy, allowFrom, normalizeEntry", () => {
      const plugin = synologyChatPlugin;
      const account = {
        accountId: "default",
        enabled: true,
        token: "t",
        incomingUrl: "u",
        webhookUrl: "https://gateway.example.com/w",
        nasHost: "h",
        webhookPath: "/w",
        webhookPathSource: "default" as const,
        dangerouslyAllowNameMatching: false,
        dangerouslyAllowInheritedWebhookPath: false,
        dmPolicy: "allowlist" as const,
        allowedUserIds: ["user1"],
        rateLimitPerMinute: 30,
        botName: "Bot",
        allowInsecureSsl: true,
      };
      const result = plugin.security.resolveDmPolicy({ cfg: {}, account });
      if (!result) {
        throw new Error("resolveDmPolicy returned null");
      }
      expect(result.policy).toBe("allowlist");
      expect(result.allowFrom).toEqual(["user1"]);
      expect(result.normalizeEntry?.("  USER1  ")).toBe("user1");
    });
  });

  describe("pairing", () => {
    it("normalizes entries and notifies approved users", async () => {
      const plugin = synologyChatPlugin;
      expect(plugin.pairing.idLabel).toBe("synologyChatUserId");
      const normalize = plugin.pairing.normalizeAllowEntry;
      const notifyApproval = plugin.pairing.notifyApproval;
      if (!normalize || !notifyApproval) {
        throw new Error("synology-chat pairing helpers unavailable");
      }
      expect(normalize("  USER1  ")).toBe("user1");

      await notifyApproval({
        cfg: {
          channels: {
            "synology-chat": {
              token: "t",
              incomingUrl: "https://nas/incoming",
              webhookUrl: "https://gateway.example.com/w",
              allowInsecureSsl: true,
            },
          },
        },
        id: "USER1",
      });

      expect(mockSendMessage).toHaveBeenCalledWith(
        "https://nas/incoming",
        "OpenClaw: your access has been approved.",
        "USER1",
        true,
      );
    });
  });

  describe("security.collectWarnings", () => {
    function makeSharedWebhookConfig(alertsOverrides: Record<string, unknown> = {}) {
      return {
        channels: {
          "synology-chat": {
            token: "base-token",
            webhookPath: "/webhook/shared",
            webhookUrl: "https://gateway.example.com/webhook/shared",
            accounts: {
              alerts: {
                token: "alerts-token",
                incomingUrl: "https://nas/alerts",
                dmPolicy: "allowlist",
                allowedUserIds: ["123"],
                ...alertsOverrides,
              },
            },
          },
        },
      };
    }

    it("warns when token is missing", () => {
      const plugin = synologyChatPlugin;
      const account = makeSecurityAccount({ token: "" });
      const warnings = plugin.security.collectWarnings({ cfg: {}, account });
      expectIncludesSubstring(warnings, "token");
    });

    it("warns when allowInsecureSsl is true", () => {
      const plugin = synologyChatPlugin;
      const account = makeSecurityAccount({ allowInsecureSsl: true });
      const warnings = plugin.security.collectWarnings({ cfg: {}, account });
      expectIncludesSubstring(warnings, "SSL");
    });

    it("warns when dangerous name matching is enabled", () => {
      const plugin = synologyChatPlugin;
      const account = makeSecurityAccount({ dangerouslyAllowNameMatching: true });
      const warnings = plugin.security.collectWarnings({ cfg: {}, account });
      expectIncludesSubstring(warnings, "dangerouslyAllowNameMatching");
    });

    it("warns when inherited shared webhookPath is dangerously re-enabled", () => {
      const plugin = synologyChatPlugin;
      const account = makeSecurityAccount({
        accountId: "alerts",
        webhookPathSource: "inherited-base",
        dangerouslyAllowInheritedWebhookPath: true,
      });
      const warnings = plugin.security.collectWarnings({ cfg: {}, account });
      expectIncludesSubstring(warnings, "dangerouslyAllowInheritedWebhookPath=true");
    });

    it("warns when dmPolicy is open", () => {
      const plugin = synologyChatPlugin;
      const account = makeSecurityAccount({ dmPolicy: "open", allowedUserIds: ["*"] });
      const warnings = plugin.security.collectWarnings({ cfg: {}, account });
      expectIncludesSubstring(warnings, "open", "critical");
    });

    it("warns when dmPolicy is open and allowedUserIds is empty", () => {
      const plugin = synologyChatPlugin;
      const account = makeSecurityAccount({ dmPolicy: "open", allowedUserIds: [] });
      const warnings = plugin.security.collectWarnings({ cfg: {}, account });
      expectIncludesSubstring(warnings, "empty allowedUserIds", "critical");
    });

    it("warns when dmPolicy is allowlist and allowedUserIds is empty", () => {
      const plugin = synologyChatPlugin;
      const account = makeSecurityAccount();
      const warnings = plugin.security.collectWarnings({ cfg: {}, account });
      expectIncludesSubstring(warnings, "empty allowedUserIds", "critical");
    });

    it("warns when named multi-account routes inherit a shared webhookPath", () => {
      const plugin = synologyChatPlugin;
      const cfg = makeSharedWebhookConfig();
      const account = plugin.config.resolveAccount(cfg, "alerts");
      const warnings = plugin.security.collectWarnings({ cfg, account });
      expectIncludesSubstring(warnings, "must set an explicit webhookPath");
    });

    it("warns when enabled accounts share the same exact webhookPath", () => {
      const plugin = synologyChatPlugin;
      const base = makeSharedWebhookConfig({ webhookPath: "/webhook/shared" }).channels[
        "synology-chat"
      ];
      const cfg = {
        channels: {
          "synology-chat": {
            ...base,
            incomingUrl: "https://nas/default",
            dmPolicy: "allowlist",
            allowedUserIds: ["123"],
          },
        },
      };
      const account = plugin.config.resolveAccount(cfg, "alerts");
      const warnings = plugin.security.collectWarnings({ cfg, account });
      expectIncludesSubstring(warnings, "conflicts on webhookPath");
    });

    it("warns when enabled accounts share the same public webhookUrl", () => {
      const plugin = synologyChatPlugin;
      const cfg = makeSharedWebhookConfig({
        webhookPath: "/webhook/alerts",
        webhookUrl: "https://gateway.example.com/synology?a=1&b=2",
      });
      cfg.channels["synology-chat"].webhookUrl = "https://gateway.example.com/synology?b=2&a=1";
      const account = plugin.config.resolveAccount(cfg, "alerts");
      const warnings = plugin.security.collectWarnings({ cfg, account });
      expectIncludesSubstring(warnings, "conflicts on webhookUrl", "critical");
    });

    it("returns no warnings for fully configured account", () => {
      const plugin = synologyChatPlugin;
      const account = makeSecurityAccount({ allowedUserIds: ["user1"] });
      const warnings = plugin.security.collectWarnings({ cfg: {}, account });
      expect(warnings).toHaveLength(0);
    });
  });
});
