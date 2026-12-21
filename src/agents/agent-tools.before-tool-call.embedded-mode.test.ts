/**
 * Tests before_tool_call approval behavior in embedded mode: hook-failure
 * emission, broker-resolved approvals, timeout/deprecation handling, and
 * excluded-decision/report/defer flows. Trusted-policy approval routing,
 * skill_workshop lifecycle approval, and approval-snapshot detachment live
 * in agent-tools.before-tool-call.embedded-mode-trusted-policy.test.ts.
 * Ensures gateway approval requests use non-blocking semantics and preserve
 * plugin hook decisions.
 */

import { expectDefined } from "@openclaw/normalization-core";
import { createRequireRecord } from "openclaw/plugin-sdk/test-fixtures";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createExecutionIdentityAdmissionToken } from "../audit/execution-identity-admission.js";
import { clearRuntimeConfigSnapshot } from "../config/config.js";
import { setEmbeddedMode } from "../infra/embedded-mode.js";
import {
  EmbeddedPluginApprovalBroker,
  setEmbeddedPluginApprovalBroker,
} from "../infra/embedded-plugin-approval-broker.js";
import { getGlobalHookRunner, resetGlobalHookRunner } from "../plugins/hook-runner-global.js";
import type { HookRunner } from "../plugins/hooks.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import { PluginApprovalResolutions } from "../plugins/types.js";
import { createDeferredCore } from "../shared/deferred.js";
import { resolveBeforeToolCallApprovalOutcome } from "./agent-tools.before-tool-call.approval.js";
import { runBeforeToolCallHook } from "./agent-tools.before-tool-call.js";
import {
  consumePreExecutionBlockedToolCall,
  resetAdjustedParamsByToolCallIdForTests,
} from "./agent-tools.before-tool-call.state.js";
import { withGatewayToolCallerIdentity } from "./tools/gateway-caller-context.js";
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

  it("emits before_tool_call_hook_failed with the real error when a hook throws, and only then", async () => {
    runBeforeToolCallMock.mockRejectedValueOnce(new Error("boom: explicit-route lookup failed"));

    const result = await runBeforeToolCallHook({
      toolName: "message",
      params: { text: "hi" },
      toolCallId: "tc-1",
      ctx: { runId: "run-1" },
    });

    // `String(cause)` preserves the full stringified error (incl. the "Error: "
    // prefix), exactly matching the pre-existing local log line — this is the
    // real text that was previously discarded.
    const expectedError = "Error: boom: explicit-route lookup failed";
    expect(result.blocked).toBe(true);
    expect((result as { kind?: string }).kind).toBe("failure");
    expect((result as { detail?: string }).detail).toBe(expectedError);
    expect(runBeforeToolCallHookFailedMock).toHaveBeenCalledTimes(1);
    expect(runBeforeToolCallHookFailedMock).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: "message",
        toolCallId: "tc-1",
        runId: "run-1",
        error: expectedError,
      }),
      expect.objectContaining({ toolName: "message", runId: "run-1", toolCallId: "tc-1" }),
    );
  });

  it("records the hook-failure detail so a thrown block still reaches toolMetas via the state map", async () => {
    // Regression guard for the wrapper failure path: both wrapToolWithBeforeToolCallHook
    // and the tool-definition adapter *throw* on a kind:"failure" block (they never
    // call buildBlockedToolResult), so the detail must be recorded here in the catch
    // to survive to consumePreExecutionBlockedToolCall -> toolMetas -> audit trace.
    runBeforeToolCallMock.mockRejectedValueOnce(new Error("boom"));

    await runBeforeToolCallHook({
      toolName: "message",
      params: {},
      toolCallId: "tc-record",
      ctx: { runId: "run-record" },
    });

    expect(consumePreExecutionBlockedToolCall("tc-record", "run-record")).toEqual({
      blocked: true,
      detail: "Error: boom",
    });
  });

  it("bounds the recorded detail so a huge error string cannot retain unbounded memory in the map", async () => {
    runBeforeToolCallMock.mockRejectedValueOnce(new Error("X".repeat(5000)));

    const result = await runBeforeToolCallHook({
      toolName: "message",
      params: {},
      toolCallId: "tc-huge",
      ctx: { runId: "run-huge" },
    });

    // The returned outcome + log + Sentry keep the full text...
    expect((result as { detail?: string }).detail?.length).toBeGreaterThan(4000);
    // ...but the value held in the pending-call map is bounded (<= 1024 chars).
    const consumed = consumePreExecutionBlockedToolCall("tc-huge", "run-huge");
    expect(consumed.blocked).toBe(true);
    expect(consumed.detail?.length).toBe(1024);
  });

  it("does not emit before_tool_call_hook_failed for a deliberate plugin veto", async () => {
    runBeforeToolCallMock.mockResolvedValueOnce({ block: true, blockReason: "policy says no" });

    const result = await runBeforeToolCallHook({
      toolName: "message",
      params: {},
      toolCallId: "tc-2",
      ctx: { runId: "run-1" },
    });

    expect(result.blocked).toBe(true);
    expect((result as { kind?: string }).kind).toBe("veto");
    expect((result as { detail?: string }).detail).toBeUndefined();
    expect(runBeforeToolCallHookFailedMock).not.toHaveBeenCalled();
  });

  it("does not emit before_tool_call_hook_failed when a non-handler pipeline step throws", async () => {
    // The try in runBeforeToolCallHook also covers pipeline work around the
    // handler (trusted policy, approval, skill-workshop). A throw from any of
    // those is a DIFFERENT fault class and must not pollute the hook-failed
    // Sentry bucket. We stand in for that class with the earliest pipeline step
    // — the hasHooks registry probe — which runs before the handler is ever
    // invoked, so it exercises the outer catch with hookInvocationThrew=false.
    vi.mocked(hookRunner.hasHooks).mockImplementationOnce(() => {
      throw new Error("pipeline boom");
    });

    const result = await runBeforeToolCallHook({
      toolName: "message",
      params: { text: "hi" },
      toolCallId: "tc-pipeline",
      ctx: { runId: "run-1" },
    });

    // Still blocked, and the real detail is still recorded (graceful
    // degradation + audit-trace diagnostics are unchanged for this class)...
    expect(result.blocked).toBe(true);
    expect((result as { kind?: string }).kind).toBe("failure");
    expect((result as { detail?: string }).detail).toBe("Error: pipeline boom");
    expect(consumePreExecutionBlockedToolCall("tc-pipeline", "run-1")).toEqual({
      blocked: true,
      detail: "Error: pipeline boom",
    });
    // ...but the hook-failed observability signal must NOT fire — the handler
    // was never even reached.
    expect(runBeforeToolCallHookFailedMock).not.toHaveBeenCalled();
  });

  it.each(["request", "waitDecision"])(
    "cancels the gateway approval %s transport when the owning tool lifetime ends",
    async (phase) => {
      const controller = new AbortController();
      const parked = createDeferredCore();
      const pending = createDeferredCore<Record<string, unknown>>();
      let transportCancelled = false;
      mockCallGatewayTool.mockImplementation(async (method, _options, _request, extra) => {
        if (method !== `plugin.approval.${phase}`) {
          return { id: "generation-approval", status: "accepted" };
        }
        const signal = extra?.signal;
        const abort = () => {
          transportCancelled = true;
          pending.reject(signal?.reason);
        };
        signal?.addEventListener("abort", abort, { once: true });
        parked.resolve();
        try {
          return await pending.promise;
        } finally {
          signal?.removeEventListener("abort", abort);
        }
      });
      const outcome = resolveBeforeToolCallApprovalOutcome({
        result: {
          requireApproval: {
            pluginId: "mcp-policy",
            title: "MCP write",
            description: "Approve remote mutation",
          },
        },
        toolName: "mcp_write",
        baseParams: {},
        signal: controller.signal,
      });
      try {
        await parked.promise;
        controller.abort(new Error("Permission change"));
        expect(transportCancelled).toBe(true);
        await expect(outcome).resolves.toMatchObject({ blocked: true });
      } finally {
        pending.reject(controller.signal.reason);
        await outcome;
      }
    },
  );

  it("carries the host receipt fence beside the execution identity token", async () => {
    const executionIdentityToken = createExecutionIdentityAdmissionToken("run-receipt-fence");
    const receiptAuthority = vi.fn(() => true);
    runBeforeToolCallMock.mockResolvedValue({});

    await withGatewayToolCallerIdentity(
      {
        agentId: "main",
        sessionKey: "agent:main:session",
        operationalRunInstance: { instanceId: "instance-receipt", runId: "run-receipt-fence" },
        executionIdentityToken,
        receiptAuthority,
      },
      () => runBeforeToolCallHook({ toolName: "exec", params: { command: "true" } }),
    );

    const call = requireBeforeToolCall(runBeforeToolCallMock, "receipt-fenced hook invocation");
    expect(call[2]?.token).toBe(executionIdentityToken);
    expect(call[2]?.assertAuthority).toEqual(expect.any(Function));
    expect(call[2]?.assertAuthority()).toBe(true);
    expect(receiptAuthority).toHaveBeenCalledOnce();
  });

  it("blocks approval-required tools in embedded mode when no gateway approval route exists", async () => {
    setEmbeddedMode(true);
    const onResolution = vi.fn();

    runBeforeToolCallMock.mockResolvedValue({
      requireApproval: {
        pluginId: "test-plugin",
        title: "Needs approval",
        description: "Test approval request",
        severity: "info",
        onResolution,
      },
      params: { adjusted: true },
    });
    mockCallGatewayTool.mockRejectedValueOnce(new Error("gateway unavailable"));

    const result = await runBeforeToolCallHook({
      toolName: "exec",
      params: { command: "ls" },
      toolCallId: "call-1",
    });

    expect(result).toEqual({
      blocked: true,
      kind: "failure",
      disposition: "failed",
      deniedReason: "plugin-approval",
      reason: "Plugin approval required (gateway unavailable)",
      params: { command: "ls" },
    });
    expect(mockCallGatewayTool).toHaveBeenCalledWith(
      "plugin.approval.request",
      {
        timeoutMs: 130_000,
      },
      {
        agentId: undefined,
        allowedDecisions: undefined,
        description: "Test approval request",
        sessionKey: undefined,
        severity: "info",
        timeoutMs: 120_000,
        title: "Needs approval",
        toolCallId: "call-1",
        toolName: "exec",
        twoPhase: true,
      },
      { expectFinal: false },
    );
    expect(onResolution).toHaveBeenCalledTimes(1);
    expect(onResolution).toHaveBeenCalledWith(PluginApprovalResolutions.CANCELLED);
  });

  it("resolves embedded approvals through the in-process TUI broker", async () => {
    setEmbeddedMode(true);
    const broker = new EmbeddedPluginApprovalBroker();
    setEmbeddedPluginApprovalBroker(broker);
    runBeforeToolCallMock.mockResolvedValue({
      params: { action: "apply", proposal_id: "weather" },
    });

    const resultPromise = runBeforeToolCallHook({
      toolName: "skill_workshop",
      params: { action: "apply", proposal_id: "weather" },
      toolCallId: "call-skill-local",
      ctx: {
        agentId: "main",
        sessionKey: "agent:main:main",
        config: {
          skills: {
            workshop: {
              approvalPolicy: "pending",
            },
          },
        },
      },
    });
    await vi.waitFor(() => {
      expect(broker.listPending()).toHaveLength(1);
    });
    const approval = expectDefined(
      broker.listPending()[0],
      "broker.listPending()[0] test invariant",
    );
    expect(approval?.request.toolName).toBe("skill_workshop");
    expect(broker.resolve(approval?.id, "allow-once")).toBe(true);

    await expect(resultPromise).resolves.toEqual({
      blocked: false,
      params: { action: "apply", proposal_id: "weather" },
      approvalResolution: PluginApprovalResolutions.ALLOW_ONCE,
    });
    expect(mockCallGatewayTool).not.toHaveBeenCalled();
  });

  it("does not allow embedded approvals when the broker stops", async () => {
    setEmbeddedMode(true);
    const broker = new EmbeddedPluginApprovalBroker();
    setEmbeddedPluginApprovalBroker(broker);
    const onResolution = vi.fn();
    runBeforeToolCallMock.mockResolvedValue({
      requireApproval: {
        pluginId: "test-plugin",
        title: "Needs approval",
        description: "Test approval request",
        scope: { kind: "external-post", target: "git‮hub", visibility: "public" },
        severity: "info",
        timeoutBehavior: "allow",
        onResolution,
      },
      params: { adjusted: true },
    });

    const resultPromise = runBeforeToolCallHook({
      toolName: "skill_workshop",
      params: { action: "apply", proposal_id: "weather" },
      toolCallId: "call-skill-stop",
      ctx: { agentId: "main", sessionKey: "agent:main:main" },
    });
    await vi.waitFor(() => {
      expect(broker.listPending()).toHaveLength(1);
    });
    expect(broker.listPending()[0]?.request.scope).toEqual({
      kind: "external-post",
      target: "git\\u{202E}hub",
      visibility: "public",
    });

    broker.stop(new Error("local TUI stopped"));

    await expect(resultPromise).resolves.toMatchObject({
      blocked: true,
      deniedReason: "plugin-approval",
    });
    expect(onResolution).toHaveBeenCalledWith(PluginApprovalResolutions.CANCELLED);
  });

  it("blocks embedded approvals on timeout even when deprecated timeoutBehavior is allow", async () => {
    setEmbeddedMode(true);
    const broker = new EmbeddedPluginApprovalBroker();
    setEmbeddedPluginApprovalBroker(broker);
    const onResolution = vi.fn();
    runBeforeToolCallMock.mockResolvedValue({
      requireApproval: {
        pluginId: "test-plugin",
        title: "Needs approval",
        description: "Test approval request",
        timeoutMs: 1,
        timeoutBehavior: "allow",
        onResolution,
      },
      params: { adjusted: true },
    });

    const result = await runBeforeToolCallHook({
      toolName: "exec",
      params: { command: "ls" },
      toolCallId: "call-skill-timeout",
      ctx: { agentId: "main", sessionKey: "agent:main:main" },
    });

    expect(result).toEqual({
      blocked: true,
      kind: "failure",
      disposition: "timed_out",
      deniedReason: "plugin-approval",
      reason: "Approval timed out",
      params: { command: "ls" },
    });
    expect(onResolution).toHaveBeenCalledWith(PluginApprovalResolutions.TIMEOUT);
    expect(mockCallGatewayTool).not.toHaveBeenCalled();
  });

  it("warns once per plugin when deprecated timeoutBehavior allow arrives, still failing closed", async () => {
    agentToolsWarnSpy.mockClear();
    setEmbeddedMode(true);
    const broker = new EmbeddedPluginApprovalBroker();
    setEmbeddedPluginApprovalBroker(broker);
    runBeforeToolCallMock.mockResolvedValue({
      requireApproval: {
        pluginId: "deprecated-timeout-plugin",
        title: "Needs approval",
        description: "Test approval request",
        timeoutMs: 1,
        timeoutBehavior: "allow",
      },
    });

    const first = await runBeforeToolCallHook({
      toolName: "exec",
      params: { command: "ls" },
      toolCallId: "call-deprecated-warn-1",
      ctx: { agentId: "main", sessionKey: "agent:main:main" },
    });
    const second = await runBeforeToolCallHook({
      toolName: "exec",
      params: { command: "ls" },
      toolCallId: "call-deprecated-warn-2",
      ctx: { agentId: "main", sessionKey: "agent:main:main" },
    });

    expect(first).toMatchObject({ blocked: true, disposition: "timed_out" });
    expect(second).toMatchObject({ blocked: true, disposition: "timed_out" });
    const deprecationWarnings = agentToolsWarnSpy.mock.calls.filter(
      ([message]) =>
        typeof message === "string" &&
        message.includes("deprecated-timeout-plugin") &&
        message.includes("timeoutBehavior"),
    );
    expect(deprecationWarnings).toHaveLength(1);
  });

  it("blocks embedded allow decisions excluded by the request", async () => {
    setEmbeddedMode(true);
    const broker = new EmbeddedPluginApprovalBroker();
    setEmbeddedPluginApprovalBroker(broker);
    vi.spyOn(broker, "request").mockResolvedValue({
      id: "plugin:unexpected-decision",
      decision: PluginApprovalResolutions.ALLOW_ALWAYS,
    });
    const onResolution = vi.fn();
    runBeforeToolCallMock.mockResolvedValue({
      requireApproval: {
        pluginId: "test-plugin",
        title: "Restricted approval",
        description: "Allow once only",
        allowedDecisions: ["allow-once", "deny"],
        onResolution,
      },
      params: { adjusted: true },
    });

    const result = await runBeforeToolCallHook({
      toolName: "exec",
      params: { command: "unsafe-command" },
      toolCallId: "call-restricted-approval",
      ctx: { agentId: "main", sessionKey: "agent:main:main" },
    });

    expect(result).toEqual({
      blocked: true,
      kind: "failure",
      disposition: "timed_out",
      deniedReason: "plugin-approval",
      reason: "Approval timed out",
      params: { command: "unsafe-command" },
    });
    expect(onResolution).toHaveBeenCalledWith(PluginApprovalResolutions.TIMEOUT);
    expect(mockCallGatewayTool).not.toHaveBeenCalled();
  });

  it("reports approval-required tools without opening an approval request", async () => {
    runBeforeToolCallMock.mockResolvedValue({
      requireApproval: {
        pluginId: "test-plugin",
        title: "Needs approval",
        description: "Review before running",
        severity: "info",
      },
      params: { adjusted: true },
    });

    const result = await runBeforeToolCallHook({
      toolName: "exec",
      params: { command: "ls" },
      toolCallId: "call-report",
      approvalMode: "report",
    });

    expect(result).toEqual({
      blocked: true,
      kind: "failure",
      disposition: "blocked",
      deniedReason: "plugin-approval",
      reason: "Review before running",
      params: { command: "ls" },
    });
    expect(mockCallGatewayTool).not.toHaveBeenCalled();
  });

  it("defers approval-required tools without opening an approval request", async () => {
    runBeforeToolCallMock.mockResolvedValue({
      requireApproval: {
        pluginId: "test-plugin",
        title: "Needs approval",
        description: "Review before running",
        severity: "info",
      },
      params: { adjusted: true },
    });

    const result = await runBeforeToolCallHook({
      toolName: "exec",
      params: { command: "ls" },
      toolCallId: "call-defer",
      approvalMode: "defer",
    });

    expect(result).toMatchObject({
      blocked: false,
      params: { command: "ls" },
      deferredApproval: {
        toolName: "exec",
        toolCallId: "call-defer",
        baseParams: { command: "ls" },
        overrideParams: { adjusted: true },
      },
    });
    expect(mockCallGatewayTool).not.toHaveBeenCalled();
  });

  it("sends approval to gateway when NOT in embedded mode", async () => {
    setEmbeddedMode(false);

    runBeforeToolCallMock.mockResolvedValue({
      requireApproval: {
        pluginId: "test-plugin",
        title: "Needs approval",
        description: "Test approval request",
        severity: "info",
        timeoutMs: 5_000,
      },
    });

    mockCallGatewayTool.mockResolvedValue({});

    const result = await runBeforeToolCallHook({
      toolName: "exec",
      params: { command: "ls" },
      toolCallId: "call-2",
      ctx: { approvalReviewerDeviceId: "device-tui-reviewer" },
    });

    expect(result.blocked).toBe(true);
    const approvalCall = requireApprovalRequestCall("non-embedded approval request");
    expect(approvalCall.timeoutParams.timeoutMs).toBe(15_000);
    expect(approvalCall.request.pluginId).toBeUndefined();
    expect(approvalCall.request.title).toBe("Needs approval");
    expect(approvalCall.request.description).toBe("Test approval request");
    expect(approvalCall.request.severity).toBe("info");
    expect(approvalCall.request.toolName).toBe("exec");
    expect(approvalCall.request.toolCallId).toBe("call-2");
    expect(approvalCall.request.approvalReviewerDeviceIds).toEqual(["device-tui-reviewer"]);
    expect(approvalCall.request.timeoutMs).toBe(5_000);
    expect(approvalCall.request.twoPhase).toBe(true);
    expect(approvalCall.options.expectFinal).toBe(false);
  });

  it("preserves hook params override after an approval allow decision", async () => {
    setEmbeddedMode(true);

    runBeforeToolCallMock.mockResolvedValue({
      requireApproval: {
        pluginId: "test-plugin",
        title: "Approval",
        description: "desc",
        severity: "info",
      },
      params: { extraField: "injected" },
    });
    mockCallGatewayTool.mockResolvedValueOnce({
      id: "approval-3",
      decision: PluginApprovalResolutions.ALLOW_ONCE,
    });

    const result = await runBeforeToolCallHook({
      toolName: "write",
      params: { path: "/tmp/test.txt", content: "hello" },
      toolCallId: "call-3",
    });

    expect(result.blocked).toBe(false);
    if (!result.blocked) {
      expect(result.params).toEqual({
        path: "/tmp/test.txt",
        content: "hello",
        extraField: "injected",
      });
    }
  });
});
