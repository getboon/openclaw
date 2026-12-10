// Proves the real dispatchGatewayMethodInProcess scope-pinning path end to end
// (#59428): an unpinned scope-less dispatch is rejected while the spawn's own
// pinned dispatch succeeds through the actual in-process Gateway plumbing.
import os from "node:os";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { createInternalAgentTurnFacade } from "../../../gateway/agent-turn/internal-facade.js";
import type { GatewayRequestContext } from "../../../gateway/server-methods/types.js";
import type { withPluginRuntimeGatewayRequestScope } from "../../../plugins/runtime/gateway-request-scope.js";
import {
  createSubagentSpawnTestConfig,
  loadSubagentSpawnModuleForTest,
} from "./subagent-spawn.test-helpers.js";

// The facade routes "agent" through createAgentTurnService.startTurn (the new agent-turn
// pipeline), not the old flat method-registry handler, so that is the seam to stub — see
// gateway/agent-turn/internal-facade.test.ts for the same pattern.
const startTurn = vi.hoisted(() => vi.fn());

vi.doMock("../../../gateway/agent-turn/agent-turn-service.js", () => ({
  createAgentTurnService: () => ({ startTurn, waitForTurn: vi.fn() }),
}));

vi.doMock("../../../gateway/agent-turn/agent-request-preflight.js", () => ({
  prepareAgentRequestPreflight: ({ request }: { request: unknown }) => ({ request }),
}));

type SpawnSubagentDirect = typeof import("./subagent-spawn.js").spawnSubagentDirect;
type ServerPluginsModule = typeof import("../../../gateway/server-plugins.js");
type GatewayRequestScopeModule = typeof import("../../../plugins/runtime/gateway-request-scope.js");

let spawnSubagentDirect: SpawnSubagentDirect;
let serverPlugins: ServerPluginsModule;
let gatewayRequestScope: GatewayRequestScopeModule;
let createFacade: typeof createInternalAgentTurnFacade;

function createGatewayContext(cfg: Record<string, unknown>): GatewayRequestContext {
  const context = {
    getRuntimeConfig: () => cfg,
    logGateway: { error: vi.fn(), warn: vi.fn() },
    dedupe: new Map(),
    chatAbortControllers: new Map(),
  } as unknown as GatewayRequestContext;
  // The real facade is what actually enforces scope on the "agent" method (it calls
  // authorizeGatewayRequestPreDispatch before dispatching) and then routes to the real
  // handler the test mocks above, so this must be the live implementation, not a stub.
  // Imported dynamically (via createFacade, resolved in beforeAll) rather than statically:
  // a static import would load internal-facade.js, and transitively the real
  // agent-turn-service.js, before the vi.doMock calls above can intercept it.
  context.createAgentTurnFacade = (principal) =>
    createFacade({
      ...principal,
      getContext: () => context,
    });
  return context;
}

function createPluginScope(
  context: GatewayRequestContext,
): Parameters<typeof withPluginRuntimeGatewayRequestScope>[0] {
  return {
    context,
    client: {
      connect: {
        role: "operator",
        scopes: [],
        client: { id: "cli", version: "test", platform: "linux", mode: "cli" },
        minProtocol: 1,
        maxProtocol: 1,
      },
    },
    isWebchatConnect: () => false,
  };
}

beforeAll(async () => {
  const loaded = await loadSubagentSpawnModuleForTest({
    callGatewayMock: vi.fn(),
    dispatchGatewayMethodInProcessImpl: (await import("../../../gateway/server-plugins.js"))
      .dispatchGatewayMethodInProcess,
    hasInProcessGatewayContextMock: vi.fn(() => true),
    getRuntimeConfig: () => createSubagentSpawnTestConfig(os.tmpdir()),
    resolveSubagentSpawnModelSelection: () => undefined,
    sessionStorePath: "/tmp/subagent-spawn-in-process-test.json",
  });
  spawnSubagentDirect = loaded.spawnSubagentDirect;
  serverPlugins = await import("../../../gateway/server-plugins.js");
  gatewayRequestScope = await import("../../../plugins/runtime/gateway-request-scope.js");
  createFacade = (await import("../../../gateway/agent-turn/internal-facade.js"))
    .createInternalAgentTurnFacade;
});

afterEach(() => {
  startTurn.mockReset();
});

describe("subagent spawn in-process gateway authorization", () => {
  it("rejects the unpinned scope-less dispatch and accepts the pinned spawn", async () => {
    const cfg = createSubagentSpawnTestConfig(os.tmpdir());
    const context = createGatewayContext(cfg);
    startTurn.mockImplementation(async ({ io }) => {
      io.emitAcceptance([true, { runId: "run-real-dispatch", status: "accepted" }, undefined], {
        runId: "run-real-dispatch",
      });
    });

    await gatewayRequestScope.withPluginRuntimeGatewayRequestScope(
      createPluginScope(context),
      async () => {
        await expect(
          serverPlugins.dispatchGatewayMethodInProcess(
            "agent",
            { message: "un pinned", idempotencyKey: "un-pinned" },
            { timeoutMs: 1_000 },
          ),
        ).rejects.toThrow("missing scope: operator.write");

        const result = await spawnSubagentDirect(
          { task: "spawn through actual in-process dispatch" },
          { agentSessionKey: "agent:main:main" },
        );

        expect(result.status).toBe("accepted");
        expect(result.runId).toBe("run-real-dispatch");
      },
    );

    expect(startTurn).toHaveBeenCalledTimes(1);
    const pinnedPrincipal = startTurn.mock.calls[0]?.[0]?.principal;
    expect(pinnedPrincipal?.connect?.scopes).toEqual(["operator.write"]);
  });
});
