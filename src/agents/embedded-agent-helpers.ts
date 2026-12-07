/** Embedded-agent helper barrel for bootstrap, provider error, media, and turn sanitizers. */
export { isModelNotFoundErrorMessage } from "./live-model-errors.js";

export {
  buildBootstrapContextFiles,
  DEFAULT_BOOTSTRAP_MAX_CHARS,
  DEFAULT_BOOTSTRAP_TOTAL_MAX_CHARS,
  ensureSessionHeader,
  resolveBootstrapMaxChars,
  resolveBootstrapTotalMaxChars,
  stripThoughtSignatures,
} from "./embedded-agent-helpers/bootstrap.js";
export {
  classifyAssistantFailoverReason,
  isAuthAssistantError,
  isBillingAssistantError,
  isFailoverAssistantError,
  isRateLimitAssistantError,
} from "./embedded-agent-helpers/assistant-message-failures.js";
export {
  extractObservedOverflowTokenCount,
  isCompactionFailureError,
} from "./embedded-agent-helpers/context-overflow-observation.js";
export {
  formatAssistantErrorText,
  formatUserFacingAssistantErrorText,
  GENERIC_ASSISTANT_ERROR_TEXT,
} from "./embedded-agent-helpers/error-text.js";
export {
  isImageDimensionErrorMessage,
  isImageSizeError,
  parseImageDimensionError,
  parseImageSizeError,
} from "./embedded-agent-helpers/image-errors.js";
export { classifyProviderRuntimeFailureKind } from "./embedded-agent-helpers/provider-runtime-failure.js";
export type { ProviderRuntimeFailureKind } from "./embedded-agent-helpers/provider-runtime-failure.js";
export {
  formatBillingErrorMessage,
  getApiErrorPayloadFingerprint,
  isRawApiErrorPayload,
} from "./failover/user-copy.js";
export {
  formatRawAssistantErrorForUi,
  isCloudflareOrHtmlErrorPage,
  parseApiErrorInfo,
} from "../shared/assistant-error-format.js";
export {
  classifyFailoverReason,
  isAuthErrorMessage,
  isCloudCodeAssistFormatError,
  isContextOverflowError,
  isFailoverErrorMessage,
  isGenericUnknownStreamErrorMessage,
  isLikelyContextOverflowError,
  isProviderRequestSizeCeilingError,
  isTransientHttpError,
  isTimeoutErrorMessage,
} from "./failover/classify.js";
export {
  isBillingErrorMessage,
  isAuthPermanentErrorMessage,
  isOverloadedErrorMessage,
  isRateLimitErrorMessage,
} from "./failover/message-patterns.js";
export {
  BILLING_ERROR_USER_MESSAGE,
  formatRateLimitOrOverloadedErrorCopy,
} from "./embedded-agent-helpers/sanitize-user-facing-text.js";
// Boon-only additions with no upstream equivalent file after the error-text split.
export {
  buildTokenExhaustedPresentation,
  classifyFailoverReasonFromHttpStatus,
  isAllocationExhaustedErrorMessage,
  isEdgeBlockErrorBody,
  isRawAssistantErrorPassthrough,
  isTokenExhaustedErrorMessage,
  isTrialBudgetExhaustedErrorMessage,
} from "./embedded-agent-helpers/errors.js";
export { sanitizeUserFacingText } from "./embedded-agent-helpers/sanitize-user-facing-text.js";
export { isGoogleModelApi, sanitizeGoogleTurnOrdering } from "./embedded-agent-helpers/google.js";

export {
  downgradeOpenAIFunctionCallReasoningPairs,
  downgradeOpenAIReasoningBlocks,
  normalizeOpenAIResponsesToolCallIds,
} from "./embedded-agent-helpers/openai.js";
export { sanitizeSessionMessagesImages } from "./embedded-agent-helpers/images.js";
export {
  isMessagingToolDuplicate,
  isMessagingToolDuplicateNormalized,
  normalizeTextForComparison,
} from "./embedded-agent-helpers/messaging-dedupe.js";

export { pickFallbackThinkingLevel } from "./embedded-agent-helpers/thinking.js";

export { validateAnthropicTurns, validateGeminiTurns } from "./embedded-agent-helpers/turns.js";
export type { EmbeddedContextFile, FailoverReason } from "./embedded-agent-helpers/types.js";

export type { ToolCallIdMode } from "./tool-call-id.js";
