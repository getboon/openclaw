type AgentRunTerminalModelRef = { provider: string; model: string };

export type AgentRunTerminalReceipt = {
  runId: string;
  sessionId: string;
  turnId: string;
  requested: AgentRunTerminalModelRef;
  effective: AgentRunTerminalModelRef & { responseModel: string };
  successfulToolNames: string[];
  rerouted: boolean;
  terminalDisposition: "visible" | "not-visible";
};

export function normalizeAgentRunTerminalReceipt(
  value: unknown,
): AgentRunTerminalReceipt | undefined {
  const receipt = value as AgentRunTerminalReceipt | undefined;
  return receipt &&
    typeof receipt.runId === "string" &&
    typeof receipt.sessionId === "string" &&
    typeof receipt.turnId === "string" &&
    receipt.requested &&
    receipt.effective &&
    Array.isArray(receipt.successfulToolNames)
    ? receipt
    : undefined;
}

/**
 * Builds the terminal-run evidence receipt from primitive attempt facts. The
 * single owner for this shape: every embedded-run attempt path (the full
 * `prepareEmbeddedRunTerminal` pipeline and the monolithic `run.ts` dispatch
 * loop alike) must call this rather than hand-rolling the same fields, or a
 * divergence here silently blanks `agentMeta.terminalReceipt` for every
 * consumer (gateway terminal snapshot, `agent.wait` RPC, QA evidence).
 */
export function buildAgentRunTerminalReceipt(input: {
  runId: string;
  sessionId: string;
  /** Exact harness-reported turn id, when a harness tracks one distinct from `runId`. */
  turnId?: string;
  requestedProvider: string;
  requestedModel: string;
  effectiveProvider: string;
  effectiveModel: string;
  responseModel: string;
  toolMetas: ReadonlyArray<{ toolName: string; isError?: boolean }>;
  /** Code-Mode-decoded nested tool names, for harnesses that track them separately. */
  additionalSuccessfulToolNames?: readonly string[];
}): Omit<AgentRunTerminalReceipt, "terminalDisposition"> {
  const successfulToolNames = [
    ...new Set(
      input.toolMetas
        .filter((entry) => entry.isError === false)
        .map((entry) => entry.toolName.trim())
        .filter(Boolean),
    ),
  ];
  const additionalToolNames = [
    ...new Set(
      (input.additionalSuccessfulToolNames ?? []).map((name) => name.trim()).filter(Boolean),
    ),
  ]
    .filter((name) => !successfulToolNames.includes(name))
    .toSorted();
  successfulToolNames.push(...additionalToolNames);
  return {
    runId: input.runId,
    sessionId: input.sessionId,
    turnId: input.turnId?.trim() || input.runId,
    requested: { provider: input.requestedProvider, model: input.requestedModel },
    effective: {
      provider: input.effectiveProvider,
      model: input.effectiveModel,
      responseModel: input.responseModel,
    },
    successfulToolNames,
    rerouted:
      input.effectiveProvider !== input.requestedProvider ||
      input.effectiveModel !== input.requestedModel ||
      input.responseModel !== input.requestedModel,
  };
}
