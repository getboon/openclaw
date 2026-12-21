// Sessions access tests cover session-tool visibility policy resolution,
// sandbox context clamps, and agent-to-agent allow rules. Session visibility
// guard enforcement (createSessionVisibilityGuard) lives in
// sessions-access.visibility-guard.test.ts.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import {
  createAgentToAgentPolicy,
  isSessionToolsVisibilityClampedToTree,
  resolveEffectiveSessionToolsVisibility,
  resolveSandboxSessionToolsVisibility,
  resolveSessionToolsVisibility,
  resolveSessionVisibilityContext,
} from "../../plugin-sdk/session-visibility.js";
import { resolveSandboxedSessionToolContext } from "./sessions-access.js";

const loggerMocks = vi.hoisted(() => ({ logWarn: vi.fn() }));
const gatewayMocks = vi.hoisted(() => ({ callGateway: vi.fn() }));
vi.mock("../../logger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../logger.js")>()),
  logWarn: loggerMocks.logWarn,
}));
vi.mock("../../gateway/call.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../gateway/call.js")>()),
  callGateway: gatewayMocks.callGateway,
}));

beforeEach(() => {
  gatewayMocks.callGateway.mockReset();
});

function makeConfig(overrides: Partial<OpenClawConfig> = {}): OpenClawConfig {
  return overrides;
}

describe("resolveSessionToolsVisibility", () => {
  it("defaults to agent when unset or invalid", () => {
    expect(resolveSessionToolsVisibility(makeConfig())).toBe("agent");
    expect(
      resolveSessionToolsVisibility({
        tools: { sessions: { visibility: "invalid" } },
      } as unknown as OpenClawConfig),
    ).toBe("agent");
  });

  it("accepts known visibility values case-insensitively", () => {
    expect(
      resolveSessionToolsVisibility({
        tools: { sessions: { visibility: "ALL" } },
      } as unknown as OpenClawConfig),
    ).toBe("all");
  });
});

describe("resolveEffectiveSessionToolsVisibility", () => {
  it.each([undefined, "all"] as const)(
    "clamps %s visibility to tree in sandbox when sandbox visibility is spawned",
    (visibility) => {
      const cfg = makeConfig({
        tools: { sessions: { visibility } },
        agents: { defaults: { sandbox: { sessionToolsVisibility: "spawned" } } },
      });
      expect(resolveEffectiveSessionToolsVisibility({ cfg, sandboxed: true })).toBe("tree");
    },
  );

  it("preserves visibility when sandbox clamp is all", () => {
    const cfg = makeConfig({
      tools: { sessions: { visibility: "all" } },
      agents: { defaults: { sandbox: { sessionToolsVisibility: "all" } } },
    });
    expect(resolveEffectiveSessionToolsVisibility({ cfg, sandboxed: true })).toBe("all");
  });
});

// The "tree" denial message always names tools.sessions.visibility=tree as
// the cause, but a sandbox clamp can force "tree" even when the operator
// configured something else — this is what lets the message tell those two
// cases apart.
describe("isSessionToolsVisibilityClampedToTree", () => {
  it("is false outside a sandboxed session", () => {
    const cfg = {
      tools: { sessions: { visibility: "all" } },
    } as unknown as OpenClawConfig;
    expect(isSessionToolsVisibilityClampedToTree({ cfg, sandboxed: false })).toBe(false);
  });

  it("is false when the operator already configured tree", () => {
    const cfg = { tools: { sessions: { visibility: "tree" } } } as unknown as OpenClawConfig;
    expect(isSessionToolsVisibilityClampedToTree({ cfg, sandboxed: true })).toBe(false);
  });

  it("is false when the sandbox clamp itself is set to all", () => {
    const cfg = {
      tools: { sessions: { visibility: "all" } },
      agents: { defaults: { sandbox: { sessionToolsVisibility: "all" } } },
    } as unknown as OpenClawConfig;
    expect(isSessionToolsVisibilityClampedToTree({ cfg, sandboxed: true })).toBe(false);
  });

  it("is true when a sandboxed session silently overrides a configured non-tree visibility", () => {
    const cfg = { tools: { sessions: { visibility: "all" } } } as unknown as OpenClawConfig;
    expect(isSessionToolsVisibilityClampedToTree({ cfg, sandboxed: true })).toBe(true);
  });
});

