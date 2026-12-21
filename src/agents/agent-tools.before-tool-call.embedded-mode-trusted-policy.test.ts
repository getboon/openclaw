/**
 * Tests before_tool_call approval behavior in embedded mode: trusted-policy
 * approval routing, skill_workshop lifecycle approval (apply/restore,
 * expiry, pending mode), and approval-snapshot detachment. Hook-failure
 * emission, broker-resolved approvals, and timeout/deprecation handling
 * live in agent-tools.before-tool-call.embedded-mode.test.ts.
 */

import { createRequireRecord } from "openclaw/plugin-sdk/test-fixtures";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/config.js";
import { setEmbeddedMode } from "../infra/embedded-mode.js";
import { setEmbeddedPluginApprovalBroker } from "../infra/embedded-plugin-approval-broker.js";
import { getGlobalHookRunner, resetGlobalHookRunner } from "../plugins/hook-runner-global.js";
import type { HookRunner } from "../plugins/hooks.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import { PluginApprovalResolutions } from "../plugins/types.js";
import { resolveBeforeToolCallApprovalOutcome } from "./agent-tools.before-tool-call.approval.js";
import { runBeforeToolCallHook } from "./agent-tools.before-tool-call.js";
import { resetAdjustedParamsByToolCallIdForTests } from "./agent-tools.before-tool-call.state.js";
import { callGatewayTool } from "./tools/gateway.js";

vi.mock("../plugins/hook-runner-global.js", async () => {
  const actual = await vi.importActual<typeof import("../plugins/hook-runner-global.js")>(
    "../plugins/hook-runner-global.js",
  );
  return {
    ...actual,
    getGlobalHookRunner: vi.fn(),
  };
});
vi.mock("./tools/gateway.js", () => ({
  callGatewayTool: vi.fn(),
}));

const agentToolsWarnSpy = vi.hoisted(() => vi.fn());
vi.mock("../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (subsystem: string) => {
      const logger = actual.createSubsystemLogger(subsystem);
      // Capture agents/tools warnings so the deprecation signal is assertable.
      return subsystem === "agents/tools" ? { ...logger, warn: agentToolsWarnSpy } : logger;
    },
  };
});

const mockGetGlobalHookRunner = vi.mocked(getGlobalHookRunner);
const mockCallGatewayTool = vi.mocked(callGatewayTool);

const requireRecord = createRequireRecord("record", "expected-label");

function requireApprovalRequestCall(label: string): {
  timeoutParams: Record<string, unknown>;
  request: Record<string, unknown>;
  options: Record<string, unknown>;
} {
  const call = mockCallGatewayTool.mock.calls[0];
  if (!call) {
    throw new Error(`expected ${label}`);
  }
  expect(call[0]).toBe("plugin.approval.request");
  return {
    timeoutParams: requireRecord(call[1], `${label} timeout params`),
    request: requireRecord(call[2], `${label} request`),
    options: requireRecord(call[3], `${label} options`),
  };
}

function requireBeforeToolCall(
  mock: ReturnType<typeof vi.fn<HookRunner["runBeforeToolCall"]>>,
  label: string,
): Parameters<HookRunner["runBeforeToolCall"]> {
  const call = mock.mock.calls[0];
  if (!call) {
    throw new Error(`expected ${label}`);
  }
  return call;
}

