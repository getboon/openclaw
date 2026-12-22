// Model registry tests cover models.json auth modes, header precedence,
// catalog forking, and prompt-budget persistence. SQLite-cached plugin
// catalog provenance/repair and OAuth/API provider ownership isolation
// live in model-registry.catalog-ownership.test.ts.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  loadPersistedPluginModelCatalogs,
  PLUGIN_MODEL_CATALOG_GENERATED_BY,
  replacePersistedPluginModelCatalogs,
} from "../plugin-model-catalog.js";
import { AuthStorage } from "./auth-storage.js";
import { ModelRegistry, type ProviderConfigInput } from "./model-registry.js";

function listPersistedPluginModelCatalogs(agentDir: string) {
  return loadPersistedPluginModelCatalogs(agentDir).catalogs;
}

const PLUGIN_MODEL_CATALOG_FILE = "catalog.json";

const tempDirs: string[] = [];

function writeModelsJson(contents: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "openclaw-model-registry-"));
  tempDirs.push(dir);
  const file = join(dir, "models.json");
  writeFileSync(file, JSON.stringify(contents, null, 2), "utf-8");
  return file;
}

function writeModelsJsonWithPluginCatalog(params: {
  root: unknown;
  pluginRelativePath: string;
  pluginCatalog: unknown;
}): string {
  return writeModelsJsonWithPluginCatalogs({
    root: params.root,
    pluginCatalogs: [
      {
        pluginRelativePath: params.pluginRelativePath,
        pluginCatalog: params.pluginCatalog,
      },
    ],
  });
}

function writeModelsJsonWithPluginCatalogs(params: {
  root: unknown;
  pluginCatalogs: Array<{
    pluginRelativePath: string;
    pluginCatalog: unknown;
  }>;
}): string {
  const dir = mkdtempSync(join(tmpdir(), "openclaw-model-registry-"));
  tempDirs.push(dir);
  const file = join(dir, "models.json");
  writeFileSync(file, JSON.stringify(params.root, null, 2), "utf-8");
  replacePersistedPluginModelCatalogs({
    agentDir: dir,
    pluginCatalogWrites: Object.fromEntries(
      params.pluginCatalogs.map((pluginCatalog) => [
        pluginCatalog.pluginRelativePath,
        JSON.stringify(pluginCatalog.pluginCatalog, null, 2),
      ]),
    ),
  });
  return file;
}

function pluginOwnerSnapshot(providerId: string, pluginId: string, enabled = true) {
  return pluginOwnerSnapshotEntries([{ providerId, pluginId, enabled }]);
}

function pluginOwnerSnapshotEntries(
  entries: Array<{ providerId: string; pluginId: string; enabled?: boolean }>,
) {
  // The registry only trusts generated provider catalogs that are still owned by
  // an enabled plugin in the current metadata snapshot.
  return {
    index: {
      plugins: entries.map((entry) => ({
        pluginId: entry.pluginId,
        enabled: entry.enabled ?? true,
      })),
    },
    normalizePluginId: (id: string) => id,
    owners: {
      channels: new Map(),
      channelConfigs: new Map(),
      providers: new Map(entries.map((entry) => [entry.providerId, [entry.pluginId]])),
      modelCatalogProviders: new Map(entries.map((entry) => [entry.providerId, [entry.pluginId]])),
      cliBackends: new Map(),
      setupProviders: new Map(),
      commandAliases: new Map(),
      contracts: new Map(),
      modelIdNormalizationPolicies: new Map(),
    },
  };
}

