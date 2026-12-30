import type { Model } from "../../../llm-core/src/index.js";
import {
  applyStreamOptionsPatch,
  cloneStreamOptions,
  normalizeHookError,
} from "./agent-harness-turn-support.js";
import type {
  AgentHarnessEvent,
  AgentHarnessEventResultMap,
  AgentHarnessOwnEvent,
  AgentHarnessStreamOptions,
  PromptTemplate,
  Skill,
} from "./types.js";

const SUBSCRIBER_EVENT_TYPE = "*";

type AgentHarnessHandler = (event: unknown, signal?: AbortSignal) => unknown;

/**
 * Owns CoreAgentHarness's subscriber/hook registry and fan-out. Isolated here
 * because `handlers` is never read or written outside these emit/subscribe
 * paths, unlike every other piece of harness state.
 */
export class AgentHarnessEventBus<
  TSkill extends Skill = Skill,
  TPromptTemplate extends PromptTemplate = PromptTemplate,
> {
  private handlers = new Map<string, Set<AgentHarnessHandler>>();

  private getHandlers(type: string): Set<AgentHarnessHandler> | undefined {
    return this.handlers.get(type);
  }

  async emitOwn(
    event: AgentHarnessOwnEvent<TSkill, TPromptTemplate>,
    signal?: AbortSignal,
  ): Promise<void> {
    for (const listener of this.getHandlers(SUBSCRIBER_EVENT_TYPE) ?? []) {
      try {
        await listener(event, signal);
      } catch (error) {
        throw normalizeHookError(error);
      }
    }
  }

  async emitAny(
    event: AgentHarnessEvent<TSkill, TPromptTemplate>,
    signal?: AbortSignal,
  ): Promise<void> {
    for (const listener of this.getHandlers(SUBSCRIBER_EVENT_TYPE) ?? []) {
      try {
        await listener(event, signal);
      } catch (error) {
        throw normalizeHookError(error);
      }
    }
  }

  async emitHook<TType extends keyof AgentHarnessEventResultMap>(
    event: Extract<AgentHarnessOwnEvent, { type: TType }>,
  ): Promise<AgentHarnessEventResultMap[TType] | undefined> {
    const handlers = this.getHandlers(event.type);
    if (!handlers || handlers.size === 0) {
      return undefined;
    }
    let lastResult: AgentHarnessEventResultMap[TType] | undefined;
    for (const handler of handlers) {
      try {
        // SAFETY: handlers are stored type-erased; `on`/`subscribe` already enforce this shape.
        const result = (await handler(event)) as AgentHarnessEventResultMap[TType] | undefined;
        if (result !== undefined) {
          lastResult = result;
        }
      } catch (error) {
        throw normalizeHookError(error);
      }
    }
    return lastResult;
  }

  async emitBeforeProviderRequest(
    model: Model,
    sessionId: string,
    streamOptions: AgentHarnessStreamOptions,
  ): Promise<AgentHarnessStreamOptions> {
    const handlers = this.getHandlers("before_provider_request");
    let current = cloneStreamOptions(streamOptions);
    if (!handlers || handlers.size === 0) {
      return current;
    }
    for (const handler of handlers) {
      try {
        const result = (await handler({
          type: "before_provider_request",
          model,
          sessionId,
          streamOptions: cloneStreamOptions(current),
          // SAFETY: handlers are stored type-erased; `on` already enforces this result shape.
        })) as AgentHarnessEventResultMap["before_provider_request"];
        if (result?.streamOptions) {
          current = applyStreamOptionsPatch(current, result.streamOptions);
        }
      } catch (error) {
        throw normalizeHookError(error);
      }
    }
    return current;
  }

  async emitBeforeProviderPayload(model: Model, payload: unknown): Promise<unknown> {
    const handlers = this.getHandlers("before_provider_payload");
    let current = payload;
    if (!handlers || handlers.size === 0) {
      return current;
    }
    for (const handler of handlers) {
      try {
        const result = (await handler({
          type: "before_provider_payload",
          model,
          payload: current,
          // SAFETY: handlers are stored type-erased; `on` already enforces this result shape.
        })) as AgentHarnessEventResultMap["before_provider_payload"];
        if (result !== undefined) {
          current = result.payload;
        }
      } catch (error) {
        throw normalizeHookError(error);
      }
    }
    return current;
  }

  subscribe(
    listener: (
      event: AgentHarnessEvent<TSkill, TPromptTemplate>,
      signal?: AbortSignal,
    ) => Promise<void> | void,
  ): () => void {
    let handlers = this.handlers.get(SUBSCRIBER_EVENT_TYPE);
    if (!handlers) {
      handlers = new Set();
      this.handlers.set(SUBSCRIBER_EVENT_TYPE, handlers);
    }
    // SAFETY: storage erases each handler's specific event/result type to one generic signature.
    handlers.add(listener as AgentHarnessHandler);
    return () => handlers.delete(listener as AgentHarnessHandler); // SAFETY: same erased signature.
  }

  on<TType extends keyof AgentHarnessEventResultMap>(
    type: TType,
    handler: (
      event: Extract<AgentHarnessOwnEvent, { type: TType }>,
    ) => Promise<AgentHarnessEventResultMap[TType]> | AgentHarnessEventResultMap[TType],
  ): () => void {
    let handlers = this.handlers.get(type);
    if (!handlers) {
      handlers = new Set();
      this.handlers.set(type, handlers);
    }
    // SAFETY: storage erases each handler's specific event/result type to one generic signature.
    handlers.add(handler as AgentHarnessHandler);
    return () => handlers.delete(handler as AgentHarnessHandler); // SAFETY: same erased signature.
  }
}
