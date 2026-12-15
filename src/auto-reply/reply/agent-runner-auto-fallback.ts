import { isDeepStrictEqual } from "node:util";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  clearAutoFallbackPrimaryProbeSelection,
  entryMatchesAutoFallbackPrimaryProbe,
  hasSessionAutoModelFallbackProvenance,
  resolveAutoFallbackPrimaryProbe,
} from "../../agents/agent-scope.js";
import { resolvePersistedOverrideModelRef } from "../../agents/model-selection.js";
import type { SessionEntry } from "../../config/sessions.js";
import { resolveSessionAuthProfileOverrideSource } from "../../config/sessions/auth-profile-override-provenance.js";
import { resolveSessionModelOverrideRouteResolution } from "../../config/sessions/model-override-provenance.js";
import { updateSessionEntry } from "../../config/sessions/session-accessor.js";
import { mergeSessionSnapshotChanges } from "../../config/sessions/session-snapshot-merge.js";
import { shouldPreserveUserFacingSessionStateForInputProvenance } from "../../sessions/input-provenance.js";
import { resolveRunAuthProfile } from "./agent-runner-auth-profile.js";
import type { FollowupRun } from "./queue.js";

/** The session-entry fields a fallback candidate selection can claim or revert. */
export type FallbackSelectionState = Pick<
  SessionEntry,
  | "providerOverride"
  | "modelOverride"
  | "modelOverrideSource"
  | "modelOverrideFallbackOriginProvider"
  | "modelOverrideFallbackOriginModel"
  | "authProfileOverride"
  | "authProfileOverrideSource"
  | "authProfileOverrideCompactionCount"
>;

const FALLBACK_SELECTION_STATE_KEYS = [
  "providerOverride",
  "modelOverride",
  "modelOverrideSource",
  "modelOverrideFallbackOriginProvider",
  "modelOverrideFallbackOriginModel",
  "authProfileOverride",
  "authProfileOverrideSource",
  "authProfileOverrideCompactionCount",
] as const satisfies ReadonlyArray<keyof FallbackSelectionState>;

function setFallbackSelectionStateField<K extends keyof FallbackSelectionState>(
  entry: SessionEntry,
  key: K,
  value: FallbackSelectionState[K],
): boolean {
  if (entry[key] === value) {
    return false;
  }
  // SAFETY: FallbackSelectionState is Pick<SessionEntry, ...>, so FallbackSelectionState[K] is SessionEntry[K] for every K here; tsgo can't see that through the generic Pick indirection.
  entry[key] = value as SessionEntry[K];
  return true;
}

/** Snapshots the fallback-selection fields of a session entry for later rollback. */
export function snapshotFallbackSelectionState(entry: SessionEntry): FallbackSelectionState {
  return {
    providerOverride: entry.providerOverride,
    modelOverride: entry.modelOverride,
    modelOverrideSource: entry.modelOverrideSource,
    modelOverrideFallbackOriginProvider: entry.modelOverrideFallbackOriginProvider,
    modelOverrideFallbackOriginModel: entry.modelOverrideFallbackOriginModel,
    authProfileOverride: entry.authProfileOverride,
    authProfileOverrideSource: entry.authProfileOverrideSource,
    authProfileOverrideCompactionCount: entry.authProfileOverrideCompactionCount,
  };
}

/** Builds the session-store patch for persisting a fallback-selection snapshot. */
export function buildFallbackSelectionStatePatch(entry: SessionEntry): Partial<SessionEntry> {
  return {
    ...snapshotFallbackSelectionState(entry),
    updatedAt: entry.updatedAt,
  };
}

function buildFallbackSelectionState(params: {
  provider: string;
  model: string;
  originProvider: string;
  originModel: string;
  authProfileId?: string;
  authProfileIdSource?: "auto" | "user";
}): FallbackSelectionState {
  return {
    providerOverride: params.provider,
    modelOverride: params.model,
    modelOverrideSource: "auto",
    modelOverrideFallbackOriginProvider: params.originProvider,
    modelOverrideFallbackOriginModel: params.originModel,
    authProfileOverride: params.authProfileId,
    authProfileOverrideSource: params.authProfileId ? params.authProfileIdSource : undefined,
    authProfileOverrideCompactionCount: undefined,
  };
}

