// Qqbot plugin module implements runtime behavior.
import type { PluginRuntime } from "openclaw/plugin-sdk/core";
import { createPluginRuntimeStore } from "openclaw/plugin-sdk/runtime-store";
import type { GatewayPluginRuntime } from "../engine/gateway/types.js";
import { setOpenClawVersion } from "../engine/messaging/sender.js";

// Single plugin runtime per process — concurrent multi-tenant qqbot runtimes are not supported.
const {
  setRuntime: _setRuntime,
  clearRuntime: resetQQBotRuntimeForTest,
  getRuntime: getQQBotRuntime,
} = createPluginRuntimeStore<PluginRuntime>({
  pluginId: "qqbot",
  errorMessage: "QQBot runtime not initialized",
});

/** Set the QQBot runtime and inject the framework version into the User-Agent. */
function setQQBotRuntime(runtime: PluginRuntime): void {
  _setRuntime(runtime);
  // Inject the framework version into the User-Agent string (same as standalone).
  setOpenClawVersion(runtime.version);
}

export { getQQBotRuntime, resetQQBotRuntimeForTest, setQQBotRuntime };

/**
 * Type-narrowed getter for engine/ modules that need GatewayPluginRuntime.
 *
 * GatewayPluginRuntime is a deliberately trimmed local view of the real
 * PluginRuntime surface qqbot's engine/ modules consume; it is not meant to
 * structurally mirror every PluginRuntime property (renames/additions on the
 * host side are expected to leave this cast's source and target without full
 * structural overlap), so this narrows through `unknown` rather than
 * re-deriving GatewayPluginRuntime from PluginRuntime on every host change.
 */
export function getQQBotRuntimeForEngine(): GatewayPluginRuntime {
  return getQQBotRuntime() as unknown as GatewayPluginRuntime;
}
