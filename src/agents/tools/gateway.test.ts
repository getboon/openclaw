// Gateway tool tests cover defaults, URL/token override allowlisting
// (SSRF hardening), scope resolution for write/admin/plugin-session calls,
// and approval-runtime call marking for local wait/request/resolve calls.
// Node-invoke turn-source provenance, stale-identity cron rejections, and
// approval-runtime token leak prevention for remote/env-selected gateways
// live in gateway.provenance.test.ts.
import { expectDefined } from "@openclaw/normalization-core";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { CallGatewayOptions } from "../../gateway/call.js";
import type { GatewayRequestContext } from "../../gateway/server-methods/types.js";
import {
  claimAgentRunDelegatedAuthority,
  releaseAgentRunDelegatedAuthority,
  type AgentRunDelegatedAuthority,
} from "../../infra/agent-run-registry.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { createOperationalRunInstanceRef } from "../admitted-run-context.js";
import { withGatewayToolCallerIdentity } from "./gateway-caller-context.js";
import {
  callGatewayTool,
  readGatewayCallOptions,
  resolveGatewayOptions,
  resolveMessageActionAgentRuntimeIdentityToken,
} from "./gateway.js";

const mocks = vi.hoisted(() => ({
  callGateway: vi.fn(),
  configState: {
    value: {} as Record<string, unknown>,
  },
  deviceIdentity: {
    deviceId: "agent-tool-device",
    publicKeyPem: "public-key",
    privateKeyPem: "private-key",
  },
  persistedDeviceIdentity: undefined as
    | {
        deviceId: string;
        publicKeyPem: string;
        privateKeyPem: string;
      }
    | null
    | undefined,
  deviceIdentityError: undefined as Error | undefined,
}));
const testDelegatedAuthorities: AgentRunDelegatedAuthority[] = [];

function releaseTestDelegatedAuthorities(): void {
  for (const authority of testDelegatedAuthorities.splice(0)) {
    releaseAgentRunDelegatedAuthority(authority);
  }
}
vi.mock("../../config/config.js", () => ({
  getRuntimeConfig: () => mocks.configState.value,
  resolveGatewayPort: () => 18789,
}));
vi.mock("../../gateway/call.js", () => ({
  callGateway: (...args: unknown[]) => mocks.callGateway(...args),
}));
vi.mock("../../infra/device-identity.js", () => ({
  loadDeviceIdentityIfPresent: () =>
    mocks.persistedDeviceIdentity === undefined
      ? mocks.deviceIdentity
      : mocks.persistedDeviceIdentity,
  loadOrCreateDeviceIdentity: () => {
    if (mocks.deviceIdentityError) {
      throw mocks.deviceIdentityError;
    }
    return mocks.deviceIdentity;
  },
}));

function capturedGatewayCall(): CallGatewayOptions {
  expect(mocks.callGateway).toHaveBeenCalledTimes(1);
  const call = mocks.callGateway.mock.calls[0];
  if (!call) {
    throw new Error("expected callGateway to be called");
  }
  return call[0] as CallGatewayOptions;
}

function testGatewayCaller(
  identity: Omit<
    NonNullable<Parameters<typeof withGatewayToolCallerIdentity>[0]>,
    "operationalRunInstance"
  >,
): NonNullable<Parameters<typeof withGatewayToolCallerIdentity>[0]> {
  const operationalRunInstance = createOperationalRunInstanceRef("run-gateway-tool-test");
  testDelegatedAuthorities.push(claimAgentRunDelegatedAuthority(operationalRunInstance));
  const context = {} as GatewayRequestContext;
  return {
    gatewayContextResolver: () => context,
    ...identity,
    operationalRunInstance,
  };
}