function resolveFallbackSelectionOrigin(params: { entry: SessionEntry; run: FollowupRun["run"] }): {
  provider: string;
  model: string;
} {
  if (
    params.entry.modelOverrideSource === "auto" ||
    (params.entry.modelOverrideSource === undefined &&
      hasSessionAutoModelFallbackProvenance(params.entry))
  ) {
    const persistedOriginProvider = normalizeOptionalString(
      params.entry.modelOverrideFallbackOriginProvider,
    );
    const persistedOriginModel = normalizeOptionalString(
      params.entry.modelOverrideFallbackOriginModel,
    );
    if (persistedOriginProvider && persistedOriginModel) {
      return { provider: persistedOriginProvider, model: persistedOriginModel };
    }
  }
  return { provider: params.run.provider, model: params.run.model };
}

/** Applies a fallback candidate's selection onto an in-memory session entry. */
export function applyFallbackCandidateSelectionToEntry(params: {
  entry: SessionEntry;
  run: FollowupRun["run"];
  provider: string;
  model: string;
  origin?: { provider: string; model: string };
  force?: boolean;
  now?: number;
}): { updated: boolean; nextState?: FallbackSelectionState } {
  if (
    !params.force &&
    params.provider === params.run.provider &&
    params.model === params.run.model
  ) {
    return { updated: false };
  }
  const scopedAuthProfile = resolveRunAuthProfile(params.run, params.provider);
  const origin =
    params.origin ?? resolveFallbackSelectionOrigin({ entry: params.entry, run: params.run });
  const nextState = buildFallbackSelectionState({
    provider: params.provider,
    model: params.model,
    originProvider: origin.provider,
    originModel: origin.model,
    authProfileId: scopedAuthProfile.authProfileId,
    authProfileIdSource: scopedAuthProfile.authProfileIdSource,
  });
  return {
    updated: applyFallbackSelectionState(params.entry, nextState, params.now),
    nextState,
  };
}

/** Writes a fallback-selection snapshot onto a session entry, tracking whether it changed anything. */
export function applyFallbackSelectionState(
  entry: SessionEntry,
  nextState: FallbackSelectionState,
  now = Date.now(),
): boolean {
  let updated = false;
  for (const key of FALLBACK_SELECTION_STATE_KEYS) {
    const nextValue = nextState[key];
    if (nextValue === undefined) {
      if (Object.hasOwn(entry, key)) {
        delete entry[key];
        updated = true;
      }
      continue;
    }
    if (entry[key] !== nextValue) {
      updated = setFallbackSelectionStateField(entry, key, nextValue) || updated;
    }
  }
  if (updated) {
    entry.updatedAt = now;
  }
  return updated;
}

/**
 * Reverts a session entry's fallback-selection fields to `previousState`, but
 * only where they still match `expectedState` — a newer write (e.g. a later
 * fallback candidate, or the user explicitly changing models) must not be
 * clobbered by a rollback for an earlier, now-irrelevant candidate.
 */
export function rollbackFallbackSelectionStateIfUnchanged(
  entry: SessionEntry,
  expectedState: FallbackSelectionState,
  previousState: FallbackSelectionState,
  now = Date.now(),
): boolean {
  let updated = false;
  for (const key of FALLBACK_SELECTION_STATE_KEYS) {
    if (entry[key] !== expectedState[key]) {
      continue;
    }
    const previousValue = previousState[key];
    if (previousValue === undefined) {
      if (Object.hasOwn(entry, key)) {
        delete entry[key];
        updated = true;
      }
      continue;
    }
    if (entry[key] !== previousValue) {
      updated = setFallbackSelectionStateField(entry, key, previousValue) || updated;
    }
  }
  if (updated) {
    entry.updatedAt = now;
  }
  return updated;
}

