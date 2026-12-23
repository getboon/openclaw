// Gateway tool tests cover stale gateway cron connection/identity rejection
// explanations, trusted turn-source node-invoke provenance (including
// retry/schema-compat against older gateways), and approval-runtime token
// leak prevention across remote/env-selected/gatewayUrl override gateways.
// Defaults, URL/token override allowlisting (SSRF hardening), scope
// resolution, and local approval-runtime call marking live in
// gateway.test.ts.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { verifyAgentRuntimeIdentityToken } from "../../gateway/agent-runtime-identity-token.js";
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
import { callGatewayTool } from "./gateway.js";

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

  it("explains stale gateway cron connection metadata rejections", async () => {
    mocks.callGateway.mockRejectedValueOnce(
      new Error(
        "invalid connect params: at /auth: unexpected property 'agentRuntimeIdentityToken'",
      ),
    );

    await expect(
      withGatewayToolCallerIdentity(
        testGatewayCaller({ agentId: "ops", sessionKey: "agent:ops:telegram:direct:alice" }),
        async () => {
          await callGatewayTool("cron.remove", {}, { id: "job-1" });
        },
      ),
    ).rejects.toThrow(
      "The running Gateway is from an older OpenClaw build and rejected current agent runtime connection metadata. Restart the Gateway with `openclaw gateway restart`, then retry.",
    );

    const call = capturedGatewayCall();
    expect(call.agentRuntimeIdentityToken).toEqual(expect.any(String));
  });

  it("explains fail-closed stale gateway cron identity rejections", async () => {
    mocks.callGateway.mockRejectedValueOnce(
      new Error(
        "gateway rejected required agent runtime identity auth field; refusing to retry without it",
      ),
    );

    await expect(
      withGatewayToolCallerIdentity(
        testGatewayCaller({ agentId: "ops", sessionKey: "agent:ops:telegram:direct:alice" }),
        async () => {
          await callGatewayTool("cron.remove", {}, { id: "job-1" });
        },
      ),
    ).rejects.toThrow(
      "The running Gateway is from an older OpenClaw build and rejected current agent runtime connection metadata. Restart the Gateway with `openclaw gateway restart`, then retry.",
    );

    const call = capturedGatewayCall();
    expect(call.agentRuntimeIdentityToken).toEqual(expect.any(String));
  });

  it("does not rewrite stale gateway validation errors for unscoped cron calls", async () => {
    const originalError = new Error(
      "invalid connect params: at /auth: unexpected property 'agentRuntimeIdentityToken'",
    );
    mocks.callGateway.mockRejectedValueOnce(originalError);

    await expect(callGatewayTool("cron.remove", {}, { id: "job-1" })).rejects.toBe(originalError);
  });

  it("fails contextual cron calls closed for gatewayUrl overrides", async () => {
    await expect(
      withGatewayToolCallerIdentity(
        testGatewayCaller({ agentId: "ops", sessionKey: "agent:ops:telegram:direct:alice" }),
        async () => {
          await callGatewayTool(
            "cron.remove",
            { gatewayUrl: "ws://127.0.0.1:18789" },
            { id: "job-1" },
          );
        },
      ),
    ).rejects.toThrow("agent gateway calls require the trusted local gateway context");
    expect(mocks.callGateway).not.toHaveBeenCalled();
  });

  it("fails contextual cron calls closed for explicit gateway tokens", async () => {
    await expect(
      withGatewayToolCallerIdentity(
        testGatewayCaller({ agentId: "ops", sessionKey: "agent:ops:telegram:direct:alice" }),
        async () => {
          await callGatewayTool("cron.remove", { gatewayToken: "token" }, { id: "job-1" });
        },
      ),
    ).rejects.toThrow("agent gateway calls require the trusted local gateway context");
    expect(mocks.callGateway).not.toHaveBeenCalled();
  });

  it("fails contextual cron calls closed for configured remote gateways", async () => {
    mocks.configState.value = {
      gateway: {
        mode: "remote",
        remote: {
          url: "wss://gateway.example",
          token: "remote-token",
        },
      },
    };

    await expect(
      withGatewayToolCallerIdentity(
        testGatewayCaller({ agentId: "ops", sessionKey: "agent:ops:telegram:direct:alice" }),
        async () => {
          await callGatewayTool("cron.remove", {}, { id: "job-1" });
        },
      ),
    ).rejects.toThrow("agent gateway calls require the trusted local gateway context");
    expect(mocks.callGateway).not.toHaveBeenCalled();
  });

  it("marks local approval wait calls as approval runtime calls", async () => {
    mocks.callGateway.mockResolvedValueOnce({ decision: "allow-once" });

    await callGatewayTool("exec.approval.waitDecision", {}, { id: "approval-id" });

    const call = capturedGatewayCall();
    expect(call.method).toBe("exec.approval.waitDecision");
    expect(call.scopes).toEqual(["operator.approvals"]);
    expect(call.approvalRuntimeToken).toEqual(expect.any(String));
    expect(call).not.toHaveProperty("deviceIdentity");
  });

  it("marks local plugin approval wait calls as approval runtime calls", async () => {
    mocks.callGateway.mockResolvedValueOnce({ decision: "allow-once" });

    await callGatewayTool("plugin.approval.waitDecision", {}, { id: "approval-id" });

    const call = capturedGatewayCall();
    expect(call.method).toBe("plugin.approval.waitDecision");
    expect(call.scopes).toEqual(["operator.approvals"]);
    expect(call.approvalRuntimeToken).toEqual(expect.any(String));
    expect(call).not.toHaveProperty("deviceIdentity");
  });

  it("attaches trusted turn-source metadata to node invokes", async () => {
    mocks.callGateway.mockResolvedValueOnce({ ok: true });

    await withGatewayToolCallerIdentity(
      testGatewayCaller({
        agentId: "ops",
        sessionKey: "agent:ops:telegram:direct:alice",
        turnSourceChannel: "telegram",
        turnSourceTo: "chat:123",
        turnSourceAccountId: "work",
        turnSourceThreadId: 42,
      }),
      async () => {
        await callGatewayTool(
          "node.invoke",
          {},
          {
            nodeId: "node-1",
            command: "file.fetch",
            params: { path: "/tmp/a" },
            idempotencyKey: "invoke-1",
            turnSourceChannel: "attacker-channel",
            turnSourceTo: "attacker-target",
            turnSourceAccountId: "attacker-account",
            turnSourceThreadId: "attacker-thread",
          },
        );
      },
    );

    const call = capturedGatewayCall();
    expect(call.params).toEqual({
      nodeId: "node-1",
      command: "file.fetch",
      params: { path: "/tmp/a" },
      idempotencyKey: "invoke-1",
      turnSourceChannel: "telegram",
      turnSourceTo: "chat:123",
      turnSourceAccountId: "work",
      turnSourceThreadId: 42,
    });
    await expect(
      verifyAgentRuntimeIdentityToken(call.agentRuntimeIdentityToken ?? ""),
    ).resolves.toMatchObject({
      agentId: "ops",
      sessionKey: "agent:ops:telegram:direct:alice",
    });
  });

  it("retries node invokes without optional identity against an older gateway", async () => {
    mocks.callGateway
      .mockRejectedValueOnce(
        new Error(
          "invalid connect params: at /auth: unexpected property 'agentRuntimeIdentityToken'",
        ),
      )
      .mockResolvedValueOnce({ ok: true });

    await withGatewayToolCallerIdentity(
      testGatewayCaller({
        agentId: "ops",
        sessionKey: "agent:ops:main",
        turnSourceChannel: "telegram",
        turnSourceTo: "chat:123",
      }),
      async () => {
        await callGatewayTool(
          "node.invoke",
          {},
          {
            nodeId: "node-1",
            command: "device.info",
            idempotencyKey: "invoke-legacy",
          },
        );
      },
    );

    expect(mocks.callGateway).toHaveBeenCalledTimes(2);
    expect(mocks.callGateway.mock.calls[0]?.[0]).toHaveProperty(
      "agentRuntimeIdentityToken",
      expect.any(String),
    );
    expect(mocks.callGateway.mock.calls[1]?.[0].agentRuntimeIdentityToken).toBeUndefined();
    expect(mocks.callGateway.mock.calls[1]?.[0].params).toEqual({
      nodeId: "node-1",
      command: "device.info",
      idempotencyKey: "invoke-legacy",
    });
  });

  it("strips turn-source fields for gateways with the preceding node schema", async () => {
    const schemaError = Object.assign(
      new Error("invalid node.invoke params: at root: unexpected property 'turnSourceChannel'"),
      {
        name: "GatewayClientRequestError",
        gatewayCode: "INVALID_REQUEST",
        details: { nodeCommandDispatched: false },
      },
    );
    mocks.callGateway.mockRejectedValueOnce(schemaError).mockResolvedValueOnce({ ok: true });

    await withGatewayToolCallerIdentity(
      testGatewayCaller({
        agentId: "ops",
        sessionKey: "agent:ops:main",
        turnSourceChannel: "telegram",
        turnSourceTo: "chat:123",
      }),
      async () => {
        await callGatewayTool(
          "node.invoke",
          {},
          {
            nodeId: "node-1",
            command: "device.info",
            idempotencyKey: "invoke-preceding-schema",
          },
        );
      },
    );

    expect(mocks.callGateway).toHaveBeenCalledTimes(2);
    expect(mocks.callGateway.mock.calls[1]?.[0].params).toEqual({
      nodeId: "node-1",
      command: "device.info",
      idempotencyKey: "invoke-preceding-schema",
    });
    expect(mocks.callGateway.mock.calls[1]?.[0]).toHaveProperty(
      "agentRuntimeIdentityToken",
      expect.any(String),
    );
  });

  it("does not retry a dispatched node invoke whose error resembles schema rejection", async () => {
    const dispatchedError = Object.assign(
      new Error("invalid node.invoke params: at root: unexpected property 'turnSourceChannel'"),
      {
        name: "GatewayClientRequestError",
        gatewayCode: "INVALID_REQUEST",
        details: { nodeCommandDispatched: true },
      },
    );
    mocks.callGateway.mockRejectedValueOnce(dispatchedError);

    await expect(
      withGatewayToolCallerIdentity(
        testGatewayCaller({
          agentId: "ops",
          sessionKey: "agent:ops:main",
          turnSourceChannel: "telegram",
          turnSourceTo: "chat:123",
        }),
        async () =>
          await callGatewayTool(
            "node.invoke",
            {},
            {
              nodeId: "node-1",
              command: "device.info",
              idempotencyKey: "invoke-dispatched",
            },
          ),
      ),
    ).rejects.toBe(dispatchedError);
    expect(mocks.callGateway).toHaveBeenCalledTimes(1);
  });

  it("does not retry a node invoke schema rejection without pre-dispatch provenance", async () => {
    const ambiguousError = Object.assign(
      new Error("invalid node.invoke params: at root: unexpected property 'turnSourceChannel'"),
      {
        name: "GatewayClientRequestError",
        gatewayCode: "INVALID_REQUEST",
      },
    );
    mocks.callGateway.mockRejectedValueOnce(ambiguousError);

    await expect(
      withGatewayToolCallerIdentity(
        testGatewayCaller({
          agentId: "ops",
          sessionKey: "agent:ops:main",
          turnSourceChannel: "telegram",
          turnSourceTo: "chat:123",
        }),
        async () =>
          await callGatewayTool(
            "node.invoke",
            {},
            {
              nodeId: "node-1",
              command: "device.info",
              idempotencyKey: "invoke-ambiguous",
            },
          ),
      ),
    ).rejects.toBe(ambiguousError);
    expect(mocks.callGateway).toHaveBeenCalledTimes(1);
  });

  it("marks local plugin approval request calls as approval runtime calls", async () => {
    mocks.callGateway.mockResolvedValueOnce({ id: "plugin:approval-id" });

    await callGatewayTool("plugin.approval.request", {}, { title: "approve", description: "test" });

    const call = capturedGatewayCall();
    expect(call.method).toBe("plugin.approval.request");
    expect(call.scopes).toEqual(["operator.approvals"]);
    expect(call.approvalRuntimeToken).toEqual(expect.any(String));
    expect(call).not.toHaveProperty("deviceIdentity");
  });

  it("marks local approval resolve calls as approval runtime calls", async () => {
    mocks.callGateway.mockResolvedValueOnce({ ok: true });

    await callGatewayTool(
      "exec.approval.resolve",
      {},
      { id: "approval-id", decision: "allow-once" },
    );

    const call = capturedGatewayCall();
    expect(call.method).toBe("exec.approval.resolve");
    expect(call.scopes).toEqual(["operator.approvals"]);
    expect(call.approvalRuntimeToken).toEqual(expect.any(String));
    expect(call).not.toHaveProperty("deviceIdentity");
  });

  it("does not attach agent provenance to ordinary contextual approval resolutions", async () => {
    mocks.callGateway.mockResolvedValueOnce({ ok: true });

    await withGatewayToolCallerIdentity(
      testGatewayCaller({ agentId: "main", sessionKey: "agent:main:main" }),
      async () => {
        await callGatewayTool(
          "exec.approval.resolve",
          {},
          { id: "approval-id", decision: "allow-once" },
        );
      },
    );

    const call = capturedGatewayCall();
    expect(call.approvalRuntimeToken).toEqual(expect.any(String));
    expect(call).not.toHaveProperty("agentRuntimeIdentityToken");
  });

  it("attaches trusted agent identity to local auto-review resolution calls", async () => {
    mocks.callGateway.mockResolvedValueOnce({ ok: true });

    await withGatewayToolCallerIdentity(
      testGatewayCaller({ agentId: "main", sessionKey: "agent:main:main" }),
      async () => {
        await callGatewayTool(
          "exec.approval.resolve",
          {},
          { id: "approval-id", decision: "allow-once" },
          { requireAgentRuntimeIdentity: true },
        );
      },
    );

    const call = capturedGatewayCall();
    expect(call.approvalRuntimeToken).toEqual(expect.any(String));
    expect(call.agentRuntimeIdentityToken).toEqual(expect.any(String));
  });

  it("fails required agent identity resolution calls closed outside agent context", async () => {
    await expect(
      callGatewayTool(
        "exec.approval.resolve",
        {},
        { id: "approval-id", decision: "allow-once" },
        { requireAgentRuntimeIdentity: true },
      ),
    ).rejects.toThrow("trusted agent runtime identity required for this gateway call");

    expect(mocks.callGateway).not.toHaveBeenCalled();
  });

  it("does not require device identity for local approval runtime calls", async () => {
    mocks.deviceIdentityError = new Error("state directory read-only");
    mocks.callGateway.mockResolvedValueOnce({ decision: "allow-once" });

    await callGatewayTool("exec.approval.waitDecision", {}, { id: "approval-id" });

    const call = capturedGatewayCall();
    expect(call.approvalRuntimeToken).toEqual(expect.any(String));
    expect(call).not.toHaveProperty("deviceIdentity");
  });

  it.each([
    "exec.approval.request",
    "exec.approval.resolve",
    "exec.approval.waitDecision",
    "plugin.approval.request",
    "plugin.approval.waitDecision",
  ])("never pairs a requester device identity with the %s runtime token", async (method) => {
    mocks.callGateway.mockResolvedValueOnce({ ok: true });

    await callGatewayTool(method, {}, { id: "approval-id", decision: "allow-once" });

    const call = capturedGatewayCall();
    expect(call.approvalRuntimeToken).toEqual(expect.any(String));
    // Sending both would put the approval bridge back under the shared CLI device's
    // paired scope baseline. A device paired before operator.approvals existed then
    // fails the scope-upgrade pairing gate, and the prompt that would re-pair it is
    // exactly what these calls carry.
    expect(call).not.toHaveProperty("deviceIdentity");
  });

  it("does not send the local approval runtime token to configured remote gateways", async () => {
    mocks.configState.value = {
      gateway: {
        mode: "remote",
        remote: {
          url: "wss://gateway.example",
          token: "remote-token",
        },
      },
    };
    mocks.callGateway.mockResolvedValueOnce({ decision: "allow-once" });

    await callGatewayTool("exec.approval.waitDecision", {}, { id: "approval-id" });

    const call = capturedGatewayCall();
    expect(call.url).toBeUndefined();
    expect(call.token).toBeUndefined();
    expect(call).not.toHaveProperty("approvalRuntimeToken");
    expect(call.deviceIdentity).toEqual(mocks.deviceIdentity);
  });

  it("keeps the local approval runtime token for remote mode without a remote URL", async () => {
    mocks.configState.value = {
      gateway: {
        mode: "remote",
      },
    };
    mocks.callGateway.mockResolvedValueOnce({ decision: "allow-once" });

    await callGatewayTool("exec.approval.waitDecision", {}, { id: "approval-id" });

    const call = capturedGatewayCall();
    expect(call).not.toHaveProperty("deviceIdentity");
    expect(call.approvalRuntimeToken).toEqual(expect.any(String));
  });

  it("does not send the local approval runtime token to env-selected gateways", async () => {
    process.env.OPENCLAW_GATEWAY_URL = "wss://gateway.example";
    mocks.callGateway.mockResolvedValueOnce({ decision: "allow-once" });

    await callGatewayTool("exec.approval.waitDecision", {}, { id: "approval-id" });

    const call = capturedGatewayCall();
    expect(call.url).toBeUndefined();
    expect(call).not.toHaveProperty("approvalRuntimeToken");
    expect(call.deviceIdentity).toEqual(mocks.deviceIdentity);
  });

  it("does not send the local approval runtime token to loopback env-selected gateways", async () => {
    process.env.OPENCLAW_GATEWAY_URL = "ws://127.0.0.1:18789";
    mocks.callGateway.mockResolvedValueOnce({ decision: "allow-once" });

    await callGatewayTool("exec.approval.waitDecision", {}, { id: "approval-id" });

    const call = capturedGatewayCall();
    expect(call.url).toBeUndefined();
    expect(call).not.toHaveProperty("approvalRuntimeToken");
    expect(call.deviceIdentity).toEqual(mocks.deviceIdentity);
  });

  it("does not send the local approval runtime token to loopback env-selected gateway paths", async () => {
    process.env.OPENCLAW_GATEWAY_URL = "ws://127.0.0.1:18789/ws";
    mocks.callGateway.mockResolvedValueOnce({ decision: "allow-once" });

    await callGatewayTool("exec.approval.waitDecision", {}, { id: "approval-id" });

    const call = capturedGatewayCall();
    expect(call.url).toBeUndefined();
    expect(call).not.toHaveProperty("approvalRuntimeToken");
    expect(call.deviceIdentity).toEqual(mocks.deviceIdentity);
  });

  it("fails env-selected approval calls when requester device identity is unavailable", async () => {
    process.env.OPENCLAW_GATEWAY_URL = "ws://127.0.0.1:18789";
    mocks.deviceIdentityError = new Error("state directory read-only");

    await expect(
      callGatewayTool("exec.approval.waitDecision", {}, { id: "approval-id" }),
    ).rejects.toThrow("remote approval gateway calls require a stable device identity");
    expect(mocks.callGateway).not.toHaveBeenCalled();
  });

  it("does not send the local approval runtime token to gatewayUrl overrides", async () => {
    // Approval runtime tokens are local IPC credentials, not bearer tokens for
    // user-supplied gateway URLs.
    mocks.callGateway.mockResolvedValueOnce({ decision: "allow-once" });

    await callGatewayTool(
      "exec.approval.waitDecision",
      { gatewayUrl: "ws://127.0.0.1:18789", gatewayToken: "t" },
      { id: "approval-id" },
    );

    const call = capturedGatewayCall();
    expect(call.url).toBe("ws://127.0.0.1:18789");
    expect(call).not.toHaveProperty("approvalRuntimeToken");
  });

  it("default-denies unknown methods by sending no scopes", async () => {
    mocks.callGateway.mockResolvedValueOnce({ ok: true });
    await callGatewayTool("nonexistent.method", {}, {});
    const call = capturedGatewayCall();
    expect(call.method).toBe("nonexistent.method");
    expect(call.params).toEqual({});
    expect(call.scopes).toEqual([]);
  });

  it("rejects non-allowlisted overrides (SSRF hardening)", async () => {
    await expect(
      callGatewayTool("health", { gatewayUrl: "ws://127.0.0.1:8080", gatewayToken: "t" }, {}),
    ).rejects.toThrow(/gatewayUrl override rejected/i);
    await expect(
      callGatewayTool("health", { gatewayUrl: "ws://169.254.169.254", gatewayToken: "t" }, {}),
    ).rejects.toThrow(/gatewayUrl override rejected/i);
  });
});
