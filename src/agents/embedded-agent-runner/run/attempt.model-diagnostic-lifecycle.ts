import { withProviderAcceptanceObserver, type ProviderAcceptance } from "@openclaw/ai/transports";
import { isPromiseLike } from "@openclaw/normalization-core/promise-like";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { fireAndForgetBoundedHook } from "../../../hooks/fire-and-forget.js";
import {
  classify5xxSource,
  diagnosticErrorCategory,
  diagnosticErrorFailureKind,
  diagnosticHttpStatusCode,
  diagnosticProviderRequestIdHash,
} from "../../../infra/diagnostic-error-metadata.js";
import {
  areDiagnosticsEnabledForProcess,
  type DiagnosticEventInput,
  type DiagnosticModelCallContent,
  type DiagnosticMemoryUsage,
} from "../../../infra/diagnostic-events.js";
import type { DiagnosticModelContentCapturePolicy } from "../../../infra/diagnostic-llm-content.js";
import type { CoreModelRequestOwnerGeneration } from "../../../infra/diagnostic-model-request-provenance.js";
import {
  emitCoreModelRequestEndedDiagnosticEvent,
  emitCoreModelRequestStartedDiagnosticEvent,
} from "../../../infra/diagnostic-model-request.js";
import {
  createChildDiagnosticTraceContext,
  freezeDiagnosticTraceContext,
  type DiagnosticTraceContext,
} from "../../../infra/diagnostic-trace-context.js";
import { formatPropagatedDiagnosticTraceparent } from "../../../infra/diagnostic-trace-propagation.js";
import { emitDiagnosticsTimelineEvent } from "../../../infra/diagnostics-timeline.js";
import { getGlobalHookRunner } from "../../../plugins/hook-runner-global.js";
import type {
  PluginHookAgentContext,
  PluginHookContextWindowSource,
  PluginHookModelCallEndedEvent,
  PluginHookModelCallStartedEvent,
} from "../../../plugins/hook-types.js";
import type { StreamFn } from "../../runtime/index.js";
import type { UsageAttribution } from "../../usage-attribution.js";
import { log } from "../logger.js";

export type ModelCallDiagnosticContext = {
  runId: string;
  sessionKey?: string;
  sessionId?: string;
  senderId?: string;
  senderName?: string;
  senderSource?: string;
  // Billing-only originating user for runs without an inbound sender (subagent
  // children, plugin-started runs). Used for the user headers only when senderId
  // is absent; never sender identity.
  usageAttribution?: UsageAttribution;
  threadId?: string;
  // Gateway-audience OBO (set on MsgContext.OboToken by anychat-boon-web,
  // ENG-19116) carrying boon-core's signed internal_test claim. Emitted as
  // x-boon-gateway-obo-token for the gateway to verify and skip metering
  // internal-test traffic (ENG-19117). Opaque token — forwarded verbatim,
  // never logged.
  oboToken?: string;
  provider: string;
  model: string;
  api?: string;
  transport?: string;
  contextTokenBudget?: number;
  contextWindowSource?: PluginHookContextWindowSource;
  contextWindowReferenceTokens?: number;
  trace: DiagnosticTraceContext;
  contentCapture?: DiagnosticModelContentCapturePolicy;
  nextCallId: () => string;
  ownerGeneration?: CoreModelRequestOwnerGeneration;
  onStarted?: () => void;
  suppressPluginHooks?: boolean;
  requestTimeoutMs?: number;
};

export type ModelCallEventBase = Omit<
  Extract<DiagnosticEventInput, { type: "model.call.started" }>,
  "type"
>;
type ModelCallErrorFields = Pick<
  Extract<DiagnosticEventInput, { type: "model.call.error" }>,
  "errorCategory" | "failureKind" | "httpStatus" | "errorClass" | "memory" | "upstreamRequestIdHash"
>;
type ModelCallEndedHookFields = Pick<
  PluginHookModelCallEndedEvent,
  | "durationMs"
  | "outcome"
  | "errorCategory"
  | "requestPayloadBytes"
  | "responseStreamBytes"
  | "timeToFirstByteMs"
  | "failureKind"
  | "httpStatus"
  | "errorClass"
  | "upstreamRequestIdHash"
