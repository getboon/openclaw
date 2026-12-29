// Telegram plugin module implements lazy runtime loaders shared by native command registration and dispatch.
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import { codexChannelLoginRuntime } from "openclaw/plugin-sdk/provider-auth-login-flow-runtime";

export const EMPTY_RESPONSE_FALLBACK = "No response generated. Please try again.";

export const loadTelegramNativeCommandDeliveryRuntime = createLazyRuntimeModule(
  () => import("./bot-native-commands.delivery.runtime.js"),
);

export const loadTelegramNativeCommandRuntime = createLazyRuntimeModule(
  () => import("./bot-native-commands.runtime.js"),
);

export type TelegramNativeCommandRuntime = Awaited<
  ReturnType<typeof loadTelegramNativeCommandRuntime>
>;

// One process-wide Codex login flow registry: login reservations must be
// visible across every registered command handler for the same account.
export const activeTelegramCodexLoginFlows = codexChannelLoginRuntime.createFlowRegistry();
