/** Tracks active and retired plugin registries so stale runtime calls can be rejected. */
import { PluginLoaderCacheState } from "./loader-cache-state.js";
import type { PluginRecord, PluginRegistry } from "./registry-types.js";

const MAX_PLUGIN_REGISTRY_CACHE_ENTRIES = 128;

export const pluginLoaderCacheState = new PluginLoaderCacheState<PluginRegistry>(
  MAX_PLUGIN_REGISTRY_CACHE_ENTRIES,
);

const retiredRegistries = new WeakSet<PluginRegistry>();
const activatedRegistries = new WeakSet<PluginRegistry>();
const pendingAsyncOperationCounts = new WeakMap<PluginRegistry, number>();
const registryCacheKeys = new WeakMap<PluginRegistry, string | null>();
const supersededCacheKeyRegistries = new WeakSet<PluginRegistry>();
const latestCacheKeyRegistries = new Map<string, WeakRef<PluginRegistry>>();
const pendingCommittedSchedulerJobIds = new WeakMap<PluginRegistry, Map<string, Set<string>>>();
const registryEpochs = new WeakMap<PluginRegistry, object>();
const recordEpochs = new WeakMap<PluginRegistry, WeakMap<PluginRecord, object>>();
const revokedRecordEpoch = Object.freeze({});

export type PluginRegistryLifecycleEpoch = object;
type PluginRecordLifecycleEpoch = object;

const cacheKeyRegistryFinalizer = new FinalizationRegistry<{
  cacheKey: string;
  ref: WeakRef<PluginRegistry>;
}>(({ cacheKey, ref }) => {
  if (latestCacheKeyRegistries.get(cacheKey) === ref) {
    latestCacheKeyRegistries.delete(cacheKey);
  }
});

/** Marks a registry retired so late runtime calls can reject stale plugin state. */
export function markPluginRegistryRetired(registry: PluginRegistry | null | undefined): void {
  if (!registry) {
    return;
  }
  retiredRegistries.add(registry);
  registryEpochs.delete(registry);
  // Retired registrations cannot be reused and retain their Gateway/cache generation.
  // Release every cache key now, including keys that will never be looked up again.
  pluginLoaderCacheState.deleteValue(registry);
  // Retirement is permanent and already covers isPluginRegistrySuperseded on
  // its own, so this registry no longer needs a latest-by-cache-key slot --
  // drop it now instead of leaving it for the FinalizationRegistry, which
  // only runs once the registry object itself is collected and would let a
  // gateway cycling through many distinct cache keys accumulate entries for
  // keys whose registry is done but not yet GC'd.
  const cacheKey = registryCacheKeys.get(registry);
  if (cacheKey && latestCacheKeyRegistries.get(cacheKey)?.deref() === registry) {
    latestCacheKeyRegistries.delete(cacheKey);
    cacheKeyRegistryFinalizer.unregister(registry);
  }
}

/** Marks a registry active and clears any previous retired state. */
export function markPluginRegistryActive(registry: PluginRegistry | null | undefined): void {
  if (registry) {
    activatedRegistries.add(registry);
    retiredRegistries.delete(registry);
    // Every activation owns a fresh opaque generation. A retired closure cannot
    // regain authority merely because the same registry object becomes active.
    registryEpochs.set(registry, Object.freeze({}));
  }
}

/** Capture the exact activation generation currently owned by a registry. */
export function capturePluginRegistryLifecycleEpoch(
  registry: PluginRegistry,
): PluginRegistryLifecycleEpoch | undefined {
  return retiredRegistries.has(registry) ? undefined : registryEpochs.get(registry);
}

/** True only while the exact captured registry activation remains current. */
export function isPluginRegistryLifecycleEpochActive(
  registry: PluginRegistry,
  epoch: PluginRegistryLifecycleEpoch,
): boolean {
  return !retiredRegistries.has(registry) && registryEpochs.get(registry) === epoch;
}

