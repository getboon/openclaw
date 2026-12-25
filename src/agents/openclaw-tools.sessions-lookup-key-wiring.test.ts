// Session lookup tools must receive the raw policy key because spawned-session
// visibility is keyed by the spawning caller's agentSessionKey, not its live
// runSessionKey.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import { createOpenClawTools } from "./openclaw-tools.js";
import type { AnyAgentTool } from "./tools/common.js";

type CapturedOpts = {
  agentSessionKey?: string;
  requesterAgentIdOverride?: string;
  agentId?: string;
  runSessionKey?: string;
};

const hoisted = vi.hoisted(() => {
  const stubTool = (name: string) =>
    ({
      name,
      label: name,
      displaySummary: name,
      description: name,
      parameters: { type: "object", properties: {} },
      execute: vi.fn(),
    }) satisfies AnyAgentTool;

  return {
    stubTool,
    listOpts: [] as CapturedOpts[],
    searchOpts: [] as CapturedOpts[],
    sessionsToolOpts: [] as CapturedOpts[],
  };
});

vi.mock("./tools/sessions-list-tool.js", () => ({
  createSessionsListTool: (opts?: CapturedOpts) => {
    hoisted.listOpts.push(opts ?? {});
    return hoisted.stubTool("sessions_list");
  },
}));

vi.mock("./tools/sessions-search-tool.js", () => ({
  createSessionsSearchTool: (opts?: CapturedOpts) => {
    hoisted.searchOpts.push(opts ?? {});
    return hoisted.stubTool("sessions_search");
  },
}));

vi.mock("./tools/sessions-tool.js", () => ({
  createSessionsTool: (opts?: CapturedOpts) => {
    hoisted.sessionsToolOpts.push(opts ?? {});
    return hoisted.stubTool("sessions");
  },
}));

// Unrelated to this file's wiring: avoid the real nodes-tool's own (pre-existing,
// separate) strict agent resolution from interfering with cross-agent fixtures here.
vi.mock("./tools/nodes-tool.js", () => ({
  createNodesTool: () => hoisted.stubTool("nodes"),
}));

vi.mock("./openclaw-plugin-tools.js", () => ({
  resolveOpenClawPluginToolsForOptions: () => [],
}));

function createTestConfig(overrides?: OpenClawConfig): OpenClawConfig {
  return {
    ...overrides,
    agents: overrides?.agents ?? { entries: { main: { default: true } } },
  } as OpenClawConfig;
}

describe("sessions_list / sessions_search / sessions key wiring", () => {
  afterEach(() => {
    hoisted.listOpts.length = 0;
    hoisted.searchOpts.length = 0;
    hoisted.sessionsToolOpts.length = 0;
  });

  it("keeps the raw policy agentSessionKey distinct from a differing runSessionKey", () => {
    createOpenClawTools({
      config: createTestConfig(),
      disableMessageTool: true,
      disablePluginTools: true,
      wrapBeforeToolCallHook: false,
      agentSessionKey: "agent:main:telegram:direct:123",
      runSessionKey: "agent:main:main:run:abcde123",
    });

    expect(hoisted.listOpts).toHaveLength(1);
    expect(hoisted.listOpts[0]?.agentSessionKey).toBe("agent:main:telegram:direct:123");

    expect(hoisted.searchOpts).toHaveLength(1);
    expect(hoisted.searchOpts[0]?.agentSessionKey).toBe("agent:main:telegram:direct:123");

    expect(hoisted.sessionsToolOpts).toHaveLength(1);
    expect(hoisted.sessionsToolOpts[0]?.agentSessionKey).toBe("agent:main:telegram:direct:123");
  });

  it("derives the requester override from the policy key, not the run key, when they name different agents", () => {
    createOpenClawTools({
      config: createTestConfig({
        agents: { entries: { main: { default: true }, support: {} } },
        // Sidesteps an unrelated, pre-existing strict-resolution conflict in
        // the progress_card gate for this cross-agent fixture; out of scope here.
        tools: { updatePlan: false },
      } as OpenClawConfig),
      disableMessageTool: true,
      disablePluginTools: true,
      wrapBeforeToolCallHook: false,
      agentSessionKey: "agent:main:telegram:direct:123",
      runSessionKey: "agent:support:main:run:abcde123",
    });

    expect(hoisted.listOpts[0]?.requesterAgentIdOverride).toBe("main");
    expect(hoisted.searchOpts[0]?.agentId).toBe("main");
    expect(hoisted.sessionsToolOpts[0]?.requesterAgentIdOverride).toBe("main");
    expect(hoisted.searchOpts[0]?.runSessionKey).toBe("agent:support:main:run:abcde123");
    expect(hoisted.sessionsToolOpts[0]?.runSessionKey).toBe("agent:support:main:run:abcde123");
  });

  it("does not throw and still derives the policy-key agent when the production execution override names a different agent", () => {
    // Mirrors agent-tools.ts's production shape: requesterAgentIdOverride is
    // the run's executionAgentId (derived from runSessionKey), which can
    // legitimately name a different agent than the policy agentSessionKey.
    expect(() =>
      createOpenClawTools({
        config: createTestConfig({
          agents: { entries: { main: { default: true }, support: {} } },
          tools: { updatePlan: false },
        } as OpenClawConfig),
        disableMessageTool: true,
        disablePluginTools: true,
        wrapBeforeToolCallHook: false,
        agentSessionKey: "agent:main:telegram:direct:123",
        runSessionKey: "agent:support:main",
        requesterAgentIdOverride: "support",
      }),
    ).not.toThrow();

    expect(hoisted.listOpts[0]?.requesterAgentIdOverride).toBe("main");
    expect(hoisted.sessionsToolOpts[0]?.requesterAgentIdOverride).toBe("main");
  });
});
