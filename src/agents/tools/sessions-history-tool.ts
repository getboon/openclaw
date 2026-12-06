/**
 * sessions_history built-in tool.
 *
 * Reads bounded, redacted session transcript history after session visibility filtering.
 */
import { asPositiveSafeInteger } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { Type } from "typebox";
import type { ChatPendingInputsPage } from "../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { resolvePersistedSessionStoreOwnerForKey } from "../../config/sessions/session-store-owner.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { capArrayByJsonBytes } from "../../gateway/session-transcript-readers.js";
import { jsonUtf8Bytes } from "../../infra/json-utf8-bytes.js";
import { redactToolPayloadText } from "../../logging/redact.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { truncateUtf16Safe } from "../../utils.js";
import { resolveSessionAgentId, resolveSessionAgentIds } from "../agent-scope.js";
import { optionalPositiveIntegerSchema } from "../schema/typebox.js";
import {
  describeSessionLinkRule,
  describeSessionsHistoryTool,
  SESSIONS_HISTORY_TOOL_DISPLAY_SUMMARY,
} from "../tool-description-presets.js";
import { dropToolPlumbingOnlyAssistantMessages, stripToolMessages } from "./chat-history-text.js";
import type { AnyAgentTool } from "./common.js";
import {
  jsonResult,
  readNonNegativeIntegerParam,
  readPositiveIntegerParam,
  readToolStringParam,
  ToolInputError,
} from "./common.js";
import {
  callAgentToolGatewayRequest,
  type AgentToolGatewayRequestCaller,
} from "./in-process-gateway.js";
import {
  resolveSessionToolTargetAgentId,
  runWithScopedSessionAccess,
} from "./scoped-session-access.js";
import {
  createSessionVisibilityRowChecker,
  formatSessionToolAccessDenial,
  resolveSessionReference,
  resolveSessionToolAccess,
  resolveSessionToolContext,
  resolveVisibleSessionReference,
  shouldResolveSessionIdInput,
} from "./sessions-helpers.js";

const SessionsHistoryToolSchema = Type.Object({
  sessionKey: Type.String(),
  limit: optionalPositiveIntegerSchema(),
  offset: Type.Optional(Type.Integer({ minimum: 0 })),
  pendingBefore: optionalPositiveIntegerSchema(),
  messageId: Type.Optional(Type.String({ minLength: 1 })),
  sessionId: Type.Optional(Type.String({ minLength: 1 })),
  includeTools: Type.Optional(Type.Boolean()),
});

const SessionsHistoryOutputSchema = Type.Union([
  Type.Object(
    {
      sessionKey: Type.String(),
      messages: Type.Array(Type.Unknown()),
      truncated: Type.Boolean(),
      droppedMessages: Type.Boolean(),
      contentTruncated: Type.Boolean(),
      contentRedacted: Type.Boolean(),
      bytes: Type.Number(),
      sessionLinkRule: Type.Optional(
        Type.String({
          description: "How to build Control UI URLs for sessionKey values in this result.",
        }),
      ),
      offset: Type.Optional(Type.Number()),
      nextOffset: Type.Optional(Type.Number()),
      hasMore: Type.Optional(Type.Boolean()),
      totalMessages: Type.Optional(Type.Number()),
      pendingInputs: Type.Optional(
        Type.Object(
          {
            items: Type.Array(
              Type.Object(
                {
                  id: Type.String(),
                  acceptedAt: Type.Number(),
                  state: Type.String({ enum: ["queued", "cancelled", "interrupted"] }),
                  message: Type.Unknown(),
                },
                { additionalProperties: false },
              ),
            ),
            total: Type.Number(),
            nextBefore: Type.Optional(Type.Number()),
          },
          { additionalProperties: false },
        ),
      ),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      status: Type.Union([Type.Literal("error"), Type.Literal("forbidden")]),
      error: Type.String(),
    },
    { additionalProperties: false },
  ),
]);

