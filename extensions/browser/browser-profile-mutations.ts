import { parseBrowserHttpUrl } from "openclaw/plugin-sdk/browser-config";
import {
  createBrowserProfileConfig,
  deleteBrowserProfileConfig,
} from "./src/browser/config-mutations.js";
import { getOwnBrowserProfile, resolveBrowserConfig } from "./src/browser/config.js";
import { getRuntimeConfig, getRuntimeConfigSourceSnapshot } from "./src/config/config.js";
/**
 * Public surface for registering/removing a remote-CDP browser profile from a
 * sibling plugin. `browser.profiles.*` is core-owned and `.strict()`, and the
 * extensions boundary forbids importing another extension's `src/**` — this
 * is the sanctioned seam (loaded via the plugin-sdk facade loader) instead of
 * a direct cross-extension import.
 */
import { formatErrorMessage } from "./src/infra/errors.js";

export type RegisterRemoteCdpBrowserProfileResult =
  | { ok: true; name: string }
  | { ok: false; error: string };

/**
 * Register a remote-CDP browser profile (attach-only, no local launch) under
 * `name`, replacing any existing profile with that name.
 *
 * Registration is create-only, but a re-attach after the prior session
 * expired reuses the same profile name. `replaceExisting` overwrites in the
 * same config mutation instead of deleting first: a failed replacement
 * (invalid endpoint, exhausted ports) then leaves the old working profile in
 * place rather than deleting it and returning an error with nothing left, and
 * `browser.defaultProfile` is never touched either way.
 */
export async function registerRemoteCdpBrowserProfile(params: {
  name: string;
  cdpUrl: string;
}): Promise<RegisterRemoteCdpBrowserProfileResult> {
  try {
    parseBrowserHttpUrl(params.cdpUrl, "browser_handoff cdpUrl");
  } catch (err) {
    return { ok: false, error: formatErrorMessage(err) };
  }
  try {
    const profile = await createBrowserProfileConfig({
      name: params.name,
      resolved: resolveBrowserConfig(undefined, undefined),
      parsedCdpUrl: params.cdpUrl,
      // Playwright over the remote CDP socket: each command is one hop. The
      // existing-session driver routes every call through a Chrome DevTools MCP
      // process and re-polls the URL after each click, ~10s per action remotely.
      driver: "openclaw",
      attachOnly: true,
      replaceExisting: true,
    });
    if (!profile) {
      return { ok: false, error: "profile mutation returned no result" };
    }
    return { ok: true, name: params.name };
  } catch (err) {
    return { ok: false, error: formatErrorMessage(err) };
  }
}

/** Remove a previously registered browser profile by name. */
export async function unregisterRemoteCdpBrowserProfile(name: string): Promise<void> {
  // Optimistic-concurrency delete needs the exact persisted definition; prefer
  // the on-disk source snapshot (what a concurrent write would also compare
  // against) over the resolved runtime copy.
  const expected =
    getOwnBrowserProfile(getRuntimeConfigSourceSnapshot()?.browser?.profiles, name) ??
    getOwnBrowserProfile(getRuntimeConfig().browser?.profiles, name);
  if (!expected) {
    // Already gone: unregister is idempotent cleanup, not a lookup.
    return;
  }
  await deleteBrowserProfileConfig({ name, expected });
}