describe("resolveSessionVisibilityContext", () => {
  it("combines the effective visibility and clamp flag in one call", () => {
    const cfg = { tools: { sessions: { visibility: "all" } } } as unknown as OpenClawConfig;
    expect(resolveSessionVisibilityContext({ cfg, sandboxed: true })).toEqual({
      visibility: "tree",
      clampedFromSandbox: true,
    });
    expect(resolveSessionVisibilityContext({ cfg, sandboxed: false })).toEqual({
      visibility: "all",
      clampedFromSandbox: false,
    });
  });
});

describe("sandbox session-tools context", () => {
  it("defaults sandbox visibility clamp to spawned", () => {
    expect(resolveSandboxSessionToolsVisibility(makeConfig())).toBe("spawned");
  });

  it("restricts non-subagent sandboxed sessions to spawned visibility", () => {
    const cfg = makeConfig({
      tools: { sessions: { visibility: "all" } },
      agents: { defaults: { sandbox: { sessionToolsVisibility: "spawned" } } },
    });
    const context = resolveSandboxedSessionToolContext({
      cfg,
      agentSessionKey: "agent:main:main",
      sandboxed: true,
    });

    expect(context.restrictToSpawned).toBe(true);
    expect(context.mainSessionKey).toBeUndefined();
    expect(context.requesterInternalKey).toBe("agent:main:main");
    expect(context.effectiveRequesterKey).toBe("agent:main:main");
  });

  it("does not restrict subagent sessions in sandboxed mode", () => {
    const cfg = makeConfig({
      tools: { sessions: { visibility: "all" } },
      agents: { defaults: { sandbox: { sessionToolsVisibility: "spawned" } } },
    });
    const context = resolveSandboxedSessionToolContext({
      cfg,
      agentSessionKey: "agent:main:subagent:abc",
      sandboxed: true,
    });

    expect(context.restrictToSpawned).toBe(false);
    expect(context.requesterInternalKey).toBe("agent:main:subagent:abc");
  });

  it("resolves a configured canonical main key for unsandboxed callers", () => {
    const context = resolveSandboxedSessionToolContext({
      cfg: { session: { mainKey: "work" } },
      agentSessionKey: "agent:main:work",
    });

    expect(context.mainSessionKey).toBe("agent:main:work");
  });

  it("resolves the canonical global main key from its explicit store owner", () => {
    const context = resolveSandboxedSessionToolContext({
      cfg: {
        session: { scope: "global" },
        agents: {
          ownership: "explicit",
          defaults: { sessionStore: { agentId: "ops" } },
          entries: { ops: {}, research: {} },
        },
      },
      agentSessionKey: "global",
      requesterAgentId: "ops",
    });

    expect(context.mainSessionKey).toBe("global");
  });
});

