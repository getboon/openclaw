/**
 * Google simple-completion stream adapter.
 *
 * This registers a patched Google stream API that keeps the normal Google
 * backend but sanitizes unsupported thinking payload options for simple models.
 */
import type { ApiRegistry } from "@openclaw/ai";
import { clampThinkingLevel } from "@openclaw/ai/internal/runtime";
import { getModelLlmRuntime } from "../llm/model-runtime-binding.js";
import { streamSimple } from "../llm/stream.js";
import type { Api, Model, ModelThinkingLevel } from "../llm/types.js";
import {
  sanitizeGoogleThinkingPayload,
  streamWithPayloadPatch,
  type GoogleThinkingInputLevel,
} from "../plugin-sdk/provider-stream-shared.js";
import { ensureCustomApiRegistered } from "./custom-api-registry.js";
import type { StreamFn } from "./runtime/index.js";

/** Custom API id for the Google simple-completion stream adapter. */
const GOOGLE_SIMPLE_COMPLETION_API: Api = "openclaw-google-generative-ai-simple";

const SOURCE_API: Api = "google-generative-ai";

function resolveGoogleSimpleThinkingLevel(
  model: Model,
  reasoning: unknown,
): GoogleThinkingInputLevel | undefined {
  switch (reasoning) {
    case "adaptive":
      return reasoning;
    case "off":
    case "minimal":
    case "low":
    case "medium":
    case "high":
    case "max":
    case "xhigh":
      return clampThinkingLevel(model, reasoning as ModelThinkingLevel);
    default:
      return undefined;
  }
}

// Adapts the generic streamSimple<TApi> signature to the non-generic
// StreamFn contract streamWithPayloadPatch expects, without discarding type
// evidence: TApi is inferred per call from the concrete model argument.
const simpleStreamFn: StreamFn = (simpleModel, context, options) =>
  streamSimple(simpleModel, context, options);

function buildGoogleSimpleCompletionStreamFn(): StreamFn {
  return (model, context, options) => {
    const googleModel: Model = { ...model, api: SOURCE_API };
    return streamWithPayloadPatch(simpleStreamFn, googleModel, context, options, (payload) => {
      sanitizeGoogleThinkingPayload({
        payload,
        modelId: model.id,
        thinkingLevel: resolveGoogleSimpleThinkingLevel(
          googleModel,
          (options as { reasoning?: unknown } | undefined)?.reasoning,
        ),
      });
    });
  };
}

/** Rewrites Google generative-ai models to the simple-completion adapter when needed. */
export function prepareGoogleSimpleCompletionModel<TApi extends Api>(
  model: Model<TApi>,
  apiRegistry?: ApiRegistry,
): Model {
  if (model.api !== SOURCE_API) {
    return model;
  }
  const registry = apiRegistry ?? getModelLlmRuntime(model)?.registry;
  if (registry) {
    ensureCustomApiRegistered(
      registry,
      GOOGLE_SIMPLE_COMPLETION_API,
      buildGoogleSimpleCompletionStreamFn(),
    );
  }
  return { ...model, api: GOOGLE_SIMPLE_COMPLETION_API };
}