function sessionEntryMatchesSnapshot(entry: SessionEntry, snapshot: SessionEntry): boolean {
  return isDeepStrictEqual(entry, snapshot);
}

function sessionEntryOnlyUpdatedAtChanged(entry: SessionEntry, snapshot: SessionEntry): boolean {
  if (entry.updatedAt === snapshot.updatedAt) {
    return false;
  }
  const entryWithoutUpdatedAt = { ...entry, updatedAt: snapshot.updatedAt };
  return isDeepStrictEqual(entryWithoutUpdatedAt, snapshot);
}

/** Decides whether to retry after rechecking auto-fallback primary probe state. */
export function resolveRunAfterAutoFallbackPrimaryProbeRecheck(params: {
  run: FollowupRun["run"];
  entry?: SessionEntry;
  sessionKey?: string;
}): FollowupRun["run"] {
  const probe = params.run.autoFallbackPrimaryProbe;
  if (!probe || !params.sessionKey || !params.entry) {
    return params.run;
  }
  const resolveEntrySelectionRun = (): FollowupRun["run"] => {
    const entryRef = resolvePersistedOverrideModelRef({
      defaultProvider: params.run.provider,
      overrideProvider: params.entry?.providerOverride,
      overrideModel: params.entry?.modelOverride,
    });
    const hasEntryModelOverride = Boolean(entryRef);
    const authProfileId = normalizeOptionalString(params.entry?.authProfileOverride);
    const fallbackRun: FollowupRun["run"] = {
      ...params.run,
      provider: entryRef?.provider ?? params.run.provider,
      model: entryRef?.model ?? params.run.model,
      requestedRouteResolution: entryRef
        ? resolveSessionModelOverrideRouteResolution(params.entry)
        : params.run.requestedRouteResolution,
      autoFallbackPrimaryProbe: undefined,
    };
    if (hasEntryModelOverride) {
      fallbackRun.hasSessionModelOverride = true;
      fallbackRun.hasAutoFallbackProvenance =
        hasSessionAutoModelFallbackProvenance(params.entry) || undefined;
    } else {
      delete fallbackRun.hasSessionModelOverride;
      delete fallbackRun.hasAutoFallbackProvenance;
    }
    if (hasEntryModelOverride && params.entry?.modelOverrideSource) {
      fallbackRun.modelOverrideSource = params.entry.modelOverrideSource;
    } else {
      delete fallbackRun.modelOverrideSource;
    }
    if (hasEntryModelOverride && authProfileId) {
      fallbackRun.authProfileId = authProfileId;
      const authProfileIdSource = resolveSessionAuthProfileOverrideSource(params.entry);
      if (authProfileIdSource) {
        fallbackRun.authProfileIdSource = authProfileIdSource;
      } else {
        delete fallbackRun.authProfileIdSource;
      }
    } else if (hasEntryModelOverride) {
      delete fallbackRun.authProfileId;
      delete fallbackRun.authProfileIdSource;
    }
    return fallbackRun;
  };
  const refreshedProbe = resolveAutoFallbackPrimaryProbe({
    entry: params.entry,
    sessionKey: params.sessionKey,
    primaryProvider: probe.provider,
    primaryModel: probe.model,
  });
  if (!refreshedProbe) {
    return resolveEntrySelectionRun();
  }
  return {
    ...params.run,
    provider: refreshedProbe.provider,
    model: refreshedProbe.model,
    requestedRouteResolution: "resolved",
    autoFallbackPrimaryProbe: refreshedProbe,
  };
}

