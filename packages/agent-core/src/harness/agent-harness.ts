import { toErrorObject } from "@openclaw/normalization-core/error-coercion";
// Agent Core module implements agent harness behavior.
import type {
  AssistantMessage,
  ImageContent,
  Model,
  UserMessage,
} from "../../../llm-core/src/index.js";
import { runAgentLoop } from "../agent-loop.js";
import type { AgentCoreRuntimeDeps } from "../runtime-deps.js";
import type { AgentEvent, AgentMessage, AgentTool, QueueMode, ThinkingLevel } from "../types.js";
import {
  type AgentHarnessCompactionDeps,
  runHarnessCompaction,
  runHarnessTreeNavigation,
} from "./agent-harness-compaction-turn.js";
import { AgentHarnessEventBus } from "./agent-harness-event-bus.js";
import {
  buildTurnContext,
  createHarnessLoopConfig,
  createHarnessStreamFn,
} from "./agent-harness-loop-wiring.js";
import {
  type AgentHarnessTurnState,
  createFailureMessage,
  createUserMessage,
  cloneStreamOptions,
  normalizeHarnessError,
  normalizeHookError,
} from "./agent-harness-turn-support.js";
import { formatPromptTemplateInvocation } from "./prompt-template-arguments.js";
import { formatSkillInvocation } from "./skills.js";
import type {
  AbortResult,
  AgentHarnessEvent,
  AgentHarnessEventResultMap,
  AgentHarnessOptions,
  AgentHarnessOwnEvent,
  AgentHarnessPhase,
  AgentHarnessResources,
  AgentHarnessStreamOptions,
  ExecutionEnv,
  NavigateTreeResult,
  PendingSessionWrite,
  PromptTemplate,
  Session,
  Skill,
} from "./types.js";
import { AgentHarnessError } from "./types.js";

/** Stateful harness for running, steering, compacting, and navigating sessions. */
export class CoreAgentHarness<
  TSkill extends Skill = Skill,
  TPromptTemplate extends PromptTemplate = PromptTemplate,
  TTool extends AgentTool = AgentTool,
