// Compatibility adapter: restart recovery still mutates entries by array, the canonical
// batch-projection primitive takes a keyed store. Ported from the pre-SQLite JSON-store
// implementation; behavior (replace-only, no rename) is unchanged.
import { applySessionEntryBatchProjection } from "./session-accessor.sqlite-batch-projection.js";
import type { SessionEntry } from "./types.js";

export type RestartRecoveryLifecycleEntry = {
  /** Exact persisted key for the restart recovery candidate row. */
  sessionKey: string;
  /** Detached entry snapshot; mutating it does not persist unless returned as a replacement. */
  entry: SessionEntry;
};

export type RestartRecoveryLifecycleReplacement = {
  /** Exact persisted key to replace. Missing keys are ignored. */
  sessionKey: string;
  /** Full replacement row to persist for this restart recovery lifecycle step. */
  entry: SessionEntry;
};

export type RestartRecoveryLifecycleUpdate<T> = {
  /** Caller-owned result returned after replacements are persisted. */
  result: T;
  /** Exact rows to replace inside the storage transaction. */
  replacements?: Iterable<RestartRecoveryLifecycleReplacement>;
};

export async function applyRestartRecoveryLifecycle<T>(params: {
  storePath: string;
  update: (
    entries: RestartRecoveryLifecycleEntry[],
  ) => Promise<RestartRecoveryLifecycleUpdate<T>> | RestartRecoveryLifecycleUpdate<T>;
  requireWriteSuccess?: boolean;
  skipMaintenance?: boolean;
}): Promise<T> {
  return await applySessionEntryBatchProjection({
    storePath: params.storePath,
    skipMaintenance: params.skipMaintenance ?? true,
    update: async (store) => {
      const entries = Object.entries(store).map(([sessionKey, entry]) => ({ sessionKey, entry }));
      const operation = await params.update(entries);
      return {
        result: operation.result,
        mutations: [...(operation.replacements ?? [])].map((replacement) => ({
          sessionKey: replacement.sessionKey,
          entry: replacement.entry,
          previousSessionKeys: [],
        })),
      };
    },
  });
}