>;
export type ModelCallSizeTimingFields = Pick<
  Extract<DiagnosticEventInput, { type: "model.call.completed" }>,
  "requestPayloadBytes" | "responseStreamBytes" | "timeToFirstByteMs"
>;
export type ModelCallPromptStats = NonNullable<
  Extract<DiagnosticEventInput, { type: "model.call.started" }>["promptStats"]
>;
export type ModelCallUsage = NonNullable<
  Extract<DiagnosticEventInput, { type: "model.call.completed" }>["usage"]
>;
export type ModelCallObservationState = {
  requestPayloadBytes?: number;
  providerAcceptanceKind?: ProviderAcceptance["kind"];
  responseStatus?: number;
  responseStreamBytes: number;
  timeToFirstByteMs?: number;
  modelContent?: DiagnosticModelCallContent;
  outputMessages?: unknown[];
  usage?: ModelCallUsage;
  contentCapture?: DiagnosticModelContentCapturePolicy;
  lastStreamProgressAt?: number;
  semanticProgressEmitted?: boolean;
  terminalEventEmitted?: boolean;
  suppressPluginHooks?: boolean;
};
export type ModelCallObserver = {
  state: ModelCallObservationState;
  promptStats?: ModelCallPromptStats;
  modelContent?: DiagnosticModelCallContent;
  assignRequestPayloadBytes: (payload: unknown) => void;
  observeResponseChunk: (startedAt: number, chunk: unknown) => void;
  observeFinalResult: (eventBase: ModelCallEventBase, startedAt: number, result: unknown) => void;
  maybeEmitStreamProgress: (eventBase: ModelCallEventBase) => void;
  sizeTimingFields: () => ModelCallSizeTimingFields;
  completedContent: () => DiagnosticModelCallContent | undefined;
  usageField: () => { usage?: ModelCallUsage };
};

const TRACEPARENT_HEADER_NAME = "traceparent";
const TIMELINE_ATTRIBUTE_MAX_LENGTH = 256;
// Boon usage-attribution headers: the gateway records these on each
// LLM request log so boon-core can break token usage down per session / per user.
// user-id is the stable per-platform id; user-name + user-source make it legible
// in the dashboard (e.g. "Alice" via "slack"). Header names are lowercase;
// downstream readers (Go net/http) canonicalize.
const BOON_SESSION_HEADER_NAME = "x-boon-session-id";
const BOON_USER_HEADER_NAME = "x-boon-user-id";
const BOON_USER_NAME_HEADER_NAME = "x-boon-user-name";
const BOON_USER_SOURCE_HEADER_NAME = "x-boon-user-source";
// The Boon web-chat thread id (AgentChatThread.id). boon-core joins it to the
// chat title so the usage dashboard shows a readable session name instead of the
// opaque per-session UUID. Absent for non-web surfaces (Slack/Teams) → omitted.
const BOON_THREAD_HEADER_NAME = "x-boon-thread-id";
// The gateway-audience OBO token (ENG-19115). boon-core mints it, anychat-boon-web
// puts it on MsgContext.OboToken (ENG-19116); the gateway verifies it fail-closed
// (ENG-19117) to skip metering internal-test traffic. Omitted when absent.
// Name pinned by the gateway verifier's header constant
// (`X-Boon-Gateway-Obo-Token`); lowercase here — the gateway canonicalizes on
// read. A mismatch would fail-open (traffic metered), so this must stay in
// lockstep with that constant.
const BOON_OBO_HEADER_NAME = "x-boon-gateway-obo-token";
type ModelCallStreamOptions = Parameters<StreamFn>[2];

