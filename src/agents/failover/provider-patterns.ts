import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import { classifyProviderFailoverSignalWithPlugin } from "../../plugins/provider-failover.js";
import { isRateLimitErrorMessage } from "./message-patterns.js";
import type { FailoverReason } from "./signal.js";
type ProviderErrorPattern = {
  /** Regex to match against the raw error message. */
  test: RegExp;
  /** The failover reason this pattern maps to. */
  reason: FailoverReason;
  /**
   * Substring to match (case-insensitive) against the request's provider id.
   * Required when the message text alone is too generic to identify the
   * provider (e.g. OpenRouter's "Key limit exceeded" reads as a plain auth
   * error from any other provider).
   */
  provider?: string;
};
/**
 * Provider-specific patterns that map to specific failover reasons.
 * These handle cases where the generic message tables produce wrong results
 * for specific providers.
 */
const PROVIDER_SPECIFIC_PATTERNS: readonly ProviderErrorPattern[] = [
  {
    test: /\bworkers_ai\b.*\bquota limit exceeded\b/i,
    reason: "rate_limit",
  },
  {
    test: /\bmodelnotreadyexception\b/i,
    reason: "overloaded",
  },
  // Groq does not currently ship a bundled provider hook.
  {
    test: /model(?:_is)?_deactivated|model has been deactivated/i,
    reason: "model_not_found",
  },
  // OpenRouter relays its own account-budget exhaustion as a bare 401/403
  // "key limit" message, which otherwise reads as a credential failure —
  // re-auth cannot fix it, only model fallback / billing-page copy can.
  {
    test: /\bkey\s+limit\s*(?:exceeded|reached|hit)\b/i,
    reason: "billing",
    provider: "openrouter",
  },
  {
    test: /\bapi\s+key\s+budget\s+limit\s*(?:exceeded|reached|hit)\b/i,
    reason: "billing",
    provider: "openrouter",
  },
  // OpenRouter's own upstream-relay wrapper is too generic to classify from
  // text alone for any other provider, but for OpenRouter it means the
  // underlying model provider failed transiently — retry via failover.
  {
    test: /\bprovider returned error\b/i,
    reason: "timeout",
    provider: "openrouter",
  },
];

const PROVIDER_CONTEXT_OVERFLOW_SIGNAL_RE =
  /\b(?:context|window|prompt|token|tokens|input|request|model)\b/i;
const PROVIDER_CONTEXT_OVERFLOW_ACTION_RE =
  /\b(?:too\s+(?:large|long|many)|exceed(?:s|ed|ing)?|overflow|limit|maximum|max)\b/i;

export function looksLikeProviderContextOverflowCandidate(errorMessage: string): boolean {
  return (
    !isRateLimitErrorMessage(errorMessage) &&
    PROVIDER_CONTEXT_OVERFLOW_SIGNAL_RE.test(errorMessage) &&
    PROVIDER_CONTEXT_OVERFLOW_ACTION_RE.test(errorMessage)
  );
}

type ProviderSpecificErrorContext = {
  provider?: string;
  modelId?: string;
  errorMessage: string;
  status?: number;
  code?: string;
  errorType?: string;
  providerPlugin?: PreparedProviderFailoverOwner | null;
};
export type PreparedProviderFailoverOwner = {
  id: string;
  matchesContextOverflowError?: (ctx: ProviderSpecificErrorContext) => boolean | undefined;
  classifyFailoverReason?: (ctx: ProviderSpecificErrorContext) => FailoverReason | null | undefined;
};

export function classifyProviderPluginError(
  context: ProviderSpecificErrorContext,
): FailoverReason | null {
  const { providerPlugin, ...providerContext } = context;
  // Presentation has no provider owner; explicit absence must not trigger discovery.
  if (providerPlugin === null) {
    return null;
  }
  if (providerPlugin) {
    const ownedContext = { ...providerContext, provider: providerPlugin.id };
    if (providerPlugin.matchesContextOverflowError?.(ownedContext)) {
      return "context_overflow";
    }
    return providerPlugin.classifyFailoverReason?.(ownedContext) ?? null;
  }
  return (
    classifyProviderFailoverSignalWithPlugin({
      provider: context.provider,
      context: providerContext,
    }) ?? null
  );
}
export function classifyLegacyProviderSpecificError(
  context: ProviderSpecificErrorContext,
): FailoverReason | null {
  const normalizedProvider = normalizeOptionalLowercaseString(context.provider);
  for (const pattern of PROVIDER_SPECIFIC_PATTERNS) {
    if (pattern.provider && !normalizedProvider?.includes(pattern.provider)) {
      continue;
    }
    if (pattern.test.test(context.errorMessage)) {
      return pattern.reason;
    }
  }
  return null;
}
