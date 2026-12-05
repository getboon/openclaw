import { beforeEach, describe, expect, it, vi } from "vitest";
import { FailoverError } from "../../agents/failover-error.js";
import { renderFailoverCodeUserCopy } from "../../agents/failover/user-copy.js";
import * as providerFailover from "../../plugins/provider-failover.js";
import { createAgentLifecycleTerminalBackstop } from "./agent-lifecycle-terminal.js";

const { emitAgentEvent } = vi.hoisted(() => ({ emitAgentEvent: vi.fn() }));

vi.mock("../../infra/agent-events.js", () => ({ emitAgentEvent }));

const PRECHECK_ERROR = "Context overflow: prompt too large for the model (precheck).";

function createBackstop() {
  return createAgentLifecycleTerminalBackstop({
    runId: "run-1",
    getLifecycleGeneration: () => "gen-1",
    resolveTerminationFields: () => ({}),
  });
}

function finishing(data: Record<string, unknown> = {}) {
  return { stream: "lifecycle", data: { phase: "finishing", ...data } };
}

describe("createAgentLifecycleTerminalBackstop", () => {
  beforeEach(() => {
    emitAgentEvent.mockClear();
  });

  it("clears the deferred error and metadata when a later finishing event recovers", () => {
    const backstop = createBackstop();

    backstop.note(finishing({ error: PRECHECK_ERROR, timeoutPhase: "x" }));
    backstop.note(finishing());

    expect(backstop.getDeferredError()).toBeUndefined();
    backstop.emit("end", { meta: {} });
    expect(emitAgentEvent).toHaveBeenCalledTimes(1);
    const data = emitAgentEvent.mock.calls[0]?.[0].data;
    expect(data?.phase).toBe("end");
    expect(data).not.toHaveProperty("timeoutPhase");
  });

  it("keeps the error from the last finishing event", () => {
    const backstop = createBackstop();

    backstop.note(finishing());
    backstop.note(finishing({ error: "boom" }));

    expect(backstop.getDeferredError()).toBe("boom");
  });

  it("keeps a finishing error across later non-lifecycle events", () => {
    const backstop = createBackstop();

    backstop.note(finishing({ error: "boom" }));
    backstop.note({ stream: "tool", data: { phase: "finishing" } });

    expect(backstop.getDeferredError()).toBe("boom");
  });

  it.each(["typed", "raw"] as const)(
    "publishes bounded selected-profile recovery from %s failures without discovering providers",
    (kind) => {
      const classifyProvider = vi
        .spyOn(providerFailover, "classifyProviderFailoverSignalWithPlugin")
        .mockImplementation(() => {
          throw new Error("Terminal presentation must not discover providers");
        });
      try {
        const profileId = "openai:private-profile";
        const rawCause = `Codex app-server auth profile "${profileId}" was not found`;
        const terminal = createAgentLifecycleTerminalBackstop({
          runId: "missing-selected-profile",
          sessionKey: "agent:main:test",
          getLifecycleGeneration: () => "test-generation",
          resolveTerminationFields: () => ({}),
        });

        const error =
          kind === "typed"
            ? new FailoverError(rawCause, {
                reason: "auth",
                code: "selected_auth_profile_unavailable",
                profileId,
                cause: new Error(rawCause),
              })
            : Object.assign(new Error(rawCause), {
                code: "selected_auth_profile_unavailable",
              });
        terminal.emit("error", error);

        const event = emitAgentEvent.mock.calls[0]?.[0];
        expect(event.data.error).toBe(
          renderFailoverCodeUserCopy("selected_auth_profile_unavailable"),
        );
        expect(JSON.stringify(event)).not.toContain(profileId);
        expect(JSON.stringify(event)).not.toContain(rawCause);
        expect(classifyProvider).not.toHaveBeenCalled();
      } finally {
        classifyProvider.mockRestore();
      }
    },
  );
});
