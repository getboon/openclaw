import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
// Telegram plugin module implements small reply-payload/sticker preparation
// helpers used before a reply payload reaches the delivery pipeline: draft
// partial-text merging, payload-declared inline buttons, exec-approval
// detection, and sticker vision-support/description handling.
import { normalizeMessagePresentation } from "openclaw/plugin-sdk/interactive-runtime";
import type { ReplyPayload } from "openclaw/plugin-sdk/reply-payload";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import type { TelegramMessageContext } from "./bot-message-context.js";
import {
  findModelInCatalog,
  loadModelCatalog,
  modelSupportsVision,
  resolveAgentDir,
  resolveDefaultModelForAgent,
} from "./bot-message-dispatch.agent.runtime.js";
import { resolveTelegramInlineButtons, type TelegramInlineButtons } from "./button-types.js";
import { cacheSticker, describeStickerImage } from "./sticker-cache.js";

export type DraftPartialTextUpdate = {
  text: string;
  delta?: string;
  replace?: true;
  isReasoningSnapshot?: boolean;
};

export function resolveDraftPartialText(
  previous: string,
  update: DraftPartialTextUpdate,
): string | undefined {
  const nextText =
    update.replace || update.isReasoningSnapshot || update.delta === undefined
      ? update.text
      : `${previous}${update.delta}`;
  if (nextText === previous) {
    return undefined;
  }
  return nextText;
}

export function resolvePayloadTelegramInlineButtons(
  payload: ReplyPayload,
): TelegramInlineButtons | undefined {
  // SAFETY: channelData.telegram is a plugin-defined free-form bag at this boundary.
  const telegramData = payload.channelData?.telegram as
    | { buttons?: TelegramInlineButtons }
    | undefined;
  const presentation = normalizeMessagePresentation(payload.presentation);
  return resolveTelegramInlineButtons({
    buttons: telegramData?.buttons,
    presentation,
    interactive: payload.interactive,
  });
}

export function hasExecApprovalPayload(payload: ReplyPayload): boolean {
  return payload.channelData?.execApproval !== undefined;
}

export async function resolveStickerVisionSupport(cfg: OpenClawConfig, agentId: string) {
  try {
    const catalog = await loadModelCatalog({ config: cfg });
    const defaultModel = resolveDefaultModelForAgent({ cfg, agentId });
    const entry = findModelInCatalog(catalog, defaultModel.provider, defaultModel.model);
    if (!entry) {
      return false;
    }
    return modelSupportsVision(entry);
  } catch {
    return false;
  }
}

export function includeStickerDescription(
  body: string | undefined,
  formattedDescription: string,
): string {
  if (!body) {
    return formattedDescription;
  }
  const current = body.trim();
  if (!current || current === "<media:image>") {
    return formattedDescription;
  }
  // Cached descriptions can already be present from inbound context construction.
  // Keep that body intact so captions, forwarded text, and supplemental context survive.
  if (body.includes(formattedDescription)) {
    return body;
  }
  return `${formattedDescription}\n${body}`;
}

// Caches (and, for non-vision agents, inlines into the inbound body) a
// description for an inbound sticker. Mutates ctxPayload in place to match
// dispatchTelegramMessage's pre-existing inbound-enrichment contract.
export async function cacheTelegramStickerDescription(params: {
  cfg: OpenClawConfig;
  agentId: string;
  ctxPayload: TelegramMessageContext["ctxPayload"];
}): Promise<void> {
  const { cfg, agentId, ctxPayload } = params;
  const sticker = ctxPayload.Sticker;
  if (!sticker?.fileId || !sticker.fileUniqueId || !ctxPayload.MediaPath) {
    return;
  }
  const agentDir = resolveAgentDir(cfg, agentId);
  const stickerSupportsVision = await resolveStickerVisionSupport(cfg, agentId);
  let description = sticker.cachedDescription ?? null;
  if (!description) {
    description = await describeStickerImage({
      imagePath: ctxPayload.MediaPath,
      cfg,
      agentDir,
      agentId,
    });
  }
  if (!description) {
    return;
  }
  const stickerContext = [sticker.emoji, sticker.setName ? `from "${sticker.setName}"` : null]
    .filter(Boolean)
    .join(" ");
  const formattedDesc = `[Sticker${stickerContext ? ` ${stickerContext}` : ""}] ${description}`;

  sticker.cachedDescription = description;
  if (!stickerSupportsVision) {
    ctxPayload.Body = includeStickerDescription(ctxPayload.Body, formattedDesc);
    ctxPayload.BodyForAgent = includeStickerDescription(ctxPayload.BodyForAgent, formattedDesc);
    ctxPayload.SkipStickerMediaUnderstanding = true;
  }
  cacheSticker({
    fileId: sticker.fileId,
    fileUniqueId: sticker.fileUniqueId,
    emoji: sticker.emoji,
    setName: sticker.setName,
    description,
    cachedAt: new Date().toISOString(),
    receivedFrom: ctxPayload.From,
  });
  logVerbose(`telegram: cached sticker description for ${sticker.fileUniqueId}`);
}