function baseModelCallEvent(
  ctx: ModelCallDiagnosticContext,
  callId: string,
  trace: DiagnosticTraceContext,
  promptStats: ModelCallPromptStats | undefined,
): ModelCallEventBase {
  return {
    runId: ctx.runId,
    callId,
    ...(ctx.sessionKey && { sessionKey: ctx.sessionKey }),
    ...(ctx.sessionId && { sessionId: ctx.sessionId }),
    provider: ctx.provider,
    model: ctx.model,
    ...(ctx.api && { api: ctx.api }),
    ...(ctx.transport && { transport: ctx.transport }),
    observationUnit: "request",
    ...(ctx.contextTokenBudget ? { contextTokenBudget: ctx.contextTokenBudget } : {}),
    ...(ctx.contextWindowSource ? { contextWindowSource: ctx.contextWindowSource } : {}),
    ...(ctx.contextWindowReferenceTokens
      ? { contextWindowReferenceTokens: ctx.contextWindowReferenceTokens }
      : {}),
    ...(promptStats ? { promptStats } : {}),
    trace,
  };
}

function modelContentPrivateData(modelContent: DiagnosticModelCallContent | undefined) {
  return modelContent ? { modelContent } : undefined;
}

function boundedTimelineAttribute(value: string | undefined): string | undefined {
  return truncateUtf16Safe(value?.trim() ?? "", TIMELINE_ATTRIBUTE_MAX_LENGTH) || undefined;
}

function emitProviderRequestTimelineEvent(
  eventBase: ModelCallEventBase,
  startedAt: number,
  durationMs: number,
  ok: boolean,
  responseStatus: number | undefined,
  providerAcceptanceKind: ModelCallObservationState["providerAcceptanceKind"],
): void {
  const provider = boundedTimelineAttribute(eventBase.provider);
  const model = boundedTimelineAttribute(eventBase.model);
  const api = boundedTimelineAttribute(eventBase.api);
  const transport = boundedTimelineAttribute(eventBase.transport);
  emitDiagnosticsTimelineEvent({
    type: "provider.request",
    name: "provider.request",
    timestamp: new Date(startedAt).toISOString(),
    runId: eventBase.runId,
    spanId: eventBase.callId,
    durationMs,
    provider,
    operation: api ?? transport ?? "model.call",
    ok,
    ...(responseStatus !== undefined ? { status: responseStatus } : {}),
    attributes: {
      ...(model ? { model } : {}),
      ...(api ? { api } : {}),
      ...(transport ? { transport } : {}),
      providerAccepted: providerAcceptanceKind !== undefined,
      ...(providerAcceptanceKind ? { providerAcceptanceKind } : {}),
    },
  });
}

function modelCallErrorFields(err: unknown): ModelCallErrorFields {
  const upstreamRequestIdHash = diagnosticProviderRequestIdHash(err);
  const failureKind = diagnosticErrorFailureKind(err);
  // ENG-16922: thread the HTTP status + upstream-vs-gateway 5xx source so an
  // observer (sentry-monitor) can page on a Bedrock outage separately from a
  // gateway-origin fault. httpStatus is absent for transport-level failures
  // with no response (those are already described by failureKind).
  const httpStatusStr = diagnosticHttpStatusCode(err);
  const httpStatus = httpStatusStr === undefined ? undefined : Number(httpStatusStr);
  const errorClass = classify5xxSource(httpStatus, err);
  return {
    errorCategory: diagnosticErrorCategory(err),
    ...(failureKind ? { failureKind, memory: processMemoryUsageSnapshot() } : {}),
    ...(httpStatus === undefined ? {} : { httpStatus }),
    ...(errorClass ? { errorClass } : {}),
    ...(upstreamRequestIdHash ? { upstreamRequestIdHash } : {}),
  };
}

function processMemoryUsageSnapshot(): DiagnosticMemoryUsage | undefined {
  try {
    const memory = process.memoryUsage();
    return {
      rssBytes: memory.rss,
      heapTotalBytes: memory.heapTotal,
      heapUsedBytes: memory.heapUsed,
      externalBytes: memory.external,
      arrayBuffersBytes: memory.arrayBuffers,
    };
  } catch {
    return undefined;
  }
}

