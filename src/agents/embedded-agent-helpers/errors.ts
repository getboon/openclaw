/**
 * Boon-only error-handling additions with no upstream equivalent file after
 * upstream split this module's former monolith into assistant-message-failures.ts,
 * context-overflow-observation.ts, error-text.ts, image-errors.ts,
 * provider-runtime-failure.ts, and failover/{classification-rules,classify,
 * context-overflow,signal-details,user-copy}.ts. Everything that had a
 * canonical home in one of those files was migrated there; what remains here
 * is boon-llm-gateway token-exhaustion handling and a couple of
 * barrel-exported helpers that still have no better home.
 */
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { MessagePresentation, MessagePresentationBlock } from "../../interactive/payload.js";
import {
  extractLeadingHttpStatus,
  isCloudflareOrHtmlErrorPage,
  isEdgeWafBlockPage,
  parseApiErrorInfo,
} from "../../shared/assistant-error-format.js";
import { failoverReasonFromClassification } from "../failover/classification-rules.js";
import { classifyFailoverSignal } from "../failover/classify.js";
import { BOON_BILLING_URL } from "../failover/user-copy.js";
import type { FailoverReason } from "./types.js";

// boon-llm-gateway token exhaustion. Distinct from generic API-key billing copy:
// a Boon user has no provider API key to "switch" — they run against an org-level
// allocation — so the generic "switch to a different API key" wording is both
// meaningless and confusing to a non-technical user. Give it dedicated,
// plain-language copy with the Boon billing page linked INLINE as a markdown
// link, so every channel (incl. plain-text) is actionable; Slack (mrkdwn) and
// Teams (markdown) render `[label](url)`. The rich card button
// (buildTokenExhaustedPresentation) is an additional affordance on Slack/Teams.
//
// Static billing URL (not the gateway's top_up_url) so the text link is always
// present regardless of whether the 402 body threads a URL through; `open=agent`
// matches the web agent-chat banner deep-link. Imported from
// failover/user-copy.ts (single source of truth, shared with the generic
// billing-error copy).
export const ALLOCATION_EXHAUSTED_USER_TEXT =
  `⚠️ You're out of Boon Agent tokens, so I couldn't finish that. ` +
  `[Top up your tokens](${BOON_BILLING_URL}) to keep going.`;
export const TRIAL_EXHAUSTED_USER_TEXT =
  `⚠️ You've used up your free trial, so I couldn't finish that. ` +
  `[Upgrade your plan](${BOON_BILLING_URL}) to keep chatting with Boon Agent.`;
/** Button label shown on the paid exhaustion card (web parity). */
const ALLOCATION_EXHAUSTED_BUTTON_LABEL = "Top up tokens";
/** Button label shown on the trial exhaustion card (web parity). */
const TRIAL_EXHAUSTED_BUTTON_LABEL = "Upgrade plan";

/** Detect the boon-llm-gateway PAID token-allocation-exhausted signal. */
export function isAllocationExhaustedErrorMessage(raw: string): boolean {
  return /\ballocation[_ ]exhausted\b/i.test(raw) || /\btoken allocation exhausted\b/i.test(raw);
}
/** Detect the boon-llm-gateway TRIAL budget-exhausted signal. */
export function isTrialBudgetExhaustedErrorMessage(raw: string): boolean {
  return /\btrial[_ ]budget[_ ]exhausted\b/i.test(raw);
}
/**
 * Detect either exhaustion variant (paid allocation OR trial budget). Both are
 * "you're out of tokens" states the gateway returns as HTTP 402; callers use
 * this to surface the dedicated top-up/upgrade copy + card.
 */
export function isTokenExhaustedErrorMessage(raw: string): boolean {
  return isAllocationExhaustedErrorMessage(raw) || isTrialBudgetExhaustedErrorMessage(raw);
}

// The gateway puts the discriminating CODE ("allocation_exhausted" /
// "trial_budget_exhausted") under the 402 body's `error` key, which the
// provider-error formatter drops from `errorMessage` (it surfaces only the human
// `message`). The paid message text happens to contain "token allocation
// exhausted" so it matches on the prettified message too, but the TRIAL message
// ("Trial token budget exhausted…") does NOT — only the raw body carries the
// code. So every exhaustion classification must check BOTH the prettified
// message and the raw error body. These helpers centralize that; both
// error-text.ts's formatAssistantErrorText and buildTokenExhaustedPresentation
// below share them.
export function isTrialBudgetExhausted(raw: string, errorBody?: string): boolean {
  return (
    isTrialBudgetExhaustedErrorMessage(raw) ||
    isTrialBudgetExhaustedErrorMessage((errorBody ?? "").trim())
  );
}
export function isAllocationExhausted(raw: string, errorBody?: string): boolean {
  return (
    isAllocationExhaustedErrorMessage(raw) ||
    isAllocationExhaustedErrorMessage((errorBody ?? "").trim())
  );
}
export function isTokenExhausted(raw: string, errorBody?: string): boolean {
  return isAllocationExhausted(raw, errorBody) || isTrialBudgetExhausted(raw, errorBody);
}

