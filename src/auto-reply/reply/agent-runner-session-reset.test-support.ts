import { resetRegisteredAgentHarnessSessions } from "../../agents/harness/registry.js";
import type { persistSessionResetLifecycle } from "../../config/sessions/session-accessor.js";
import { generateSecureUuid } from "../../infra/secure-random.js";
import "./agent-runner-session-reset.js";
import type { refreshQueuedFollowupSession } from "./queue.js";

type AgentRunnerSessionResetTestDeps = {
  generateSecureUuid: typeof generateSecureUuid;
  persistSessionResetLifecycle: typeof persistSessionResetLifecycle;
  refreshQueuedFollowupSession: typeof refreshQueuedFollowupSession;
  resetRegisteredAgentHarnessSessions: typeof resetRegisteredAgentHarnessSessions;
  error: (message: string) => void;
};

type AgentRunnerSessionResetTestApi = {
  setAgentRunnerSessionResetTestDeps(overrides?: Partial<AgentRunnerSessionResetTestDeps>): void;
};

function getTestApi(): AgentRunnerSessionResetTestApi {
  const api = (globalThis as Record<PropertyKey, unknown>)[
    Symbol.for("openclaw.agentRunnerSessionResetTestApi")
  ];
  if (!api) {
    throw new Error("agent-runner-session-reset test API is unavailable");
  }
  return api as AgentRunnerSessionResetTestApi;
}

export function setAgentRunnerSessionResetTestDeps(
  overrides?: Partial<AgentRunnerSessionResetTestDeps>,
): void {
  getTestApi().setAgentRunnerSessionResetTestDeps(overrides);
}