> {
  readonly env: ExecutionEnv;
  private session: Session;
  private phase: AgentHarnessPhase = "idle";
  private runAbortController?: AbortController;
  private runPromise?: Promise<void>;
  private pendingSessionWrites: PendingSessionWrite[] = [];
  private model: Model;
  private thinkingLevel: ThinkingLevel;
  private systemPrompt: AgentHarnessOptions<TSkill, TPromptTemplate, TTool>["systemPrompt"];
  private streamOptions: AgentHarnessStreamOptions;
  private getApiKeyAndHeaders?: AgentHarnessOptions["getApiKeyAndHeaders"];
  private runtime?: AgentCoreRuntimeDeps;
  private resources: AgentHarnessResources<TSkill, TPromptTemplate>;
  private tools = new Map<string, TTool>();
  private activeToolNames: string[];
  private steerQueue: UserMessage[] = [];
  private steeringQueueMode: QueueMode;
  private followUpQueue: UserMessage[] = [];
  private followUpQueueMode: QueueMode;
  private nextTurnQueue: AgentMessage[] = [];
  private eventBus = new AgentHarnessEventBus<TSkill, TPromptTemplate>();

  constructor(options: AgentHarnessOptions<TSkill, TPromptTemplate, TTool>) {
    this.env = options.env;
    this.session = options.session;
    this.resources = options.resources ?? {};
    this.streamOptions = cloneStreamOptions(options.streamOptions);
    this.systemPrompt = options.systemPrompt;
    this.getApiKeyAndHeaders = options.getApiKeyAndHeaders;
    this.runtime = options.runtime;
    for (const tool of options.tools ?? []) {
      this.tools.set(tool.name, tool);
    }
    this.model = options.model;
    this.thinkingLevel = options.thinkingLevel ?? "off";
    this.activeToolNames =
      options.activeToolNames ?? (options.tools ?? []).map((tool) => tool.name);
    this.steeringQueueMode = options.steeringMode ?? "one-at-a-time";
    this.followUpQueueMode = options.followUpMode ?? "one-at-a-time";
  }

  private async emitQueueUpdate(): Promise<void> {
    await this.eventBus.emitOwn({
      type: "queue_update",
      steer: [...this.steerQueue],
      followUp: [...this.followUpQueue],
      nextTurn: [...this.nextTurnQueue],
    });
  }

  private startRunPromise(): () => void {
    let finish = () => {};
    this.runPromise = new Promise<void>((resolve) => {
      finish = resolve;
    });
    return () => {
      this.runPromise = undefined;
      finish();
    };
  }

  private async createTurnState(): Promise<AgentHarnessTurnState<TSkill, TPromptTemplate, TTool>> {
    const context = await this.session.buildContext();
    const resources = this.getResources();
    const sessionMetadata = await this.session.getMetadata();
    const tools = [...this.tools.values()];
    const activeTools = this.activeToolNames
      .map((name) => this.tools.get(name))
      .filter((tool): tool is TTool => tool !== undefined);
    let systemPrompt = "You are a helpful assistant.";
    if (typeof this.systemPrompt === "string") {
      systemPrompt = this.systemPrompt;
    } else if (this.systemPrompt) {
      systemPrompt = await this.systemPrompt({
        env: this.env,
        session: this.session,
        model: this.model,
        thinkingLevel: this.thinkingLevel,
        activeTools,
        resources,
      });
    }
    return {
      messages: context.messages,
      resources,
      streamOptions: cloneStreamOptions(this.streamOptions),
      sessionId: sessionMetadata.id,
      systemPrompt,
      model: this.model,
      thinkingLevel: this.thinkingLevel,
      tools,
      activeTools,
    };
  }

  // Shared by createHarnessStreamFn and createHarnessLoopConfig (agent-harness-loop-wiring.ts):
  // both need live reads of harness state, so every field is a getter/forwarding
  // call rather than a value snapshot taken once per turn.
  private loopWiringDeps() {
    return {
      getApiKeyAndHeaders: this.getApiKeyAndHeaders,
      runtime: this.runtime,
      emitBeforeProviderRequest: (
        model: Model,
        sessionId: string,
        streamOptions: AgentHarnessStreamOptions,
      ) => this.eventBus.emitBeforeProviderRequest(model, sessionId, streamOptions),
      emitBeforeProviderPayload: (model: Model, payload: unknown) =>
        this.eventBus.emitBeforeProviderPayload(model, payload),
      emitOwn: (event: AgentHarnessOwnEvent<TSkill, TPromptTemplate>, signal?: AbortSignal) =>
        this.eventBus.emitOwn(event, signal),
      emitHook: <TType extends keyof AgentHarnessEventResultMap>(
        event: Extract<AgentHarnessOwnEvent<TSkill, TPromptTemplate>, { type: TType }>,
      ) => this.eventBus.emitHook(event),
      flushPendingSessionWrites: () => this.flushPendingSessionWrites(),
      createTurnState: () => this.createTurnState(),
      getSteerQueue: () => this.steerQueue,
      getSteeringQueueMode: () => this.steeringQueueMode,
      getFollowUpQueue: () => this.followUpQueue,
      getFollowUpQueueMode: () => this.followUpQueueMode,
      emitQueueUpdate: () => this.emitQueueUpdate(),
    };
  }

  private validateToolNames(toolNames: string[], tools: Map<string, TTool> = this.tools): void {
    const missing = toolNames.filter((name) => !tools.has(name));
    if (missing.length > 0) {
      throw new AgentHarnessError("invalid_argument", `Unknown tool(s): ${missing.join(", ")}`);
    }
  }

  private async flushPendingSessionWrites(): Promise<void> {
    while (this.pendingSessionWrites.length > 0) {
      const write = this.pendingSessionWrites[0];
      if (!write) {
        break;
      }
      if (write.type === "message") {
        await this.session.appendMessage(write.message);
      } else if (write.type === "model_change") {
        await this.session.appendModelChange(write.provider, write.modelId);
      } else if (write.type === "thinking_level_change") {
        await this.session.appendThinkingLevelChange(write.thinkingLevel);
      } else if (write.type === "custom") {
        await this.session.appendCustomEntry(write.customType, write.data);
      } else if (write.type === "custom_message") {
        await this.session.appendCustomMessageEntry(
          write.customType,
          write.content,
          write.display,
          write.details,
        );
      } else if (write.type === "label") {
        await this.session.appendLabel(write.targetId, write.label);
      } else if (write.type === "session_info") {
        await this.session.appendSessionName(write.name ?? "");
      } else if (write.type === "leaf") {
        await this.session.getStorage().setLeafId(write.targetId);
      }
      this.pendingSessionWrites.shift();
    }
  }

  private async handleAgentEvent(event: AgentEvent, signal?: AbortSignal): Promise<void> {
    if (event.type === "message_end") {
      await this.session.appendMessage(event.message);
      await this.eventBus.emitAny(event, signal);
      return;
    }
    if (event.type === "turn_end") {
      let eventError: unknown;
      try {
        await this.eventBus.emitAny(event, signal);
      } catch (error) {
        eventError = error;
      }
      const hadPendingMutations = this.pendingSessionWrites.length > 0;
      await this.flushPendingSessionWrites();
      if (eventError) {
        throw toErrorObject(eventError, "Non-Error thrown");
      }
      await this.eventBus.emitOwn({ type: "save_point", hadPendingMutations });
      return;
    }
    if (event.type === "agent_end") {
      await this.flushPendingSessionWrites();
      this.phase = "idle";
      await this.eventBus.emitAny(event, signal);
      await this.eventBus.emitOwn(
        { type: "settled", nextTurnCount: this.nextTurnQueue.length },
        signal,
      );
      return;
    }
    await this.eventBus.emitAny(event, signal);
  }

  private async emitRunFailure(
    model: Model,
    error: unknown,
    aborted: boolean,
    signal: AbortSignal,
  ): Promise<AgentMessage[]> {
    const failureMessage = createFailureMessage(model, error, aborted);
    await this.handleAgentEvent({ type: "message_start", message: failureMessage }, signal);
    await this.handleAgentEvent({ type: "message_end", message: failureMessage }, signal);
    await this.handleAgentEvent(
      { type: "turn_end", message: failureMessage, toolResults: [] },
      signal,
    );
    await this.handleAgentEvent({ type: "agent_end", messages: [failureMessage] }, signal);
    return [failureMessage];
  }

  private async executeTurn(
    turnState: AgentHarnessTurnState<TSkill, TPromptTemplate, TTool>,
    text: string,
    options?: { images?: ImageContent[] },
  ): Promise<AssistantMessage> {
    let activeTurnState = turnState;
    const userMessage = createUserMessage(text, options?.images);
    let messages: AgentMessage[] = [userMessage];
    if (this.nextTurnQueue.length > 0) {
      const queuedMessages = this.nextTurnQueue.splice(0);
      try {
        await this.emitQueueUpdate();
      } catch (error) {
        this.nextTurnQueue.unshift(...queuedMessages);
        throw normalizeHookError(error);
      }
      messages = [...queuedMessages, userMessage];
    }
    const beforeResult = await this.eventBus.emitHook({
      type: "before_agent_start",
      prompt: text,
      images: options?.images,
      systemPrompt: turnState.systemPrompt,
      resources: turnState.resources,
    });
    if (beforeResult?.messages) {
      messages = [...messages, ...beforeResult.messages];
    }

    const abortController = new AbortController();
    const getTurnState = () => activeTurnState;
    const setTurnState = (nextTurnState: AgentHarnessTurnState<TSkill, TPromptTemplate, TTool>) => {
      activeTurnState = nextTurnState;
    };
    this.runAbortController = abortController;
    const runResultPromise = (async () => {
      try {
        return await runAgentLoop(
          messages,
          buildTurnContext(turnState, beforeResult?.systemPrompt),
          createHarnessLoopConfig(this.loopWiringDeps(), getTurnState, setTurnState),
          (event) => this.handleAgentEvent(event, abortController.signal),
          abortController.signal,
          createHarnessStreamFn(this.loopWiringDeps(), getTurnState),
        );
      } catch (error) {
        try {
          return await this.emitRunFailure(
            activeTurnState.model,
            error,
            abortController.signal.aborted,
            abortController.signal,
          );
        } catch (failureError) {
          const cause = new AggregateError(
            [
              toErrorObject(error, "Agent run failed"),
              toErrorObject(failureError, "Agent run failure reporting failed"),
            ],
            "Agent run failed and failure reporting failed",
          );
          throw new AgentHarnessError("unknown", cause.message, cause);
        }
      }
    })();
    try {
      const newMessages = await runResultPromise;
      for (let i = newMessages.length - 1; i >= 0; i--) {
        const message = newMessages[i];
        if (message && message.role === "assistant") {
          return message;
        }
      }
      throw new AgentHarnessError(
        "invalid_state",
        "AgentHarness prompt completed without an assistant message",
      );
    } finally {
      try {
        await this.flushPendingSessionWrites();
      } finally {
        this.runAbortController = undefined;
      }
    }
  }

  async prompt(text: string, options?: { images?: ImageContent[] }): Promise<AssistantMessage> {
    if (this.phase !== "idle") {
      throw new AgentHarnessError("busy", "AgentHarness is busy");
    }
    this.phase = "turn";
    const finishRunPromise = this.startRunPromise();
    try {
      const turnState = await this.createTurnState();
      return await this.executeTurn(turnState, text, options);
    } catch (error) {
      this.phase = "idle";
      throw normalizeHarnessError(error, "unknown");
    } finally {
      finishRunPromise();
    }
  }

  async skill(name: string, additionalInstructions?: string): Promise<AssistantMessage> {
    if (this.phase !== "idle") {
      throw new AgentHarnessError("busy", "AgentHarness is busy");
    }
    this.phase = "turn";
    const finishRunPromise = this.startRunPromise();
    try {
      const turnState = await this.createTurnState();
      const skill = (turnState.resources.skills ?? []).find((candidate) => candidate.name === name);
      if (!skill) {
        throw new AgentHarnessError("invalid_argument", `Unknown skill: ${name}`);
      }
      return await this.executeTurn(
        turnState,
        formatSkillInvocation(skill, additionalInstructions),
      );
    } catch (error) {
      this.phase = "idle";
      throw normalizeHarnessError(error, "unknown");
    } finally {
      finishRunPromise();
    }
  }

  async promptFromTemplate(name: string, args: string[] = []): Promise<AssistantMessage> {
    if (this.phase !== "idle") {
      throw new AgentHarnessError("busy", "AgentHarness is busy");
    }
    this.phase = "turn";
    const finishRunPromise = this.startRunPromise();
    try {
      const turnState = await this.createTurnState();
      const template = (turnState.resources.promptTemplates ?? []).find(
        (candidate) => candidate.name === name,
      );
      if (!template) {
        throw new AgentHarnessError("invalid_argument", `Unknown prompt template: ${name}`);
      }
      return await this.executeTurn(turnState, formatPromptTemplateInvocation(template, args));
    } catch (error) {
      this.phase = "idle";
      throw normalizeHarnessError(error, "unknown");
    } finally {
      finishRunPromise();
    }
  }

  async steer(text: string, options?: { images?: ImageContent[] }): Promise<void> {
    if (this.phase === "idle") {
      throw new AgentHarnessError("invalid_state", "Cannot steer while idle");
    }
    this.steerQueue.push(createUserMessage(text, options?.images));
    await this.emitQueueUpdate();
  }

  async followUp(text: string, options?: { images?: ImageContent[] }): Promise<void> {
    if (this.phase === "idle") {
      throw new AgentHarnessError("invalid_state", "Cannot follow up while idle");
    }
    this.followUpQueue.push(createUserMessage(text, options?.images));
    await this.emitQueueUpdate();
  }

  async nextTurn(text: string, options?: { images?: ImageContent[] }): Promise<void> {
    this.nextTurnQueue.push(createUserMessage(text, options?.images));
    await this.emitQueueUpdate();
  }

  async appendMessage(message: AgentMessage): Promise<void> {
    try {
      if (this.phase === "idle") {
        await this.session.appendMessage(message);
      } else {
        this.pendingSessionWrites.push({ type: "message", message });
      }
    } catch (error) {
      throw normalizeHarnessError(error, "session");
    }
  }

  private compactionDeps(): AgentHarnessCompactionDeps<TSkill, TPromptTemplate> {
    const harness = this;
    return {
      session: this.session,
      // Getters, not snapshots: a hook run during compaction/tree-navigation
      // can call setModel()/setThinkingLevel(), and later reads here must see
      // the updated value.
      get model() {
        return harness.model;
      },
      get thinkingLevel() {
        return harness.thinkingLevel;
      },
      runtime: this.runtime,
      getApiKeyAndHeaders: this.getApiKeyAndHeaders,
      emitHook: <TType extends keyof AgentHarnessEventResultMap>(
        event: Extract<AgentHarnessOwnEvent<TSkill, TPromptTemplate>, { type: TType }>,
      ) => this.eventBus.emitHook(event),
      emitOwn: (event: AgentHarnessOwnEvent<TSkill, TPromptTemplate>, signal?: AbortSignal) =>
        this.eventBus.emitOwn(event, signal),
    };
  }

  async compact(customInstructions?: string): Promise<{
    summary: string;
    firstKeptEntryId: string;
    tokensBefore: number;
    details?: unknown;
  }> {
    if (this.phase !== "idle") {
      throw new AgentHarnessError("busy", "compact() requires idle harness");
    }
    this.phase = "compaction";
    try {
      return await runHarnessCompaction(this.compactionDeps(), customInstructions);
    } finally {
      this.phase = "idle";
    }
  }

  async navigateTree(
    targetId: string,
    options?: {
      summarize?: boolean;
      customInstructions?: string;
      replaceInstructions?: boolean;
      label?: string;
    },
  ): Promise<NavigateTreeResult> {
    if (this.phase !== "idle") {
      throw new AgentHarnessError("busy", "navigateTree() requires idle harness");
    }
    this.phase = "branch_summary";
    try {
      return await runHarnessTreeNavigation(this.compactionDeps(), targetId, options);
    } finally {
      this.phase = "idle";
    }
  }

  getModel(): Model {
    return this.model;
  }

  getThinkingLevel(): ThinkingLevel {
    return this.thinkingLevel;
  }

  async setModel(model: Model): Promise<void> {
    try {
      const previousModel = this.model;
      if (this.phase === "idle") {
        await this.session.appendModelChange(model.provider, model.id);
      } else {
        this.pendingSessionWrites.push({
          type: "model_change",
          provider: model.provider,
          modelId: model.id,
        });
      }
      this.model = model;
      await this.eventBus.emitOwn({ type: "model_select", model, previousModel, source: "set" });
    } catch (error) {
      throw normalizeHarnessError(error, "session");
    }
  }

  async setThinkingLevel(level: ThinkingLevel): Promise<void> {
    try {
      const previousLevel = this.thinkingLevel;
      if (this.phase === "idle") {
        await this.session.appendThinkingLevelChange(level);
      } else {
        this.pendingSessionWrites.push({ type: "thinking_level_change", thinkingLevel: level });
      }
      this.thinkingLevel = level;
      await this.eventBus.emitOwn({ type: "thinking_level_select", level, previousLevel });
    } catch (error) {
      throw normalizeHarnessError(error, "session");
    }
  }

  async setActiveTools(toolNames: string[]): Promise<void> {
    try {
      this.validateToolNames(toolNames);
      this.activeToolNames = [...toolNames];
    } catch (error) {
      throw normalizeHarnessError(error, "invalid_argument");
    }
  }

  getSteeringMode(): QueueMode {
    return this.steeringQueueMode;
  }

  async setSteeringMode(mode: QueueMode): Promise<void> {
    this.steeringQueueMode = mode;
  }

  getFollowUpMode(): QueueMode {
    return this.followUpQueueMode;
  }

  async setFollowUpMode(mode: QueueMode): Promise<void> {
    this.followUpQueueMode = mode;
  }

  getResources(): AgentHarnessResources<TSkill, TPromptTemplate> {
    return {
      skills: this.resources.skills?.slice(),
      promptTemplates: this.resources.promptTemplates?.slice(),
    };
  }

  async setResources(resources: AgentHarnessResources<TSkill, TPromptTemplate>): Promise<void> {
    const previousResources = this.getResources();
    this.resources = {
      skills: resources.skills?.slice(),
      promptTemplates: resources.promptTemplates?.slice(),
    };
    await this.eventBus.emitOwn({
      type: "resources_update",
      resources: this.getResources(),
      previousResources,
    });
  }

  getStreamOptions(): AgentHarnessStreamOptions {
    return cloneStreamOptions(this.streamOptions);
  }

  async setStreamOptions(streamOptions: AgentHarnessStreamOptions): Promise<void> {
    this.streamOptions = cloneStreamOptions(streamOptions);
  }

  async setTools(tools: TTool[], activeToolNames?: string[]): Promise<void> {
    try {
      const nextTools = new Map(tools.map((tool) => [tool.name, tool]));
      const nextActiveToolNames = activeToolNames ? [...activeToolNames] : this.activeToolNames;
      this.validateToolNames(nextActiveToolNames, nextTools);
      this.tools = nextTools;
      this.activeToolNames = [...nextActiveToolNames];
    } catch (error) {
      throw normalizeHarnessError(error, "invalid_argument");
    }
  }

  async abort(): Promise<AbortResult> {
    const clearedSteer = [...this.steerQueue];
    const clearedFollowUp = [...this.followUpQueue];
    this.steerQueue = [];
    this.followUpQueue = [];
    this.runAbortController?.abort();
    const errors: Error[] = [];
    try {
      await this.emitQueueUpdate();
    } catch (error) {
      errors.push(toErrorObject(error, "Queue update emit failed during abort"));
    }
    try {
      await this.waitForIdle();
    } catch (error) {
      errors.push(toErrorObject(error, "Wait for idle failed during abort"));
    }
    try {
      await this.eventBus.emitOwn({ type: "abort", clearedSteer, clearedFollowUp });
    } catch (error) {
      errors.push(toErrorObject(error, "Abort event emit failed"));
    }
    if (errors.length > 0) {
      const cause =
        errors.length === 1 ? errors[0] : new AggregateError(errors, "Abort completed with errors");
      throw normalizeHarnessError(cause, "hook");
    }
    return { clearedSteer, clearedFollowUp };
  }

  async waitForIdle(): Promise<void> {
    await this.runPromise;
  }

  subscribe(
    listener: (
      event: AgentHarnessEvent<TSkill, TPromptTemplate>,
      signal?: AbortSignal,
    ) => Promise<void> | void,
  ): () => void {
    return this.eventBus.subscribe(listener);
  }

  on<TType extends keyof AgentHarnessEventResultMap>(
    type: TType,
    handler: (
      event: Extract<AgentHarnessOwnEvent, { type: TType }>,
    ) => Promise<AgentHarnessEventResultMap[TType]> | AgentHarnessEventResultMap[TType],
  ): () => void {
    return this.eventBus.on(type, handler);
  }
}

export { CoreAgentHarness as AgentHarness };
