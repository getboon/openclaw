/**
 * Public OpenAI transport surface.
 *
 * Responses and Chat Completions own independent streaming implementations in
 * `@openclaw/ai/transports`; this facade just keeps boon's established import
 * paths stable for the small set of real callers outside that package.
 */
import { formatModelTransportDebugBaseUrl } from "@openclaw/ai/transports";
import "./ai-transport-runtime-host.js";

export {
  buildOpenAICompletionsParams,
  createAzureOpenAIResponsesTransportStreamFn,
  createOpenAIResponsesTransportStreamFn,
} from "@openclaw/ai/transports";

export const testing = {
  formatModelTransportDebugBaseUrl,
};
export { testing as __testing };
