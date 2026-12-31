import { describe, expect, it } from "vitest";
import {
  buildAgentRunTerminalReceipt,
  normalizeAgentRunTerminalReceipt,
} from "./agent-run-terminal-receipt.js";

describe("buildAgentRunTerminalReceipt", () => {
  // ENG-23744: run.ts's monolithic dispatch loop never called any receipt
  // builder, so agentMeta.terminalReceipt stayed undefined for every real run
  // — silently blanking it for every gateway/agent.wait consumer. This is the
  // single owner both run.ts and prepareEmbeddedRunTerminal must call.
  const base = {
    runId: "run-1",
    sessionId: "session-1",
    requestedProvider: "mock-openai",
    requestedModel: "gpt-5.6-luna",
    effectiveProvider: "mock-openai",
    effectiveModel: "gpt-5.6-luna",
    responseModel: "gpt-5.6-luna",
    toolMetas: [],
  };

  it("produces a receipt that normalizes successfully", () => {
    const receipt = buildAgentRunTerminalReceipt(base);
    expect(normalizeAgentRunTerminalReceipt(receipt)).toBe(receipt);
  });

  it("falls back turnId to runId when no distinct harness turn id is given", () => {
    expect(buildAgentRunTerminalReceipt(base).turnId).toBe("run-1");
  });

  it("uses a provided turnId over the runId fallback", () => {
    expect(buildAgentRunTerminalReceipt({ ...base, turnId: "turn-9" }).turnId).toBe("turn-9");
  });

  it("is not rerouted when effective matches requested exactly", () => {
    expect(buildAgentRunTerminalReceipt(base).rerouted).toBe(false);
  });

  it("is rerouted when the effective provider diverges from the requested provider", () => {
    const receipt = buildAgentRunTerminalReceipt({ ...base, effectiveProvider: "openai" });
    expect(receipt.rerouted).toBe(true);
  });

  it("is rerouted when the effective model diverges from the requested model", () => {
    const receipt = buildAgentRunTerminalReceipt({ ...base, effectiveModel: "gpt-5.6-luna-alt" });
    expect(receipt.rerouted).toBe(true);
  });

  it("is rerouted when only the response model diverges from the requested model", () => {
    // The model-switch-follow-up QA scenario asserts this exact third leg.
    const receipt = buildAgentRunTerminalReceipt({ ...base, responseModel: "gpt-5.6-luna-alt" });
    expect(receipt.rerouted).toBe(true);
  });

  it("collects successful tool names, deduped, from toolMetas", () => {
    const receipt = buildAgentRunTerminalReceipt({
      ...base,
      toolMetas: [
        { toolName: "read", isError: false },
        { toolName: "read", isError: false },
        { toolName: "write", isError: false },
        { toolName: "exec", isError: true },
        { toolName: "exec" },
      ],
    });
    expect(receipt.successfulToolNames).toEqual(["read", "write"]);
  });

  it("merges additional (Code-Mode-nested) successful tool names after direct ones, deduped and sorted", () => {
    const receipt = buildAgentRunTerminalReceipt({
      ...base,
      toolMetas: [{ toolName: "read", isError: false }],
      additionalSuccessfulToolNames: ["write", "read", "search", "write"],
    });
    expect(receipt.successfulToolNames).toEqual(["read", "search", "write"]);
  });
});
