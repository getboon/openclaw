import {
  normalizeConversationReadInvocationOrigin,
  type ConversationReadInvocationOrigin,
} from "../channels/plugins/conversation-read-origin.js";
/**
 * Runtime context resolver for OpenClaw plugin tools.
 *
 * Normalizes workspace, delivery, browser, sandbox, and active-model inputs before plugin tool invocation.
 */
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { normalizeDeliveryContext } from "../utils/delivery-context.shared.js";
import { resolveAgentWorkspaceDir, resolveSessionAgentIds } from "./agent-scope.js";
import type { ConversationRecallContext } from "./conversation-recall.types.js";
import { modelKey } from "./model-ref-shared.js";
import type { ToolFsPolicy } from "./tool-fs-policy.js";
import { resolveWorkspaceRoot } from "./workspace-dir.js";

/** Options provided by agent runtime callers when invoking OpenClaw plugin tools. */
export type OpenClawPluginToolOptions = {
  agentSessionKey?: string;
  runSessionKey?: string;
  runId?: string;
  agentChannel?: string;
  agentAccountId?: string;
  agentTo?: string;
  /** Routable target for the current conversation when it differs from the native channel ID. */
  currentMessagingTarget?: string;
  /** Current routable conversation target when no explicit agent target is available. */
  currentChannelId?: string;
  agentThreadId?: string | number;
  nativeChannelId?: string;
  /** Opaque host-issued capability for current-turn channel message actions. */
  messageActionTurnCapability?: string;
  agentDir?: string;
  workspaceDir?: string;
  config?: OpenClawConfig;
  fsPolicy?: ToolFsPolicy;
  modelProvider?: string;
  modelId?: string;
  requesterSenderId?: string | null;
  senderIsOwner?: boolean;
  conversationReadOrigin?: ConversationReadInvocationOrigin;
  requesterAgentIdOverride?: string;
  sessionId?: string;
  conversationRecall?: ConversationRecallContext;
  /**
   * Explicit one-shot local CLI runs should not keep plugin-owned process
   * resources alive after emitting their result.
   */
  oneShotCliRun?: boolean;
  sandboxBrowserBridgeUrl?: string;
  allowHostBrowserControl?: boolean;
  sandboxed?: boolean;
  allowGatewaySubagentBinding?: boolean;
  toolBindings?: Readonly<Record<string, unknown>>;
  activeProjectKeys?: readonly string[];
};

/** Resolves plugin-tool context inputs from runtime options and config state. */
export function resolveOpenClawPluginToolInputs(params: {
  options?: OpenClawPluginToolOptions;
  resolvedConfig?: OpenClawConfig;
  runtimeConfig?: OpenClawConfig;
  getRuntimeConfig?: () => OpenClawConfig | undefined;
}) {
  const { options, resolvedConfig, runtimeConfig, getRuntimeConfig } = params;
  // Two distinct identities travel through this resolver. policySessionKey is
  // the sandbox/policy identity (agentSessionKey) bundled plugins key
  // per-tenant state on (e.g. TaskFlow ownership, incognito gates) -- it must
  // never absorb runSessionKey, or one conversation's state reaches another.
  // A consumer may still treat runSessionKey as the policy identity when
  // agentSessionKey is absent, since there is then no sandbox to protect (see
  // createPluginToolDelivery's policySessionKey).
  //
  // identitySessionKey is the execution identity -- which agent's workspace
  // and credentials this run may touch -- and follows the live run, matching
  // createOpenClawTools and agent-tools' executionAgentId. A sandbox/policy
  // key may be absent or never agent-scoped (e.g. a bare sandbox id), so the
  // run session is authoritative here even when a policy key is present.
  const policySessionKey = options?.agentSessionKey;
  const identitySessionKey = options?.runSessionKey ?? policySessionKey;
  const { sessionAgentId } = resolveSessionAgentIds({
    sessionKey: identitySessionKey,
    config: resolvedConfig,
    agentId: options?.requesterAgentIdOverride,
  });
  const inferredWorkspaceDir =
    options?.workspaceDir || !resolvedConfig
      ? undefined
      : resolveAgentWorkspaceDir(resolvedConfig, sessionAgentId);
  const workspaceDir = resolveWorkspaceRoot(options?.workspaceDir ?? inferredWorkspaceDir);
  const modelProvider = options?.modelProvider?.trim();
  const modelId = options?.modelId?.trim();
  const activeModel =
    modelProvider || modelId
      ? {
          ...(modelProvider ? { provider: modelProvider } : {}),
          ...(modelId ? { modelId } : {}),
          ...(modelProvider && modelId ? { modelRef: modelKey(modelProvider, modelId) } : {}),
        }
      : undefined;
  // Delivery context is normalized once here so plugin tools receive the same
  // channel/account/thread shape as gateway-delivered agent tools.
  const deliveryContext = normalizeDeliveryContext({
    channel: options?.agentChannel,
    to: options?.agentTo ?? options?.currentMessagingTarget ?? options?.currentChannelId,
    accountId: options?.agentAccountId,
    threadId: options?.agentThreadId,
  });

  return {
    context: {
      config: options?.config,
      runtimeConfig,
      getRuntimeConfig,
      fsPolicy: options?.fsPolicy,
      workspaceDir,
      agentDir: options?.agentDir,
      agentId: sessionAgentId,
      sessionKey: policySessionKey,
      runSessionKey: options?.runSessionKey,
      sessionId: options?.sessionId,
      toolBindings: options?.toolBindings,
      activeProjectKeys: options?.activeProjectKeys,
      conversationRecall: options?.conversationRecall,
      activeModel,
      browser: {
        sandboxBridgeUrl: options?.sandboxBrowserBridgeUrl,
        allowHostControl: options?.allowHostBrowserControl,
      },
      messageChannel: options?.agentChannel,
      agentAccountId: options?.agentAccountId,
      deliveryContext,
      nativeChannelId: options?.nativeChannelId,
      requesterSenderId: options?.requesterSenderId ?? undefined,
      senderIsOwner: options?.senderIsOwner,
      conversationReadOrigin: normalizeConversationReadInvocationOrigin(
        options?.conversationReadOrigin,
      ),
      sandboxed: options?.sandboxed,
      oneShotCliRun: options?.oneShotCliRun,
    },
    allowGatewaySubagentBinding: options?.allowGatewaySubagentBinding,
  };
}