const SESSIONS_HISTORY_MAX_BYTES = 80 * 1024;
const SESSIONS_HISTORY_TEXT_MAX_CHARS = 4000;
// Mirrors chat.history's own default (src/gateway/server-methods/chat.ts) so
// this tool always sends an explicit raw limit — needed to detect when that
// raw window undercounts logical turns (see the grow step below).
const SESSIONS_HISTORY_DEFAULT_LIMIT = 200;
// Mirrors chat.history's own hard cap (chat.ts's hardMax): it clamps
// internally to this regardless of what we ask, so a caller-requested limit
// above it can never be satisfied and a grown request never needs to ask
// for more than this either.
const SESSIONS_HISTORY_GATEWAY_HARD_CAP = 1000;
const SESSIONS_HISTORY_PENDING_MAX_BYTES = 4096;
type GatewayCaller = AgentToolGatewayRequestCaller;
type ChatHistoryPaginationMetadata = {
  offset?: number;
  nextOffset?: number;
  hasMore?: boolean;
  totalMessages?: number;
};

function readOffsetParam(params: Record<string, unknown>): number | undefined {
  const offset = readNonNegativeIntegerParam(params, "offset");
  if (params.offset !== undefined && offset === undefined) {
    throw new ToolInputError("offset must be a non-negative integer");
  }
  return offset;
}

// sandbox policy handling is shared with sessions-list-tool via sessions-helpers.ts

function truncateHistoryText(
  text: string,
  maxChars = SESSIONS_HISTORY_TEXT_MAX_CHARS,
): {
  text: string;
  truncated: boolean;
  redacted: boolean;
} {
  // sessions_history is a tool surface, not a log sink. Keep it redacted even
  // when operators disable general-purpose log redaction.
  const sanitized = redactToolPayloadText(text);
  const redacted = sanitized !== text;
  if (sanitized.length <= maxChars) {
    return { text: sanitized, truncated: false, redacted };
  }
  const cut = truncateUtf16Safe(sanitized, maxChars);
  return { text: `${cut}\n…(truncated)…`, truncated: true, redacted };
}

function sanitizeHistoryContentBlock(
  block: unknown,
  maxChars: number,
): {
  block: unknown;
  truncated: boolean;
  redacted: boolean;
} {
  if (!block || typeof block !== "object") {
    return { block, truncated: false, redacted: false };
  }
  const entry = { ...(block as Record<string, unknown>) };
  let truncated = false;
  let redacted = false;
  if (typeof entry.text === "string") {
    const res = truncateHistoryText(entry.text, maxChars);
    entry.text = res.text;
    truncated ||= res.truncated;
    redacted ||= res.redacted;
  }
  if (entry.type === "thinking" && typeof entry.thinking === "string") {
    const res = truncateHistoryText(entry.thinking, maxChars);
    entry.thinking = res.text;
    truncated ||= res.truncated;
    redacted ||= res.redacted;
  }
  if (typeof entry.partialJson === "string") {
    const res = truncateHistoryText(entry.partialJson, maxChars);
    entry.partialJson = res.text;
    truncated ||= res.truncated;
    redacted ||= res.redacted;
  }
  return { block: entry, truncated, redacted };
}

function sanitizeHistoryMessage(
  message: unknown,
  maxChars = SESSIONS_HISTORY_TEXT_MAX_CHARS,
): {
  message: unknown;
  truncated: boolean;
  redacted: boolean;
} {
  if (!message || typeof message !== "object") {
    return { message, truncated: false, redacted: false };
  }
  const entry = { ...(message as Record<string, unknown>) };
  let truncated = false;
  let redacted = false;
  // Tool result details often contain very large nested payloads.
  if ("details" in entry) {
    delete entry.details;
    truncated = true;
  }
  if ("usage" in entry) {
    delete entry.usage;
    truncated = true;
  }
  if ("cost" in entry) {
    delete entry.cost;
    truncated = true;
  }

  if (typeof entry.content === "string") {
    const res = truncateHistoryText(entry.content, maxChars);
    entry.content = res.text;
    truncated ||= res.truncated;
    redacted ||= res.redacted;
  } else if (Array.isArray(entry.content)) {
    const updated = entry.content.map((block) => sanitizeHistoryContentBlock(block, maxChars));
    entry.content = updated.map((item) => item.block);
    truncated ||= updated.some((item) => item.truncated);
    redacted ||= updated.some((item) => item.redacted);
  }
  if (typeof entry.text === "string") {
    const res = truncateHistoryText(entry.text, maxChars);
    entry.text = res.text;
    truncated ||= res.truncated;
    redacted ||= res.redacted;
  }
  return { message: entry, truncated, redacted };
}

