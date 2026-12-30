import type { Model } from "../../../llm-core/src/index.js";
import { resolveAgentReasoningOption } from "../reasoning.js";
import { type AgentCoreRuntimeDeps, resolveAgentCoreStreamFn } from "../runtime-deps.js";
import type {
  AgentContext,
  AgentLoopConfig,
  AgentMessage,
  AgentTool,
  QueueMode,
  StreamFn,
} from "../types.js";
import {
  mergeHeaders,
  normalizeHookError,
  type AgentHarnessTurnState,
} from "./agent-harness-turn-support.js";
import { convertToLlm } from "./messages.js";
import type {
  AgentHarnessEventResultMap,
  AgentHarnessOptions,
  AgentHarnessOwnEvent,
  AgentHarnessStreamOptions,
  PromptTemplate,
  Skill,
} from "./types.js";

// Builds the per-turn agent-loop context, stream function, and loop config that
// CoreAgentHarness.executeTurn() feeds to runAgentLoop(). Grouped together
// because they share the live getTurnState()/setTurnState() turn cursor and the
// event-bus emit calls, not because any one piece is independently reusable.

export function buildTurnContext<
  TSkill extends Skill,
  TPromptTemplate extends PromptTemplate,
  TTool extends AgentTool,
>(
  turnState: AgentHarnessTurnState<TSkill, TPromptTemplate, TTool>,
  systemPrompt?: string,
): AgentContext {
  return {
    systemPrompt: systemPrompt ?? turnState.systemPrompt,
    messages: turnState.messages.slice(),
    tools: turnState.activeTools.slice(),
  };
}

export async function drainHarnessQueue(
  queue: AgentMessage[],
  mode: QueueMode,
  emitQueueUpdate: () => Promise<void>,
): Promise<AgentMessage[]> {
  const messages = mode === "all" ? queue.splice(0) : queue.splice(0, 1);
  if (messages.length === 0) {
    return messages;
  }
  try {
    await emitQueueUpdate();
    return messages;
  } catch (error) {
    queue.unshift(...messages);
    throw normalizeHookError(error);
  }
}

export interface AgentHarnessStreamFnDeps<
  TSkill extends Skill = Skill,
  TPromptTemplate extends PromptTemplate = PromptTemplate,
> {
  getApiKeyAndHeaders?: AgentHarnessOptions["getApiKeyAndHeaders"];
  runtime?: AgentCoreRuntimeDeps;
  emitBeforeProviderRequest: (
    model: Model,
    sessionId: string,
    streamOptions: AgentHarnessStreamOptions,
  ) => Promise<AgentHarnessStreamOptions>;
  emitBeforeProviderPayload: (model: Model, payload: unknown) => Promise<unknown>;
  emitOwn: (
    event: AgentHarnessOwnEvent<TSkill, TPromptTemplate>,
    signal?: AbortSignal,
  ) => Promise<void>;
}

export function createHarnessStreamFn<
  TSkill extends Skill,
  TPromptTemplate extends PromptTemplate,
  TTool extends AgentTool,
>(
  deps: AgentHarnessStreamFnDeps<TSkill, TPromptTemplate>,
  getTurnState: () => AgentHarnessTurnState<TSkill, TPromptTemplate, TTool>,
): StreamFn {
  return async (model, context, streamOptions) => {
    const turnState = getTurnState();
    const auth = await deps.getApiKeyAndHeaders?.(model);
    const snapshotOptions: AgentHarnessStreamOptions = {
      ...turnState.streamOptions,
      headers: mergeHeaders(turnState.streamOptions.headers, auth?.headers),
    };
    const requestOptions = await deps.emitBeforeProviderRequest(
      model,
      turnState.sessionId,
      snapshotOptions,
    );
    return resolveAgentCoreStreamFn(deps.runtime)(model, context, {
      cacheRetention: requestOptions.cacheRetention,
      headers: requestOptions.headers,
      maxRetries: requestOptions.maxRetries,
      maxRetryDelayMs: requestOptions.maxRetryDelayMs,
      metadata: requestOptions.metadata,
      onPayload: async (payload) => await deps.emitBeforeProviderPayload(model, payload),
      onResponse: async (response) => {
        const headers = { ...response.headers };
        await deps.emitOwn(
          { type: "after_provider_response", status: response.status, headers },
          streamOptions?.signal,
        );
      },
      reasoning: streamOptions?.reasoning,
      signal: streamOptions?.signal,
      sessionId: turnState.sessionId,
      timeoutMs: requestOptions.timeoutMs,
      transport: requestOptions.transport,
      apiKey: auth?.apiKey,
    });
  };
}