function oauthProviderConfig(name: string, apiKeyPrefix: string): ProviderConfigInput {
  return {
    oauth: {
      name,
      login: async () => ({
        access: "test-token-placeholder",
        refresh: "test-token-placeholder",
        expires: Date.now() + 60_000,
      }),
      async refreshToken(credentials) {
        return {
          ...credentials,
          access: "test-token-placeholder",
          expires: Date.now() + 60_000,
        };
      },
      getApiKey: (credentials) => `${apiKeyPrefix}:${credentials.access}`,
    },
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("ModelRegistry models.json auth", () => {
  it("merges provider and model headers case-insensitively", async () => {
    const registry = ModelRegistry.inMemory(AuthStorage.inMemory());
    registry.registerProvider("boon-llm-gateway", {
      api: "anthropic-messages",
      apiKey: "gateway-key",
      baseUrl: "https://gateway.example/v1",
      models: [
        {
          id: "claude-sonnet-4-6",
          name: "Claude Sonnet 4.6",
          reasoning: true,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 200_000,
          maxTokens: 4096,
          headers: { "x-boon-session-id": "ordinary-session" },
        },
      ],
    });

    const model = registry.find("boon-llm-gateway", "claude-sonnet-4-6");
    const result = await registry.getApiKeyAndHeaders({
      ...model!,
      headers: { "X-Boon-Session-ID": "provisioning-smoke-session" },
    });

    expect(result).toEqual({
      ok: true,
      apiKey: "gateway-key",
      headers: { "X-Boon-Session-ID": "provisioning-smoke-session" },
    });
  });

  it("keeps provider config headers ahead of a colliding static model header", async () => {
    // The existing "merges provider and model headers case-insensitively"
    // test above only ever has one non-empty header source in play, so it
    // cannot catch a source-order regression. This one collides
    // providerConfig.headers directly against model.headers on the same key
    // to prove which one actually wins. The model is registered WITHOUT a
    // model-level `headers` field (registering one here would also populate
    // the registry's separate per-model modelRequestHeaders store via
    // storeModelHeaders, giving "from-model" a second, later-precedence
    // source to win from and defeating the point of this test) — model.headers
    // is set only via the call-site override, exactly like the test above.
    const registry = ModelRegistry.inMemory(AuthStorage.inMemory());
    registry.registerProvider("boon-llm-gateway", {
      api: "anthropic-messages",
      apiKey: "gateway-key",
      baseUrl: "https://gateway.example/v1",
      headers: { "x-custom-marker": "from-provider" },
      models: [
        {
          id: "claude-sonnet-4-6",
          name: "Claude Sonnet 4.6",
          reasoning: true,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 200_000,
          maxTokens: 4096,
        },
      ],
    });

    const model = registry.find("boon-llm-gateway", "claude-sonnet-4-6");
    const result = await registry.getApiKeyAndHeaders({
      ...model!,
      headers: { "x-custom-marker": "from-model" },
    });

    expect(result).toEqual({
      ok: true,
      apiKey: "gateway-key",
      headers: { "x-custom-marker": "from-provider" },
    });
  });

  it("keeps dynamic bearer auth ahead of a static model Authorization header", async () => {
    const registry = ModelRegistry.inMemory(AuthStorage.inMemory());
    registry.registerProvider("boon-llm-gateway", {
      api: "anthropic-messages",
      apiKey: "gateway-key",
      authHeader: true,
      baseUrl: "https://gateway.example/v1",
      models: [
        {
          id: "claude-sonnet-4-6",
          name: "Claude Sonnet 4.6",
          reasoning: true,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 200_000,
          maxTokens: 4096,
          headers: { Authorization: "Bearer stale-model-token" },
        },
      ],
    });

    const model = registry.find("boon-llm-gateway", "claude-sonnet-4-6");

    await expect(registry.getApiKeyAndHeaders(model!)).resolves.toEqual({
      ok: true,
      apiKey: "gateway-key",
      headers: { Authorization: "Bearer gateway-key" },
    });
  });

  it("accepts Bedrock AWS SDK auth without apiKey", async () => {
    // AWS SDK credential resolution is provider-owned; requiring an apiKey here
    // would make Bedrock catalogs impossible to express in models.json.
    const modelsPath = writeModelsJson({
      providers: {
        "amazon-bedrock": {
          baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
          api: "bedrock-converse-stream",
          auth: "aws-sdk",
          models: [
            {
              id: "anthropic.claude-sonnet-4-5-20250929-v1:0",
              name: "Claude Sonnet 4.5",
            },
          ],
        },
      },
    });

    const registry = ModelRegistry.create(AuthStorage.inMemory(), modelsPath);
    const model = registry.find("amazon-bedrock", "anthropic.claude-sonnet-4-5-20250929-v1:0");

    expect(registry.getError()).toBeUndefined();
    expect(model).toBeDefined();
    expect(registry.getAvailable()).toEqual([model]);
    await expect(registry.getApiKeyAndHeaders(model!)).resolves.toEqual({
      ok: true,
      apiKey: undefined,
      headers: undefined,
    });
    expect(registry.getProviderAuthStatus("amazon-bedrock")).toEqual({
      configured: true,
      source: "models_json_key",
      label: "aws-sdk",
    });
  });

  it("uses stored auth for custom models without an inline apiKey", async () => {
    const modelsPath = writeModelsJson({
      providers: {
        custom: {
          baseUrl: "https://models.example/v1",
          api: "openai-responses",
          models: [{ id: "example-model" }],
        },
      },
    });

    const registry = ModelRegistry.create(
      AuthStorage.inMemory({
        custom: { type: "api_key", key: "test-token-placeholder" },
      }),
      modelsPath,
    );
    const model = registry.find("custom", "example-model");

    expect(registry.getError()).toBeUndefined();
    expect(registry.getAvailable()).toEqual([model]);
    await expect(registry.getApiKeyForProvider("custom")).resolves.toBe("test-token-placeholder");
  });

  it("forks a catalog with request-isolated auth and provider mutations", async () => {
    const modelsPath = writeModelsJson({
      providers: {
        custom: {
          baseUrl: "https://models.example/v1",
          api: "openai-responses",
          models: [{ id: "example-model" }],
        },
      },
    });
    const template = ModelRegistry.create(AuthStorage.inMemory(), modelsPath);
    const firstAuth = AuthStorage.inMemory();
    const secondAuth = AuthStorage.inMemory();
    const first = template.fork(firstAuth);
    const second = template.fork(secondAuth);

    firstAuth.setRuntimeApiKey("custom", "first-runtime-key");
    secondAuth.setRuntimeApiKey("custom", "second-runtime-key");
    first.registerProvider("first-only", oauthProviderConfig("First only", "first"));

    await expect(first.getApiKeyForProvider("custom")).resolves.toBe("first-runtime-key");
    await expect(second.getApiKeyForProvider("custom")).resolves.toBe("second-runtime-key");
    expect(secondAuth.getOAuthProviders().map((provider) => provider.id)).not.toContain(
      "first-only",
    );
    expect(template.authStorage.getOAuthProviders().map((provider) => provider.id)).not.toContain(
      "first-only",
    );

    const firstModel = first.find("custom", "example-model");
    const secondModel = second.find("custom", "example-model");
    expect(firstModel).toBeDefined();
    expect(secondModel).toBeDefined();
    firstModel!.input.push("image");
    firstModel!.cost.input = 42;
    expect(secondModel!.input).toEqual(["text"]);
    expect(secondModel!.cost.input).toBe(0);
    expect(template.find("custom", "example-model")!.input).toEqual(["text"]);
    expect(template.find("custom", "example-model")!.cost.input).toBe(0);

    first.unregisterProvider("first-only");
    expect(first.find("custom", "example-model")).toBeDefined();
  });

  it("preserves models.json provider auth in a catalog fork", async () => {
    const modelsPath = writeModelsJson({
      providers: {
        custom: {
          baseUrl: "https://models.example/v1",
          api: "openai-responses",
          apiKey: "test-token-placeholder",
          models: [{ id: "example-model" }],
        },
      },
    });
    const template = ModelRegistry.create(AuthStorage.inMemory(), modelsPath);
    const fork = template.fork(AuthStorage.inMemory());
    const model = fork.find("custom", "example-model");

    expect(model).toBeDefined();
    await expect(fork.getApiKeyForProvider("custom")).resolves.toBe("test-token-placeholder");
    await expect(fork.getApiKeyAndHeaders(model!)).resolves.toEqual({
      ok: true,
      apiKey: "test-token-placeholder",
      headers: undefined,
    });
  });

  it("does not restore a source provider after unregistering it from a fork", () => {
    const template = ModelRegistry.inMemory(AuthStorage.inMemory());
    template.registerProvider("template-only", oauthProviderConfig("Template only", "template"));
    const forkAuth = AuthStorage.inMemory();
    const fork = template.fork(forkAuth);

    expect(forkAuth.getOAuthProviders().map((provider) => provider.id)).toContain("template-only");
    fork.unregisterProvider("template-only");
    expect(forkAuth.getOAuthProviders().map((provider) => provider.id)).not.toContain(
      "template-only",
    );
  });

  it("forks the latest base catalog after the source reloads", () => {
    const modelsPath = writeModelsJson({
      providers: {
        custom: {
          baseUrl: "https://models.example/v1",
          api: "openai-responses",
          models: [{ id: "before-reload" }],
        },
      },
    });
    const source = ModelRegistry.create(AuthStorage.inMemory(), modelsPath);
    writeFileSync(
      modelsPath,
      JSON.stringify({
        providers: {
          custom: {
            baseUrl: "https://models.example/v1",
            api: "openai-responses",
            models: [{ id: "after-reload" }],
          },
        },
      }),
      "utf-8",
    );

    source.refresh();
    const fork = source.fork(AuthStorage.inMemory());

    expect(fork.find("custom", "before-reload")).toBeUndefined();
    expect(fork.find("custom", "after-reload")).toBeDefined();
  });

  it.each(["persisted", "registered"] as const)("preserves %s prompt budgets", (source) => {
    // Synthetic providers deliberately share an id but not a prompt budget.
    // Native window and output capacity must remain separate from that budget.
    const providers: Record<string, ProviderConfigInput> = Object.fromEntries(
      (
        [
          ["fixture-primary", 1_000_000, 872_000],
          ["fixture-secondary", 1_050_000, 922_000],
        ] as const
      ).map(([provider, contextWindow, contextTokens]) => [
        provider,
        {
          api: "openai-responses",
          baseUrl: "https://models.example/v1",
          models: [
            {
              id: "shared-model",
              name: "Shared model",
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow,
              contextTokens,
              maxTokens: 128_000,
            },
          ],
        },
      ]),
    );
    const registry =
      source === "persisted"
        ? ModelRegistry.create(AuthStorage.inMemory(), writeModelsJson({ providers }))
        : ModelRegistry.inMemory(AuthStorage.inMemory());
    if (source === "registered") {
      for (const [provider, config] of Object.entries(providers)) {
        registry.registerProvider(provider, config);
      }
    }
    expect(registry.getError()).toBeUndefined();
    for (const candidate of [registry, registry.fork(AuthStorage.inMemory())]) {
      for (const [provider, config] of Object.entries(providers)) {
        expect(candidate.find(provider, "shared-model")).toMatchObject(config.models![0]!);
      }
    }
  });

  it("uses stored auth for dynamically registered provider models", () => {
    const authStorage = AuthStorage.inMemory({
      custom: { type: "api_key", key: "test-token-placeholder" },
    });
    const registry = ModelRegistry.inMemory(authStorage);

    registry.registerProvider("custom", {
      baseUrl: "https://models.example/v1",
      api: "openai-responses",
      models: [
        {
          id: "example-model",
          name: "Example Model",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128_000,
          maxTokens: 16_384,
        },
      ],
    });

    expect(registry.getAvailable().map((model) => model.id)).toEqual(["example-model"]);
    expect(registry.find("custom", "example-model")?.contextTokens).toBeUndefined();
  });

  it("automatically migrates released provider models before the first registry load", async () => {
    // A synthetic provider keeps host credentials out of this migration-only fixture.
    const providerId = "migrated-catalog-provider";
    const modelsPath = writeModelsJson({ providers: {} });
    const agentDir = dirname(modelsPath);
    const catalogPath = join(agentDir, "plugins", "zai", PLUGIN_MODEL_CATALOG_FILE);
    const contents = JSON.stringify({
      generatedBy: PLUGIN_MODEL_CATALOG_GENERATED_BY,
      providers: {
        [providerId]: {
          baseUrl: "https://api.z.ai/api/paas/v4",
          api: "openai-completions",
          apiKey: "released-zai-provider-test-key",
          models: [{ id: "glm-5.1", name: "GLM 5.1" }],
        },
      },
    });
    mkdirSync(dirname(catalogPath), { recursive: true });
    writeFileSync(catalogPath, contents, "utf8");

    const registry = ModelRegistry.create(AuthStorage.inMemory(), modelsPath, {
      pluginMetadataSnapshot: pluginOwnerSnapshot(providerId, "zai"),
    });

    expect(registry.getError()).toBeUndefined();
    expect(registry.find(providerId, "glm-5.1")?.name).toBe("GLM 5.1");
    await expect(registry.getApiKeyForProvider(providerId)).resolves.toBe(
      "released-zai-provider-test-key",
    );
    expect(listPersistedPluginModelCatalogs(agentDir)).toEqual([{ pluginId: "zai", contents }]);
    expect(existsSync(catalogPath)).toBe(false);
  });

  it("loads provider models from the SQLite-backed generated plugin catalog", () => {
    const modelsPath = writeModelsJsonWithPluginCatalog({
      root: { providers: {} },
      pluginRelativePath: join("plugins", "zai", PLUGIN_MODEL_CATALOG_FILE),
      pluginCatalog: {
        generatedBy: PLUGIN_MODEL_CATALOG_GENERATED_BY,
        providers: {
          zai: {
            baseUrl: "https://api.z.ai/api/paas/v4",
            api: "openai-completions",
            apiKey: "ZAI_API_KEY",
            models: [{ id: "glm-5.1", name: "GLM 5.1" }],
          },
        },
      },
    });

    const registry = ModelRegistry.create(
      AuthStorage.inMemory({ zai: { type: "api_key", key: "sk-test" } }),
      modelsPath,
      { pluginMetadataSnapshot: pluginOwnerSnapshot("zai", "zai") },
    );

    expect(registry.getError()).toBeUndefined();
    expect(registry.find("zai", "glm-5.1")?.name).toBe("GLM 5.1");
  });

  it("can parse authored models without opening generated plugin catalogs", () => {
    const modelsPath = writeModelsJsonWithPluginCatalog({
      root: {
        providers: {
          custom: {
            baseUrl: "https://models.example/v1",
            api: "openai-completions",
            models: [{ id: "authored-model", name: "Authored Model" }],
          },
        },
      },
      pluginRelativePath: join("plugins", "zai", PLUGIN_MODEL_CATALOG_FILE),
      pluginCatalog: {
        generatedBy: PLUGIN_MODEL_CATALOG_GENERATED_BY,
        providers: {
          zai: {
            baseUrl: "https://api.z.ai/api/paas/v4",
            api: "openai-completions",
            models: [{ id: "glm-5.1", name: "GLM 5.1" }],
          },
        },
      },
    });

    const registry = ModelRegistry.create(AuthStorage.inMemory(), modelsPath, {
      includePluginCatalogs: false,
      pluginMetadataSnapshot: pluginOwnerSnapshot("zai", "zai"),
    });

    expect(registry.find("custom", "authored-model")?.name).toBe("Authored Model");
    expect(registry.find("zai", "glm-5.1")).toBeUndefined();
  });

  it("can parse a lifecycle-captured models.json source without rereading the path", () => {
    const modelsPath = writeModelsJson({ providers: {} });
    writeFileSync(modelsPath, "not valid json");
    const captured = JSON.stringify({
      providers: {
        custom: {
          baseUrl: "https://models.example/v1",
          api: "openai-completions",
          models: [{ id: "captured-model", name: "Captured Model" }],
        },
      },
    });

    const registry = ModelRegistry.create(AuthStorage.inMemory(), modelsPath, {
      includePluginCatalogs: false,
      modelsJsonContents: captured,
    });

    expect(registry.getError()).toBeUndefined();
    expect(registry.find("custom", "captured-model")?.name).toBe("Captured Model");
  });

  it("loads only lifecycle-captured generated catalogs when the root catalog is absent", () => {
    const modelsPath = writeModelsJson({ providers: {} });
    rmSync(modelsPath);
    const capturedCatalog = {
      pluginId: "zai",
      contents: JSON.stringify({
        generatedBy: PLUGIN_MODEL_CATALOG_GENERATED_BY,
        providers: {
          zai: {
            baseUrl: "https://api.z.ai/api/paas/v4",
            api: "openai-completions",
            models: [{ id: "glm-5.1", name: "GLM 5.1" }],
          },
        },
      }),
    };

    const pluginMetadataSnapshot = pluginOwnerSnapshotEntries([
      { providerId: "zai", pluginId: "zai" },
      { providerId: "other", pluginId: "other" },
    ]);
    const registry = ModelRegistry.create(AuthStorage.inMemory(), modelsPath, {
      includePluginCatalogs: true,
      modelsJsonContents: null,
      pluginCatalogs: [capturedCatalog],
      pluginMetadataSnapshot,
    });
    const fork = registry.fork(AuthStorage.inMemory());

    expect(registry.getError()).toBeUndefined();
    expect(registry.find("zai", "glm-5.1")?.name).toBe("GLM 5.1");
    expect(registry.find("other", "unrelated-model")).toBeUndefined();
    expect(registry.getProviderMetadataOwners()).toBe(pluginMetadataSnapshot.owners);
    expect(fork.getProviderMetadataOwners()).toBe(pluginMetadataSnapshot.owners);
  });

  it("reports an unreadable legacy catalog while preserving healthy provider models", () => {
    if (process.getuid?.() === 0) {
      return;
    }
    const modelsPath = writeModelsJsonWithPluginCatalog({
      root: {
        providers: {
          custom: {
            baseUrl: "https://models.example/v1",
            api: "openai-completions",
            apiKey: "authored-provider-test-key",
            models: [{ id: "authored-model", name: "Authored Model" }],
          },
        },
      },
      pluginRelativePath: join("plugins", "anthropic", PLUGIN_MODEL_CATALOG_FILE),
      pluginCatalog: {
        generatedBy: PLUGIN_MODEL_CATALOG_GENERATED_BY,
        providers: {
          anthropic: {
            baseUrl: "https://anthropic.example/v1",
            api: "anthropic-messages",
            apiKey: "healthy-provider-test-key",
            models: [{ id: "healthy-model", name: "Healthy Model" }],
          },
        },
      },
    });
    const sourcePath = join(dirname(modelsPath), "plugins", "zai", PLUGIN_MODEL_CATALOG_FILE);
    mkdirSync(dirname(sourcePath), { recursive: true });
    writeFileSync(
      sourcePath,
      JSON.stringify({
        generatedBy: PLUGIN_MODEL_CATALOG_GENERATED_BY,
        providers: { zai: { apiKey: "unreadable-released-provider-test-key" } },
      }),
    );
    chmodSync(sourcePath, 0o000);

    try {
      const registry = ModelRegistry.create(AuthStorage.inMemory(), modelsPath, {
        pluginMetadataSnapshot: pluginOwnerSnapshotEntries([
          { providerId: "anthropic", pluginId: "anthropic" },
          { providerId: "zai", pluginId: "zai" },
        ]),
      });

      expect(registry.getError()).toContain("Could not read legacy provider catalog");
      expect(registry.find("custom", "authored-model")?.name).toBe("Authored Model");
      expect(registry.find("anthropic", "healthy-model")?.name).toBe("Healthy Model");
      expect(existsSync(sourcePath)).toBe(true);
    } finally {
      chmodSync(sourcePath, 0o600);
    }
  });
});