/** Mint the exact record generation used by one registered native channel runtime. */
export function activatePluginRecordLifecycleEpoch(
  registry: PluginRegistry,
  record: PluginRecord,
): PluginRecordLifecycleEpoch | undefined {
  const registryEpoch = registryEpochs.get(registry);
  if (!registryEpoch || retiredRegistries.has(registry)) {
    return undefined;
  }
  const epoch = Object.freeze({ registryEpoch });
  const epochs = recordEpochs.get(registry) ?? new WeakMap<PluginRecord, object>();
  epochs.set(record, epoch);
  recordEpochs.set(registry, epochs);
  return epoch;
}

/** Return an epoch only while its exact registry activation and record remain current. */
export function isPluginRecordLifecycleEpochActive(
  registry: PluginRegistry,
  record: PluginRecord,
  epoch: PluginRecordLifecycleEpoch,
): boolean {
  const registryEpoch = registryEpochs.get(registry);
  const epochRegistry = Object.getOwnPropertyDescriptor(epoch, "registryEpoch");
  return (
    registryEpoch !== undefined &&
    !retiredRegistries.has(registry) &&
    epochRegistry !== undefined &&
    "value" in epochRegistry &&
    epochRegistry.value === registryEpoch &&
    recordEpochs.get(registry)?.get(record) === epoch
  );
}

/** Revoke one record without changing unrelated records in the same registry. */
export function revokePluginRecordLifecycleEpoch(
  registry: PluginRegistry,
  record: PluginRecord,
): void {
  const epochs = recordEpochs.get(registry) ?? new WeakMap<PluginRecord, object>();
  epochs.set(record, revokedRecordEpoch);
  recordEpochs.set(registry, epochs);
}

/** True when a registry has been activated for runtime use. */
export function isPluginRegistryActivated(registry: PluginRegistry): boolean {
  return activatedRegistries.has(registry);
}

/** True when a registry has been retired by a newer active registry. */
export function isPluginRegistryRetired(registry: PluginRegistry): boolean {
  return retiredRegistries.has(registry);
}

