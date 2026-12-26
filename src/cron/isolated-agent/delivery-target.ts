/** Resolves isolated cron delivery requests into concrete outbound targets. */
import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import type { ChannelId } from "../../channels/plugins/types.public.js";
import {
  resolveAgentMainSessionKey,
  resolveMainSessionKey,
} from "../../config/sessions/main-session.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { loadSessionEntryReadOnly } from "../../config/sessions/session-accessor.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveSessionStoreKey } from "../../gateway/session-store-key.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { stripTargetProviderPrefix } from "../../infra/outbound/channel-target-prefix.js";
import type { OutboundSessionRoute } from "../../infra/outbound/outbound-session.js";
import { isReservedTargetLiteralError } from "../../infra/outbound/target-errors.js";
import type { ResolvedMessagingTarget } from "../../infra/outbound/target-resolver.js";
import { tryResolveLoadedOutboundTarget } from "../../infra/outbound/targets-loaded.js";
import { resolveSessionDeliveryTarget } from "../../infra/outbound/targets-session.js";
import { normalizeAccountId } from "../../routing/session-key.js";
import { createLazyImportLoader } from "../../shared/lazy-promise.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../utils/message-channel.js";
import { resolveCronStoredDeliveryContext } from "../delivery-context.js";
import { resolveCronAgentSessionKey } from "./session-key.js";

/** Result of resolving a cron job delivery request into a sendable outbound channel target. */
export type DeliveryTargetResolution =
  | {
      ok: true;
      channel: string;
      to: string;
      accountId?: string;
      threadId?: string | number;
      mode: "explicit" | "implicit";
    }
  | {
      ok: false;
      channel?: string;
      to?: string;
      accountId?: string;
      threadId?: string | number;
      mode: "explicit" | "implicit";
      error: Error;
    };

/**
 * Returns whether a delivery resolution names an external channel route.
 * Registration is intentionally irrelevant: an unavailable plugin route still
 * owes delivery. Only webchat/Control UI and an absent route are satisfied by
 * the durable session commit alone.
 */
export function resolvedDeliveryTargetsExternalChannel(
  resolution: DeliveryTargetResolution,
): boolean {
  return resolution.channel !== undefined && resolution.channel !== INTERNAL_MESSAGE_CHANNEL;
}

const targetsRuntimeLoader = createLazyImportLoader(
  () => import("../../infra/outbound/targets.runtime.js"),
);

async function resolveOutboundTargetWithRuntime(
  params: Parameters<typeof tryResolveLoadedOutboundTarget>[0],
) {
  try {
    const loaded = tryResolveLoadedOutboundTarget(params);
    if (loaded) {
      return loaded;
    }
    const { resolveOutboundTarget } = await targetsRuntimeLoader.load();
    return resolveOutboundTarget({ ...params, allowBootstrap: true });
  } catch (err) {
    return {
      ok: false as const,
      error: new Error(`Invalid delivery target: ${formatErrorMessage(err)}`),
    };
  }
}

const channelSelectionRuntimeLoader = createLazyImportLoader(
  () => import("../../infra/outbound/channel-selection.runtime.js"),
);
const deliveryTargetRuntimeLoader = createLazyImportLoader(
  () => import("./delivery-target.runtime.js"),
);

function isNonEmptyThreadId(value: string | number | undefined | null): value is string | number {
  return value != null && value !== "";
}

function routesSharePeer(left?: OutboundSessionRoute | null, right?: OutboundSessionRoute | null) {
  return Boolean(
    left &&
    right &&
    left.baseSessionKey === right.baseSessionKey &&
    left.peer.kind === right.peer.kind &&
    left.peer.id === right.peer.id,
  );
}

function shouldCarrySessionThread(params: {
  resolved: ReturnType<typeof resolveSessionDeliveryTarget>;
  explicitTo?: string;
  route?: OutboundSessionRoute | null;
  lastRoute?: OutboundSessionRoute | null;
}) {
  if (!isNonEmptyThreadId(params.resolved.threadId)) {
    return false;
  }
  if (!params.explicitTo) {
    return (
      params.resolved.channel === params.resolved.lastChannel &&
      params.resolved.to === params.resolved.lastTo
    );
  }
  // Explicit targets may reuse a stored thread only when both targets resolve
  // to the same channel peer; otherwise cron could reply into a stale thread.
  return routesSharePeer(params.route, params.lastRoute);
}