describe("gateway tool defaults", () => {
  const envSnapshot = {
    openclaw: process.env.OPENCLAW_GATEWAY_TOKEN,
    gatewayUrl: process.env.OPENCLAW_GATEWAY_URL,
  };

  beforeEach(() => {
    releaseTestDelegatedAuthorities();
    mocks.callGateway.mockReset();
    mocks.deviceIdentityError = undefined;
    mocks.persistedDeviceIdentity = undefined;
    mocks.configState.value = {};
    setActivePluginRegistry(createEmptyPluginRegistry());
    delete process.env.OPENCLAW_GATEWAY_TOKEN;
    delete process.env.OPENCLAW_GATEWAY_URL;
  });

  afterAll(() => {
    releaseTestDelegatedAuthorities();
    if (envSnapshot.openclaw === undefined) {
      delete process.env.OPENCLAW_GATEWAY_TOKEN;
    } else {
      process.env.OPENCLAW_GATEWAY_TOKEN = envSnapshot.openclaw;
    }
    if (envSnapshot.gatewayUrl === undefined) {
      delete process.env.OPENCLAW_GATEWAY_URL;
    } else {
      process.env.OPENCLAW_GATEWAY_URL = envSnapshot.gatewayUrl;
    }
  });

  it("leaves url undefined so callGateway can use config", () => {
    const opts = resolveGatewayOptions();
    expect(opts.url).toBeUndefined();
    expect(opts.target).toBe("local");
  });

  it("accepts allowlisted gatewayUrl overrides (SSRF hardening)", async () => {
    mocks.callGateway.mockResolvedValueOnce({ ok: true });
    await callGatewayTool(
      "health",
      { gatewayUrl: "ws://127.0.0.1:18789", gatewayToken: "t", timeoutMs: 5000 },
      {},
    );
    const call = capturedGatewayCall();
    expect(call.method).toBe("health");
    expect(call.params).toEqual({});
    expect(call.url).toBe("ws://127.0.0.1:18789");
    expect(call.token).toBe("t");
    expect(call.timeoutMs).toBe(5000);
    expect(call.scopes).toEqual(["operator.read"]);
  });

  it("rejects invalid gateway timeoutMs before RPC", async () => {
    expect(() => readGatewayCallOptions({ timeoutMs: -1 })).toThrow(
      "timeoutMs must be a positive integer",
    );
    expect(() => readGatewayCallOptions({ timeoutMs: 1.5 })).toThrow(
      "timeoutMs must be a positive integer",
    );
    expect(mocks.callGateway).not.toHaveBeenCalled();
  });

  it("accepts string gateway timeoutMs through the shared numeric reader", async () => {
    mocks.callGateway.mockResolvedValueOnce({ ok: true });

    await callGatewayTool("health", readGatewayCallOptions({ timeoutMs: "5000" }), {});

    expect(capturedGatewayCall().timeoutMs).toBe(5000);
  });

  it("uses OPENCLAW_GATEWAY_TOKEN for allowlisted local overrides", () => {
    process.env.OPENCLAW_GATEWAY_TOKEN = "env-token";
    const opts = resolveGatewayOptions({ gatewayUrl: "ws://127.0.0.1:18789" });
    expect(opts.url).toBe("ws://127.0.0.1:18789");
    expect(opts.token).toBe("env-token");
  });

  it("falls back to config gateway.auth.token when env is unset for local overrides", () => {
    mocks.configState.value = {
      gateway: {
        auth: { token: "config-token" },
      },
    };
    const opts = resolveGatewayOptions({ gatewayUrl: "ws://127.0.0.1:18789" });
    expect(opts.token).toBe("config-token");
  });

  it("uses gateway.remote.token for allowlisted remote overrides", () => {
    mocks.configState.value = {
      gateway: {
        remote: {
          url: "wss://gateway.example",
          token: "remote-token",
        },
      },
    };
    const opts = resolveGatewayOptions({ gatewayUrl: "wss://gateway.example" });
    expect(opts.url).toBe("wss://gateway.example");
    expect(opts.token).toBe("remote-token");
  });

  it("does not leak local env/config tokens to remote overrides", () => {
    // Remote gateway overrides must use their own configured token; the local
    // daemon token is scoped to loopback-style endpoints only.
    process.env.OPENCLAW_GATEWAY_TOKEN = "local-env-token";
    mocks.configState.value = {
      gateway: {
        auth: { token: "local-config-token" },
        remote: {
          url: "wss://gateway.example",
        },
      },
    };
    const opts = resolveGatewayOptions({ gatewayUrl: "wss://gateway.example" });
    expect(opts.token).toBeUndefined();
  });

  it("ignores unresolved local token SecretRef for strict remote overrides", () => {
    mocks.configState.value = {
      gateway: {
        auth: {
          mode: "token",
          token: { source: "env", provider: "default", id: "MISSING_LOCAL_TOKEN" },
        },
        remote: {
          url: "wss://gateway.example",
        },
      },
      secrets: {
        providers: {
          default: { source: "env" },
        },
      },
    };
    const opts = resolveGatewayOptions({ gatewayUrl: "wss://gateway.example" });
    expect(opts.token).toBeUndefined();
  });

  it("explicit gatewayToken overrides fallback token resolution", () => {
    process.env.OPENCLAW_GATEWAY_TOKEN = "local-env-token";
    mocks.configState.value = {
      gateway: {
        remote: {
          url: "wss://gateway.example",
          token: "remote-token",
        },
      },
    };
    const opts = resolveGatewayOptions({
      gatewayUrl: "wss://gateway.example",
      gatewayToken: "explicit-token",
    });
    expect(opts.token).toBe("explicit-token");
  });

  it("uses least-privilege write scope for write methods", async () => {
    mocks.callGateway.mockResolvedValueOnce({ ok: true });
    await callGatewayTool("wake", {}, { mode: "now", text: "hi" });
    const call = capturedGatewayCall();
    expect(call.method).toBe("wake");
    expect(call.params).toEqual({ mode: "now", text: "hi" });
    expect(call.scopes).toEqual(["operator.write"]);
  });

  it("uses admin scope only for admin methods", async () => {
    mocks.callGateway.mockResolvedValueOnce({ ok: true });
    await callGatewayTool("cron.add", {}, { id: "job-1" });
    const call = capturedGatewayCall();
    expect(call.method).toBe("cron.add");
    expect(call.params).toEqual({ id: "job-1" });
    expect(call.scopes).toEqual(["operator.admin"]);
  });

  it("derives plugin session action scopes from call params", async () => {
    // Session actions can define narrower scopes than the generic plugin RPC;
    // preserve that least-privilege contract when the registry is available.
    const registry = createEmptyPluginRegistry();
    registry.sessionActions = [
      {
        pluginId: "scope-plugin",
        pluginName: "Scope Plugin",
        source: "test",
        action: {
          id: "approve",
          requiredScopes: ["operator.approvals"],
          handler: () => ({ result: { ok: true } }),
        },
      },
    ];
    setActivePluginRegistry(registry);
    mocks.callGateway.mockResolvedValueOnce({ ok: true });

    await callGatewayTool(
      "plugins.sessionAction",
      {},
      {
        pluginId: "scope-plugin",
        actionId: "approve",
        sessionKey: "agent:main:main",
      },
    );

    expect(mocks.callGateway).toHaveBeenCalledTimes(1);
    const [callParams] = expectDefined(
      (
        mocks.callGateway.mock.calls as unknown as Array<[{ method?: string; scopes?: string[] }]>
      )[0],
      "(mocks.callGateway.mock.calls as unknown as Array<[{ method?: string; scopes?: string[] }]>)[0] test invariant",
    );
    expect(callParams.method).toBe("plugins.sessionAction");
    expect(callParams.scopes).toEqual(["operator.approvals"]);
  });

  it("falls back to broad scopes when a plugin session action is not locally registered", async () => {
    setActivePluginRegistry(createEmptyPluginRegistry());
    mocks.callGateway.mockResolvedValueOnce({ ok: true });

    await callGatewayTool(
      "plugins.sessionAction",
      {},
      {
        pluginId: "remote-plugin",
        actionId: "approve",
      },
    );

    expect(mocks.callGateway).toHaveBeenCalledTimes(1);
    const [callParams] = expectDefined(
      (
        mocks.callGateway.mock.calls as unknown as Array<[{ method?: string; scopes?: string[] }]>
      )[0],
      "(mocks.callGateway.mock.calls as unknown as Array<[{ method?: string; scopes?: string[] }]>)[0] test invariant",
    );
    expect(callParams.method).toBe("plugins.sessionAction");
    expect(callParams.scopes).toEqual([
      "operator.admin",
      "operator.read",
      "operator.write",
      "operator.approvals",
      "operator.questions",
      "operator.pairing",
      "operator.talk.secrets",
    ]);
  });

  it("allows explicit scope overrides for dynamic callers", async () => {
    mocks.callGateway.mockResolvedValueOnce({ ok: true });
    await callGatewayTool(
      "node.pair.approve",
      {},
      { requestId: "req-1" },
      { scopes: ["operator.admin"] },
    );
    const call = capturedGatewayCall();
    expect(call.method).toBe("node.pair.approve");
    expect(call.params).toEqual({ requestId: "req-1" });
    expect(call.scopes).toEqual(["operator.admin"]);
  });

  it("forwards accepted-phase callbacks and abort signals", async () => {
    const onAccepted = vi.fn();
    const abortController = new AbortController();
    mocks.callGateway.mockResolvedValueOnce({ ok: true });

    await callGatewayTool(
      "agent",
      {},
      { message: "test" },
      { expectFinal: true, onAccepted, signal: abortController.signal },
    );

    const call = capturedGatewayCall();
    expect(call.expectFinal).toBe(true);
    expect(call.onAccepted).toBe(onAccepted);
    expect(call.signal).toBe(abortController.signal);
  });

  it("marks local approval request calls as approval runtime calls", async () => {
    mocks.callGateway.mockResolvedValueOnce({ id: "approval-id" });

    await callGatewayTool("exec.approval.request", {}, { command: "printf hi" });

    const call = capturedGatewayCall();
    expect(call.method).toBe("exec.approval.request");
    expect(call.scopes).toEqual(["operator.approvals"]);
    expect(call.approvalRuntimeToken).toEqual(expect.any(String));
    expect(call).not.toHaveProperty("deviceIdentity");
  });

  it.each([
    {
      name: "approved flag",
      params: { approved: true, runId: "approval-inline" },
    },
    {
      name: "allow-once decision",
      params: { approvalDecision: "allow-once", runId: "approval-async" },
    },
    {
      name: "allow-always decision",
      params: { approvalDecision: "allow-always", runId: "approval-always" },
    },
  ])("binds persisted device identity to node system.run with $name", async ({ params }) => {
    mocks.callGateway.mockResolvedValueOnce({ ok: true });

    await callGatewayTool(
      "node.invoke",
      {},
      { nodeId: "node-1", command: "system.run", params, idempotencyKey: "invoke-1" },
      { scopes: ["operator.write", "operator.approvals"] },
    );

    const call = capturedGatewayCall();
    expect(call.deviceIdentity).toEqual(mocks.deviceIdentity);
    expect(call).not.toHaveProperty("approvalRuntimeToken");
  });

  it.each([
    {
      name: "unapproved system.run",
      command: "system.run",
      params: { approved: false },
    },
    {
      name: "system.run.prepare",
      command: "system.run.prepare",
      params: { approved: true, approvalDecision: "allow-once" },
    },
    {
      name: "unrelated node command",
      command: "system.info",
      params: { approved: true, approvalDecision: "allow-always" },
    },
  ])("keeps ordinary node.invoke device-less for $name", async ({ command, params }) => {
    mocks.callGateway.mockResolvedValueOnce({ ok: true });

    await callGatewayTool(
      "node.invoke",
      {},
      {
        nodeId: "node-1",
        command,
        params,
        idempotencyKey: "invoke-1",
      },
    );

    const call = capturedGatewayCall();
    expect(call).not.toHaveProperty("deviceIdentity");
    expect(call).not.toHaveProperty("approvalRuntimeToken");
  });

  it("fails approved node system.run closed without a persisted identity", async () => {
    mocks.persistedDeviceIdentity = null;

    await expect(
      callGatewayTool(
        "node.invoke",
        {},
        {
          nodeId: "node-1",
          command: "system.run",
          params: { approved: true, runId: "approval-id" },
          idempotencyKey: "invoke-1",
        },
        { scopes: ["operator.write", "operator.approvals"] },
      ),
    ).rejects.toThrow("approved node gateway calls require a stable device identity");
    expect(mocks.callGateway).not.toHaveBeenCalled();
  });

  it("reuses an existing replay identity without trying to create one", async () => {
    mocks.deviceIdentityError = new Error("must not create identity during replay");
    mocks.callGateway.mockResolvedValueOnce({ ok: true });

    await callGatewayTool(
      "node.invoke",
      {},
      {
        nodeId: "node-1",
        command: "system.run",
        params: { approved: true, runId: "approval-id" },
        idempotencyKey: "invoke-1",
      },
      { scopes: ["operator.write", "operator.approvals"] },
    );

    expect(capturedGatewayCall().deviceIdentity).toEqual(mocks.deviceIdentity);
  });

  it.each([
    {
      name: "approved flag",
      params: { approved: true, runId: "approval-inline" },
    },
    {
      name: "allow-once decision",
      params: { approvalDecision: "allow-once", runId: "approval-async" },
    },
    {
      name: "allow-always decision",
      params: { approvalDecision: "allow-always", runId: "approval-always" },
    },
  ])("binds persisted device identity to node system.run with $name", async ({ params }) => {
    mocks.callGateway.mockResolvedValueOnce({ ok: true });

    await callGatewayTool(
      "node.invoke",
      {},
      { nodeId: "node-1", command: "system.run", params, idempotencyKey: "invoke-1" },
      { scopes: ["operator.write", "operator.approvals"] },
    );

    const call = capturedGatewayCall();
    expect(call.deviceIdentity).toEqual(mocks.deviceIdentity);
    expect(call).not.toHaveProperty("approvalRuntimeToken");
  });

  it.each([
    {
      name: "unapproved system.run",
      command: "system.run",
      params: { approved: false },
    },
    {
      name: "system.run.prepare",
      command: "system.run.prepare",
      params: { approved: true, approvalDecision: "allow-once" },
    },
    {
      name: "unrelated node command",
      command: "system.info",
      params: { approved: true, approvalDecision: "allow-always" },
    },
  ])("keeps ordinary node.invoke device-less for $name", async ({ command, params }) => {
    mocks.callGateway.mockResolvedValueOnce({ ok: true });

    await callGatewayTool(
      "node.invoke",
      {},
      {
        nodeId: "node-1",
        command,
        params,
        idempotencyKey: "invoke-1",
      },
    );

    const call = capturedGatewayCall();
    expect(call).not.toHaveProperty("deviceIdentity");
    expect(call).not.toHaveProperty("approvalRuntimeToken");
  });

  it("fails approved node system.run closed without a persisted identity", async () => {
    mocks.persistedDeviceIdentity = null;

    await expect(
      callGatewayTool(
        "node.invoke",
        {},
        {
          nodeId: "node-1",
          command: "system.run",
          params: { approved: true, runId: "approval-id" },
          idempotencyKey: "invoke-1",
        },
        { scopes: ["operator.write", "operator.approvals"] },
      ),
    ).rejects.toThrow("approved node gateway calls require a stable device identity");
    expect(mocks.callGateway).not.toHaveBeenCalled();
  });

  it("uses existing local identity without creating new authority", async () => {
    mocks.deviceIdentityError = new Error("must not create identity during replay");
    mocks.callGateway.mockResolvedValueOnce({ ok: true });

    await callGatewayTool(
      "node.invoke",
      {},
      {
        nodeId: "node-1",
        command: "system.run",
        params: { approved: true, runId: "approval-id" },
        idempotencyKey: "invoke-1",
      },
      { scopes: ["operator.write", "operator.approvals"] },
    );

    expect(capturedGatewayCall().deviceIdentity).toEqual(mocks.deviceIdentity);
    const turnCapability = "unused";
    await withGatewayToolCallerIdentity(
      testGatewayCaller({ agentId: "ops", sessionKey: "agent:ops:telegram:group:room-1" }),
      async () => {
        expect(
          await resolveMessageActionAgentRuntimeIdentityToken({
            opts: {},
            target: "remote",
            turnCapability,
            runId: "run-1",
            sessionId: "session-1",
          }),
        ).toBeUndefined();
        expect(
          await resolveMessageActionAgentRuntimeIdentityToken({
            opts: { gatewayToken: "explicit" },
            target: "local",
            turnCapability,
            runId: "run-1",
            sessionId: "session-1",
          }),
        ).toBeUndefined();
      },
    );
  });
});