function boundPendingInputs(page: ChatPendingInputsPage) {
  // Pending input is context for an intentional next action, never executable
  // history. Keep the whole page addressable while sharing one hard byte cap.
  const metadata = page.items.map(({ id, state, acceptedAt }) => ({ id, state, acceptedAt }));
  const messageBudget = Math.floor(
    (SESSIONS_HISTORY_PENDING_MAX_BYTES -
      jsonUtf8Bytes({ ...page, items: metadata }) -
      page.items.length * 12) /
      Math.max(page.items.length, 1),
  );
  let truncated = false;
  let redacted = false;
  const items = page.items.map((item, index) => {
    const result = sanitizeHistoryMessage(item.message, Math.max(1, Math.floor(messageBudget / 8)));
    redacted ||= result.redacted;
    const record = asOptionalRecord(result.message);
    const media = asOptionalRecord(record?.["__openclaw"])?.media;
    const message = { role: "user", content: record?.content, ...(media ? { media } : {}) };
    const oversized = jsonUtf8Bytes(message) > messageBudget;
    truncated ||= result.truncated || oversized;
    return {
      ...metadata[index],
      message: oversized ? { role: "user", content: "[Input omitted; request limit: 1]" } : message,
    };
  });
  const pendingInputs = {
    items,
    total: page.total,
    ...(page.nextBefore !== undefined ? { nextBefore: page.nextBefore } : {}),
  };
  return { pendingInputs, bytes: jsonUtf8Bytes(pendingInputs), truncated, redacted };
}

function enforceSessionsHistoryHardCap(params: {
  items: unknown[];
  bytes: number;
  maxBytes: number;
}): { items: unknown[]; bytes: number; hardCapped: boolean } {
  if (params.bytes <= params.maxBytes) {
    return { items: params.items, bytes: params.bytes, hardCapped: false };
  }

  const last = params.items.at(-1);
  const lastOnly = last ? [last] : [];
  const lastBytes = jsonUtf8Bytes(lastOnly);
  if (lastBytes <= params.maxBytes) {
    return { items: lastOnly, bytes: lastBytes, hardCapped: true };
  }

  const placeholder = [buildSessionsHistoryOmittedPlaceholder(last)];
  return { items: placeholder, bytes: jsonUtf8Bytes(placeholder), hardCapped: true };
}

function selectLogicalHistoryMessages(rawMessages: unknown[], includeTools: boolean): unknown[] {
  if (includeTools) {
    return rawMessages;
  }
  return dropToolPlumbingOnlyAssistantMessages(stripToolMessages(rawMessages));
}

type ChatHistoryRawResult = {
  messages: Array<unknown>;
  pendingInputs?: ChatPendingInputsPage;
} & ChatHistoryPaginationMetadata;

type RawHistoryWindow = {
  messages: unknown[];
  hasMoreBeforeWindow: boolean;
  result: ChatHistoryRawResult;
};

/**
 * Fetches up to `rawLimit` raw transcript entries, over-reading by one so an
 * exact-limit response can be told apart from a response that was capped
 * with more history still before it — chat.history exposes no separate
 * has-more signal, so this mirrors the +1 overread it already uses
 * internally (readRecentSessionMessagesAsync's maxMessages+1) to make the
 * same distinction. When rawLimit is already at the gateway's own hard cap
 * there is no room to overread, so a full window is treated as "maybe more"
 * since it genuinely can't be disproven.
 */
async function fetchRawHistoryWindow(params: {
  gatewayCall: GatewayCaller;
  cfg: OpenClawConfig;
  targetAgentId: string;
  expectedSessionId?: string;
  resolvedKey: string;
  rawLimit: number;
  offset?: number;
  pendingBefore?: number;
}): Promise<RawHistoryWindow> {
  const overreadLimit = Math.min(params.rawLimit + 1, SESSIONS_HISTORY_GATEWAY_HARD_CAP);
  const result = await runWithScopedSessionAccess({
    cfg: params.cfg,
    agentId: params.targetAgentId,
    expectedSessionId: params.expectedSessionId,
    targetSessionKey: params.resolvedKey,
    run: async () =>
      await params.gatewayCall<ChatHistoryRawResult>({
        method: "chat.history",
        params: {
          sessionKey: params.resolvedKey,
          agentId: params.targetAgentId,
          limit: overreadLimit,
          ...(params.offset !== undefined ? { offset: params.offset } : {}),
          ...(params.pendingBefore !== undefined ? { pendingBefore: params.pendingBefore } : {}),
        },
      }),
  });
  const fetched = Array.isArray(result?.messages) ? result.messages : [];
  const canDetectOverread = overreadLimit > params.rawLimit;
  const hasMoreBeforeWindow = canDetectOverread
    ? fetched.length > params.rawLimit
    : fetched.length >= params.rawLimit;
  const messages = fetched.length > params.rawLimit ? fetched.slice(-params.rawLimit) : fetched;
  return { messages, hasMoreBeforeWindow, result };
}

