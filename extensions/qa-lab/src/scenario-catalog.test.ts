// Qa Lab tests cover scenario catalog plugin behavior: pack loading,
// execution config, suite isolation, gateway runtime options, and
// runtime-pair/fixture metadata. Codex legacy/live/doctor rows and
// provider-sensitive coverage assertions live in
// scenario-catalog.codex-and-coverage.test.ts.
import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { resolveQaParityPackScenarioIds } from "./agentic-parity.js";
import { resolveQaRepoPath } from "./repo-path.js";
import {
  listQaScenarioYamlPaths,
  readQaBootstrapScenarioCatalog,
  readQaScenarioById,
  readQaScenarioExecutionConfig,
  readQaScenarioPack,
  resolveQaScenarioRequiredProviderMode,
} from "./scenario-catalog.js";
import {
  flowContainsCall,
  isFlowScenario,
  listScenarioMarkdownPaths,
  requireFlowScenario,
} from "./scenario-catalog.test-utils.js";
import { applyQaMergePatch } from "./suite-merge-patch.js";

describe("qa scenario catalog", () => {
  const twoPartCoverageIdPattern = /^[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9-]*$/;
  const agentRuntime = "agent-runtime";
  const browserUi = "control-ui";
  const memory = "session-memory";
  const otel = "observability";

  it("keeps repo-backed scenarios YAML-only", () => {
    expect(listScenarioMarkdownPaths()).toStrictEqual([]);
  });

  it("loads the YAML pack as the canonical source of truth", () => {
    const pack = readQaScenarioPack();

    expect(pack.version).toBe(1);
    expect(pack.agent.identityMarkdown).toContain("Dev C-3PO");
    expect(pack.kickoffTask).toContain("Lobster Invaders");
    expect(listQaScenarioYamlPaths().length).toBe(pack.scenarios.length);
    expect(listQaScenarioYamlPaths()).toContain(
      "qa/scenarios/media/image-generation-roundtrip.yaml",
    );
    const scenarioIds = pack.scenarios.map((scenario) => scenario.id);
    const requiredScenarioIds = [
      "image-generation-roundtrip",
      "character-vibes-gollum",
      "character-vibes-c3po",
    ].toSorted();
    expect(
      scenarioIds.filter((scenarioId) => requiredScenarioIds.includes(scenarioId)).toSorted(),
    ).toEqual(requiredScenarioIds);
    const nativeExecutionScenarios = pack.scenarios.filter(
      (scenario) => scenario.execution.kind !== "flow",
    );
    expect(nativeExecutionScenarios.length).toBeGreaterThan(0);
    for (const scenario of nativeExecutionScenarios) {
      const execution = scenario.execution;
      if (execution.kind === "flow") {
        throw new Error(`expected native execution scenario: ${scenario.id}`);
      }
      expect(["playwright", "script", "vitest"]).toContain(execution.kind);
      expect(fs.existsSync(execution.path), `${scenario.id} execution.path exists`).toBe(true);
      expect(execution.flow).toBeUndefined();
    }
    expect(
      pack.scenarios
        .filter((scenario) => scenario.execution.kind === "flow")
        .every((scenario) => (scenario.execution.flow?.steps.length ?? 0) > 0),
    ).toBe(true);
    expect(
      pack.scenarios
        .filter(
          (scenario) => !scenario.coverage?.primary.length && !scenario.coverage?.secondary?.length,
        )
        .map((scenario) => scenario.id),
    ).toStrictEqual([]);
    expect(
      pack.scenarios.every(
        (scenario) =>
          (scenario.coverage?.primary ?? []).every((coverageId) =>
            twoPartCoverageIdPattern.test(coverageId),
          ) &&
          (scenario.coverage?.secondary ?? []).every((coverageId) =>
            twoPartCoverageIdPattern.test(coverageId),
          ),
      ),
    ).toBe(true);
    const recall = readQaScenarioById("memory-recall");
    expect(recall.coverage?.primary).toContain(`${memory}.memory-recall`);
  });

  it("keeps scenario documentation and code references backed by the repository", () => {
    for (const scenario of readQaScenarioPack().scenarios) {
      const referenceGroups = [
        ["docsRefs", scenario.docsRefs],
        ["codeRefs", scenario.codeRefs],
      ] as const;

      for (const [kind, references] of referenceGroups) {
        for (const reference of references ?? []) {
          const resolvedReference =
            resolveQaRepoPath(import.meta.dirname, reference, "file") ??
            resolveQaRepoPath(import.meta.dirname, reference, "directory");
          expect(resolvedReference, `${scenario.id} ${kind} ${reference} exists`).not.toBeNull();
        }
      }
    }
  });

  it("exposes bootstrap data from the YAML pack", () => {
    const catalog = readQaBootstrapScenarioCatalog();

    expect(catalog.agentIdentityMarkdown).toContain("protocol-minded");
    expect(catalog.kickoffTask).toContain("Track what worked");
    const scenarioIds = catalog.scenarios.map((scenario) => scenario.id);
    expect(scenarioIds).toContain("subagent-fanout-synthesis");
    expect(
      resolveQaParityPackScenarioIds({ parityPack: "agentic" }).filter(
        (scenarioId) => !scenarioIds.includes(scenarioId),
      ),
    ).toStrictEqual([]);
  });

  it("loads scenario-specific execution config from per-scenario YAML", () => {
    const discovery = readQaScenarioById("source-docs-discovery-report");
    const discoveryConfig = readQaScenarioExecutionConfig("source-docs-discovery-report");
    const fallbackConfig = readQaScenarioExecutionConfig("memory-failure-fallback");
    const bundledSkill = readQaScenarioById("bundled-plugin-skill-runtime");
    const bundledSkillConfig = readQaScenarioExecutionConfig("bundled-plugin-skill-runtime") as
      | { pluginId?: string; expectedSkillName?: string }
      | undefined;
    const fanoutConfig = readQaScenarioExecutionConfig("subagent-fanout-synthesis") as
      | { expectedReplyGroups?: unknown[][] }
      | undefined;

    expect(discovery.title).toBe("Source and docs discovery report");
    expect((discoveryConfig?.requiredFiles as string[] | undefined)?.[0]).toBe(
      "repo/qa/scenarios/index.yaml",
    );
    expect(fallbackConfig).not.toHaveProperty("gracefulFallbackAny");
    const fallbackFlow = JSON.stringify(
      readQaScenarioById("memory-failure-fallback").execution.flow,
    );
    expect(fallbackFlow).toContain("liveTurnTimeoutMs(env, 180000)");
    expect(fallbackFlow).toContain('"replacePaths":["tools.deny"]');
    expect(fallbackFlow).toContain("!tools.has('memory_search')");
    expect(fallbackFlow).toContain("outbound.text.trim().length > 0");
    expect(bundledSkill.title).toBe("Bundled plugin skill runtime");
    expect(bundledSkillConfig?.pluginId).toBe("diffs");
    expect(bundledSkillConfig?.expectedSkillName).toBe("diffs");
    expect(fanoutConfig?.expectedReplyGroups?.flat()).toContain("subagent-1: ok");
    expect(fanoutConfig?.expectedReplyGroups?.flat()).toContain("subagent-2: ok");
  });

  it("loads explicit suite isolation metadata from per-scenario YAML", () => {
    const staleLinks = requireFlowScenario(readQaScenarioById("subagent-stale-child-links"));
    const kitchenSink = requireFlowScenario(readQaScenarioById("kitchen-sink-live-openai"));
    const cronRestart = requireFlowScenario(
      readQaScenarioById("cron-model-created-one-shot-recurring"),
    );
    const cronAuthority = requireFlowScenario(
      readQaScenarioById("cron-model-created-explicit-authority"),
    );

    expect(staleLinks.execution.suiteIsolation).toBe("isolated");
    expect(staleLinks.execution.isolationReason).toContain("gateway session");
    expect(kitchenSink.execution.suiteIsolation).toBe("isolated");
    expect(kitchenSink.execution.isolationReason).toContain("plugin/channel/tool config");
    expect(cronRestart.execution.suiteIsolation).toBe("isolated");
    expect(cronRestart.execution.retryCount).toBe(0);
    expect(JSON.stringify(cronRestart.execution.flow)).toContain("liveTurnTimeoutMs(env, 180000)");
    expect(cronAuthority.execution.suiteIsolation).toBe("isolated");
    expect(cronAuthority.execution.retryCount).toBe(0);
    expect(cronAuthority.runtimePairLane).toBe("core");
    expect(cronAuthority.execution.config).toMatchObject({
      requiredProviderMode: "live-frontier",
    });
    expect(JSON.stringify(cronAuthority.gatewayConfigPatch)).toContain(
      "qa-cron-authority-operator",
    );
    const cronAuthorityFlow = JSON.stringify(cronAuthority.execution.flow);
    expect(cronAuthorityFlow).toContain("toolsAllowIsDefault");
    expect(cronAuthorityFlow).toContain("model did not submit the wildcard-policy job");
    expect(cronAuthorityFlow).toContain("model did not submit the overbroad-policy job");
    expect(cronAuthorityFlow).toContain("overbroad policy was not intersected");
    expect(cronAuthorityFlow).not.toContain("cron.run");
    expect(cronAuthorityFlow).not.toContain("waitForCronRunCompletion");
  });

  it("keeps the audited parallel script allowlist exact", () => {
    const expected =
      "active-talk-agent-run-status agent-run-identity-inspection cached-health-snapshot-boundaries channel-health-monitor-lifecycle diagnostic-events-boundary gateway-loopback-lan-access gateway-rpc-account-health gateway-smoke gateway-ssh-tunnels gateway-stability-runtime gateway-support-export gateway-tls-pinning gateway-websocket-protocol-contracts logging-file-boundary mcp-gateway-connect-startup-retry mcp-plugin-tools-call otel-generation-config-watcher qa-otel-smoke remote-log-tailing subagent-lineage-inspection tui-command-surfaces-pty tui-editor-input-pty tui-entrypoints-pty tui-gateway-boundary-pty tui-local-runtime-recovery-pty tui-local-shell-pty tui-pty-evidence-producer-contract tui-session-management-pty tui-streaming-tool-cards-pty tui-terminal-safety-pty voice-call-cli-rpc-agent-tool webchat-auto-tts".split(
        " ",
      );
    const marked = readQaScenarioPack().scenarios.filter(
      (scenario) =>
        scenario.execution.kind === "script" && scenario.execution.parallelSafe === true,
    );

    expect(marked.map((scenario) => scenario.id).toSorted()).toEqual(expected);
    const ssh = readQaScenarioById("gateway-ssh-tunnels");
    expect(ssh.execution).toMatchObject({
      kind: "script",
      parallelSafe: true,
      allowBlockedEvidence: true,
    });
  });

  it("rejects invalid provider metadata at the catalog boundary", () => {
    const scenario = structuredClone(
      requireFlowScenario(readQaScenarioById("subagent-completion-direct-fallback")),
    );
    scenario.execution.config = {
      ...scenario.execution.config,
      requiredProviderMode: "live-frontier",
    };

    expect(() => resolveQaScenarioRequiredProviderMode(scenario)).toThrow(
      "QA scenario subagent-completion-direct-fallback declares conflicting provider modes: execution.providerMode=mock-openai, execution.config.requiredProviderMode=live-frontier",
    );

    scenario.execution.config.requiredProviderMode = "mock-ish";
    expect(() => resolveQaScenarioRequiredProviderMode(scenario)).toThrow(
      "QA scenario subagent-completion-direct-fallback declares unknown provider mode: mock-ish",
    );
  });

  it("requires explicit suite isolation for gateway state restart scenarios", () => {
    const scenarios = readQaScenarioPack()
      .scenarios.filter(isFlowScenario)
      .filter((scenario) =>
        flowContainsCall(scenario.execution.flow, "env.gateway.restartAfterStateMutation"),
      );

    expect(scenarios.length).toBeGreaterThan(0);
    expect(
      scenarios
        .filter((scenario) => scenario.execution.suiteIsolation !== "isolated")
        .map((scenario) => scenario.id),
    ).toEqual([]);
    expect(
      scenarios.find((scenario) => scenario.id === "gateway-restart-unclaimed-delivery")?.execution,
    ).toMatchObject({
      suiteIsolation: "isolated",
      isolationReason: expect.stringMatching(/\S/),
    });
  });

  it("uses graceful restart and isolation for Matrix replay dedupe", () => {
    const scenario = requireFlowScenario(readQaScenarioById("matrix-restart-replay-dedupe"));
    const staleSync = requireFlowScenario(readQaScenarioById("matrix-stale-sync-replay-dedupe"));

    expect(flowContainsCall(scenario.execution.flow, "env.gateway.restart")).toBe(true);
    expect(flowContainsCall(scenario.execution.flow, "env.gateway.restartAfterStateMutation")).toBe(
      false,
    );
    expect(staleSync.execution.suiteIsolation).toBe("isolated");
  });

  it("loads scenario-declared gateway runtime options from YAML", () => {
    const scenario = readQaScenarioById("control-ui-qa-channel-image-roundtrip");
    const otelStdout = readQaScenarioById("otel-stdout-log-smoke");
    const blockedSlack = readQaScenarioById("slack-blocked-lifecycle-no-restart");

    expect(scenario.gatewayRuntime?.forwardHostHome).toBe(true);
    expect(otelStdout.gatewayRuntime?.preserveDebugArtifacts).toBe(true);
    expect(blockedSlack.gatewayRuntime?.allowUnhealthyStartup).toBe(true);
  });

  it.each([
    ["otel-trace-smoke", { diagnostics: { otel: { captureContent: false } } }, []],
    ["otel-both-log-smoke", { diagnostics: { otel: { captureContent: false } } }, []],
    ["otel-stdout-log-smoke", { diagnostics: { otel: { captureContent: false } } }, []],
    [
      "a2a-message-tool-mirror-dedupe",
      {
        messages: { groupChat: { visibleReplies: "message_tool" } },
        tools: { sessions: { visibility: "all" }, agentToAgent: { enabled: true } },
      },
      ["session.agentToAgent"],
    ],
    [
      "goal-context-survives-compaction",
      { agents: { defaults: { compaction: { keepRecentTokens: 64 } } } },
      ["agents.defaults.compaction.reserveTokens", "agents.defaults.compaction.reserveTokensFloor"],
    ],
    [
      "active-memory-preprompt-recall",
      { plugins: { entries: { "active-memory": { config: { mode: "always" } } } } },
      [],
    ],
  ] as const)(
    "keeps %s gateway config canonical and free of retired keys",
    (scenarioId, expectedPatch, retiredPaths) => {
      const gatewayConfigPatch = readQaScenarioById(scenarioId).gatewayConfigPatch;
      const gatewayConfig = applyQaMergePatch(
        { agents: { entries: { qa: { default: true } } } },
        gatewayConfigPatch,
      );

      expect(gatewayConfigPatch).toMatchObject(expectedPatch);
      expect(gatewayConfig).toMatchObject(expectedPatch);
      for (const retiredPath of retiredPaths) {
        expect(gatewayConfigPatch).not.toHaveProperty(retiredPath);
      }
    },
  );

  it("keeps session memory ranking's runtime config patch canonical", () => {
    const scenario = readQaScenarioById("session-memory-ranking");
    const patchConfigAction = scenario.execution.flow?.steps
      .flatMap((step) => step.actions)
      .find(
        (action): action is { call: "patchConfig"; args: Array<{ patch: unknown }> } =>
          typeof action === "object" &&
          action !== null &&
          "call" in action &&
          action.call === "patchConfig" &&
          "args" in action &&
          Array.isArray(action.args),
      );
    const patch = patchConfigAction?.args[0]?.patch;

    expect(patch).toMatchObject({
      tools: { sessions: { visibility: "all" } },
      memory: {
        search: {
          sources: ["memory", "sessions"],
          experimental: { sessionMemory: true },
          query: { minScore: 0 },
        },
      },
    });
    expect(patch).not.toHaveProperty("memory.search.query.hybrid");
  });

  it("loads native test execution scenarios from YAML", () => {
    const scenario = readQaScenarioById("control-ui-chat-flow-playwright");
    const otelSmoke = readQaScenarioById("qa-otel-smoke");

    expect(scenario.execution.kind).toBe("playwright");
    if (scenario.execution.kind !== "playwright") {
      throw new Error(`expected Playwright scenario, got ${scenario.execution.kind}`);
    }
    expect(scenario.execution.path).toBe("ui/src/e2e/chat-flow.messaging.e2e.test.ts");
    expect(scenario.execution.testNamePattern).toBe(
      "sends a chat turn through the GUI and renders the final Gateway event",
    );
    expect(scenario.execution.flow).toBeUndefined();
    expect(scenario.coverage?.secondary).toContain(`${browserUi}.gateway-hosted-ui-control`);
    expect(otelSmoke.execution.kind).toBe("script");
    if (otelSmoke.execution.kind !== "script") {
      throw new Error(`expected script scenario, got ${otelSmoke.execution.kind}`);
    }
    expect(otelSmoke.execution.args).toStrictEqual([
      "--output-dir",
      "${outputDir}",
      "--logs-exporter",
      "both",
    ]);
    expect(otelSmoke.coverage?.secondary).not.toContain(`${otel}.otlp-http-traces-qa-lab`);
  });

  it("reserves Gateway-hosted Control UI proof for the real Gateway flow", () => {
    const coverageId = `${browserUi}.gateway-hosted-ui-control`;
    const primaryOwnerIds = readQaScenarioPack()
      .scenarios.filter((scenario) => scenario.coverage?.primary.includes(coverageId))
      .map((scenario) => scenario.id);
    expect(primaryOwnerIds).toStrictEqual(["control-ui-qa-channel-image-roundtrip"]);

    for (const scenario of [
      readQaScenarioById("control-ui-chat-flow-playwright"),
      readQaScenarioById("control-ui-progress-card-live-placement"),
    ]) {
      expect(scenario.execution.kind, scenario.id).toBe("playwright");
      expect(scenario.coverage?.primary, scenario.id).not.toContain(coverageId);
      expect(scenario.coverage?.secondary, scenario.id).toContain(coverageId);
    }

    const hostedScenario = readQaScenarioById("control-ui-qa-channel-image-roundtrip");
    expect(hostedScenario.execution).toMatchObject({ kind: "flow", channel: "qa-channel" });
    expect(hostedScenario.coverage?.primary).toContain(coverageId);
  });

  // oxfmt-ignore
  it.each([
    [`${agentRuntime}.progress-visibility-failure-recovery`, "empty-response-retry-budget-exhausted", "empty-response-recovery-replay-safe-read"],
    [`${agentRuntime}.failure-recovery-retry-policy`, "empty-response-recovery-replay-safe-read", "reasoning-only-no-auto-retry-after-write"],
  ] as const)("keeps %s on its canonical primary owner", (coverageId, primaryOwnerId, secondaryScenarioId) => {
    const primaryOwnerIds = readQaScenarioPack().scenarios.filter((scenario) => scenario.coverage?.primary.includes(coverageId)).map((scenario) => scenario.id);
    const secondaryScenario = readQaScenarioById(secondaryScenarioId);
    expect(primaryOwnerIds, coverageId).toStrictEqual([primaryOwnerId]); expect(secondaryScenario.coverage?.primary, secondaryScenarioId).not.toContain(coverageId);
    expect(secondaryScenario.coverage?.secondary, secondaryScenarioId).toContain(coverageId);
  });

  it("loads helper-backed HTTP API scenarios as supporting taxonomy coverage", () => {
    expect(readQaScenarioById("openai-compatible-chat-tools").coverage?.secondary).toStrictEqual([
      "gateway.openai-compatible-apis",
      `${agentRuntime}.hosted-tool-use`,
    ]);
    expect(readQaScenarioById("openai-web-search-minimal").coverage?.secondary).toEqual(
      expect.arrayContaining([
        `${agentRuntime}.reasoning-and-cache-controls`,
        "web-search.openai-native-web-search",
        "plugins.web-search-and-fetch",
      ]),
    );
    const webuiCoverage = readQaScenarioById("openwebui-openai-compatible").coverage?.secondary;
    expect(webuiCoverage).toContain("gateway.openai-compatible-apis");
    expect(webuiCoverage).toContain(`${agentRuntime}.hosted-provider-turns`);
  });

  it("routes Docker runtime scenarios through the shared lane adapter", () => {
    const scenarioLanes = [
      ["codex-plugin-cold-install", "codex-on-demand"],
      ["openai-compatible-chat-tools", "openai-chat-tools"],
      ["openai-web-search-minimal", "openai-web-search-minimal"],
      ["openwebui-openai-compatible", "openwebui"],
      ["plugin-lifecycle-probe", "plugin-lifecycle-matrix"],
      ["packaged-bundled-plugin-install-uninstall", "bundled-plugin-install-uninstall"],
    ] as const;

    for (const [scenarioId, lane] of scenarioLanes) {
      const execution = readQaScenarioById(scenarioId).execution;
      expect(execution.kind).toBe("script");
      if (execution.kind !== "script") {
        throw new Error(`expected script scenario, got ${execution.kind}`);
      }
      expect(execution.path).toBe("test/e2e/qa-lab/runtime/docker-e2e-lane.ts");
      expect(execution.args).toStrictEqual(["--lane", lane]);
    }
  });

  it("loads canonical runtime-pair lane metadata", () => {
    const firstHour = readQaScenarioById("runtime-first-hour-20-turn");
    const soak = readQaScenarioById("runtime-soak-100-turn");

    expect(firstHour.runtimePairLane).toBe("core");
    expect(readQaScenarioExecutionConfig(firstHour.id)).toMatchObject({
      runtimeParityComparison: "outcome-only",
      turnCount: 20,
    });
    expect(soak.runtimePairLane).toBe("soak");
    expect(readQaScenarioExecutionConfig(soak.id)).toMatchObject({ turnCount: 100 });
  });

  it("marks only non-assistant runtime parity fixtures as usage not applicable", () => {
    const notApplicable = readQaScenarioPack()
      .scenarios.filter((scenario) => scenario.runtimeParityUsage?.expectation === "not-applicable")
      .map((scenario) => scenario.id)
      .toSorted();

    expect(notApplicable).toStrictEqual(
      ["codex-plugin-cold-install", "codex-plugin-install-race"].toSorted(),
    );
    for (const scenarioId of notApplicable) {
      const scenario = readQaScenarioById(scenarioId);
      expect(scenario.runtimePairLane).toBeDefined();
      expect(scenario.runtimeParityUsage).toMatchObject({
        expectation: "not-applicable",
      });
      if (scenario.runtimeParityUsage?.expectation === "not-applicable") {
        expect(scenario.runtimeParityUsage.reason).toContain("no assistant turn runs");
      }
    }
    expect(readQaScenarioById("runtime-tool-fs-read").runtimeParityUsage).toBeUndefined();
    expect(readQaScenarioById("plugin-hook-health-sentinel").runtimeParityUsage).toBeUndefined();
  });

  it("loads runtime tool fixture metadata for core and extended lanes", () => {
    const applyPatch = readQaScenarioById("runtime-tool-apply-patch");
    const sessionsSpawn = readQaScenarioById("runtime-tool-sessions-spawn");
    const messageTool = readQaScenarioById("runtime-tool-message-tool");
    const tavilySearch = readQaScenarioById("runtime-tool-tavily-search");
    const webFetch = readQaScenarioById("runtime-tool-web-fetch");
    const webSearch = readQaScenarioById("runtime-tool-web-search");
    const imageGenerate = readQaScenarioById("runtime-tool-image-generate");

    expect(applyPatch.runtimePairLane).toBe("core");
    for (const scenarioId of [
      "runtime-tool-apply-patch",
      "runtime-tool-bash",
      "runtime-tool-edit",
      "runtime-tool-exec",
      "runtime-tool-fs-list",
      "runtime-tool-fs-read",
      "runtime-tool-fs-write",
      "runtime-tool-grep",
    ]) {
      const nativeWorkspaceScenario = readQaScenarioById(scenarioId);
      expect(nativeWorkspaceScenario.coverage?.primary, scenarioId).toEqual([]);
      expect(nativeWorkspaceScenario.coverage?.secondary?.length, scenarioId).toBeGreaterThan(0);
    }
    expect(sessionsSpawn.coverage?.primary).toEqual([
      "agent-runtime.subagent-turns-sessions-spawn",
    ]);
    expect(messageTool.runtimePairLane).toBe("extended");
    expect(tavilySearch.runtimePairLane).toBe("extended");
    expect(imageGenerate.runtimePairLane).toBe("extended");
    expect(readQaScenarioExecutionConfig(applyPatch.id)).toMatchObject({
      toolName: "apply_patch",
      toolCoverage: {
        bucket: "codex-native-workspace",
        expectedLayer: "codex-native-workspace",
        required: true,
      },
    });
    expect(readQaScenarioExecutionConfig(applyPatch.id)).not.toHaveProperty("knownHarnessGap");
    expect(readQaScenarioExecutionConfig(applyPatch.id)?.happyPrompt).toContain(
      "runtime-tool-fixture-patch.txt",
    );
    expect(readQaScenarioExecutionConfig(applyPatch.id)?.failurePrompt).toContain(
      "../runtime-tool-fixture-denied.txt",
    );
    expect(readQaScenarioExecutionConfig(applyPatch.id)?.failurePrompt).toContain(
      "runtime-tool-fixture-denied-original",
    );
    expect(readQaScenarioExecutionConfig(applyPatch.id)?.failurePrompt).toContain(
      "runtime patch outside the workspace",
    );
    expect(readQaScenarioExecutionConfig(applyPatch.id)?.failurePrompt).not.toContain(
      "missing-context",
    );
    expect(readQaScenarioExecutionConfig(messageTool.id)).toMatchObject({
      toolName: "message",
      expectedAvailable: false,
      toolCoverage: {
        bucket: "optional-profile-or-plugin",
        expectedLayer: "profile-or-plugin",
        required: false,
      },
    });
    expect(readQaScenarioExecutionConfig(webSearch.id)).toMatchObject({
      toolName: "web_search",
      toolCoverage: {
        bucket: "openclaw-dynamic-integration",
        expectedLayer: "openclaw-dynamic",
        capabilityLayer: "openclaw-dynamic-direct",
        required: true,
      },
    });
    expect(readQaScenarioExecutionConfig(sessionsSpawn.id)).toMatchObject({
      toolName: "sessions_spawn",
      toolCoverage: {
        bucket: "openclaw-dynamic-integration",
        expectedLayer: "openclaw-dynamic",
        capabilityLayer: "openclaw-dynamic-direct",
        required: true,
      },
    });
    expect(readQaScenarioExecutionConfig(sessionsSpawn.id)).not.toHaveProperty("knownHarnessGap");
    const webFetchConfig = readQaScenarioExecutionConfig(webFetch.id);
    expect(webFetchConfig?.happyPrompt).toContain("Call web_fetch exactly once");
    expect(webFetchConfig?.happyPrompt).toContain("call it directly without tool_search");
    expect(webFetchConfig?.happyPrompt).toContain("Otherwise use tool_search to locate it first");
    expect(webFetchConfig?.happyPrompt).toContain(
      "A tool_search result alone does not complete the task",
    );
    expect(webFetchConfig?.happyPrompt).toContain("https://example.com/");
    expect(webFetchConfig?.happyPrompt).toContain("maxChars 500");
    expect(webFetchConfig?.happyPrompt).toContain("tool search qa check target=web_fetch");
    expect(webSearch.plugins).toEqual(["qa-lab"]);
    expect(webSearch.gatewayConfigPatch?.tools).toEqual({
      web: {
        search: {
          enabled: true,
          provider: "qa-lab-search",
        },
      },
    });
    expect(readQaScenarioExecutionConfig(webSearch.id)).not.toHaveProperty("knownHarnessGap");
    expect(readQaScenarioExecutionConfig(imageGenerate.id)).toMatchObject({
      requiredProviderMode: "mock-openai",
      toolName: "image_generate",
      toolCoverage: {
        bucket: "openclaw-dynamic-integration",
        expectedLayer: "openclaw-dynamic",
        capabilityLayer: "openclaw-dynamic-direct",
        required: false,
      },
    });
  });
});
