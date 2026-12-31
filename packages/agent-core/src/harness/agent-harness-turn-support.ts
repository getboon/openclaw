import { toErrorObject } from "@openclaw/normalization-core/error-coercion";
import type {
  AssistantMessage,
  ImageContent,
  Model,
  UserMessage,
} from "../../../llm-core/src/index.js";
import type { AgentMessage, AgentTool, ThinkingLevel } from "../types.js";
import type {
  AgentHarnessResources,
  AgentHarnessStreamOptions,
  AgentHarnessStreamOptionsPatch,
  PromptTemplate,
  Skill,
} from "./types.js";
import { AgentHarnessError, BranchSummaryError, CompactionError, SessionError } from "./types.js";

// Turn-scoped construction, stream-option merging, and error normalization shared
// across CoreAgentHarness's prompt/compaction/tree-navigation entry points.

export function createUserMessage(text: string, images?: ImageContent[]): UserMessage {
  const content: Array<{ type: "text"; text: string } | ImageContent> = [{ type: "text", text }];
  if (images) {
    content.push(...images);
  }
  return { role: "user", content, timestamp: Date.now() };
}

export function createFailureMessage(
  model: Model,
  error: unknown,
  aborted: boolean,
): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: "" }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    stopReason: aborted ? "aborted" : "error",
    errorMessage: error instanceof Error ? error.message : String(error),
    timestamp: Date.now(),
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

export function cloneStreamOptions(
  streamOptions?: AgentHarnessStreamOptions,
): AgentHarnessStreamOptions {
  return {
    ...streamOptions,
    headers: streamOptions?.headers ? { ...streamOptions.headers } : undefined,
    metadata: streamOptions?.metadata ? { ...streamOptions.metadata } : undefined,
  };
}

export function mergeHeaders(
  ...headers: Array<Record<string, string> | undefined>
): Record<string, string> | undefined {
  const merged: Record<string, string> = {};
  let hasHeaders = false;
  for (const entry of headers) {
    if (!entry) {
      continue;
    }
    Object.assign(merged, entry);
    hasHeaders = true;
  }
  return hasHeaders ? merged : undefined;
}

export function applyStreamOptionsPatch(
  base: AgentHarnessStreamOptions,
  patch?: AgentHarnessStreamOptionsPatch,
): AgentHarnessStreamOptions {
  const result = cloneStreamOptions(base);
  if (!patch) {
    return result;
  }

  if (Object.hasOwn(patch, "transport")) {
    result.transport = patch.transport;
  }
  if (Object.hasOwn(patch, "timeoutMs")) {
    result.timeoutMs = patch.timeoutMs;
  }
  if (Object.hasOwn(patch, "maxRetries")) {
    result.maxRetries = patch.maxRetries;
  }
  if (Object.hasOwn(patch, "maxRetryDelayMs")) {
    result.maxRetryDelayMs = patch.maxRetryDelayMs;
  }
  if (Object.hasOwn(patch, "cacheRetention")) {
    result.cacheRetention = patch.cacheRetention;
  }

  if (Object.hasOwn(patch, "headers")) {
    if (patch.headers === undefined) {
      result.headers = undefined;
    } else {
      const headers = { ...result.headers };
      for (const [key, value] of Object.entries(patch.headers)) {
        if (value === undefined) {
          delete headers[key];
        } else {
          headers[key] = value;
        }
      }
      result.headers = Object.keys(headers).length > 0 ? headers : undefined;
    }
  }

  if (Object.hasOwn(patch, "metadata")) {
    if (patch.metadata === undefined) {
      result.metadata = undefined;
    } else {
      const metadata = { ...result.metadata };
      for (const [key, value] of Object.entries(patch.metadata)) {
        if (value === undefined) {
          delete metadata[key];
        } else {
          metadata[key] = value;
        }
      }
      result.metadata = Object.keys(metadata).length > 0 ? metadata : undefined;
    }
  }

  return result;
}

export function normalizeHarnessError(
  error: unknown,
  fallbackCode: AgentHarnessError["code"],
): AgentHarnessError {
  if (error instanceof AgentHarnessError) {
    return error;
  }
  const cause = toErrorObject(error, "Agent harness error");
  if (cause instanceof SessionError) {
    return new AgentHarnessError("session", cause.message, cause);
  }
  if (cause instanceof CompactionError) {
    return new AgentHarnessError("compaction", cause.message, cause);
  }
  if (cause instanceof BranchSummaryError) {
    return new AgentHarnessError("branch_summary", cause.message, cause);
  }
  return new AgentHarnessError(fallbackCode, cause.message, cause);
}

export function normalizeHookError(error: unknown): AgentHarnessError {
  return normalizeHarnessError(error, "hook");
}

export interface AgentHarnessTurnState<
  TSkill extends Skill = Skill,
  TPromptTemplate extends PromptTemplate = PromptTemplate,
  TTool extends AgentTool = AgentTool,
> {
  messages: AgentMessage[];
  resources: AgentHarnessResources<TSkill, TPromptTemplate>;
  streamOptions: AgentHarnessStreamOptions;
  sessionId: string;
  systemPrompt: string;
  model: Model;
  thinkingLevel: ThinkingLevel;
  tools: TTool[];
  activeTools: TTool[];
}
