// Fixtures and helpers ported from the pre-split `runAgentTurnWithFallback`
// describe block, kept separate from agent-runner-execution.test-support.ts
// because their fixed defaults differ from (and must not be mixed with) that
// file's `executeAgentTurn`-era equivalents — see createFallbackTurnFollowupRun.
import {
  createUserTurnTranscriptRecorder,
  type PersistedUserTurnMessage,
} from "../../sessions/user-turn-transcript.js";
import type { TemplateContext } from "../templating.js";
import type { GetReplyOptions, ReplyPayload } from "../types.js";
import { createMockTypingSignaler } from "./agent-runner-execution.test-support.js";
import type { FollowupRun } from "./queue.js";
import type { ReplyOperation } from "./reply-run-registry.js";
import type { TypingSignaler } from "./typing-mode.js";

// `runAgentTurnWithFallback` was replaced by `executeAgentTurn` in the
// agent-runner-execution split; keep the historical local name so the large
// number of call sites ported from the pre-split monolith test file don't
// need touching.
export async function getRunAgentTurnWithFallback() {
  return (await import("./agent-runner-execution.js")).executeAgentTurn;
}

// run-entry.ts's own `run` candidate callback requires a truthy 3rd `options`
// argument (it throws "missing routing provenance" otherwise). The pre-split
// monolith's own local model-fallback-runner mock defaulted this
// transparently for every `params.run(provider, model)` call site; this
// shared mock (agent-runner-execution.test-support.ts) does not, so ported
// call sites must supply it explicitly.
export const DEFAULT_MODEL_ROUTING_OPTIONS = {
  modelRoutingProvenance: {
    requestedProvider: "anthropic",
    requestedModel: "claude",
    stage: "initial" as const,
  },
};

export type FallbackTurnRunnerParams = {
  provider: string;
  model: string;
  sessionId?: string;
  abortSignal?: AbortSignal;
  run: (provider: string, model: string) => Promise<unknown>;
  classifyResult?: (params: {
    // run-entry.ts instantiates `runWithModelFallback<RunEntryCandidate<T>>`, so the
    // real `classifyResult`/outer-result contract nests the candidate payload one
    // level under `result` alongside the sibling `turnAttempt` context-engine facts
    // (see `RunEntryCandidate<T>` in src/agents/embedded-agent-runner/run-entry.ts).
    // Flattening this to the bare payload shape breaks the real `candidate.result`
    // access path even though it still type-checks against a too-loose local alias.
    result: {
      result: { payloads?: Array<{ text?: string; isError?: boolean; isReasoning?: boolean }> };
      turnAttempt?: unknown;
    };
    provider: string;
    model: string;
    attempt: number;
    total: number;
  }) => Promise<unknown>;
};

export type FallbackTurnEmbeddedAgentParams = {
  lifecycleGeneration?: string;
  onExecutionStarted?: (info?: { lifecycleGeneration?: string }) => void;
  onExecutionPhase?: (info: {
    phase:
      | "runner_entered"
      | "workspace"
      | "runtime_plugins"
      | "before_agent_reply"
      | "model_resolution"
      | "auth"
      | "context_engine"
      | "attempt_dispatch"
      | "context_assembled"
      | "turn_accepted"
      | "process_spawned"
      | "tool_execution_started"
      | "assistant_output_started"
      | "model_call_started";
    provider?: string;
    model?: string;
    backend?: string;
    source?: string;
    tool?: string;
    toolCallId?: string;
    itemId?: string;
    firstModelCallStarted?: boolean;
  }) => void;
  onBlockReply?: (payload: { text?: string; mediaUrls?: string[] }) => Promise<void> | void;
  onToolResult?: (payload: { text?: string; mediaUrls?: string[] }) => Promise<void> | void;
  onReasoningStream?: (payload: {
    text?: string;
    mediaUrls?: string[];
    isReasoningSnapshot?: boolean;
    requiresReasoningProgressOptIn?: boolean;
  }) => Promise<void> | void;
  onItemEvent?: (payload: {
    itemId?: string;
    toolCallId?: string;
    kind?: string;
    title?: string;
    name?: string;
    phase?: string;
    status?: string;
    summary?: string;
    progressText?: string;
    approvalId?: string;
    approvalSlug?: string;
  }) => Promise<void> | void;
  onAgentEvent?: (payload: {
    stream: string;
    data: Record<string, unknown>;
    sessionKey?: string;
  }) => Promise<void> | void;
};

/**
 * Fixture ported from the pre-split `runAgentTurnWithFallback` describe
 * block. Its fixed `/tmp`-style paths and `agentId: "agent"` default are
 * load-bearing for several ported tests' literal assertions — do not fold
 * this into `createFollowupRun`, whose isolated temp dir and
 * `thinkingCatalog` default change downstream catalog-discovery behavior.
 */
export function createFallbackTurnFollowupRun(): FollowupRun {
  return {
    prompt: "hello",
    summaryLine: "hello",
    enqueuedAt: Date.now(),
    run: {
      agentId: "agent",
      agentDir: "/tmp/agent",
      sessionId: "session",
      sessionKey: "main",
      messageProvider: "whatsapp",
      sessionFile: "/tmp/session.jsonl",
      workspaceDir: "/tmp",
      config: {},
      skillsSnapshot: {},
      provider: "anthropic",
      model: "claude",
      thinkLevel: "low",
      verboseLevel: "off",
      elevatedLevel: "off",
      bashElevated: {
        enabled: false,
        allowed: false,
        defaultLevel: "off",
      },
      timeoutMs: 1_000,
      blockReplyBreak: "message_end",
    },
  } as unknown as FollowupRun;
}

// Pairs with createFallbackTurnFollowupRun: ported from the pre-split
// monolith, which resolved no transcript target (`() => undefined`) rather
// than the concrete fixture target `createTestUserTurnRecorder` supplies.
export function createFallbackTurnUserRecorder(message: PersistedUserTurnMessage) {
  return createUserTurnTranscriptRecorder({
    message,
    target: () => undefined,
    updateMode: "none",
  });
}

export function createMinimalFallbackTurnParams(overrides?: {
  followupRun?: FollowupRun;
  opts?: GetReplyOptions;
  replyOperation?: ReplyOperation;
  sessionCtx?: TemplateContext;
  typingSignals?: TypingSignaler;
}) {
  return {
    commandBody: "fix it",
    followupRun: overrides?.followupRun ?? createFallbackTurnFollowupRun(),
    sessionCtx:
      overrides?.sessionCtx ??
      ({
        Provider: "whatsapp",
        MessageSid: "msg",
      } as unknown as TemplateContext),
    opts: overrides?.opts ?? ({} satisfies GetReplyOptions),
    replyOperation: overrides?.replyOperation,
    typingSignals: overrides?.typingSignals ?? createMockTypingSignaler(),
    blockReplyPipeline: null,
    blockStreamingEnabled: false,
    resolvedBlockStreamingBreak: "message_end" as const,
    applyReplyToMode: (payload: ReplyPayload) => payload,
    shouldEmitToolResult: () => true,
    shouldEmitToolOutput: () => false,
    pendingToolTasks: new Set<Promise<void>>(),
    resetSessionAfterRoleOrderingConflict: async () => false,
    isHeartbeat: false,
    sessionKey: "main",
    getActiveSessionEntry: () => undefined,
    resolvedVerboseLevel: "off" as const,
  };
}