// A registry can stop being the single global active pointer for reasons
// unrelated to itself -- e.g. a different, concurrently-running standalone
// (cron-triggered or isolated-agent) run installing its OWN registry on a
// cache miss. Without this, a still-loaded plugin's in-flight async side
// effect (e.g. scheduling a cron job) races retirement: the registry it
// captured gets retired the instant the OTHER run's registry becomes
// active, so a liveness re-check taken after the async gap reads "retired"
// even though this plugin was never actually unloaded. Held only for the
// duration of the specific async operation, not the registry's whole
// lifetime, so it can't mask a genuine later unload.
export function beginPendingRegistryOperation(
  registry: PluginRegistry | null | undefined,
): () => void {
  if (!registry) {
    return () => {};
  }
  pendingAsyncOperationCounts.set(registry, (pendingAsyncOperationCounts.get(registry) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    const next = (pendingAsyncOperationCounts.get(registry) ?? 1) - 1;
    if (next <= 0) {
      pendingAsyncOperationCounts.delete(registry);
    } else {
      pendingAsyncOperationCounts.set(registry, next);
    }
  };
}

/** True when a registry has at least one in-flight async operation still pending. */
export function hasPendingRegistryOperation(registry: PluginRegistry): boolean {
  return (pendingAsyncOperationCounts.get(registry) ?? 0) > 0;
}

// Records load context so liveness checks distinguish unrelated active-registry
// swaps from same-context reloads. Only setActivePluginRegistry sets this; pin
// surfaces leave it unset and keep the conservative pending-operation fallback.
// Marking the older same-key generation superseded at install time keeps the
// signal alive even if the active pointer later moves to an unrelated registry
// before a pending side effect re-checks liveness. WeakRef + finalizer keep the
// latest-by-key index lifecycle-owned instead of retaining registries.
export function recordPluginRegistryCacheKey(
  registry: PluginRegistry | null | undefined,
  cacheKey: string | null,
): void {
  if (!registry) {
    return;
  }
  const previousCacheKey = registryCacheKeys.get(registry) ?? null;
  registryCacheKeys.set(registry, cacheKey);
  supersededCacheKeyRegistries.delete(registry);
  if (
    previousCacheKey !== null &&
    latestCacheKeyRegistries.get(previousCacheKey)?.deref() === registry
  ) {
    latestCacheKeyRegistries.delete(previousCacheKey);
  }
  if (cacheKey === null) {
    return;
  }
  const previousLatest = latestCacheKeyRegistries.get(cacheKey)?.deref();
  if (previousLatest && previousLatest !== registry) {
    supersededCacheKeyRegistries.add(previousLatest);
  }
  const ref = new WeakRef(registry);
  latestCacheKeyRegistries.set(cacheKey, ref);
  cacheKeyRegistryFinalizer.unregister(registry);
  cacheKeyRegistryFinalizer.register(registry, { cacheKey, ref }, registry);
}

/** The cache key a registry was activated under, or null if none was recorded. */
export function getPluginRegistryCacheKey(registry: PluginRegistry): string | null {
  return registryCacheKeys.get(registry) ?? null;
}

/** True when a newer registry generation has taken over this registry's load cache key. */
export function isPluginRegistryCacheKeySuperseded(registry: PluginRegistry): boolean {
  return supersededCacheKeyRegistries.has(registry);
}

// Two schedulePluginSessionTurn calls for the same registry can overlap: an
// unrelated swap can protect both via the pending-op pin above, and whichever
// call releases its pin LAST is the one whose retirement check actually fires
// cleanup. That cleanup must preserve every job committed during the shared
// window, not just the job the last-releasing call itself created, or it
// sweeps an earlier call's already-returned job out from under its caller.
export function recordPendingCommittedSchedulerJobId(
  registry: PluginRegistry | null | undefined,
  pluginId: string,
  jobId: string,
): void {
  if (!registry) {
    return;
  }
  let byPlugin = pendingCommittedSchedulerJobIds.get(registry);
  if (!byPlugin) {
    byPlugin = new Map();
    pendingCommittedSchedulerJobIds.set(registry, byPlugin);
  }
  let jobIds = byPlugin.get(pluginId);
  if (!jobIds) {
    jobIds = new Set();
    byPlugin.set(pluginId, jobIds);
  }
  jobIds.add(jobId);
}

/** Committed job ids recorded via recordPendingCommittedSchedulerJobId, keyed by pluginId. */
export function getPendingCommittedSchedulerJobIds(
  registry: PluginRegistry,
): ReadonlyMap<string, ReadonlySet<string>> {
  return pendingCommittedSchedulerJobIds.get(registry) ?? new Map();
}

/** Drops accumulated ids once their shared pending window has fully closed. */
export function clearPendingCommittedSchedulerJobIds(
  registry: PluginRegistry | null | undefined,
): void {
  if (registry) {
    pendingCommittedSchedulerJobIds.delete(registry);
  }
}

/** Capture an activation; reactivating the same objects must not revive an old operation. */
export function capturePluginLifecycleAuthority(
  registry: PluginRegistry,
  record?: PluginRecord,
  options?: { scopedRuntime?: boolean },
): (() => boolean) | undefined {
  const epoch = registryEpochs.get(registry);
  const recordEpoch = record && recordEpochs.get(registry)?.get(record);
  if (
    (!epoch && !options?.scopedRuntime) ||
    retiredRegistries.has(registry) ||
    recordEpoch === revokedRecordEpoch
  ) {
    return undefined;
  }
  return () =>
    registryEpochs.get(registry) === epoch &&
    !retiredRegistries.has(registry) &&
    (!record ||
      (registry.plugins.includes(record) &&
        record.enabled &&
        record.status === "loaded" &&
        recordEpochs.get(registry)?.get(record) === recordEpoch));
}