function modelCallHookEventBase(eventBase: ModelCallEventBase): PluginHookModelCallStartedEvent {
  return {
    runId: eventBase.runId,
    callId: eventBase.callId,
    ...(eventBase.sessionKey ? { sessionKey: eventBase.sessionKey } : {}),
    ...(eventBase.sessionId ? { sessionId: eventBase.sessionId } : {}),
    provider: eventBase.provider,
    model: eventBase.model,
    ...(eventBase.api ? { api: eventBase.api } : {}),
    ...(eventBase.transport ? { transport: eventBase.transport } : {}),
    ...(eventBase.contextTokenBudget ? { contextTokenBudget: eventBase.contextTokenBudget } : {}),
    ...(eventBase.contextWindowSource
      ? { contextWindowSource: eventBase.contextWindowSource }
      : {}),
    ...(eventBase.contextWindowReferenceTokens
      ? { contextWindowReferenceTokens: eventBase.contextWindowReferenceTokens }
      : {}),
  };
}

function modelCallHookContext(eventBase: ModelCallEventBase): PluginHookAgentContext {
  return Object.freeze({
    runId: eventBase.runId,
    trace: eventBase.trace,
    ...(eventBase.sessionKey ? { sessionKey: eventBase.sessionKey } : {}),
    ...(eventBase.sessionId ? { sessionId: eventBase.sessionId } : {}),
    modelProviderId: eventBase.provider,
    modelId: eventBase.model,
    ...(eventBase.contextTokenBudget ? { contextTokenBudget: eventBase.contextTokenBudget } : {}),
    ...(eventBase.contextWindowSource
      ? { contextWindowSource: eventBase.contextWindowSource }
      : {}),
    ...(eventBase.contextWindowReferenceTokens
      ? { contextWindowReferenceTokens: eventBase.contextWindowReferenceTokens }
      : {}),
  }) as PluginHookAgentContext;
}

function dispatchModelCallStartedHook(eventBase: ModelCallEventBase): void {
  const hookRunner = getGlobalHookRunner();
  if (!hookRunner?.hasHooks("model_call_started")) {
    return;
  }
  const event = Object.freeze(modelCallHookEventBase(eventBase)) as PluginHookModelCallStartedEvent;
  const hookCtx = modelCallHookContext(eventBase);
  fireAndForgetBoundedHook(
    () => hookRunner.runModelCallStarted(event, hookCtx),
    "model_call_started plugin hook failed",
  );
}

function dispatchModelCallEndedHook(
  eventBase: ModelCallEventBase,
  fields: ModelCallEndedHookFields,
): void {
  const hookRunner = getGlobalHookRunner();
  if (!hookRunner?.hasHooks("model_call_ended")) {
    return;
  }
  const event = Object.freeze({
    ...modelCallHookEventBase(eventBase),
    ...fields,
  }) as PluginHookModelCallEndedEvent;
  const hookCtx = modelCallHookContext(eventBase);
  fireAndForgetBoundedHook(
    () => hookRunner.runModelCallEnded(event, hookCtx),
    "model_call_ended plugin hook failed",
  );
}

function emitModelCallCompleted(
  eventBase: ModelCallEventBase,
  startedAt: number,
  observer: ModelCallObserver,
  ownerGeneration: CoreModelRequestOwnerGeneration | undefined,
): void {
  if (observer.state.terminalEventEmitted) {
    return;
  }
  observer.state.terminalEventEmitted = true;
  const durationMs = Date.now() - startedAt;
  const sizeTimingFields = observer.sizeTimingFields();
  emitProviderRequestTimelineEvent(
    eventBase,
    startedAt,
    durationMs,
    true,
    observer.state.responseStatus,
    observer.state.providerAcceptanceKind,
  );
  emitCoreModelRequestEndedDiagnosticEvent(
    {
      type: "model.call.completed",
      ...eventBase,
      durationMs,
      ...sizeTimingFields,
      ...observer.usageField(),
    },
    ownerGeneration,
    modelContentPrivateData(observer.completedContent()),
  );
  if (!observer.state.suppressPluginHooks) {
    dispatchModelCallEndedHook(eventBase, {
      durationMs,
      outcome: "completed",
      ...sizeTimingFields,
    });
  }
}

