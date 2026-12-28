import { describe, expect, it } from "vitest";
import {
  BOON_FORK_GRAPH_MEDIA_FALLBACK_DEFAULT,
  resolveMSTeamsGraphMediaFallback,
} from "./graph-fallback-default.js";

describe("resolveMSTeamsGraphMediaFallback (Boon fork default-on)", () => {
  it("returns the fork default (true) when the operator has not set the flag", () => {
    // Retires the host-local msteams SP-PATCH — Boon fleet uniformly needs
    // Graph fallback because upstream Bot Framework strips attachment stubs.
    expect(resolveMSTeamsGraphMediaFallback(undefined)).toBe(true);
    expect(BOON_FORK_GRAPH_MEDIA_FALLBACK_DEFAULT).toBe(true);
  });

  it("honors an explicit true override", () => {
    expect(resolveMSTeamsGraphMediaFallback(true)).toBe(true);
  });

  it("honors an explicit false override so tenants can opt out per host", () => {
    expect(resolveMSTeamsGraphMediaFallback(false)).toBe(false);
  });
});