export interface AgentHarnessLoopConfigDeps<
  TSkill extends Skill,
  TPromptTemplate extends PromptTemplate,
  TTool extends AgentTool,
> {
  emitHook: <TType extends keyof AgentHarnessEventResultMap>(
    event: Extract<AgentHarnessOwnEvent<TSkill, TPromptTemplate>, { type: TType }>,
  ) => Promise<AgentHarnessEventResultMap[TType] | undefined>;
  flushPendingSessionWrites: () => Promise<void>;
  createTurnState: () => Promise<AgentHarnessTurnState<TSkill, TPromptTemplate, TTool>>;
  getSteerQueue: () => AgentMessage[];
  getSteeringQueueMode: () => QueueMode;
  getFollowUpQueue: () => AgentMessage[];
  getFollowUpQueueMode: () => QueueMode;
  emitQueueUpdate: () => Promise<void>;
}

export function createHarnessLoopConfig<
  TSkill extends Skill,
  TPromptTemplate extends PromptTemplate,
  TTool extends AgentTool,
>(
  deps: AgentHarnessLoopConfigDeps<TSkill, TPromptTemplate, TTool>,
  getTurnState: () => AgentHarnessTurnState<TSkill, TPromptTemplate, TTool>,
  setTurnState: (turnState: AgentHarnessTurnState<TSkill, TPromptTemplate, TTool>) => void,
): AgentLoopConfig {
  const turnState = getTurnState();
  return {
    model: turnState.model,
    thinkingLevel: turnState.thinkingLevel,
    reasoning: resolveAgentReasoningOption(turnState.model, turnState.thinkingLevel),
    convertToLlm,
    transformContext: async (messages) => {
      const result = await deps.emitHook({ type: "context", messages: [...messages] });
      return result?.messages ?? messages;
    },
    beforeToolCall: async ({ toolCall, args }) => {
      const result = await deps.emitHook({
        type: "tool_call",
        toolCallId: toolCall.id,
        toolName: toolCall.name,
        // SAFETY: tool-call args are always a parsed JSON object at this point in the loop.
        input: args as Record<string, unknown>,
      });
      return result ? { block: result.block, reason: result.reason } : undefined;
    },
    afterToolCall: async ({ toolCall, args, result, isError, executionStarted }) => {
      const patch = await deps.emitHook({
        type: "tool_result",
        toolCallId: toolCall.id,
        toolName: toolCall.name,
        // SAFETY: tool-call args are always a parsed JSON object at this point in the loop.
        input: args as Record<string, unknown>,
        content: result.content,
        details: result.details,
        isError,
        executionStarted,
      });
      return patch
        ? {
            content: patch.content,
            details: patch.details,
            isError: patch.isError,
            terminate: patch.terminate,
          }
        : undefined;
    },
    prepareNextTurn: async () => {
      await deps.flushPendingSessionWrites();
      const nextTurnState = await deps.createTurnState();
      setTurnState(nextTurnState);
      return {
        context: buildTurnContext(nextTurnState),
        model: nextTurnState.model,
        thinkingLevel: nextTurnState.thinkingLevel,
      };
    },
    getSteeringMessages: async () =>
      drainHarnessQueue(deps.getSteerQueue(), deps.getSteeringQueueMode(), deps.emitQueueUpdate),
    getFollowUpMessages: async () =>
      drainHarnessQueue(deps.getFollowUpQueue(), deps.getFollowUpQueueMode(), deps.emitQueueUpdate),
  };
}