function emitModelCallError(
  eventBase: ModelCallEventBase,
  startedAt: number,
  observer: ModelCallObserver,
  err: unknown,
  ownerGeneration: CoreModelRequestOwnerGeneration | undefined,
): void {
  if (observer.state.terminalEventEmitted) {
    return;
  }
  observer.state.terminalEventEmitted = true;
  const durationMs = Date.now() - startedAt;
  const sizeTimingFields = observer.sizeTimingFields();
  const fields = modelCallErrorFields(err);
  const errorStatus = diagnosticHttpStatusCode(err);
  const responseStatus =
    observer.state.responseStatus ?? (errorStatus === undefined ? undefined : Number(errorStatus));
  emitProviderRequestTimelineEvent(
    eventBase,
    startedAt,
    durationMs,
    false,
    responseStatus,
    observer.state.providerAcceptanceKind,
  );
  emitCoreModelRequestEndedDiagnosticEvent(
    {
      type: "model.call.error",
      ...eventBase,
      durationMs,
      ...sizeTimingFields,
      ...fields,
      ...observer.usageField(),
    },
    ownerGeneration,
    modelContentPrivateData(observer.completedContent()),
  );
  if (!observer.state.suppressPluginHooks) {
    dispatchModelCallEndedHook(eventBase, {
      durationMs,
      outcome: "error",
      ...sizeTimingFields,
      ...fields,
    });
  }
}

function withDiagnosticRequestContext(
  options: ModelCallStreamOptions,
  trace: DiagnosticTraceContext,
  observer: ModelCallObserver,
  callId: string,
): ModelCallStreamOptions {
  const traceparent = formatPropagatedDiagnosticTraceparent(trace);
  const originalOnPayload = options?.onPayload;
  const originalOnResponse = options?.onResponse;
  const onPayload: NonNullable<ModelCallStreamOptions>["onPayload"] = (payload, model) => {
    if (!originalOnPayload) {
      observer.assignRequestPayloadBytes(payload);
      return undefined;
    }
    const result = originalOnPayload(payload, model);
    if (isPromiseLike(result)) {
      return result.then((replacement) => {
        observer.assignRequestPayloadBytes(replacement ?? payload);
        return replacement;
      });
    }
    observer.assignRequestPayloadBytes(result ?? payload);
    return result;
  };
  const onResponse: NonNullable<ModelCallStreamOptions>["onResponse"] = (response, model) => {
    // Retrying providers can expose several responses; the terminal request status
    // is the latest response observed before the model call completes or fails.
    observer.state.responseStatus = response.status;
    return originalOnResponse?.(response, model);
  };

  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(options?.headers ?? {})) {
    if (key.toLowerCase() === TRACEPARENT_HEADER_NAME) {
      continue;
    }
    headers[key] = value;
  }
  if (traceparent) {
    headers[TRACEPARENT_HEADER_NAME] = traceparent;
  }
  const requestOptions = {
    ...options,
    requestId: callId,
    ...((options?.headers || traceparent) && { headers }),
    onPayload,
    onResponse,
  };
  return withProviderAcceptanceObserver(requestOptions, (acceptance) => {
    observer.state.providerAcceptanceKind = acceptance.kind;
    if (acceptance.kind === "http_response") {
      observer.state.responseStatus = acceptance.status;
    }
  });
}

// A header value is user-controlled (e.g. a Slack display name), so it can carry
// bytes the fetch/SDK header layer rejects — CR/LF and other C0 controls, DEL,
// or non-ASCII such as emoji and the JS line separators U+2028/U+2029 — any of
// which would fail the entire model call. Keep only printable ASCII (0x20-0x7E);
// if nothing safe remains, the caller omits the header rather than emit it blank.
// The stable identity still rides X-Boon-User-ID; the name is a best-effort label.
function sanitizeHeaderValue(value: string): string {
  return value.replace(/[^ -~]/g, "").trim();
}

