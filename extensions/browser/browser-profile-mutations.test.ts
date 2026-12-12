// Browser Profile Mutations facade tests.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "./src/config/config.js";

const createBrowserProfileConfigMock = vi.hoisted(() => vi.fn());
const deleteBrowserProfileConfigMock = vi.hoisted(() => vi.fn());
const getRuntimeConfigMock = vi.hoisted(() => vi.fn(() => ({})));
const getRuntimeConfigSourceSnapshotMock = vi.hoisted(() =>
  vi.fn<() => OpenClawConfig | null>(() => null),
);

vi.mock("./src/browser/config-mutations.js", () => ({
  createBrowserProfileConfig: createBrowserProfileConfigMock,
  deleteBrowserProfileConfig: deleteBrowserProfileConfigMock,
}));

vi.mock("./src/config/config.js", () => ({
  getRuntimeConfig: getRuntimeConfigMock,
  getRuntimeConfigSourceSnapshot: getRuntimeConfigSourceSnapshotMock,
}));

import {
  registerRemoteCdpBrowserProfile,
  unregisterRemoteCdpBrowserProfile,
} from "./browser-profile-mutations.js";

describe("registerRemoteCdpBrowserProfile", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("rejects a malformed cdpUrl before touching config", async () => {
    const result = await registerRemoteCdpBrowserProfile({
      name: "handoff-example.com",
      cdpUrl: "wss://example.com:0",
    });
    expect(result.ok).toBe(false);
    expect(deleteBrowserProfileConfigMock).not.toHaveBeenCalled();
    expect(createBrowserProfileConfigMock).not.toHaveBeenCalled();
  });

  it("replaces atomically (replaceExisting: true) instead of deleting first, to support replace-on-reattach", async () => {
    createBrowserProfileConfigMock.mockResolvedValue({ cdpUrl: "wss://proxy.example/cdp" });

    const result = await registerRemoteCdpBrowserProfile({
      name: "handoff-example.com",
      cdpUrl: "wss://proxy.example/cdp",
    });

    expect(result).toStrictEqual({ ok: true, name: "handoff-example.com" });
    expect(deleteBrowserProfileConfigMock).not.toHaveBeenCalled();
    expect(createBrowserProfileConfigMock).toHaveBeenCalledWith(
      expect.objectContaining({ name: "handoff-example.com", replaceExisting: true }),
    );
  });

  it("leaves the existing profile untouched when the replacement mutation fails", async () => {
    createBrowserProfileConfigMock.mockRejectedValue(new Error("boom"));

    const result = await registerRemoteCdpBrowserProfile({
      name: "handoff-example.com",
      cdpUrl: "wss://proxy.example/cdp",
    });

    expect(result).toStrictEqual({ ok: false, error: "boom" });
    // No compensating delete on failure: createBrowserProfileConfig's own
    // mutateConfigFile call never wrote anything, so nothing needs undoing.
    expect(deleteBrowserProfileConfigMock).not.toHaveBeenCalled();
  });
});

describe("unregisterRemoteCdpBrowserProfile", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getRuntimeConfigMock.mockReturnValue({});
    getRuntimeConfigSourceSnapshotMock.mockReturnValue(null);
  });

  it("delegates to deleteBrowserProfileConfig with the persisted profile as expected", async () => {
    const persisted = { cdpUrl: "wss://proxy.example/cdp" };
    getRuntimeConfigSourceSnapshotMock.mockReturnValue({
      browser: { profiles: { "handoff-example.com": persisted } },
    });

    await unregisterRemoteCdpBrowserProfile("handoff-example.com");

    expect(deleteBrowserProfileConfigMock).toHaveBeenCalledWith({
      name: "handoff-example.com",
      expected: persisted,
    });
  });

  it("is a no-op when no persisted profile exists under that name", async () => {
    await unregisterRemoteCdpBrowserProfile("handoff-example.com");
    expect(deleteBrowserProfileConfigMock).not.toHaveBeenCalled();
  });

  it("drives the remote browser with Playwright over CDP, attach-only, not through the Chrome MCP existing-session bridge", async () => {
    createBrowserProfileConfigMock.mockClear();
    createBrowserProfileConfigMock.mockResolvedValue({ cdpUrl: "wss://proxy.example/cdp" });

    await registerRemoteCdpBrowserProfile({
      name: "handoff-example.com",
      cdpUrl: "wss://proxy.example/cdp",
    });

    expect(createBrowserProfileConfigMock).toHaveBeenCalledWith(
      expect.objectContaining({ driver: "openclaw", attachOnly: true }),
    );
  });
});