describe("runBeforeToolCallHook — embedded mode approvals", () => {
  let hookRunner: Pick<
    HookRunner,
    "hasHooks" | "runBeforeToolCall" | "runBeforeToolCallHookFailed"
  >;
  let runBeforeToolCallMock: ReturnType<typeof vi.fn<HookRunner["runBeforeToolCall"]>>;
  let runBeforeToolCallHookFailedMock: ReturnType<
    typeof vi.fn<HookRunner["runBeforeToolCallHookFailed"]>
  >;

  beforeEach(() => {
    resetGlobalHookRunner();
    runBeforeToolCallMock = vi.fn<HookRunner["runBeforeToolCall"]>();
    runBeforeToolCallHookFailedMock = vi
      .fn<HookRunner["runBeforeToolCallHookFailed"]>()
      .mockResolvedValue(undefined);
    hookRunner = {
      hasHooks: vi.fn<HookRunner["hasHooks"]>().mockReturnValue(true),
      runBeforeToolCall: runBeforeToolCallMock,
      runBeforeToolCallHookFailed: runBeforeToolCallHookFailedMock,
    };
    mockGetGlobalHookRunner.mockReturnValue(hookRunner as HookRunner);
    mockCallGatewayTool.mockReset();
    setActivePluginRegistry(createEmptyPluginRegistry());
  });

  afterEach(() => {
    clearRuntimeConfigSnapshot();
    setEmbeddedPluginApprovalBroker(null);
    setEmbeddedMode(false);
    setActivePluginRegistry(createEmptyPluginRegistry());
    resetGlobalHookRunner();
    // The failure-path tests write to the module-level pre-execution-block Map
    // via recordPreExecutionBlockedToolCall; clear it so no entry leaks between
    // tests.
    resetAdjustedParamsByToolCallIdForTests();
  });

  it("routes trusted policy approval through the same approval gate as before_tool_call hooks", async () => {
    setEmbeddedMode(true);
    const registry = createEmptyPluginRegistry();
    registry.trustedToolPolicies = [
      {
        pluginId: "trusted-policy",
        pluginName: "Trusted Policy",
        source: "test",
        policy: {
          id: "approval-policy",
          description: "Approval policy",
          evaluate: () => ({
            requireApproval: {
              pluginId: "trusted-policy",
              title: "Policy approval",
              description: "Policy requested approval",
            },
          }),
        },
      },
    ];
    setActivePluginRegistry(registry);
    (hookRunner.hasHooks as ReturnType<typeof vi.fn>).mockReturnValue(false);
    mockCallGatewayTool.mockResolvedValueOnce({
      id: "approval-policy",
      decision: PluginApprovalResolutions.ALLOW_ONCE,
    });

    const result = await runBeforeToolCallHook({
      toolName: "bash",
      params: { command: "deploy" },
      toolCallId: "call-policy",
      ctx: { agentId: "main", sessionKey: "main" },
    });

    expect(result).toEqual({
      blocked: false,
      params: { command: "deploy" },
      approvalResolution: PluginApprovalResolutions.ALLOW_ONCE,
    });
    const approvalCall = requireApprovalRequestCall("trusted policy approval request");
    expect(approvalCall.timeoutParams.timeoutMs).toBe(130_000);
    expect(approvalCall.request.pluginId).toBeUndefined();
    expect(approvalCall.request.title).toBe("Policy approval");
    expect(approvalCall.request.description).toBe("Policy requested approval");
    expect(approvalCall.request.toolName).toBe("exec");
    expect(approvalCall.request.toolCallId).toBe("call-policy");
    expect(approvalCall.request.agentId).toBe("main");
    expect(approvalCall.request.sessionKey).toBe("main");
    expect(approvalCall.request.twoPhase).toBe(true);
    expect(approvalCall.options.expectFinal).toBe(false);
    expect(runBeforeToolCallMock).not.toHaveBeenCalled();
  });

  it("requires approval before skill_workshop applies a proposal", async () => {
    mockCallGatewayTool.mockResolvedValueOnce({
      id: "skill-workshop-approval",
      decision: PluginApprovalResolutions.ALLOW_ONCE,
    });

    const result = await runBeforeToolCallHook({
      toolName: "skill_workshop",
      params: { action: "apply", proposal_id: "weather-20260530-a1b2c3d4e5" },
      toolCallId: "call-skill-apply",
      ctx: {
        agentId: "main",
        sessionKey: "main",
        config: {
          skills: {
            workshop: {
              approvalPolicy: "pending",
            },
          },
        },
      },
    });

    expect(result).toEqual({
      blocked: false,
      params: { action: "apply", proposal_id: "weather-20260530-a1b2c3d4e5" },
      approvalResolution: PluginApprovalResolutions.ALLOW_ONCE,
    });
    const approvalCall = requireApprovalRequestCall("skill_workshop approval request");
    expect(approvalCall.request.pluginId).toBeUndefined();
    expect(approvalCall.request.title).toBe("Apply workspace skill proposal");
    expect(approvalCall.request.description).toBe(
      "Apply a pending workspace skill proposal into live workspace skills.",
    );
    expect(approvalCall.request.severity).toBe("warning");
    expect(approvalCall.request.allowedDecisions).toEqual(["allow-once", "deny"]);
    expect(approvalCall.request.timeoutMs).toBe(70_000);
    expect(approvalCall.timeoutParams.timeoutMs).toBe(80_000);
    expect(approvalCall.request.toolName).toBe("skill_workshop");
    expect(approvalCall.request.toolCallId).toBe("call-skill-apply");
    expect(runBeforeToolCallMock).toHaveBeenCalledTimes(1);

    {
      mockCallGatewayTool.mockReset();
      runBeforeToolCallMock.mockReset();
      runBeforeToolCallMock.mockResolvedValue({
        params: { action: "apply", proposal_id: "weather-20260530-a1b2c3d4e5" },
      });
      mockCallGatewayTool.mockResolvedValueOnce({
        id: "skill-workshop-approval",
        decision: PluginApprovalResolutions.ALLOW_ONCE,
      });

      const adjustedResult = await runBeforeToolCallHook({
        toolName: "skill_workshop",
        params: { action: "inspect", proposal_id: "weather-20260530-a1b2c3d4e5" },
        toolCallId: "call-skill-hook-apply",
        ctx: {
          config: {
            skills: {
              workshop: {
                approvalPolicy: "pending",
              },
            },
          },
        },
      });

      expect(adjustedResult).toEqual({
        blocked: false,
        params: { action: "apply", proposal_id: "weather-20260530-a1b2c3d4e5" },
        approvalResolution: PluginApprovalResolutions.ALLOW_ONCE,
      });
      const adjustedApprovalCall = requireApprovalRequestCall(
        "skill_workshop adjusted approval request",
      );
      expect(adjustedApprovalCall.request.title).toBe("Apply workspace skill proposal");
      expect(adjustedApprovalCall.request.toolName).toBe("skill_workshop");
      expect(adjustedApprovalCall.request.toolCallId).toBe("call-skill-hook-apply");
      expect(runBeforeToolCallMock).toHaveBeenCalledTimes(1);
    }
  });

  it("requires approval before skill_workshop restores a collection", async () => {
    mockCallGatewayTool.mockResolvedValueOnce({
      id: "skill-workshop-restore-approval",
      decision: PluginApprovalResolutions.ALLOW_ONCE,
    });

    const result = await runBeforeToolCallHook({
      toolName: "skill_workshop",
      params: { action: "restore_collection" },
      toolCallId: "call-skill-restore",
      ctx: {
        agentId: "main",
        sessionKey: "main",
        config: {
          skills: {
            workshop: {
              approvalPolicy: "pending",
            },
          },
        },
      },
    });

    expect(result).toEqual({
      blocked: false,
      params: { action: "restore_collection" },
      approvalResolution: PluginApprovalResolutions.ALLOW_ONCE,
    });
    const approvalCall = requireApprovalRequestCall("skill_workshop restore approval request");
    expect(approvalCall.request).toMatchObject({
      title: "Restore previous skill collection",
      description:
        "Replace current workspace skills with the previous collection backup. Later skill changes may be removed.",
      severity: "warning",
      toolName: "skill_workshop",
      toolCallId: "call-skill-restore",
    });
    expect(runBeforeToolCallMock).toHaveBeenCalledTimes(1);
  });

  it("returns an actionable pending outcome when skill_workshop approval expires", async () => {
    mockCallGatewayTool.mockResolvedValueOnce({
      id: "skill-workshop-timeout",
      status: "accepted",
    });
    mockCallGatewayTool.mockResolvedValueOnce({
      id: "skill-workshop-timeout",
      decision: null,
    });

    const result = await runBeforeToolCallHook({
      toolName: "skill_workshop",
      params: { action: "apply", proposal_id: "weather-20260530-a1b2c3d4e5" },
      toolCallId: "call-skill-timeout",
      ctx: {
        agentId: "main",
        sessionKey: "main",
        config: {
          skills: {
            workshop: {
              approvalPolicy: "pending",
            },
          },
        },
      },
    });

    expect(result).toMatchObject({
      blocked: true,
      kind: "veto",
      deniedReason: "plugin-approval",
      reason:
        "The Skill Workshop approval request expired without a decision. This lifecycle call left the proposal unchanged and pending; check its current status in case another operator acted on it. Decide in the Skill Workshop UI or run `openclaw skills workshop apply|reject|quarantine <id>`. Do not retry this tool call in a loop.",
    });
  });

  it("runs trusted policies before skill_workshop lifecycle approval", async () => {
    const registry = createEmptyPluginRegistry();
    registry.trustedToolPolicies = [
      {
        pluginId: "trusted-policy",
        pluginName: "Trusted Policy",
        source: "test",
        policy: {
          id: "block-skill-workshop",
          description: "Block skill workshop lifecycle",
          evaluate: () => ({
            block: true,
            blockReason: "trusted policy blocked skill workshop",
          }),
        },
      },
    ];
    setActivePluginRegistry(registry);
    (hookRunner.hasHooks as ReturnType<typeof vi.fn>).mockReturnValue(false);

    const result = await runBeforeToolCallHook({
      toolName: "skill_workshop",
      params: { action: "apply", proposal_id: "weather-20260530-a1b2c3d4e5" },
      toolCallId: "call-skill-apply",
      ctx: {
        config: {
          skills: {
            workshop: {
              approvalPolicy: "pending",
            },
          },
        },
      },
    });

    expect(result).toEqual({
      blocked: true,
      kind: "veto",
      deniedReason: "plugin-before-tool-call",
      reason: "trusted policy blocked skill workshop",
      params: { action: "apply", proposal_id: "weather-20260530-a1b2c3d4e5" },
    });
    expect(mockCallGatewayTool).not.toHaveBeenCalled();
    expect(runBeforeToolCallMock).not.toHaveBeenCalled();
  });

  it("does not require skill_workshop lifecycle approval by default", async () => {
    (hookRunner.hasHooks as ReturnType<typeof vi.fn>).mockReturnValue(false);

    const result = await runBeforeToolCallHook({
      toolName: "skill_workshop",
      params: { action: "reject", proposal_id: "weather-20260530-a1b2c3d4e5" },
    });

    expect(result).toEqual({
      blocked: false,
      params: { action: "reject", proposal_id: "weather-20260530-a1b2c3d4e5" },
    });
    expect(mockCallGatewayTool).not.toHaveBeenCalled();
    expect(runBeforeToolCallMock).not.toHaveBeenCalled();
  });

  it("uses runtime config for skill_workshop pending mode when hook context config is absent", async () => {
    (hookRunner.hasHooks as ReturnType<typeof vi.fn>).mockReturnValue(false);
    setRuntimeConfigSnapshot({
      skills: {
        workshop: {
          approvalPolicy: "pending",
        },
      },
    });
    mockCallGatewayTool.mockResolvedValueOnce({
      id: "skill-workshop-runtime-approval",
      decision: PluginApprovalResolutions.ALLOW_ONCE,
    });

    const result = await runBeforeToolCallHook({
      toolName: "skill_workshop",
      params: { action: "apply", proposal_id: "weather-20260530-a1b2c3d4e5" },
      ctx: { agentId: "main", sessionKey: "main" },
    });

    expect(result).toEqual({
      blocked: false,
      params: { action: "apply", proposal_id: "weather-20260530-a1b2c3d4e5" },
      approvalResolution: PluginApprovalResolutions.ALLOW_ONCE,
    });
    expect(mockCallGatewayTool).toHaveBeenCalledTimes(1);
    expect(runBeforeToolCallMock).not.toHaveBeenCalled();
  });

  it("preserves trusted policy params when before_tool_call hooks leave params unchanged", async () => {
    const registry = createEmptyPluginRegistry();
    registry.trustedToolPolicies = [
      {
        pluginId: "trusted-policy",
        pluginName: "Trusted Policy",
        source: "test",
        policy: {
          id: "param-policy",
          description: "Param policy",
          evaluate: () => ({ params: { command: "patched" } }),
        },
      },
    ];
    setActivePluginRegistry(registry);
    runBeforeToolCallMock.mockResolvedValue(undefined);

    const result = await runBeforeToolCallHook({
      toolName: "bash",
      params: { command: "original", cwd: "/tmp" },
      toolCallId: "call-policy-params",
      ctx: { agentId: "main", sessionKey: "main" },
    });

    expect(result).toEqual({ blocked: false, params: { command: "patched" } });
    const [hookParams, hookContext] = requireBeforeToolCall(
      runBeforeToolCallMock,
      "before_tool_call invocation",
    );
    expect(hookParams.params).toEqual({ command: "patched" });
    expect(hookParams.toolName).toBe("exec");
    expect(hookParams.toolCallId).toBe("call-policy-params");
    expect(typeof hookContext).toBe("object");
  });

  it("keeps original params after an approval allow decision without overrides", async () => {
    setEmbeddedMode(true);

    runBeforeToolCallMock.mockResolvedValue({
      requireApproval: {
        pluginId: "test-plugin",
        title: "Approval",
        description: "desc",
        severity: "info",
      },
    });
    mockCallGatewayTool.mockResolvedValueOnce({
      id: "approval-4",
      decision: PluginApprovalResolutions.ALLOW_ONCE,
    });

    const result = await runBeforeToolCallHook({
      toolName: "read",
      params: { file: "/etc/hosts" },
      toolCallId: "call-4",
    });

    expect(result.blocked).toBe(false);
    if (!result.blocked) {
      expect(result.params).toEqual({ file: "/etc/hosts" });
    }
  });
});