// withBoonUsageHeaders adds the Boon per-turn attribution headers to the
// outbound model-call request: X-Boon-Session-ID (the per-thread session
// id), X-Boon-User-ID (the stable per-platform user id), and — to make that id
// legible in the dashboard — X-Boon-User-Name and X-Boon-User-Source (the
// originating platform, e.g. "slack") — plus X-Boon-Thread-Id (the web-chat
// thread id, resolved to the chat title for a readable session name). Empty/
// invalid values are omitted so we never emit a blank or control-character-bearing
// header. Composes on top of the diagnostic request-context wrapper — preserves
// its onPayload/onResponse accounting by spreading the already-wrapped options.
function withBoonUsageHeaders(
  options: ModelCallStreamOptions,
  ctx: ModelCallDiagnosticContext,
): ModelCallStreamOptions {
  // The turn's own sender wins; inherited attribution fills in only when the run has
  // no sender. The user triple comes from one source so identities never mix.
  const user = ctx.senderId
    ? { id: ctx.senderId, name: ctx.senderName, source: ctx.senderSource }
    : {
        id: ctx.usageAttribution?.userId,
        name: ctx.usageAttribution?.userName,
        source: ctx.usageAttribution?.userSource,
      };
  const entries: Array<[string, string | undefined]> = [
    [BOON_SESSION_HEADER_NAME, ctx.sessionId],
    [BOON_USER_HEADER_NAME, user.id],
    [BOON_USER_NAME_HEADER_NAME, user.name],
    [BOON_USER_SOURCE_HEADER_NAME, user.source],
    [BOON_THREAD_HEADER_NAME, ctx.threadId],
    [BOON_OBO_HEADER_NAME, ctx.oboToken],
  ];
  const headers: Record<string, string> = { ...options?.headers };
  let added = false;
  const attached: string[] = [];
  for (const [name, raw] of entries) {
    if (!raw) {
      continue;
    }
    const safe = sanitizeHeaderValue(raw);
    if (!safe) {
      continue;
    }
    if (Object.keys(headers).some((key) => key.toLowerCase() === name)) {
      continue;
    }
    headers[name] = safe;
    attached.push(name);
    added = true;
  }
  // Names only — never values (the OBO is a bearer credential). This is the one
  // hop where the per-turn identity becomes wire headers; without it, a dropped
  // token upstream is indistinguishable from a gateway-side miss (ENG-19115).
  log.debug(
    `boon usage headers attached: [${attached.join(", ")}] obo=${ctx.oboToken ? "present" : "absent"}`,
  );
  if (!added) {
    return options;
  }
  return {
    ...options,
    headers,
  };
}

export function createModelLifecycle(params: {
  ctx: ModelCallDiagnosticContext;
  options: ModelCallStreamOptions;
  requestTimeoutMs?: number;
  createObserver: (capturePromptStats: boolean) => ModelCallObserver;
}) {
  const callId = params.ctx.nextCallId();
  const trace = freezeDiagnosticTraceContext(createChildDiagnosticTraceContext(params.ctx.trace));
  const observer = params.createObserver(areDiagnosticsEnabledForProcess());
  const eventBase = baseModelCallEvent(params.ctx, callId, trace, observer.promptStats);
  emitCoreModelRequestStartedDiagnosticEvent(
    eventBase,
    params.ctx.ownerGeneration,
    params.requestTimeoutMs,
    modelContentPrivateData(observer.modelContent),
  );
  if (params.ctx.suppressPluginHooks !== true) {
    dispatchModelCallStartedHook(eventBase);
  }
  params.ctx.onStarted?.();
  const startedAt = Date.now();
  const propagatedOptions = withBoonUsageHeaders(
    withDiagnosticRequestContext(params.options, trace, observer, callId),
    params.ctx,
  );
  return {
    eventBase,
    observer,
    propagatedOptions,
    startedAt,
    emitCompleted() {
      emitModelCallCompleted(eventBase, startedAt, observer, params.ctx.ownerGeneration);
    },
    emitError(err: unknown) {
      emitModelCallError(eventBase, startedAt, observer, err, params.ctx.ownerGeneration);
    },
  };
}

export type ModelCallLifecycle = ReturnType<typeof createModelLifecycle>;
