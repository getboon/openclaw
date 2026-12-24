import { describe, expect, it, vi } from "vitest";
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
});