function readHistoryMessageSeq(message: unknown): number | undefined {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return undefined;
  }
  const meta = (message as Record<string, unknown>)["__openclaw"];
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
    return undefined;
  }
  const seq = (meta as Record<string, unknown>).seq;
  return asPositiveSafeInteger(seq);
}

function readHistoryMessageId(message: unknown): string | undefined {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return undefined;
  }
  const meta = (message as Record<string, unknown>)["__openclaw"];
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
    return undefined;
  }
  const id = (meta as Record<string, unknown>).id;
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

function capSessionsHistoryAroundMessage(
  items: unknown[],
  messageId: string,
  maxBytes: number,
): { items: unknown[]; bytes: number } {
  const anchorIndex = items.findIndex((item) => readHistoryMessageId(item) === messageId);
  if (anchorIndex === -1) {
    return capArrayByJsonBytes(items, maxBytes);
  }

  let start = anchorIndex;
  let end = anchorIndex + 1;
  let cappedItems = items.slice(start, end);
  let bytes = jsonUtf8Bytes(cappedItems);
  let canGrowOlder = start > 0;
  let canGrowNewer = end < items.length;
  while (canGrowOlder || canGrowNewer) {
    if (canGrowOlder) {
      const candidate = items.slice(start - 1, end);
      const candidateBytes = jsonUtf8Bytes(candidate);
      if (candidateBytes <= maxBytes) {
        start -= 1;
        cappedItems = candidate;
        bytes = candidateBytes;
      } else {
        canGrowOlder = false;
      }
    }
    canGrowOlder &&= start > 0;

    if (canGrowNewer) {
      const candidate = items.slice(start, end + 1);
      const candidateBytes = jsonUtf8Bytes(candidate);
      if (candidateBytes <= maxBytes) {
        end += 1;
        cappedItems = candidate;
        bytes = candidateBytes;
      } else {
        canGrowNewer = false;
      }
    }
    canGrowNewer &&= end < items.length;
  }
  return { items: cappedItems, bytes };
}

function buildSessionsHistoryOmittedPlaceholder(source: unknown): Record<string, unknown> {
  const seq = readHistoryMessageSeq(source);
  const id = readHistoryMessageId(source);
  return {
    role: "assistant",
    content: "[sessions_history omitted: message too large]",
    ...(seq !== undefined || id !== undefined
      ? {
          __openclaw: {
            ...(seq !== undefined ? { seq } : {}),
            ...(id !== undefined ? { id } : {}),
          },
        }
      : {}),
  };
}

function resolveSessionsHistoryPaginationMetadata(params: {
  messages: unknown[];
  result: ChatHistoryPaginationMetadata | undefined;
  requestedOffset: number | undefined;
  requestedMessageId: string | undefined;
}): ChatHistoryPaginationMetadata {
  const result = params.result;
  if (params.requestedMessageId) {
    return typeof result?.totalMessages === "number" ? { totalMessages: result.totalMessages } : {};
  }
  const offset =
    typeof result?.offset === "number"
      ? result.offset
      : params.requestedOffset !== undefined
        ? params.requestedOffset
        : undefined;
  if (offset === undefined) {
    return {};
  }

  const totalMessages =
    typeof result?.totalMessages === "number" ? result.totalMessages : undefined;
  if (totalMessages === undefined) {
    return {
      offset,
      ...(typeof result?.nextOffset === "number" ? { nextOffset: result.nextOffset } : {}),
      ...(typeof result?.hasMore === "boolean" ? { hasMore: result.hasMore } : {}),
    };
  }

  // Respect Gateway replay cursors and this tool's own byte cap while always advancing.
  const seq = params.messages
    .map((message) => readHistoryMessageSeq(message))
    .find((value): value is number => typeof value === "number");
  const gatewayOffset = result?.nextOffset;
  const nextOffset =
    seq === undefined
      ? gatewayOffset
      : Math.max(offset + 1, Math.min(gatewayOffset ?? totalMessages, totalMessages - seq + 1));
  const hasMore =
    nextOffset !== undefined
      ? nextOffset < totalMessages
      : typeof result?.hasMore === "boolean"
        ? result.hasMore
        : undefined;
  return {
    offset,
    ...(hasMore === true && nextOffset !== undefined ? { nextOffset } : {}),
    ...(hasMore !== undefined ? { hasMore } : {}),
    totalMessages,
  };
}