/** Clears a recovered primary probe without overwriting a newer session selection. */
export async function clearRecoveredAutoFallbackPrimaryProbeSelection(params: {
  run: FollowupRun["run"];
  provider: string;
  model: string;
  sessionKey?: string;
  activeSessionStore?: Record<string, SessionEntry>;
  getActiveSessionEntry: () => SessionEntry | undefined;
  storePath?: string;
}): Promise<void> {
  if (shouldPreserveUserFacingSessionStateForInputProvenance(params.run.inputProvenance)) {
    return;
  }
  const probe = params.run.autoFallbackPrimaryProbe;
  if (!probe || params.provider !== probe.provider || params.model !== probe.model) {
    return;
  }
  if (!params.sessionKey || !params.activeSessionStore) {
    return;
  }
  const cachedSessionEntry = params.activeSessionStore[params.sessionKey];
  const activeSessionEntry = cachedSessionEntry ?? params.getActiveSessionEntry();
  if (!activeSessionEntry || !entryMatchesAutoFallbackPrimaryProbe(activeSessionEntry, probe)) {
    return;
  }
  const activeSessionEntryBeforeUpdate = structuredClone(activeSessionEntry);
  if (!params.storePath) {
    clearAutoFallbackPrimaryProbeSelection(activeSessionEntry);
    params.activeSessionStore[params.sessionKey] = activeSessionEntry;
    return;
  }
  let comparedEntry: SessionEntry | undefined;
  const updatedEntry = await updateSessionEntry(
    { storePath: params.storePath, sessionKey: params.sessionKey },
    (persistedEntry) => {
      comparedEntry = persistedEntry;
      if (
        persistedEntry.sessionId !== activeSessionEntryBeforeUpdate.sessionId ||
        persistedEntry.updatedAt !== activeSessionEntryBeforeUpdate.updatedAt ||
        !entryMatchesAutoFallbackPrimaryProbe(persistedEntry, probe)
      ) {
        return null;
      }
      const shouldClearAuthProfile =
        resolveSessionAuthProfileOverrideSource(persistedEntry) === "auto";
      clearAutoFallbackPrimaryProbeSelection(persistedEntry);
      return {
        providerOverride: undefined,
        modelOverride: undefined,
        modelOverrideSource: undefined,
        modelOverrideRouteResolution: undefined,
        modelOverrideFallbackOriginProvider: undefined,
        modelOverrideFallbackOriginModel: undefined,
        ...(shouldClearAuthProfile
          ? {
              authProfileOverride: undefined,
              authProfileOverrideSource: undefined,
              authProfileOverrideCompactionCount: undefined,
            }
          : {}),
        fallbackNotice: undefined,
        updatedAt: persistedEntry.updatedAt,
      };
    },
  );
  // The persisted comparison owns selection freshness. Publish its updated
  // result, or refresh the cache from the entry that rejected this probe.
  const authoritativeEntry = updatedEntry ?? comparedEntry;
  const currentCachedEntry = params.activeSessionStore[params.sessionKey];
  // Object replacement is a new cache generation even when values match.
  // Preserve it to avoid clearing an identically reselected fallback.
  if (currentCachedEntry !== cachedSessionEntry) {
    return;
  }
  const currentEntry = currentCachedEntry ?? (cachedSessionEntry ? undefined : activeSessionEntry);
  if (!currentEntry) {
    return;
  }
  if (authoritativeEntry) {
    if (sessionEntryMatchesSnapshot(currentEntry, activeSessionEntryBeforeUpdate)) {
      params.activeSessionStore[params.sessionKey] = authoritativeEntry;
      return;
    }
    if (
      currentEntry.sessionId !== activeSessionEntryBeforeUpdate.sessionId ||
      sessionEntryOnlyUpdatedAtChanged(currentEntry, activeSessionEntryBeforeUpdate)
    ) {
      return;
    }
    params.activeSessionStore[params.sessionKey] = mergeSessionSnapshotChanges({
      initial: activeSessionEntryBeforeUpdate,
      next: authoritativeEntry,
      current: currentEntry,
    });
  } else if (sessionEntryMatchesSnapshot(currentEntry, activeSessionEntryBeforeUpdate)) {
    delete params.activeSessionStore[params.sessionKey];
  }
}
