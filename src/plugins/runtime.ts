// Coordinates active plugin runtime registries and event hooks.
import { onAgentEvent } from "../infra/agent-events.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { drainGlobalSingletonLifecycleState } from "../shared/global-singleton.js";
import { createLazyRuntimeModule } from "../shared/lazy-runtime.js";
import {
  getPluginCommandExecutionCount,
  isPluginCommandExecutionActiveHere,
  waitForPluginCommandExecutions,
} from "./command-execution-lock.js";
import {
  clearPluginHostRuntimeState,
  dispatchPluginAgentEventSubscriptions,
} from "./host-hook-runtime.js";
import { clearPluginMetadataLifecycleCaches } from "./plugin-metadata-lifecycle.js";
import { settlePreparedMessageToolCatalog } from "./prepared-message-tool-catalog.js";
import { createEmptyPluginRegistry } from "./registry-empty.js";
import {
  clearPendingCommittedSchedulerJobIds,
  getPendingCommittedSchedulerJobIds,
  getPluginRegistryCacheKey,
  hasPendingRegistryOperation,
  isPluginRegistryCacheKeySuperseded,
  isPluginRegistryRetired,
  markPluginRegistryActive,
  markPluginRegistryRetired,
  recordPluginRegistryCacheKey,
} from "./registry-lifecycle.js";
import type { PluginRegistry, PluginRegistryParams } from "./registry-types.js";
import { getActivePluginChannelRegistrySnapshotFromState } from "./runtime-channel-state.js";
import {
  PLUGIN_REGISTRY_STATE,
  type RegistryState,
  type RegistrySurfaceState,
} from "./runtime-state.js";
import { getPluginRuntimeGatewayRequestScope } from "./runtime/gateway-request-scope.js";

const log = createSubsystemLogger("plugins/runtime");

function asPluginRegistry(registry: RegistryState["activeRegistry"]): PluginRegistry | null {
  return registry;
}

const state: RegistryState = (() => {
  const globalState = globalThis as typeof globalThis & {
    [PLUGIN_REGISTRY_STATE]?: RegistryState;
  };
  let registryState = globalState[PLUGIN_REGISTRY_STATE];
  if (!registryState) {
    registryState = {
      activeRegistry: null,
      activeVersion: 0,
      httpRoute: {
        registry: null,
        pinned: false,
        version: 0,
      },
      channel: {
        registry: null,
        pinned: false,
        version: 0,
      },
      sessionExtension: {
        registry: null,
        pinned: false,
        version: 0,
      },
      agentEventBridgeUnsubscribe: undefined,
      key: null,
      workspaceDir: null,
      runtimeSubagentMode: "default",
      importedPluginIds: new Set<string>(),
    };
    globalState[PLUGIN_REGISTRY_STATE] = registryState;
  }
  return registryState;
})();

function registryHasPluginHostCleanupWork(registry: PluginRegistry | null): boolean {
  if (!registry) {
    return false;
  }
  return (
    registry.plugins.some((plugin) => plugin.status === "loaded") ||
    registry.sessionExtensions.length > 0 ||
    registry.runtimeLifecycles.length > 0 ||
    registry.agentEventSubscriptions.length > 0 ||
    registry.sessionSchedulerJobs.length > 0
  );
}

function isRegistryPinned(registry: PluginRegistry): boolean {
  return (
    (state.httpRoute.pinned && state.httpRoute.registry === registry) ||
    (state.channel.pinned && state.channel.registry === registry) ||
    (state.sessionExtension.pinned && state.sessionExtension.registry === registry)
  );
}

