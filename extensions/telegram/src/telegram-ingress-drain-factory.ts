// Telegram plugin module builds transport-shared durable ingress monitors.
import path from "node:path";
import type { ChannelIngressQueue } from "openclaw/plugin-sdk/channel-outbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { TelegramBotInfo } from "./bot-info.js";
import {
  runWithTelegramUpdateProcessingFrame,
  type TelegramMessageProcessingResult,
} from "./bot-processing-outcome.js";
import { getTelegramRuntime } from "./runtime.js";
import { normalizeTelegramStateAccountId } from "./state-account-id.js";
import {
  createTelegramIngressMonitor,
  resolveTelegramAdoptionStallTimeoutMs,
  type TelegramIngressDrainLifecycle,
} from "./telegram-ingress-drain.js";
import type { TelegramSpooledUpdatePayload } from "./telegram-ingress-spool.payload.js";

// Matches telegram-ingress-spool.ts's own private spool-dir naming convention
// (its resolveTelegramIngressSpoolDir/resolveQueueParts); kept local here since
// this file is not yet wired into the live webhook/polling drain path, which
// owns its claim-lease queue access directly.
const TELEGRAM_INGRESS_SPOOL_PREFIX = "ingress-spool-";

function resolveQueueParts(spoolDir: string): { accountId: string; stateDir: string } {
  const basename = path.basename(spoolDir);
  const accountId = normalizeTelegramStateAccountId(
    basename.startsWith(TELEGRAM_INGRESS_SPOOL_PREFIX)
      ? basename.slice(TELEGRAM_INGRESS_SPOOL_PREFIX.length)
      : basename,
  );
  const stateDir =
    basename.startsWith(TELEGRAM_INGRESS_SPOOL_PREFIX) &&
    path.basename(path.dirname(spoolDir)) === "telegram"
      ? path.dirname(path.dirname(spoolDir))
      : spoolDir;
  return { accountId, stateDir };
}

function openTelegramIngressQueue(
  spoolDir: string,
): ChannelIngressQueue<TelegramSpooledUpdatePayload> {
  const parts = resolveQueueParts(spoolDir);
  return getTelegramRuntime().state.openChannelIngressQueue<TelegramSpooledUpdatePayload>({
    accountId: parts.accountId,
    stateDir: parts.stateDir,
  });
}

type TelegramSpooledBot = {
  handleUpdate: (update: never) => Promise<void>;
};

type CreateTelegramTransportIngressMonitorParams = {
  spoolDir: string;
  bot: TelegramSpooledBot;
  cfg: OpenClawConfig;
  accountId: string;
  botInfo?: TelegramBotInfo;
  adoptionStallTimeoutMs?: number;
  pollIntervalMs?: number;
  onLog?: (message: string) => void;
  onError?: (error: unknown) => void;
  abortSignal?: AbortSignal;
  /**
   * Optional override for full dispatch (tests). Default: bot.handleUpdate under
   * the drain lifecycle via bot-message spooled replay path.
   */
  dispatchUpdate?: (
    update: unknown,
    lifecycle: TelegramIngressDrainLifecycle,
  ) => Promise<TelegramMessageProcessingResult | void>;
};

/**
 * One monitor for polling + webhook: channel-owned append, shared claim →
 * dispatch with turnAdoptionLifecycle → complete at adoption.
 */
export function createTelegramTransportIngressMonitor(
  params: CreateTelegramTransportIngressMonitorParams,
) {
  const queue = openTelegramIngressQueue(params.spoolDir);
  const adoptionStallTimeoutMs = resolveTelegramAdoptionStallTimeoutMs({
    configured: params.adoptionStallTimeoutMs,
    env: process.env,
  });
  return createTelegramIngressMonitor({
    queue,
    cfg: params.cfg,
    accountId: params.accountId,
    botInfo: params.botInfo,
    adoptionStallTimeoutMs,
    ...(params.pollIntervalMs === undefined ? {} : { pollIntervalMs: params.pollIntervalMs }),
    ...(params.onLog ? { onLog: params.onLog } : {}),
    ...(params.onError ? { onError: params.onError } : {}),
    ...(params.abortSignal ? { abortSignal: params.abortSignal } : {}),
    dispatch: async (update, lifecycle) => {
      if (params.dispatchUpdate) {
        return await params.dispatchUpdate(update, lifecycle);
      }
      // grammY returns void, so carry its middleware-owned outcome back to durable ingress.
      // The spooled lifecycle remains on its existing frame for complete-at-adoption.
      const { result } = await runWithTelegramUpdateProcessingFrame(async () => {
        await params.bot.handleUpdate(update as never);
      });
      return result;
    },
  });
}
