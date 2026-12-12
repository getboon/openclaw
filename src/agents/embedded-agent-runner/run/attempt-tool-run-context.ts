import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { ThinkLevel } from "../../../auto-reply/thinking.js";
import type { GroupToolPolicyConfig } from "../../../config/types.tools.js";
import {
  freezeDiagnosticTraceContext,
  type DiagnosticTraceContext,
} from "../../../infra/diagnostic-trace-context.js";
import {
  resolveRequesterUsageAttribution,
  type UsageAttribution,
} from "../../usage-attribution.js";
import { mergeForcedEmbeddedAttemptToolsAllow } from "./attempt-tool-construction-plan.js";
import type { EmbeddedRunTrigger } from "./params.js";

/**
 * Builds the stable tool-run context forwarded into an embedded-attempt execution.
 */
export function buildEmbeddedAttemptToolRunContext(params: {
  thinkLevel?: ThinkLevel;
  trigger?: EmbeddedRunTrigger;
  jobId?: string;
  memoryFlushWritePath?: string;
  toolsAllow?: string[];
  forceMessageTool?: boolean;
  swarmCollector?: boolean;
  swarmOutputSchema?: Record<string, unknown>;
  conversationToolPolicy?: GroupToolPolicyConfig;
  trace?: DiagnosticTraceContext;
  senderId?: string | null;
  senderName?: string | null;
  senderSource?: string | null;
  usageAttribution?: UsageAttribution;
  oboToken?: string | null;
}) {
  // Collector output is mandatory result transport, even on a narrowed tool surface.
  const runtimeToolAllowlist = mergeForcedEmbeddedAttemptToolsAllow(params.toolsAllow, {
    forceMessageTool: params.forceMessageTool,
    forceToolNames:
      params.swarmCollector && params.swarmOutputSchema ? ["structured_output"] : undefined,
  });
  // Children spawned from this run bill to the run's user (own sender, else inherited).
  const requesterUsageAttribution = resolveRequesterUsageAttribution(params);
  // In-memory only: the gateway-audience OBO token forwarded to this run's children's first run.
  const requesterOboToken = normalizeOptionalString(params.oboToken);
  return {
    requesterThinkingLevel: params.thinkLevel,
    trigger: params.trigger,
    jobId: params.jobId,
    memoryFlushWritePath: params.memoryFlushWritePath,
    swarmCollector: params.swarmCollector,
    swarmOutputSchema: params.swarmOutputSchema,
    ...(runtimeToolAllowlist ? { runtimeToolAllowlist } : {}),
    ...(params.conversationToolPolicy
      ? { conversationToolPolicy: params.conversationToolPolicy }
      : {}),
    // Freeze trace metadata at the attempt boundary so later mutable diagnostic updates do not
    // rewrite the facts attached to tool calls already in flight.
    ...(params.trace ? { trace: freezeDiagnosticTraceContext(params.trace) } : {}),
    ...(requesterUsageAttribution ? { requesterUsageAttribution } : {}),
    ...(requesterOboToken ? { requesterOboToken } : {}),
  };
}