export function createSessionsHistoryTool(opts?: {
  agentSessionKey?: string;
  /**
   * The actual live run session key. `agentSessionKey` may be a sandbox/
   * policy key that was never itself persisted as a transcript session --
   * binding a `sessionKey: "current"` request to it addresses a session that
   * can never be resumed. Mirrors the same fix already applied to
   * session_status and the goal tools.
   */
  runSessionKey?: string;
  requesterAgentIdOverride?: string;
  sandboxed?: boolean;
  config?: OpenClawConfig;
  callGateway?: GatewayCaller;
  sessionLinkBase?: string;
}): AnyAgentTool {
  return {
    label: "Session History",
    name: "sessions_history",
    displaySummary: SESSIONS_HISTORY_TOOL_DISPLAY_SUMMARY,
    description: describeSessionsHistoryTool({ sessionLinkBase: opts?.sessionLinkBase }),
    parameters: SessionsHistoryToolSchema,
    outputSchema: SessionsHistoryOutputSchema,
    execute: async (_toolCallId, args) => {
      const params = args as Record<string, unknown>;
      const gatewayCall = opts?.callGateway ?? callAgentToolGatewayRequest;
      const sessionKeyParam = readToolStringParam(params, "sessionKey", {
        required: true,
      });
      const limit = readPositiveIntegerParam(params, "limit");
      const offset = readOffsetParam(params);
      const pendingBefore = readPositiveIntegerParam(params, "pendingBefore");
      const messageId = readToolStringParam(params, "messageId");
      const sessionId = readToolStringParam(params, "sessionId");
      if (offset !== undefined && messageId) {
        throw new ToolInputError("offset and messageId cannot be used together");
      }
      if (sessionId && !messageId) {
        throw new ToolInputError("sessionId requires messageId");
      }
      const includeTools = Boolean(params.includeTools);
      const {
        cfg,
        mainKey,
        alias,
        effectiveRequesterKey,
        mainSessionKey,
        restrictToSpawned,
        sessionVisibility: visibility,
        a2aPolicy,
      } = resolveSessionToolContext(opts);
      const requesterAgentId = resolveSessionAgentIds({
        config: cfg,
        sessionKey: effectiveRequesterKey,
        agentId: opts?.requesterAgentIdOverride,
      }).sessionAgentId;
      const normalizedInputKey = sessionKeyParam.trim();
      const isCurrentSession = normalizedInputKey === "current";
      const isConfiguredMainAlias =
        normalizedInputKey === "main" ||
        normalizedInputKey === "global" ||
        normalizedInputKey === mainKey ||
        normalizedInputKey === alias;
      const inputStoreOwner =
        shouldResolveSessionIdInput(sessionKeyParam) && !isConfiguredMainAlias
          ? { kind: "none" as const }
          : resolvePersistedSessionStoreOwnerForKey(cfg, sessionKeyParam);
      const resolvedSession = await resolveSessionReference({
        action: "history",
        sessionKey: sessionKeyParam,
        ...(isCurrentSession
          ? { agentId: requesterAgentId }
          : inputStoreOwner.kind === "configured"
            ? { agentId: inputStoreOwner.agentId }
            : {}),
        keyAgentId: requesterAgentId,
        alias,
        mainKey,
        requesterInternalKey: effectiveRequesterKey,
        runSessionKey: opts?.runSessionKey,
        restrictToSpawned,
        callGateway: gatewayCall,
      });
      if (!resolvedSession.ok) {
        return jsonResult({ status: resolvedSession.status, error: resolvedSession.error });
      }
      const resolutionAccess = createSessionVisibilityRowChecker({
        action: "history",
        defaultAgentId:
          resolvedSession.agentId ??
          resolveSessionAgentId({ config: cfg, sessionKey: resolvedSession.key }),
        requesterAgentId,
        requesterSessionKey: effectiveRequesterKey,
        mainSessionKey,
        visibility,
        a2aPolicy,
      }).check({ key: resolvedSession.key });
      const visibleSession = await resolveVisibleSessionReference({
        action: "history",
        resolvedSession,
        requesterSessionKey: effectiveRequesterKey,
        requesterAgentId,
        restrictToSpawned,
        visibilitySessionKey: sessionKeyParam,
        concealResolutionError: resolutionAccess.allowed ? undefined : resolutionAccess.error,
        callGateway: gatewayCall,
      });
      if (!visibleSession.ok) {
        return jsonResult({
          status: visibleSession.status,
          error: visibleSession.error,
        });
      }
      // From here on, use the canonical key (sessionId inputs already resolved).
      const resolvedKey = visibleSession.key;
      const displayKey = visibleSession.displayKey;
      const targetAgentId = resolveSessionToolTargetAgentId({
        cfg,
        targetSessionKey: resolvedKey,
        resolvedAgentId: visibleSession.agentId,
        requesterAgentId,
      });

      const authorizationKey =
        targetAgentId !== requesterAgentId && !parseAgentSessionKey(resolvedKey)
          ? `agent:${targetAgentId}:${resolvedKey}`
          : resolvedKey;
      const access = await resolveSessionToolAccess({
        action: "history",
        requesterAgentId,
        requesterSessionKey: effectiveRequesterKey,
        mainSessionKey,
        authorizationTargetSessionKey: authorizationKey,
        targetAgentId,
        targetSessionKey: resolvedKey,
        requesterOwned: visibleSession.requesterOwned,
        visibility,
        a2aPolicy,
        callGateway: gatewayCall,
      });
      if (!access.allowed) {
        return jsonResult({
          status: access.status,
          error: formatSessionToolAccessDenial(access, {
            action: "history",
            targetSessionKey: displayKey,
          }),
        });
      }

      const requestedLimit = limit ?? SESSIONS_HISTORY_DEFAULT_LIMIT;
      const desiredLimit = Math.min(requestedLimit, SESSIONS_HISTORY_GATEWAY_HARD_CAP);

      // messageId anchors around one specific message instead of windowing by
      // count, so the noise-ratio grow step below (which only makes sense for
      // a trailing limit/offset window) does not apply here.
      if (messageId) {
        const result = await runWithScopedSessionAccess({
          cfg,
          agentId: targetAgentId,
          expectedSessionId: access.expectedSessionId,
          targetSessionKey: resolvedKey,
          run: async () =>
            await gatewayCall<ChatHistoryRawResult>({
              method: "chat.history",
              params: {
                sessionKey: resolvedKey,
                agentId: targetAgentId,
                limit,
                ...(pendingBefore !== undefined ? { pendingBefore } : {}),
                messageId,
                ...(sessionId ? { sessionId } : {}),
              },
            }),
        });
        const rawMessages = Array.isArray(result?.messages) ? result.messages : [];
        const pending = result?.pendingInputs
          ? boundPendingInputs(result.pendingInputs)
          : undefined;
        const transcriptBudget = SESSIONS_HISTORY_MAX_BYTES - (pending?.bytes ?? 0);
        const selectedMessages = selectLogicalHistoryMessages(rawMessages, includeTools);
        const sanitizedMessages = selectedMessages.map((message) =>
          sanitizeHistoryMessage(message),
        );
        const contentTruncated =
          sanitizedMessages.some((entry) => entry.truncated) || pending?.truncated === true;
        const contentRedacted =
          sanitizedMessages.some((entry) => entry.redacted) || pending?.redacted === true;
        const sanitizedItems = sanitizedMessages.map((entry) => entry.message);
        const cappedMessages = capSessionsHistoryAroundMessage(
          sanitizedItems,
          messageId,
          transcriptBudget,
        );
        const droppedMessages = cappedMessages.items.length < selectedMessages.length;
        const hardened = enforceSessionsHistoryHardCap({
          items: cappedMessages.items,
          bytes: cappedMessages.bytes,
          maxBytes: transcriptBudget,
        });
        const pagination = resolveSessionsHistoryPaginationMetadata({
          messages: hardened.items,
          result,
          requestedOffset: offset,
          requestedMessageId: messageId,
        });
        return jsonResult({
          sessionKey: displayKey,
          messages: hardened.items,
          truncated: droppedMessages || contentTruncated || hardened.hardCapped,
          droppedMessages: droppedMessages || hardened.hardCapped,
          contentTruncated,
          contentRedacted,
          bytes: hardened.bytes + (pending?.bytes ?? 0),
          ...(pending ? { pendingInputs: pending.pendingInputs } : {}),
          ...(opts?.sessionLinkBase
            ? { sessionLinkRule: describeSessionLinkRule(opts.sessionLinkBase) }
            : {}),
          ...pagination,
        });
      }

      // A caller-requested limit above the gateway's hard cap can never be
      // fully satisfied — that alone means this read is truncated, regardless
      // of what the raw fetch below reports.
      const requestExceededGatewayCap = requestedLimit > desiredLimit;

      let rawLimit = desiredLimit;
      let {
        messages: rawMessages,
        hasMoreBeforeWindow,
        result,
      } = await fetchRawHistoryWindow({
        gatewayCall,
        cfg,
        targetAgentId,
        expectedSessionId: access.expectedSessionId,
        resolvedKey,
        rawLimit,
        offset,
        pendingBefore,
      });
      let logicalMessages = selectLogicalHistoryMessages(rawMessages, includeTools);

      // chat.history's `limit` bounds raw transcript entries — delivery-mirror
      // duplicates and tool-call/thinking-only stubs count against it just
      // like real turns — so a caller asking for N logical turns can get a
      // window that is mostly noise. When the raw window was fully consumed
      // and still came up short, widen it once using the noise ratio
      // actually observed in this sample rather than guessing a fixed
      // multiplier.
      if (!includeTools && hasMoreBeforeWindow && logicalMessages.length < desiredLimit) {
        const observedNoiseRatio = rawMessages.length / Math.max(logicalMessages.length, 1);
        const grownLimit = Math.min(
          SESSIONS_HISTORY_GATEWAY_HARD_CAP,
          Math.ceil(desiredLimit * Math.max(observedNoiseRatio, 2)),
        );
        if (grownLimit > rawLimit) {
          rawLimit = grownLimit;
          ({
            messages: rawMessages,
            hasMoreBeforeWindow,
            result,
          } = await fetchRawHistoryWindow({
            gatewayCall,
            cfg,
            targetAgentId,
            expectedSessionId: access.expectedSessionId,
            resolvedKey,
            rawLimit,
            offset,
            pendingBefore,
          }));
          logicalMessages = selectLogicalHistoryMessages(rawMessages, includeTools);
        }
      }

      // More real history may still exist before this window: the raw fetch
      // was capped with more before it, growth returned more logical turns
      // than asked for and the tail trim below drops the rest, or the
      // caller's own request exceeded what the gateway can ever return.
      const moreHistoryAvailable =
        hasMoreBeforeWindow || logicalMessages.length > desiredLimit || requestExceededGatewayCap;
      const selectedMessages =
        logicalMessages.length > desiredLimit
          ? logicalMessages.slice(logicalMessages.length - desiredLimit)
          : logicalMessages;

      const pending = result?.pendingInputs ? boundPendingInputs(result.pendingInputs) : undefined;
      const transcriptBudget = SESSIONS_HISTORY_MAX_BYTES - (pending?.bytes ?? 0);
      const sanitizedMessages = selectedMessages.map((message) => sanitizeHistoryMessage(message));
      const contentTruncated =
        sanitizedMessages.some((entry) => entry.truncated) || pending?.truncated === true;
      const contentRedacted =
        sanitizedMessages.some((entry) => entry.redacted) || pending?.redacted === true;
      const cappedMessages = capArrayByJsonBytes(
        sanitizedMessages.map((entry) => entry.message),
        transcriptBudget,
      );
      const byteCapped = cappedMessages.items.length < selectedMessages.length;
      const hardened = enforceSessionsHistoryHardCap({
        items: cappedMessages.items,
        bytes: cappedMessages.bytes,
        maxBytes: transcriptBudget,
      });
      const droppedMessages = byteCapped || hardened.hardCapped || moreHistoryAvailable;
      const pagination = resolveSessionsHistoryPaginationMetadata({
        messages: hardened.items,
        result,
        requestedOffset: offset,
        requestedMessageId: undefined,
      });
      return jsonResult({
        sessionKey: displayKey,
        messages: hardened.items,
        truncated: droppedMessages || contentTruncated,
        droppedMessages,
        contentTruncated,
        contentRedacted,
        bytes: hardened.bytes + (pending?.bytes ?? 0),
        ...(pending ? { pendingInputs: pending.pendingInputs } : {}),
        ...(opts?.sessionLinkBase
          ? { sessionLinkRule: describeSessionLinkRule(opts.sessionLinkBase) }
          : {}),
        ...pagination,
      });
    },
  };
}
