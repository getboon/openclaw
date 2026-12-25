import { describe, expect, it, vi } from "vitest";
import { ToolAuthorizationError } from "./common.js";
import { createSessionsTool } from "./sessions-tool.js";

describe("sessions tool runSessionKey wiring", () => {
  it('binds sessionKey:"current" to the live run session, not the policy/sandbox session', async () => {
    const callGateway = vi.fn().mockResolvedValue({ ok: true });
    const tool = createSessionsTool({
      agentSessionKey: "agent:main:telegram:direct:123",
      runSessionKey: "agent:main:main",
      requesterAgentIdOverride: "main",
      callGateway,
    });

    await tool.execute("sandboxed-current", {
      action: "patch",
      sessionKey: "current",
      label: "Live Run",
    });

    expect(callGateway).toHaveBeenCalledWith({
      method: "sessions.patch",
      params: { key: "agent:main:main", label: "Live Run" },
    });
  });

  it('keeps the spawned-session ownership gate keyed on the policy session, not the run session, for "current"', async () => {
    const callGateway = vi.fn().mockResolvedValue({ ok: true });
    const tool = createSessionsTool({
      agentSessionKey: "agent:main:main",
      runSessionKey: "agent:support:main:run:abcde123",
      requesterAgentIdOverride: "main",
      sandboxed: true,
      callGateway,
    });

    await expect(
      tool.execute("sandboxed-current-cross-agent", {
        action: "patch",
        sessionKey: "current",
        label: "Live Run",
      }),
    ).rejects.toThrow(ToolAuthorizationError);
  });
});
