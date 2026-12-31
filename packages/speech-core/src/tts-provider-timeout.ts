import { clampTimerTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import type { ResolvedTtsConfig, SpeechProviderPlugin } from "../api.js";

// Shared leaf dependency of provider-config resolution, user-prefs lookup, and
// synthesis orchestration: kept import-free of those siblings so none of them
// has to import it from another sibling and create a cycle.
export const DEFAULT_TIMEOUT_MS = 30_000;

function resolvePositiveTimeoutMs(timeoutMs: number | undefined): number | undefined {
  return typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
    ? clampTimerTimeoutMs(timeoutMs)
    : undefined;
}

export function resolveSpeechProviderTimeoutMs(params: {
  timeoutMs?: number;
  config: ResolvedTtsConfig;
  provider: Pick<SpeechProviderPlugin, "defaultTimeoutMs">;
}): number {
  if (params.timeoutMs !== undefined) {
    return resolvePositiveTimeoutMs(params.timeoutMs) ?? params.config.timeoutMs;
  }
  if (params.config.timeoutMsSource !== "default") {
    return resolvePositiveTimeoutMs(params.config.timeoutMs) ?? DEFAULT_TIMEOUT_MS;
  }
  return resolvePositiveTimeoutMs(params.provider.defaultTimeoutMs) ?? params.config.timeoutMs;
}
