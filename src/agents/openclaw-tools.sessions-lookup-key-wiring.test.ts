// Regression coverage for ENG-23854: sessions_list, sessions_search, and the
// sessions management tool must receive the raw policy agentSessionKey, not
// a value collapsed toward runSessionKey. All three use effectiveRequesterKey
// (derived only from agentSessionKey) to gate spawned-session visibility, and
// a spawned child's `spawnedBy` row is always stamped from the spawning
// caller's raw agentSessionKey (never its runSessionKey) -- see
// subagent-spawn.ts's spawnedByKey. A sandboxed caller whose runSessionKey
// differs from its agentSessionKey would otherwise see zero of its own
// spawned sessions.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import { createOpenClawTools } from "./openclaw-tools.js";

const hoisted = vi.hoisted(() => ({
  listOpts: [] as Array<{ agentSessionKey?: string }>,
  searchOpts: [] as Array<{ agentSessionKey?: string }>,
  sessionsToolOpts: [] as Array<{ agentSessionKey?: string }>,
}));

vi.mock("./tools/sessions-list-tool.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./tools/sessions-list-tool.js")>();
  return {
    ...actual,
    createSessionsListTool: (opts?: { agentSessionKey?: string }) => {
      hoisted.listOpts.push(opts ?? {});
      return actual.createSessionsListTool(opts);
    },
  };
});

vi.mock("./tools/sessions-search-tool.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./tools/sessions-search-tool.js")>();
  return {
    ...actual,
    createSessionsSearchTool: (opts?: { agentSessionKey?: string }) => {
      hoisted.searchOpts.push(opts ?? {});
      return actual.createSessionsSearchTool(opts);
    },
  };
});

vi.mock("./tools/sessions-tool.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./tools/sessions-tool.js")>();
  return {
    ...actual,
    createSessionsTool: (opts?: { agentSessionKey?: string }) => {
      hoisted.sessionsToolOpts.push(opts ?? {});
      return actual.createSessionsTool(opts);
    },
  };
});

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
});