/**
 * Build the portable exhaustion card — a single top-up/upgrade URL button
 * (pointing at the static Boon billing page) — that both the Slack and Teams
 * adapters render natively. Returns undefined when neither `raw` nor `errorBody`
 * is an exhaustion signal, so the caller falls through to a plain-text reply.
 *
 * Classifies against BOTH `raw` and `errorBody` (the gateway's code lives only in
 * the body for trials — see isTrialBudgetExhausted). Uses the static
 * BOON_BILLING_URL rather than the gateway's top_up_url so the button is always
 * present and robust.
 *
 * The card carries NO text block on purpose: the reply payload's `text` already
 * holds the exhaustion copy (with the billing link inlined), and both adapters
 * fold that `text` into the card body (Teams `buildMSTeamsPresentationCard`) /
 * message (Slack blocks + fallback text). Adding a text block here would double
 * the copy inside the Teams card. The button is a redundant-but-convenient
 * second affordance.
 */
export function buildTokenExhaustedPresentation(
  raw: string,
  errorBody: string | undefined,
): MessagePresentation | undefined {
  const trial = isTrialBudgetExhausted(raw, errorBody);
  const isExhausted = trial || isAllocationExhausted(raw, errorBody);
  if (!isExhausted) {
    return undefined;
  }
  const blocks: MessagePresentationBlock[] = [
    {
      type: "buttons",
      buttons: [
        {
          label: trial ? TRIAL_EXHAUSTED_BUTTON_LABEL : ALLOCATION_EXHAUSTED_BUTTON_LABEL,
          url: BOON_BILLING_URL,
          style: "primary",
        },
      ],
    },
  ];
  return { tone: "warning", blocks };
}

function stripErrorPrefix(raw: string): string {
  return raw.replace(/^error:\s*/i, "").trim();
}

const HTML_BODY_RE = /^\s*(?:<!doctype\s+html\b|<html\b)/i;
const HTML_CLOSE_RE = /<\/html>/i;

function isHtmlErrorResponse(raw: string, status?: number): boolean {
  const trimmed = raw.trim();
  if (!trimmed) {
    return false;
  }
  const candidate = extractLeadingHttpStatus(trimmed) ? trimmed : stripErrorPrefix(trimmed);
  const inferred =
    typeof status === "number" && Number.isFinite(status)
      ? status
      : extractLeadingHttpStatus(candidate)?.code;
  if (typeof inferred !== "number" || inferred < 400) {
    return false;
  }
  const rest = extractLeadingHttpStatus(candidate)?.rest ?? candidate;
  return HTML_BODY_RE.test(rest) && HTML_CLOSE_RE.test(rest);
}

/**
 * A gateway/edge WAF (Cloudflare, Render) block: an HTML error page relayed by
 * the gateway instead of a real provider JSON error. Matches a full HTML
 * document (`isHtmlErrorResponse`), a Cloudflare challenge/block page hint
 * (`isCloudflareOrHtmlErrorPage`), or a truncated block-page snippet
 * (`isEdgeWafBlockPage` — see its doc comment on why truncation matters).
 * Shared by the 429 classifier and the client-side ride-out retry predicate
 * so both key off the same edge signal.
 */
export function isEdgeBlockErrorBody(message: string | undefined, status?: number): boolean {
  if (!message) {
    return false;
  }
  return (
    isHtmlErrorResponse(message, status) ||
    isCloudflareOrHtmlErrorPage(message) ||
    isEdgeWafBlockPage(message)
  );
}

/**
 * HTTP-status-aware FailoverReason classifier with no current production
 * caller beyond its own unit test (kept as Plugin SDK-adjacent barrel
 * surface). Delegates entirely to the canonical failover/classify.ts
 * pipeline so it can never diverge from real runtime classification.
 */
export function classifyFailoverReasonFromHttpStatus(
  status: number | undefined,
  message?: string,
  opts?: { provider?: string },
): FailoverReason | null {
  return failoverReasonFromClassification(
    classifyFailoverSignal({ status, message, provider: opts?.provider }),
  );
}

export function isRawAssistantErrorPassthrough(params: {
  friendlyError?: string;
  rawError?: string;
}): boolean {
  const friendlyError = params.friendlyError?.trim();
  const rawError = params.rawError?.trim();
  if (!friendlyError || !rawError) {
    return false;
  }
  const parsedMessage = parseApiErrorInfo(rawError)?.message?.trim();
  const leadingStatusRest = extractLeadingHttpStatus(rawError)?.rest?.trim();
  const hasRawDerivedProviderPrefix =
    friendlyError.startsWith("LLM request rejected:") ||
    friendlyError.startsWith("LLM error") ||
    friendlyError.startsWith("HTTP ");
  return (
    friendlyError === rawError ||
    (rawError.length > 600 && friendlyError === `${truncateUtf16Safe(rawError, 600)}…`) ||
    Boolean(parsedMessage && hasRawDerivedProviderPrefix) ||
    Boolean(leadingStatusRest && friendlyError.startsWith("HTTP "))
  );
}