// True when the CURRENTLY active registry shares this registry's own load
// cache key while being a different object -- a genuine same-context reload.
// The recorded cache-key generation is checked first so the superseded signal
// survives a later unrelated active-pointer swap before a pending side effect
// re-checks liveness; the direct current-state comparison remains as a
// conservative fallback for registries whose activation predates generation
// tracking.
function isSameContextReplacement(registry: PluginRegistry): boolean {
  if (state.activeRegistry === registry) {
    return false;
  }
  if (isPluginRegistryCacheKeySuperseded(registry)) {
    return true;
  }
  const ownCacheKey = getPluginRegistryCacheKey(registry);
  return ownCacheKey !== null && ownCacheKey === state.key;
}

function isRegistryLive(registry: PluginRegistry): boolean {
  if (state.activeRegistry === registry || isRegistryPinned(registry)) {
    return true;
  }
  if (!hasPendingRegistryOperation(registry)) {
    return false;
  }
  // A pending operation normally keeps a registry "live" through a transient,
  // unrelated active-pointer swap (see beginPendingRegistryOperation). But a
  // same-context replacement is a real reload, not an unrelated swap, and the
  // pending operation must not mask it.
  return !isSameContextReplacement(registry);
}

/**
 * True when a registry has been superseded: explicitly retired, or replaced
 * by a fresh same-cache-key generation even though it was never the direct
 * previousRegistry for that swap (see isSameContextReplacement). Callers that
 * gate a side effect on "is this registry still genuinely live" (e.g. the
 * production scheduleSessionTurn shouldCommit wiring in registry.ts) should
 * use this instead of the raw isPluginRegistryRetired flag.
 */
export function isPluginRegistrySuperseded(registry: PluginRegistry): boolean {
  return isPluginRegistryRetired(registry) || isSameContextReplacement(registry);
}

const loadPluginHostCleanupRuntime = createLazyRuntimeModule(async () => {
  const [{ getRuntimeConfig }, { cleanupReplacedPluginHostRegistry }] = await Promise.all([
    import("../config/config.js"),
    import("./host-hook-cleanup.js"),
  ]);
  return { getRuntimeConfig, cleanupReplacedPluginHostRegistry };
});

async function cleanupPreviousPluginHostRegistry(params: {
  previousRegistry: PluginRegistry;
  preserveSchedulerJobIds?: ReadonlyMap<string, ReadonlySet<string>>;
}): Promise<void> {
  const { getRuntimeConfig, cleanupReplacedPluginHostRegistry } =
    await loadPluginHostCleanupRuntime();
  const nextRegistry = asPluginRegistry(state.activeRegistry);
  if (nextRegistry === params.previousRegistry) {
    return;
  }
  // Async cleanup must not clear state for a registry that has been restored
  // active, but later swaps should not strand cleanup for the retiring registry.
  const shouldCleanup = () => state.activeRegistry !== params.previousRegistry;
  const { failures } = await cleanupReplacedPluginHostRegistry({
    cfg: getRuntimeConfig(),
    previousRegistry: params.previousRegistry,
    nextRegistry,
    shouldCleanup,
    preserveSchedulerJobIds: params.preserveSchedulerJobIds,
  });
  // Per-hook cleanup errors are collected instead of thrown (host-hook-cleanup
  // must finish every plugin); dropping them here would hide broken
  // session-extension/scheduler teardown from operators entirely.
  for (const failure of failures) {
    log.warn(
      `plugin host cleanup failed for ${failure.pluginId} hook ${failure.hookId}: ${String(failure.error)}`,
    );
  }
}

