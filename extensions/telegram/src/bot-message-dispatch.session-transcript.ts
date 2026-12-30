// Telegram plugin module implements per-turn session-entry loading (cached by
// store path + session key for the duration of a dispatch call) and the
// assistant-reply transcript mirroring that rides on top of it: resolving the
// reasoning level from the fresh session entry, and appending the mirrored
// assistant reply by identity once a scoped transcript session is resolved.
import path from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import { appendAssistantMirrorMessageByIdentity } from "openclaw/plugin-sdk/session-transcript-runtime";
import { resolveTelegramConfigReasoningDefault } from "./agent-config.js";
import type { TelegramBotDeps } from "./bot-deps.js";
import type { TelegramMessageContext } from "./bot-message-context.js";
import { getSessionEntry, type SessionEntry } from "./bot-message-dispatch.runtime.js";

export type TelegramReasoningLevel = "off" | "on" | "stream";
export type TelegramTranscriptMirrorPayload = { text?: string; mediaUrls?: string[] };
export type CurrentTurnTranscriptFinal = { text: string; timestamp: number };
export type TelegramScopedTranscriptSession = { sessionId: string; storePath: string };
export type FreshTelegramSessionEntryLoader = ((
  agentId: string,
  sessionKey: string,
) => {
  storePath: string;
  entry?: SessionEntry;
}) & {
  clear: () => void;
};

export function createFreshTelegramSessionEntryLoader(params: {
  cfg: OpenClawConfig;
  telegramDeps: TelegramBotDeps;
}): FreshTelegramSessionEntryLoader {
  const entriesByPathAndKey = new Map<string, SessionEntry | undefined>();
  const load = ((agentId: string, sessionKey: string) => {
    const storePath = params.telegramDeps.resolveStorePath(params.cfg.session?.store, { agentId });
    const cacheKey = `${storePath}\0${sessionKey}`;
    if (entriesByPathAndKey.has(cacheKey)) {
      return { storePath, entry: entriesByPathAndKey.get(cacheKey) };
    }
    const entry = (params.telegramDeps.getSessionEntry ?? getSessionEntry)({
      storePath,
      sessionKey,
      readConsistency: "latest",
    });
    entriesByPathAndKey.set(cacheKey, entry);
    return { storePath, entry };
    // SAFETY: the function body matches the call signature; the cast only adds the `clear` method.
  }) as FreshTelegramSessionEntryLoader;
  load.clear = () => entriesByPathAndKey.clear();
  return load;
}

export function resolveTelegramReasoningLevel(params: {
  cfg: OpenClawConfig;
  sessionKey?: string;
  agentId: string;
  loadFreshSessionEntry: FreshTelegramSessionEntryLoader;
}): TelegramReasoningLevel {
  const { cfg, sessionKey, agentId } = params;
  const configDefault = resolveTelegramConfigReasoningDefault(cfg, agentId);
  if (!sessionKey) {
    return configDefault;
  }
  try {
    const { entry } = params.loadFreshSessionEntry(agentId, sessionKey);
    const level = entry?.reasoningLevel;
    if (level === "on" || level === "stream" || level === "off") {
      return level;
    }
  } catch {
    return "off";
  }
  return configDefault;
}

function resolveTelegramMirroredTranscriptText(
  payload: TelegramTranscriptMirrorPayload,
): string | null {
  const mediaUrls = payload.mediaUrls?.filter((url) => url.trim()) ?? [];
  const text = payload.text?.trim();
  if (mediaUrls.length > 0) {
    const mediaNames = mediaUrls
      .map((url) => {
        const pathname = url.split("#")[0]?.split("?")[0] ?? url;
        const base = path.basename(pathname);
        return base && base !== "." && base !== "/" ? base : "media";
      })
      .join(", ");
    return text ? `${text} [${mediaNames}]` : mediaNames;
  }

  return text ? text : null;
}

function resolveTelegramScopedTranscriptSession(params: {
  agentId: string;
  loadFreshSessionEntry: FreshTelegramSessionEntryLoader;
  sessionKey: string;
}): TelegramScopedTranscriptSession | undefined {
  const { entry, storePath } = params.loadFreshSessionEntry(params.agentId, params.sessionKey);
  const sessionId = entry?.sessionId?.trim();
  return sessionId ? { sessionId, storePath } : undefined;
}

export async function mirrorTelegramAssistantReplyToTranscript(params: {
  cfg: OpenClawConfig;
  idempotencyKey: string;
  loadFreshSessionEntry: FreshTelegramSessionEntryLoader;
  route: TelegramMessageContext["route"];
  sessionKey: string;
  payload: TelegramTranscriptMirrorPayload;
}) {
  const text = resolveTelegramMirroredTranscriptText(params.payload);
  if (!text) {
    return;
  }
  const session = resolveTelegramScopedTranscriptSession({
    agentId: params.route.agentId,
    loadFreshSessionEntry: params.loadFreshSessionEntry,
    sessionKey: params.sessionKey,
  });
  if (!session) {
    return;
  }
  const appended = await appendAssistantMirrorMessageByIdentity({
    agentId: params.route.agentId,
    config: params.cfg,
    idempotencyKey: params.idempotencyKey,
    deliveryMirror: {
      kind: "channel-final",
      sourceMessageId: params.idempotencyKey,
    },
    sessionId: session.sessionId,
    sessionKey: params.sessionKey,
    storePath: session.storePath,
    text,
  });
  if (!appended.ok && appended.code !== "session-rebound") {
    logVerbose(`telegram transcript mirror append failed: ${appended.reason}`);
  }
}