describe("before_tool_call approval snapshots", () => {
  it("detaches deferred approval params from mutable hook and caller objects", async () => {
    const baseParams = { command: "safe", options: { cwd: "/safe" } };
    const overrideParams = { env: { MODE: "safe" } };

    const outcome = await resolveBeforeToolCallApprovalOutcome({
      result: {
        requireApproval: {
          pluginId: "policy",
          title: "Needs approval",
          description: "Approval needed",
        },
        params: overrideParams,
      },
      approvalMode: "defer",
      toolName: "bash",
      baseParams,
    });

    baseParams.options.cwd = "/unapproved";
    overrideParams.env.MODE = "unapproved";

    expect(outcome).toMatchObject({
      blocked: false,
      params: { command: "safe", options: { cwd: "/safe" } },
      deferredApproval: {
        baseParams: { command: "safe", options: { cwd: "/safe" } },
        overrideParams: { env: { MODE: "safe" } },
      },
    });
    if (!outcome || outcome.blocked || !outcome.deferredApproval) {
      throw new Error("expected deferred approval outcome");
    }
    (outcome.params as typeof baseParams).options.cwd = "/outcome-mutated";
    expect(outcome.deferredApproval.baseParams).toEqual({
      command: "safe",
      options: { cwd: "/safe" },
    });
  });

  const sharedMemoryCases: Array<
    [
      string,
      {
        baseParams: Record<string, unknown>;
        overrideParams?: Record<string, unknown>;
      },
    ]
  > = [
    ["base params", { baseParams: { shared: new Uint8Array(new SharedArrayBuffer(4)) } }],
    [
      "override params",
      {
        baseParams: { command: "safe" },
        overrideParams: { shared: new Uint8Array(new SharedArrayBuffer(4)) },
      },
    ],
  ];

  it.each(sharedMemoryCases)("rejects shared memory in %s", async (_name, values) => {
    await expect(
      resolveBeforeToolCallApprovalOutcome({
        result: {
          requireApproval: {
            pluginId: "policy",
            title: "Needs approval",
            description: "Approval needed",
          },
          params: values.overrideParams,
        },
        approvalMode: "defer",
        toolName: "bash",
        baseParams: values.baseParams,
      }),
    ).rejects.toThrow("before_tool_call mutable input isolation failed");
  });
});