// Returns a never-rejecting promise so callers can observe cleanup completion.
function cleanupRetiredPluginHostRegistry(
  previousRegistry: PluginRegistry,
  preserveSchedulerJobIds?: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<void> {
  if (!registryHasPluginHostCleanupWork(previousRegistry)) {
    return Promise.resolve();
  }
  const cleanup = () =>
    cleanupPreviousPluginHostRegistry({
      previousRegistry,
      preserveSchedulerJobIds,
    }).catch((error: unknown) => {
      log.warn(`plugin host registry cleanup failed: ${String(error)}`);
    });
  if (getPluginCommandExecutionCount(previousRegistry) > 0) {
    return waitForPluginCommandExecutions(previousRegistry).then(cleanup);
  }
  return cleanup();
}

function retirePluginRegistryIfUnused(registry: PluginRegistry | null): boolean {
  if (!registry || isRegistryLive(registry)) {
    return false;
  }
  markPluginRegistryRetired(registry);
  return true;
}

/**
 * Re-checks retirement for a registry that a caller just stopped protecting
 * (e.g. a pending async operation just settled). Mirrors the re-check every
 * pin-release function already does after uninstalling its own pin -- a
 * registry that was kept alive only by that protection may now be retirable.
 * Preserves scheduler jobs committed via recordPendingCommittedSchedulerJobId
 * during this registry's pending window; once the window has fully closed
 * (no other overlapping call still holds the pin), that bookkeeping is
 * dropped so a later, unrelated retirement can't keep protecting stale jobs
 * from a window that already ended. Returns a promise callers may await for
 * tests; production callers don't need to and shouldn't.
 */
export function retirePluginRegistryIfNowUnused(registry: PluginRegistry | null): Promise<void> {
  if (!registry) {
    return Promise.resolve();
  }
  const preserveSchedulerJobIds = getPendingCommittedSchedulerJobIds(registry);
  if (!hasPendingRegistryOperation(registry)) {
    clearPendingCommittedSchedulerJobIds(registry);
  }
  if (retirePluginRegistryIfUnused(registry)) {
    return cleanupRetiredPluginHostRegistry(registry, preserveSchedulerJobIds);
  }
  return Promise.resolve();
}

/**
 * Returns the distinct live plugin registries in precedence order: the active
 * registry first, then the pinned http-route and channel surfaces. Uses the
 * raw pinned registries (not channel-presentation selection) so a pinned
 * registry stays visible to runtime dispatch even with zero channels. Shared
 * by the agent-event bridge and the global hook runner so both dispatch
 * surfaces agree on what "live" means.
 */
export function collectLivePluginRegistries(): PluginRegistry[] {
  const registries: PluginRegistry[] = [];
  const seen = new Set<PluginRegistry>();
  const addRegistry = (registry: PluginRegistry | null) => {
    if (!registry || seen.has(registry)) {
      return;
    }
    seen.add(registry);
    registries.push(registry);
  };
  addRegistry(asPluginRegistry(state.activeRegistry));
  addRegistry(asPluginRegistry(state.httpRoute.registry));
  addRegistry(asPluginRegistry(state.channel.registry));
  addRegistry(asPluginRegistry(state.sessionExtension.registry));
  return registries;
}

function syncPluginAgentEventBridge(): void {
  state.agentEventBridgeUnsubscribe?.();
  state.agentEventBridgeUnsubscribe = undefined;
  if (collectLivePluginRegistries().length === 0) {
    return;
  }
  const version = state.activeVersion;
  state.agentEventBridgeUnsubscribe = onAgentEvent((event) => {
    // The registry object can become active again after rollback. Its version
    // keeps already-dispatched callback authority bound to this exact cutover.
    const isLive = () => state.activeVersion === version;
    for (const registry of collectLivePluginRegistries()) {
      dispatchPluginAgentEventSubscriptions({ registry, event, isLive });
    }
  });
}

export function recordImportedPluginId(pluginId: string): void {
  state.importedPluginIds.add(pluginId);
}

function installSurfaceRegistry(
  surface: RegistrySurfaceState,
  registry: RegistryState["activeRegistry"],
  pinned: boolean,
) {
  if (surface.registry === registry && surface.pinned === pinned) {
    return;
  }
  surface.registry = registry;
  surface.pinned = pinned;
  surface.version += 1;
}

function syncTrackedSurface(
  surface: RegistrySurfaceState,
  registry: RegistryState["activeRegistry"],
  refreshVersion = false,
) {
  if (surface.pinned) {
    return;
  }
  if (surface.registry === registry && !surface.pinned) {
    if (refreshVersion) {
      surface.version += 1;
    }
    return;
  }
  installSurfaceRegistry(surface, registry, false);
}

export function setActivePluginRegistry(
  registry: PluginRegistry,
  cacheKey?: string,
  runtimeSubagentMode: "default" | "explicit" | "gateway-bindable" = "default",
  workspaceDir?: string,
  hostServices?: PluginRegistryParams["hostServices"],
) {
  installActivePluginRegistry({
    registry,
    key: cacheKey ?? null,
    runtimeSubagentMode,
    workspaceDir: workspaceDir ?? null,
    hostServices,
  });
}

export function stageActivePluginRegistry(
  registry: PluginRegistry,
  cacheKey: string | null,
  runtimeSubagentMode: RegistryState["runtimeSubagentMode"],
  workspaceDir?: string,
  hostServices?: PluginRegistryParams["hostServices"],
): void {
  installActivePluginRegistry({
    registry,
    key: cacheKey,
    runtimeSubagentMode,
    workspaceDir: workspaceDir ?? null,
    hostServices,
    retirePrevious: false,
  });
}

export function commitStagedPluginRegistry(
  previousRegistry: PluginRegistry | null,
  registry: PluginRegistry,
): void {
  if (state.activeRegistry !== registry || !retirePluginRegistryIfUnused(previousRegistry)) {
    return;
  }
  void cleanupRetiredPluginHostRegistry(previousRegistry!);
}

export function captureActivePluginRegistrySnapshot() {
  return {
    activeRegistry: state.activeRegistry,
    key: state.key,
    runtimeSubagentMode: state.runtimeSubagentMode,
    workspaceDir: state.workspaceDir,
  };
}

export function restoreActivePluginRegistrySnapshot(
  snapshot: ReturnType<typeof captureActivePluginRegistrySnapshot>,
): void {
  installActivePluginRegistry({
    registry: snapshot.activeRegistry,
    key: snapshot.key,
    runtimeSubagentMode: snapshot.runtimeSubagentMode,
    workspaceDir: snapshot.workspaceDir,
  });
}

/** Rolls back a staged registry without reactivating the prior committed generation. */
export function rollbackStagedPluginRegistry(
  snapshot: ReturnType<typeof captureActivePluginRegistrySnapshot>,
): void {
  installActivePluginRegistry({
    registry: snapshot.activeRegistry,
    key: snapshot.key,
    runtimeSubagentMode: snapshot.runtimeSubagentMode,
    workspaceDir: snapshot.workspaceDir,
    // Staging never retired the prior registry. Reactivating it here would mint a
    // new epoch and revoke closures that remained authoritative through rollback.
    activateRegistry: false,
  });
}

function installActivePluginRegistry(params: {
  registry: PluginRegistry | null;
  key: string | null;
  runtimeSubagentMode: RegistryState["runtimeSubagentMode"];
  workspaceDir: string | null;
  hostServices?: PluginRegistryParams["hostServices"];
  retirePrevious?: boolean;
  activateRegistry?: boolean;
}): void {
  const previousRegistry = asPluginRegistry(state.activeRegistry);
  state.activeRegistry = params.registry;
  if (params.activateRegistry !== false) {
    markPluginRegistryActive(params.registry);
  }
  state.activeVersion += 1;
  syncTrackedSurface(state.httpRoute, params.registry, true);
  syncTrackedSurface(state.channel, params.registry, true);
  syncTrackedSurface(state.sessionExtension, params.registry, true);
  if (params.registry) {
    settlePreparedMessageToolCatalog(params.registry, state.activeVersion);
  } else {
    settlePreparedMessageToolCatalog();
  }
  state.key = params.key;
  recordPluginRegistryCacheKey(params.registry, params.key);
  state.workspaceDir = params.workspaceDir;
  state.runtimeSubagentMode = params.runtimeSubagentMode;
  if (params.hostServices !== undefined) {
    state.hostServices = params.hostServices;
  }
  syncPluginAgentEventBridge();
  if (
    params.retirePrevious === false ||
    !previousRegistry ||
    previousRegistry === params.registry
  ) {
    return;
  }
  if (!retirePluginRegistryIfUnused(previousRegistry)) {
    return;
  }
  void cleanupRetiredPluginHostRegistry(previousRegistry);
}

export function getActivePluginRegistry(): PluginRegistry | null {
  return asPluginRegistry(state.activeRegistry);
}

// Never-activated tool snapshots must validate durable side effects against the
// loaded plugin in the current active registry, not the snapshot's own registry.
export function isPluginLoadedInActiveRegistry(pluginId: string): boolean {
  const active = getActivePluginRegistry();
  return (
    active?.plugins.some((plugin) => plugin.id === pluginId && plugin.status === "loaded") ?? false
  );
}

export function getActivePluginRegistryWorkspaceDir(): string | undefined {
  return state.workspaceDir ?? undefined;
}

export function getActivePluginHostServices(): PluginRegistryParams["hostServices"] {
  return state.hostServices;
}

// setActivePluginRegistry only updates state.hostServices when a caller explicitly
// provides it, so a real activation without hostServices can't clobber an earlier
// one that had them (see its own doc). That means it never clears on its own --
// callers that tear down or reset shared plugin runtime state (clearActivatedPluginRuntimeState,
// test afterEach hooks) must clear it explicitly instead, or a stale/mocked cron
// service from an earlier activation would keep flowing into later toolDiscovery
// snapshot fallbacks (getHostCronService in registry.ts).
export function clearActivePluginHostServices(): void {
  state.hostServices = undefined;
}

/** Reads registration/request/active registry precedence without initializing a cold runtime. */
export function getPluginRegistryForContext(): PluginRegistry | null {
  return (
    state.registrationContext?.registry ??
    getPluginRuntimeGatewayRequestScope()?.pluginRegistry ??
    getActivePluginRegistry()
  );
}

export function requireActivePluginRegistry(): PluginRegistry {
  const registry = getPluginRegistryForContext();
  if (registry) {
    return registry;
  }
  state.activeRegistry = createEmptyPluginRegistry();
  markPluginRegistryActive(state.activeRegistry);
  state.activeVersion += 1;
  syncTrackedSurface(state.httpRoute, state.activeRegistry);
  syncTrackedSurface(state.channel, state.activeRegistry);
  syncTrackedSurface(state.sessionExtension, state.activeRegistry);
  settlePreparedMessageToolCatalog(state.activeRegistry, state.activeVersion);
  syncPluginAgentEventBridge();
  return state.activeRegistry;
}

/** Binds unchanged direct SDK facades to the registry currently running synchronous register(). */
export function withPluginRegistrationContext<T>(
  registry: PluginRegistry,
  pluginId: string,
  run: () => T,
): T {
  const previous = state.registrationContext;
  state.registrationContext = { registry, pluginId };
  try {
    return run();
  } finally {
    state.registrationContext = previous;
  }
}

export function getPluginRegistrationContext() {
  return state.registrationContext;
}

/** Keeps direct registration facades owned by the plugin whose synchronous register() is running. */
export function resolveDirectPluginRegistrationOwner(ownerPluginId?: string): string | undefined {
  return state.registrationContext?.pluginId ?? ownerPluginId;
}

/** A failed plugin must not displace an earlier plugin's builder-local contribution. */
export function assertDirectPluginRegistrationReplacement(
  existingOwnerPluginId: string | undefined,
  capability: string,
): void {
  const pluginId = state.registrationContext?.pluginId;
  if (pluginId && existingOwnerPluginId !== pluginId) {
    throw new Error(`${capability} already registered by ${existingOwnerPluginId || "core"}`);
  }
}

export function pinActivePluginHttpRouteRegistry(registry: PluginRegistry) {
  const previousRegistry = asPluginRegistry(state.httpRoute.registry);
  installSurfaceRegistry(state.httpRoute, registry, true);
  markPluginRegistryActive(registry);
  syncPluginAgentEventBridge();
  if (retirePluginRegistryIfUnused(previousRegistry)) {
    void cleanupRetiredPluginHostRegistry(previousRegistry!);
  }
}

export function releasePinnedPluginHttpRouteRegistry(registry?: PluginRegistry) {
  if (registry && state.httpRoute.registry !== registry) {
    return;
  }
  const previousRegistry = asPluginRegistry(state.httpRoute.registry);
  installSurfaceRegistry(state.httpRoute, state.activeRegistry, false);
  syncPluginAgentEventBridge();
  if (retirePluginRegistryIfUnused(previousRegistry)) {
    void cleanupRetiredPluginHostRegistry(previousRegistry!);
  }
}

export function getActivePluginHttpRouteRegistry(): PluginRegistry | null {
  return asPluginRegistry(state.httpRoute.registry ?? state.activeRegistry);
}

export function getActivePluginHttpRouteRegistryVersion(): number {
  return state.httpRoute.registry ? state.httpRoute.version : state.activeVersion;
}

export function requireActivePluginHttpRouteRegistry(): PluginRegistry {
  const existing = getActivePluginHttpRouteRegistry();
  if (existing) {
    return existing;
  }
  const created = requireActivePluginRegistry();
  installSurfaceRegistry(state.httpRoute, created, false);
  return created;
}

export function resolveActivePluginHttpRouteRegistry(fallback: PluginRegistry): PluginRegistry {
  const routeRegistry = getActivePluginHttpRouteRegistry();
  if (!routeRegistry) {
    return fallback;
  }
  if (state.httpRoute.pinned) {
    return routeRegistry;
  }
  const routeCount = routeRegistry.httpRoutes?.length ?? 0;
  const fallbackRouteCount = fallback.httpRoutes?.length ?? 0;
  if (routeCount === 0 && fallbackRouteCount > 0) {
    return fallback;
  }
  return routeRegistry;
}

export function pinActivePluginChannelRegistry(registry: PluginRegistry) {
  const previousRegistry = asPluginRegistry(state.channel.registry);
  installSurfaceRegistry(state.channel, registry, true);
  markPluginRegistryActive(registry);
  syncPluginAgentEventBridge();
  if (retirePluginRegistryIfUnused(previousRegistry)) {
    void cleanupRetiredPluginHostRegistry(previousRegistry!);
  }
}

export function releasePinnedPluginChannelRegistry(registry?: PluginRegistry) {
  if (registry && state.channel.registry !== registry) {
    return;
  }
  const previousRegistry = asPluginRegistry(state.channel.registry);
  installSurfaceRegistry(state.channel, state.activeRegistry, false);
  syncPluginAgentEventBridge();
  if (retirePluginRegistryIfUnused(previousRegistry)) {
    void cleanupRetiredPluginHostRegistry(previousRegistry!);
  }
}

export function getActivePluginChannelRegistry(): PluginRegistry | null {
  return getActivePluginChannelRegistrySnapshotFromState().registry as PluginRegistry | null;
}

export function getActivePluginChannelRegistryVersion(): number {
  return getActivePluginChannelRegistrySnapshotFromState().version;
}

function countCommandChannelSurface(registry: PluginRegistry | null): number {
  return (registry?.commands.length ?? 0) + (registry?.channels.length ?? 0);
}

export function getActivePluginGatewayCommandRegistry(): PluginRegistry | null {
  const pinnedChannelRegistry = state.channel.pinned
    ? asPluginRegistry(state.channel.registry)
    : null;
  const pinnedHttpRouteRegistry = state.httpRoute.pinned
    ? asPluginRegistry(state.httpRoute.registry)
    : null;
  const activeRegistry = asPluginRegistry(state.activeRegistry);
  const pinnedRegistry =
    (countCommandChannelSurface(pinnedChannelRegistry) > 0 ? pinnedChannelRegistry : null) ??
    (countCommandChannelSurface(pinnedHttpRouteRegistry) > 0 ? pinnedHttpRouteRegistry : null);
  if (pinnedRegistry) {
    return pinnedRegistry;
  }
  if (activeRegistry && countCommandChannelSurface(activeRegistry) > 0) {
    return activeRegistry;
  }
  return pinnedChannelRegistry ?? pinnedHttpRouteRegistry ?? activeRegistry;
}

export function getActivePluginGatewayNodePolicyRegistry(): PluginRegistry | null {
  // Node allowlists and invoke guards are Gateway security policy. Agent-scoped
  // registry swaps must not add commands or shadow the pinned startup policy.
  return (
    (state.channel.pinned ? asPluginRegistry(state.channel.registry) : null) ??
    (state.httpRoute.pinned ? asPluginRegistry(state.httpRoute.registry) : null) ??
    (state.sessionExtension.pinned ? asPluginRegistry(state.sessionExtension.registry) : null) ??
    asPluginRegistry(state.activeRegistry)
  );
}

export function requireActivePluginChannelRegistry(): PluginRegistry {
  const existing = getActivePluginChannelRegistry();
  if (existing) {
    return existing;
  }
  const created = requireActivePluginRegistry();
  installSurfaceRegistry(state.channel, created, false);
  return created;
}

export function pinActivePluginSessionExtensionRegistry(registry: PluginRegistry) {
  const previousRegistry = asPluginRegistry(state.sessionExtension.registry);
  installSurfaceRegistry(state.sessionExtension, registry, true);
  markPluginRegistryActive(registry);
  syncPluginAgentEventBridge();
  if (retirePluginRegistryIfUnused(previousRegistry)) {
    void cleanupRetiredPluginHostRegistry(previousRegistry!);
  }
}

export function releasePinnedPluginSessionExtensionRegistry(registry?: PluginRegistry) {
  if (registry && state.sessionExtension.registry !== registry) {
    return;
  }
  const previousRegistry = asPluginRegistry(state.sessionExtension.registry);
  installSurfaceRegistry(state.sessionExtension, state.activeRegistry, false);
  syncPluginAgentEventBridge();
  if (retirePluginRegistryIfUnused(previousRegistry)) {
    void cleanupRetiredPluginHostRegistry(previousRegistry!);
  }
}

export function getActivePluginSessionExtensionRegistry(): PluginRegistry | null {
  return asPluginRegistry(state.sessionExtension.registry ?? state.activeRegistry);
}

export function getActivePluginRegistryKey(): string | null {
  return state.key;
}

export function getActivePluginRuntimeSubagentMode(): "default" | "explicit" | "gateway-bindable" {
  return state.runtimeSubagentMode;
}

export function getActivePluginRegistryVersion(): number {
  return state.activeVersion;
}

function collectLoadedPluginIds(
  registry: PluginRegistry | null | undefined,
  ids: Set<string>,
): void {
  if (!registry) {
    return;
  }
  for (const plugin of registry.plugins) {
    if (plugin.status === "loaded" && plugin.format !== "bundle") {
      ids.add(plugin.id);
    }
  }
}

/**
 * Returns plugin ids that were imported by plugin runtime or registry loading in
 * the current process.
 *
 * This is a process-level view, not a fresh import trace: cached registry reuse
 * still counts because the plugin code was loaded earlier in this process.
 * Explicit loader import tracking covers plugins that were imported but later
 * ended in an error state during registration.
 * Bundle-format plugins are excluded because they can be "loaded" from metadata
 * without importing any JS entrypoint.
 */
export function listImportedRuntimePluginIds(): string[] {
  const imported = new Set(state.importedPluginIds);
  collectLoadedPluginIds(asPluginRegistry(state.activeRegistry), imported);
  collectLoadedPluginIds(asPluginRegistry(state.channel.registry), imported);
  collectLoadedPluginIds(asPluginRegistry(state.httpRoute.registry), imported);
  collectLoadedPluginIds(asPluginRegistry(state.sessionExtension.registry), imported);
  return [...imported].toSorted((left, right) => left.localeCompare(right));
}

function clearActivePluginRegistryState(): PluginRegistry | null {
  const previousRegistry = asPluginRegistry(state.activeRegistry);
  state.activeRegistry = null;
  state.activeVersion += 1;
  installSurfaceRegistry(state.httpRoute, null, false);
  installSurfaceRegistry(state.channel, null, false);
  installSurfaceRegistry(state.sessionExtension, null, false);
  state.key = null;
  state.workspaceDir = null;
  state.runtimeSubagentMode = "default";
  state.hostServices = undefined;
  settlePreparedMessageToolCatalog();
  syncPluginAgentEventBridge();
  if (previousRegistry) {
    markPluginRegistryRetired(previousRegistry);
  }
  return previousRegistry;
}

export async function clearActivePluginRegistry(): Promise<void> {
  const previousRegistry = clearActivePluginRegistryState();
  const clearVersion = state.activeVersion;
  const clearRegistries = (state.commandRegistryClearRegistries ??= new Map());
  if (previousRegistry) {
    clearRegistries.set(previousRegistry, (clearRegistries.get(previousRegistry) ?? 0) + 1);
  }
  const previousTail = state.commandRegistryClearTail ?? Promise.resolve();
  const completion = previousTail
    .catch(() => undefined)
    .then(async () => {
      try {
        if (previousRegistry) {
          await waitForPluginCommandExecutions(previousRegistry);
          if (registryHasPluginHostCleanupWork(previousRegistry)) {
            await cleanupPreviousPluginHostRegistry({ previousRegistry });
          }
        }
      } finally {
        // A handler-triggered clear may publish a successor before its own drain settles.
        // Never let the retired generation's tail erase that successor's host state.
        if (state.activeRegistry === null && state.activeVersion === clearVersion) {
          try {
            await drainGlobalSingletonLifecycleState("plugin-registry");
          } finally {
            clearPluginHostRuntimeState();
          }
        }
      }
    })
    .finally(() => {
      if (previousRegistry) {
        const remaining = (clearRegistries.get(previousRegistry) ?? 1) - 1;
        if (remaining === 0) {
          clearRegistries.delete(previousRegistry);
        } else {
          clearRegistries.set(previousRegistry, remaining);
        }
      }
    });
  state.commandRegistryClearTail = completion.catch((error: unknown) => {
    log.warn(`plugin registry clear failed: ${String(error)}`);
  });
  if ([...clearRegistries.keys()].some(isPluginCommandExecutionActiveHere)) {
    return;
  }
  await completion;
}

export async function prepareActivePluginRegistryShutdown(): Promise<void> {
  await loadPluginHostCleanupRuntime();
}

export function resetPluginRuntimeStateForTest(): void {
  state.registrationContext = undefined;
  clearActivePluginRegistryState();
  state.importedPluginIds.clear();
  void drainGlobalSingletonLifecycleState("plugin-registry");
  // Keep the synchronous test reset aligned with clearActivePluginRegistry.
  // Also clear the plugin host-hook runtime singleton (run context map,
  // scheduler-job records, pending agent-event handlers, closedRunIds set).
  // Otherwise per-test bleed-over of those globals can cause flaky behavior
  // since this helper is widely used across plugin/agent tests.
  clearPluginHostRuntimeState();
  clearPluginMetadataLifecycleCaches();
}