describe("createAgentToAgentPolicy", () => {
  it("denies cross-agent access when disabled", () => {
    const policy = createAgentToAgentPolicy(makeConfig());
    expect(policy.enabled).toBe(false);
    expect(policy.isAllowed("main", "main")).toBe(true);
    expect(policy.isAllowed("main", "ops")).toBe(false);
  });

  it("honors allow patterns when enabled", () => {
    const policy = createAgentToAgentPolicy(
      makeConfig({
        tools: {
          agentToAgent: {
            enabled: true,
            allow: ["ops-*", "main"],
          },
        },
      }),
    );

    expect(policy.isAllowed("ops-a", "ops-b")).toBe(true);
    expect(policy.isAllowed("main", "ops-a")).toBe(true);
    expect(policy.isAllowed("guest", "ops-a")).toBe(false);
  });

  it("matches wildcard patterns case-insensitively", () => {
    const policy = createAgentToAgentPolicy(
      makeConfig({
        tools: {
          agentToAgent: {
            enabled: true,
            allow: ["Ops-*"],
          },
        },
      }),
    );

    expect(policy.matchesAllow("ops-worker")).toBe(true);
    expect(policy.matchesAllow("OPS-WORKER")).toBe(true);
    expect(policy.matchesAllow("guest")).toBe(false);
  });

  it("keeps exact allow patterns case-sensitive", () => {
    const policy = createAgentToAgentPolicy(
      makeConfig({
        tools: {
          agentToAgent: {
            enabled: true,
            allow: ["Ops"],
          },
        },
      }),
    );

    expect(policy.matchesAllow("Ops")).toBe(true);
    expect(policy.matchesAllow("ops")).toBe(false);
  });

  it("keeps blank configured allow patterns fail-closed", () => {
    const policy = createAgentToAgentPolicy(
      makeConfig({
        tools: {
          agentToAgent: {
            enabled: true,
            allow: [" "],
          },
        },
      }),
    );

    expect(policy.matchesAllow("ops")).toBe(false);
    expect(policy.isAllowed("main", "ops")).toBe(false);
  });

  it("handles interior wildcards", () => {
    const policy = createAgentToAgentPolicy(
      makeConfig({
        tools: {
          agentToAgent: {
            enabled: true,
            allow: ["team-*-prod"],
          },
        },
      }),
    );

    expect(policy.matchesAllow("team-ops-prod")).toBe(true);
    expect(policy.matchesAllow("team-dev-prod")).toBe(true);
    expect(policy.matchesAllow("team-ops-staging")).toBe(false);
    expect(policy.matchesAllow("team-prod")).toBe(false);
  });

  it("handles multiple wildcards without polynomial backtracking", () => {
    // Allow patterns use segment matching rather than a greedy regex so
    // adversarial agent ids cannot cause slow policy checks.
    const policy = createAgentToAgentPolicy(
      makeConfig({
        tools: {
          agentToAgent: {
            enabled: true,
            allow: ["*a*b*c*d*e*"],
          },
        },
      }),
    );

    // Positive match
    expect(policy.matchesAllow("xaxbxcxdxe")).toBe(true);

    // Negative match with adversarial input that would cause O(n^k)
    // backtracking with the old `^.*a.*b.*c.*d.*e.*$` regex.
    const adversarial = "a".repeat(200) + "b".repeat(200) + "c".repeat(200) + "d".repeat(200);
    const start = performance.now();
    expect(policy.matchesAllow(adversarial)).toBe(false);
    const elapsed = performance.now() - start;
    // The old regex could take seconds; the segment matcher finishes sub-ms.
    expect(elapsed).toBeLessThan(50);
  });

  it("rejects when suffix overlaps prefix", () => {
    const policy = createAgentToAgentPolicy(
      makeConfig({
        tools: {
          agentToAgent: {
            enabled: true,
            allow: ["abc*xyz"],
          },
        },
      }),
    );

    expect(policy.matchesAllow("abcxyz")).toBe(true);
    expect(policy.matchesAllow("abc-middle-xyz")).toBe(true);
    expect(policy.matchesAllow("ab")).toBe(false);
  });

  it("treats regex syntax as literal text in wildcard patterns", () => {
    const policy = createAgentToAgentPolicy(
      makeConfig({
        tools: {
          agentToAgent: {
            enabled: true,
            allow: ["ops.[prod]*"],
          },
        },
      }),
    );

    expect(policy.matchesAllow("OPS.[PROD]-worker")).toBe(true);
    expect(policy.matchesAllow("opsXprod-worker")).toBe(false);
  });
});