function stripSelectedProviderPrefix(params: { channel: string; to?: string }): string | undefined {
  const trimmed = params.to?.trim();
  if (!trimmed) {
    return undefined;
  }
  const stripped = stripTargetProviderPrefix(trimmed, params.channel).trim();
  return stripped || undefined;
}

function shouldStripResolvedTargetProviderPrefix(target: ResolvedMessagingTarget): boolean {
  return target.resolutionSource === "normalized";
}

/** Resolves cron delivery config into a concrete channel target and optional thread/account. */
export async function resolveDeliveryTarget(
  cfg: OpenClawConfig,
  agentId: string,
  jobPayload: {
    channel?: ChannelId;
    to?: string;
    threadId?: string | number;
    /** Explicit accountId from job.delivery — overrides session-derived and binding-derived values. */
    accountId?: string;
    sessionKey?: string;
    /** Originating channel for cross-channel contamination prevention. */
    turnSourceChannel?: ChannelId;
    /** Originating target for cross-channel contamination prevention. */
    turnSourceTo?: string;
    /** Originating account for cross-channel contamination prevention. */
    turnSourceAccountId?: string;
    /** Originating thread for cross-channel contamination prevention. */
    turnSourceThreadId?: string | number;
  },
  options?: { dryRun?: boolean; inheritSessionThread?: boolean; requireOwnSessionRoute?: boolean },
): Promise<DeliveryTargetResolution> {
  const requestedChannel = typeof jobPayload.channel === "string" ? jobPayload.channel : "last";
  const explicitTo = typeof jobPayload.to === "string" ? jobPayload.to : undefined;
  const allowMismatchedLastTo = requestedChannel === "last";
  const deliveryTargetRuntime = await deliveryTargetRuntimeLoader.load();

  const sessionCfg = cfg.session;
  // Global-scope agents share one literal "global" session bucket (see
  // resolveCronAwarenessMainSessionKey in delivery-dispatch.ts for the same
  // pattern); resolveAgentMainSessionKey alone doesn't know about scope and
  // would point mainEntry/sessionKeyIsSharedMainBucket at an "agent:<id>:main"
  // file the real live session never writes to under global scope.
  const mainSessionKey =
    sessionCfg?.scope === "global"
      ? resolveMainSessionKey(cfg)
      : resolveAgentMainSessionKey({ cfg, agentId });
  const storePath = resolveSessionStorePathCore(sessionCfg?.store, { agentId });

  // Look up thread-specific session first (e.g. agent:main:main:thread:1234),
  // then fall back to the main session entry.
  const rawSessionKey = jobPayload.sessionKey?.trim();
  const threadSessionKey = rawSessionKey
    ? resolveCronAgentSessionKey({
        sessionKey: rawSessionKey,
        agentId,
        mainKey: cfg.session?.mainKey,
        cfg,
      })
    : undefined;
  const storedDelivery = resolveCronStoredDeliveryContext({
    cfg,
    sessionKey: threadSessionKey,
  });
  const storedDeliveryContext = storedDelivery.context;
  const storedDeliveryEntry = storedDeliveryContext
    ? ({
        sessionId: threadSessionKey ?? mainSessionKey,
        updatedAt: 0,
        delivery: normalizeSessionDeliveryState({ context: storedDeliveryContext }),
      } satisfies SessionEntry)
    : undefined;
  // A thread/topic session with no routable route of its own recovers context from its base
  // session (extractDeliveryInfo's parent fallback) -- legitimate for a real per-conversation
  // parent, but when that base canonicalizes to the literal shared agent-main bucket the
  // recovered route is the same mutable, last-writer-wins file usedSharedMainFallback guards
  // against below; storedDeliveryEntry's sessionId differs from mainEntry's, so that check alone
  // would miss it.
  const storedContextFromSharedMainBucket =
    storedDelivery.sourceSessionKey !== undefined &&
    storedDelivery.sourceSessionKey === resolveSessionStoreKey({ cfg, sessionKey: mainSessionKey });
  const threadEntry = threadSessionKey
    ? loadSessionEntryReadOnly({ agentId, sessionKey: threadSessionKey, storePath })
    : undefined;
  const mainEntry = loadSessionEntryReadOnly({ agentId, sessionKey: mainSessionKey, storePath });
  const main = storedDeliveryEntry ?? threadEntry ?? mainEntry;
  // True when the cron has no delivery identity of its own (no per-job target, no own
  // sessionKey, no stored/creation delivery context) and therefore fell back to the SHARED
  // agent-main session bucket. See the #91613 refusal below.
  const usedSharedMainFallback = mainEntry !== undefined && main === mainEntry;
  // True when a sessionKey WAS given but canonicalizes to the exact same shared agent-main
  // bucket as the keyless fallback above -- e.g. a dmScope:"main" cron, where every DM peer's
  // runSessionKey collapses onto `agent:<id>:main`. usedSharedMainFallback alone misses this:
  // loadSessionEntry(threadSessionKey) still succeeds (it's a real, existing session file), so
  // `main` becomes `threadEntry`, never literally `=== mainEntry`, even though threadSessionKey
  // and mainSessionKey are the identical string and threadEntry IS that same shared, mutable,
  // last-writer-wins file every other DM peer also reads and writes.
  //
  // Deliberately separate from usedSharedMainFallback, not OR'd into it unconditionally: a cron
  // with its OWN distinct (but not-yet-materialized) sessionKey also has main===mainEntry by
  // coincidence of loadSessionEntry returning undefined for that key, and that case must stay
  // exempt (see the "KEYED cron... falls back to the main entry" test) — only a sessionKey that
  // canonicalizes to the literal shared bucket counts here, not merely "resolution fell through".
  const sessionKeyIsSharedMainBucket =
    threadSessionKey !== undefined && threadSessionKey === mainSessionKey;
  const resolvesToSharedMainBucket =
    (!rawSessionKey && usedSharedMainFallback) || sessionKeyIsSharedMainBucket;

  // A caller that cannot tolerate the keyed-but-unmaterialized-session exemption above (see
  // "KEYED cron... falls back to the main entry") opts in here instead of widening
  // resolvesToSharedMainBucket itself, which stays narrow for the #91613 gate below and every
  // existing caller's tested contract (announce mode accepts this ambiguity as a visible,
  // operator-configured tradeoff). A mode:"none" job's only delivery surface is an
  // agent-initiated message-tool send with no automatic announce to surface a wrong recipient,
  // so it fails closed on ANY shared-main-bucket fallback — keyed or not, and regardless of
  // whether it arrived via usedSharedMainFallback or storedContextFromSharedMainBucket (the
  // stored-context parent fallback landing on that identical bucket) — unless an explicit target
  // or captured turn-source origin justifies it.
  if (
    options?.requireOwnSessionRoute &&
    (usedSharedMainFallback || storedContextFromSharedMainBucket) &&
    !explicitTo &&
    !jobPayload.turnSourceChannel
  ) {
    return {
      ok: false,
      channel: undefined,
      to: undefined,
      accountId:
        typeof jobPayload.accountId === "string"
          ? jobPayload.accountId.trim() || undefined
          : undefined,
      threadId: undefined,
      mode: "implicit",
      error: new Error(
        "Refusing cron delivery target resolution: this job has no delivery target, turn-source " +
          "origin, or own-session route of its own, and this caller does not allow inheriting the " +
          "shared agent-main session bucket's last recipient, which is ambiguous across " +
          "conversations and can target the wrong one. Set delivery.channel and delivery.to " +
          "explicitly, or run the cron from a session that carries its own delivery context.",
      ),
    };
  }

  const preliminary = resolveSessionDeliveryTarget({
    entry: main,
    requestedChannel,
    explicitTo,
    explicitThreadId: jobPayload.threadId,
    allowMismatchedLastTo,
    // Pass stored turn source context to prevent cross-channel contamination
    turnSourceChannel: jobPayload.turnSourceChannel,
    turnSourceTo: jobPayload.turnSourceTo,
    turnSourceAccountId: jobPayload.turnSourceAccountId,
    turnSourceThreadId: jobPayload.turnSourceThreadId,
  });

  let fallbackChannel: string | undefined;
  let channelResolutionError: Error | undefined;
  if (!preliminary.channel) {
    if (preliminary.lastChannel) {
      fallbackChannel = preliminary.lastChannel;
    } else {
      try {
        const { resolveMessageChannelSelection } = await channelSelectionRuntimeLoader.load();
        const selection = await resolveMessageChannelSelection({ cfg });
        fallbackChannel = selection.channel;
      } catch (err) {
        const detail = formatErrorMessage(err);
        channelResolutionError = new Error(
          `${detail} Set delivery.channel explicitly or use a main session with a previous channel.`,
        );
      }
    }
  }

  const resolved = fallbackChannel
    ? resolveSessionDeliveryTarget({
        entry: main,
        requestedChannel,
        explicitTo,
        explicitThreadId: jobPayload.threadId,
        fallbackChannel,
        allowMismatchedLastTo,
        mode: preliminary.mode,
        // Pass stored turn source context to prevent cross-channel contamination
        turnSourceChannel: jobPayload.turnSourceChannel,
        turnSourceTo: jobPayload.turnSourceTo,
        turnSourceAccountId: jobPayload.turnSourceAccountId,
        turnSourceThreadId: jobPayload.turnSourceThreadId,
      })
    : preliminary;

  const channel = resolved.channel ?? fallbackChannel;
  const mode = resolved.mode as "explicit" | "implicit";
  let toCandidate = resolved.to;

  // Prefer an explicit accountId from the job's delivery config (set via
  // --account on cron add/edit). Fall back to the session's lastAccountId,
  // then to the agent's bound account from bindings config.
  const explicitAccountId =
    typeof jobPayload.accountId === "string" ? jobPayload.accountId.trim() || undefined : undefined;
  let accountId = explicitAccountId ?? resolved.accountId;
  if (!accountId && channel) {
    accountId = deliveryTargetRuntime.resolveFirstBoundAccountId({
      cfg,
      channelId: channel,
      agentId,
    });
  }

  if (!channel) {
    return {
      ok: false,
      channel: undefined,
      to: undefined,
      accountId,
      threadId: undefined,
      mode,
      error:
        channelResolutionError ??
        new Error("Channel is required when delivery.channel=last has no previous channel."),
    };
  }

  const explicitThreadId = isNonEmptyThreadId(jobPayload.threadId)
    ? jobPayload.threadId
    : undefined;

  let effectiveAllowFrom: string[] | undefined;
  if (mode === "implicit") {
    const { getLoadedChannelPluginForRead, mapAllowFromEntries } = deliveryTargetRuntime;
    const channelPlugin = getLoadedChannelPluginForRead(channel);
    const resolvedAccountId = normalizeAccountId(accountId);
    const configuredAllowFromRaw = channelPlugin?.config.resolveAllowFrom?.({
      cfg,
      accountId: resolvedAccountId,
    });
    const configuredAllowFrom = configuredAllowFromRaw
      ? mapAllowFromEntries(configuredAllowFromRaw)
      : [];
    const allowFromOverride = uniqueStrings(configuredAllowFrom);
    effectiveAllowFrom = allowFromOverride;

    if (toCandidate && allowFromOverride.length > 0) {
      // Implicit delivery must stay within channel allow-from policy; if the
      // remembered target is outside that set, fall back to the first allowed peer.
      const currentTargetResolution = await resolveOutboundTargetWithRuntime({
        channel,
        to: toCandidate,
        cfg,
        accountId,
        mode,
        allowFrom: effectiveAllowFrom,
      });
      if (!currentTargetResolution.ok) {
        toCandidate = allowFromOverride[0];
      }
    }
  }

  // Issue #91613: refuse an implicit isolated cron whose delivery target was only inherited from
  // the SHARED agent-main session bucket's last recipient. That bucket is last-writer-wins across
  // every conversation the agent handles, so the inherited `lastTo` can be a different
  // conversation's room — the wrong room — which the durable delivery queue then replays verbatim
  // after a restart. Returning ok:false (instead of a separate flag callers must remember to check)
  // routes the refusal through the delivery dispatch !ok gate, the failure-notification path, and
  // the delivery preview alike: every consumer honors ok:false, the dispatch gate refuses the send
  // WITHOUT reaching the durable enqueue, so recovery replays nothing. (The agent turn still runs;
  // only delivery is refused, at the dispatch gate — there is no pre-execution preflight.) Narrowed:
  //   - resolvesToSharedMainBucket — covers both a genuinely keyless cron (falls back to the
  //     shared bucket outright) AND a cron with its OWN sessionKey that still canonicalizes to
  //     that identical shared bucket (dmScope:"main" collapses every DM peer's runSessionKey onto
  //     `agent:<id>:main` — see sessionKeyIsSharedMainBucket above). A cron whose session key
  //     resolves to a genuinely distinct, per-conversation session is never refused here;
  //   - evaluated AFTER the allowFrom reroute above (`toCandidate === resolved.lastTo`) — a cron
  //     whose stale target was rerouted to a configured allow-from peer is delivering to that
  //     allowed peer, not the inherited room, so it is not refused.
  //   - does not have turnSourceChannel — when turnSource context is present, the target
  //     is safely captured from the originating channel, not contaminated session state.
  if (
    resolvesToSharedMainBucket &&
    mode === "implicit" &&
    !explicitTo &&
    !jobPayload.turnSourceChannel &&
    toCandidate != null &&
    toCandidate === resolved.lastTo
  ) {
    return {
      ok: false,
      channel,
      to: undefined,
      accountId,
      threadId: explicitThreadId,
      mode,
      error: new Error(
        "Refusing implicit isolated cron delivery: the target would be inherited from the shared " +
          "agent-main session bucket's last recipient, which is ambiguous across conversations and " +
          "can deliver to the wrong room (and replay there after a restart). Set delivery.channel " +
          "and delivery.to explicitly, or run the cron from a session that carries its own " +
          "delivery context.",
      ),
    };
  }

  const preResolvedRouteTargetCandidate = toCandidate;
  const docked = await resolveOutboundTargetWithRuntime({
    channel,
    to: toCandidate,
    cfg,
    accountId,
    mode,
    allowFrom: effectiveAllowFrom,
  });
  if (!docked.ok) {
    if (!toCandidate || !isReservedTargetLiteralError(docked.error)) {
      return {
        ok: false,
        channel,
        to: undefined,
        accountId,
        threadId: explicitThreadId,
        mode,
        error: docked.error,
      };
    }
  } else {
    toCandidate = docked.to;
  }
  const targetResolution = await deliveryTargetRuntime.resolveChannelTargetForDelivery({
    cfg,
    channel,
    agentId,
    input: toCandidate,
    accountId,
  });
  if (!targetResolution.ok) {
    return {
      ok: false,
      channel,
      to: undefined,
      accountId,
      threadId: explicitThreadId,
      mode,
      error: targetResolution.error,
    };
  }
  const resolvedTarget: ResolvedMessagingTarget | undefined = targetResolution.target;
  const routeTargetCandidate =
    resolvedTarget.source === "directory"
      ? resolvedTarget.to
      : (preResolvedRouteTargetCandidate ?? toCandidate);
  const selectedTarget = shouldStripResolvedTargetProviderPrefix(resolvedTarget)
    ? stripSelectedProviderPrefix({
        channel,
        to: resolvedTarget.to,
      })
    : resolvedTarget.to.trim();
  if (!selectedTarget) {
    return {
      ok: false,
      channel,
      to: undefined,
      accountId,
      threadId: explicitThreadId,
      mode,
      error: new Error("Target is required"),
    };
  }
  toCandidate = selectedTarget;

  const route = await (async () => {
    try {
      return await deliveryTargetRuntime.resolveOutboundSessionRouteForDelivery({
        cfg,
        channel,
        agentId,
        accountId,
        target: routeTargetCandidate,
        resolvedTarget,
        threadId: explicitThreadId,
        currentSessionKey: threadSessionKey ?? mainSessionKey,
      });
    } catch {
      return null;
    }
  })();
  const routeCanCanonicalizeTarget = deliveryTargetRuntime.channelCanResolveOutboundSessionRoute({
    cfg,
    channel,
    agentId,
  });
  const routeShouldCanonicalizeTarget =
    route && (route.threadId !== undefined || route.to !== routeTargetCandidate);
  if (route && routeCanCanonicalizeTarget && routeShouldCanonicalizeTarget) {
    // Prefer channel-canonical targets when the plugin can prove the route; this
    // keeps stored session keys and delivery targets aligned for threaded sends.
    const routeTo = stripSelectedProviderPrefix({
      channel,
      to: route.to,
    });
    if (!routeTo) {
      return {
        ok: false,
        channel,
        to: undefined,
        accountId,
        threadId: explicitThreadId,
        mode,
        error: new Error("Target is required"),
      };
    }
    toCandidate = routeTo;
  }
  const lastTo = resolved.lastTo;
  const lastRoute =
    lastTo && resolved.lastChannel === channel
      ? await (async () => {
          try {
            return await deliveryTargetRuntime.resolveOutboundSessionRouteForDelivery({
              cfg,
              channel,
              agentId,
              accountId: resolved.lastAccountId ?? accountId,
              target: lastTo,
              threadId: resolved.lastThreadId,
              currentSessionKey: threadSessionKey ?? mainSessionKey,
            });
          } catch {
            return null;
          }
        })()
      : null;

  // Thread precedence is explicit config, route canonicalization, then same-peer session history.
  const canUseSessionThread =
    options?.inheritSessionThread !== false &&
    shouldCarrySessionThread({
      resolved,
      explicitTo,
      route,
      lastRoute,
    });
  const threadId =
    explicitThreadId ?? route?.threadId ?? (canUseSessionThread ? resolved.threadId : undefined);
  return {
    ok: true,
    channel,
    to: toCandidate,
    accountId,
    threadId,
    mode,
  };
}
