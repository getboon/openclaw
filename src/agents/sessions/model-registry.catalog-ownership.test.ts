// Model registry tests cover SQLite-cached plugin catalog provenance/repair,
// lifecycle-captured catalogs, and OAuth/API provider ownership isolation
// across registries. models.json auth modes, header precedence, catalog
// forking, and prompt-budget persistence live in model-registry.test.ts.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getApiProvider } from "@openclaw/ai/internal/runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  loadPersistedPluginModelCatalogs,
  PLUGIN_MODEL_CATALOG_GENERATED_BY,
  replacePersistedPluginModelCatalogs,
} from "../plugin-model-catalog.js";
import { AuthStorage } from "./auth-storage.js";
import { getModelRegistryRuntime } from "./model-registry-runtime.js";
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
  it("keeps authored provider models available when the plugin catalog database is corrupt", () => {
    const modelsPath = writeModelsJson({
      providers: {
        custom: {
          baseUrl: "https://models.example/v1",
          api: "openai-completions",
          apiKey: "authored-provider-test-key",
          models: [{ id: "authored-model", name: "Authored Model" }],
        },
      },
    });
    writeFileSync(join(dirname(modelsPath), "openclaw-agent.sqlite"), "not a SQLite database");

    const registry = ModelRegistry.create(AuthStorage.inMemory(), modelsPath);

    expect(registry.find("custom", "authored-model")?.name).toBe("Authored Model");
    expect(registry.getError()).toContain("Failed to load generated plugin model catalogs");
  });

  it("tracks explicit max-token provenance across authored and generated catalogs", () => {
    const modelsPath = writeModelsJsonWithPluginCatalog({
      root: {
        providers: {
          custom: {
            baseUrl: "https://models.example/v1",
            api: "openai-completions",
            models: [{ id: "authored-model", maxTokens: 2_048 }],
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
            models: [{ id: "catalog-model", maxTokens: 32_768 }],
          },
        },
      },
    });

    const registry = ModelRegistry.create(AuthStorage.inMemory(), modelsPath, {
      pluginMetadataSnapshot: pluginOwnerSnapshot("zai", "zai"),
    });

    expect(registry.find("custom", "authored-model")).toMatchObject({
      maxTokens: 2_048,
      maxTokensSource: "configured",
    });
    expect(registry.find("zai", "catalog-model")).toMatchObject({
      maxTokens: 32_768,
      maxTokensSource: "discovered",
    });
  });

  it("preserves response-model temperature compatibility from generated catalogs", () => {
    const modelsPath = writeModelsJsonWithPluginCatalog({
      root: { providers: {} },
      pluginRelativePath: join("plugins", "openai", PLUGIN_MODEL_CATALOG_FILE),
      pluginCatalog: {
        generatedBy: PLUGIN_MODEL_CATALOG_GENERATED_BY,
        providers: {
          openai: {
            baseUrl: "https://api.openai.com/v1",
            api: "openai-responses",
            apiKey: "test-token-placeholder",
            models: [
              {
                id: "gpt-5.6-luna",
                name: "GPT-5.6 Luna",
                compat: { supportsTemperature: false },
              },
            ],
          },
        },
      },
    });

    const registry = ModelRegistry.create(
      AuthStorage.inMemory({ openai: { type: "api_key", key: "test-token-placeholder" } }),
      modelsPath,
      { pluginMetadataSnapshot: pluginOwnerSnapshot("openai", "openai") },
    );

    expect(registry.getError()).toBeUndefined();
    expect(registry.find("openai", "gpt-5.6-luna")?.compat).toMatchObject({
      supportsTemperature: false,
    });
  });

  it("preserves response-model instructions compatibility from generated catalogs", () => {
    const modelsPath = writeModelsJsonWithPluginCatalog({
      root: { providers: {} },
      pluginRelativePath: join("plugins", "openai", PLUGIN_MODEL_CATALOG_FILE),
      pluginCatalog: {
        generatedBy: PLUGIN_MODEL_CATALOG_GENERATED_BY,
        providers: {
          openai: {
            baseUrl: "https://proxy.example.com/v1",
            api: "openai-responses",
            apiKey: "test-token-placeholder",
            models: [
              {
                id: "custom-model",
                name: "Custom Model",
                compat: { supportsInstructions: false },
              },
            ],
          },
        },
      },
    });

    const registry = ModelRegistry.create(
      AuthStorage.inMemory({ openai: { type: "api_key", key: "test-token-placeholder" } }),
      modelsPath,
      { pluginMetadataSnapshot: pluginOwnerSnapshot("openai", "openai") },
    );

    expect(registry.getError()).toBeUndefined();
    expect(registry.find("openai", "custom-model")?.compat).toMatchObject({
      supportsInstructions: false,
    });
  });

  it("loads richer generated catalog metadata without widening runtime inputs", () => {
    // Generated catalogs can report video/audio support. Keep those rows while
    // projecting their metadata to the runtime execution contract.
    const modelsPath = writeModelsJsonWithPluginCatalogs({
      root: { providers: {} },
      pluginCatalogs: [
        {
          pluginRelativePath: join("plugins", "minimax", PLUGIN_MODEL_CATALOG_FILE),
          pluginCatalog: {
            generatedBy: PLUGIN_MODEL_CATALOG_GENERATED_BY,
            providers: {
              minimax: {
                baseUrl: "https://api.minimaxi.com/v1",
                api: "openai-completions",
                apiKey: "MINIMAX_API_KEY",
                models: [{ id: "MiniMax-M3", input: ["text", "image", "video"] }],
              },
            },
          },
        },
        {
          pluginRelativePath: join("plugins", "nvidia", PLUGIN_MODEL_CATALOG_FILE),
          pluginCatalog: {
            generatedBy: PLUGIN_MODEL_CATALOG_GENERATED_BY,
            providers: {
              nvidia: {
                baseUrl: "https://integrate.api.nvidia.com/v1",
                api: "openai-completions",
                apiKey: "NVIDIA_API_KEY",
                models: [
                  {
                    id: "microsoft/phi-4-multimodal-instruct",
                    input: ["text", "image", "audio"],
                  },
                  { id: "audio-only", input: ["audio"] },
                  { id: "explicit-empty", input: [] },
                ],
              },
            },
          },
        },
      ],
    });

    const registry = ModelRegistry.create(
      AuthStorage.inMemory({
        minimax: { type: "api_key", key: "sk-minimax" },
        nvidia: { type: "api_key", key: "sk-nvidia" },
      }),
      modelsPath,
      {
        pluginMetadataSnapshot: pluginOwnerSnapshotEntries([
          { providerId: "minimax", pluginId: "minimax" },
          { providerId: "nvidia", pluginId: "nvidia" },
        ]),
      },
    );

    expect(registry.getError()).toBeUndefined();
    expect(registry.find("minimax", "MiniMax-M3")?.input).toEqual(["text", "image"]);
    expect(registry.find("nvidia", "microsoft/phi-4-multimodal-instruct")?.input).toEqual([
      "text",
      "image",
    ]);
    expect(registry.find("nvidia", "audio-only")).toBeUndefined();
    expect(registry.find("nvidia", "explicit-empty")?.input).toEqual([]);
    const availableRefs = registry.getAvailable().map((model) => `${model.provider}/${model.id}`);
    expect(availableRefs).not.toContain("nvidia/audio-only");
    expect(availableRefs).toContain("nvidia/explicit-empty");
  });

  it.each(["persisted", "captured"] as const)(
    "isolates invalid %s plugin catalogs from valid models",
    (source) => {
      const modelsPath = writeModelsJsonWithPluginCatalogs({
        root: {
          providers: {
            custom: {
              baseUrl: "https://models.example/v1",
              api: "openai-responses",
              apiKey: "CUSTOM_API_KEY",
              models: [{ id: "root-model", name: "Root Model" }],
            },
          },
        },
        pluginCatalogs: [
          {
            pluginRelativePath: join("plugins", "google", PLUGIN_MODEL_CATALOG_FILE),
            pluginCatalog: {
              generatedBy: PLUGIN_MODEL_CATALOG_GENERATED_BY,
              providers: {
                "google-vertex": {
                  baseUrl: "https://us-central1-aiplatform.googleapis.com/v1",
                  api: "google-vertex",
                  apiKey: "GOOGLE_API_KEY",
                  models: [
                    {
                      id: "gemini-3.1-pro-preview",
                      name: "Gemini 3.1 Pro",
                      contextWindow: 0,
                    },
                  ],
                },
              },
            },
          },
          {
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
          },
        ],
      });

      const registry = ModelRegistry.create(AuthStorage.inMemory(), modelsPath, {
        ...(source === "captured"
          ? { pluginCatalogs: listPersistedPluginModelCatalogs(dirname(modelsPath)) }
          : {}),
        pluginMetadataSnapshot: pluginOwnerSnapshotEntries([
          { providerId: "google-vertex", pluginId: "google" },
          { providerId: "zai", pluginId: "zai" },
        ]),
      });

      expect(registry.getError()).toContain(
        "Provider google-vertex, model gemini-3.1-pro-preview: invalid contextWindow",
      );
      expect(registry.find("custom", "root-model")?.name).toBe("Root Model");
      expect(registry.find("zai", "glm-5.1")?.name).toBe("GLM 5.1");
      expect(registry.find("google-vertex", "gemini-3.1-pro-preview")).toBeUndefined();
    },
  );

  it("repairs missing-api generated rows before repeated registry loads", () => {
    const modelsPath = writeModelsJsonWithPluginCatalogs({
      root: { providers: {} },
      pluginCatalogs: [
        {
          pluginRelativePath: join("plugins", "nvidia", PLUGIN_MODEL_CATALOG_FILE),
          pluginCatalog: {
            generatedBy: PLUGIN_MODEL_CATALOG_GENERATED_BY,
            providers: {
              nvidia: {
                baseUrl: "https://integrate.api.nvidia.com/v1",
                apiKey: "NVIDIA_API_KEY",
                models: [
                  {
                    id: "meta-llama/llama-3.3-70b-instruct",
                    name: "Llama 3.3 70B Instruct",
                  },
                ],
              },
            },
          },
        },
        {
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
        },
      ],
    });
    const snapshot = pluginOwnerSnapshotEntries([
      { providerId: "nvidia", pluginId: "nvidia" },
      { providerId: "zai", pluginId: "zai" },
    ]);
    const before = listPersistedPluginModelCatalogs(dirname(modelsPath));

    const errors = Array.from({ length: 3 }, () => {
      const registry = ModelRegistry.create(AuthStorage.inMemory(), modelsPath, {
        pluginMetadataSnapshot: snapshot,
      });
      expect(registry.find("nvidia", "meta-llama/llama-3.3-70b-instruct")).toBeUndefined();
      expect(registry.find("zai", "glm-5.1")?.name).toBe("GLM 5.1");
      return registry.getError();
    });

    expect(errors).toEqual([undefined, undefined, undefined]);
    expect(listPersistedPluginModelCatalogs(dirname(modelsPath))).toEqual(before);
  });

  it("preserves model params from SQLite-cached plugin catalogs", () => {
    const modelsPath = writeModelsJsonWithPluginCatalog({
      root: { providers: {} },
      pluginRelativePath: join("plugins", "amazon-bedrock", PLUGIN_MODEL_CATALOG_FILE),
      pluginCatalog: {
        generatedBy: PLUGIN_MODEL_CATALOG_GENERATED_BY,
        providers: {
          "amazon-bedrock": {
            baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
            api: "bedrock-converse-stream",
            auth: "aws-sdk",
            models: [
              {
                id: "company-fable",
                name: "Company Fable",
                params: { canonicalModelId: "claude-fable-5" },
              },
            ],
          },
        },
      },
    });

    const registry = ModelRegistry.create(AuthStorage.inMemory(), modelsPath, {
      pluginMetadataSnapshot: pluginOwnerSnapshot("amazon-bedrock", "amazon-bedrock"),
    });

    expect(registry.getError()).toBeUndefined();
    expect(registry.find("amazon-bedrock", "company-fable")?.params).toEqual({
      canonicalModelId: "claude-fable-5",
    });
  });

  it("ignores non-generated SQLite plugin catalog entries", () => {
    // Plugin catalogs are codegen artifacts; unmarked lookalikes must
    // not extend the provider registry.
    const modelsPath = writeModelsJsonWithPluginCatalog({
      root: { providers: {} },
      pluginRelativePath: join("plugins", "zai", PLUGIN_MODEL_CATALOG_FILE),
      pluginCatalog: {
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
    );

    expect(registry.getError()).toBeUndefined();
    expect(registry.find("zai", "glm-5.1")).toBeUndefined();
  });

  it("ignores generated plugin catalog providers without current ownership", () => {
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
      { pluginMetadataSnapshot: pluginOwnerSnapshot("other", "other") },
    );

    expect(registry.getError()).toBeUndefined();
    expect(registry.find("zai", "glm-5.1")).toBeUndefined();
  });

  it("ignores generated plugin catalog providers owned by disabled plugins", () => {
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
      { pluginMetadataSnapshot: pluginOwnerSnapshot("zai", "zai", false) },
    );

    expect(registry.getError()).toBeUndefined();
    expect(registry.find("zai", "glm-5.1")).toBeUndefined();
  });
});

describe("ModelRegistry OAuth provider ownership", () => {
  it("keeps providers isolated when another registry refreshes", async () => {
    const sessionAAuth = AuthStorage.inMemory({
      "corporate-ai": {
        type: "oauth",
        access: "test-token-placeholder",
        refresh: "test-token-placeholder",
        expires: 0,
      },
    });
    const sessionA = ModelRegistry.inMemory(sessionAAuth);
    sessionA.registerProvider("corporate-ai", oauthProviderConfig("Corporate AI", "corporate"));

    const sessionBAuth = AuthStorage.inMemory();
    const sessionB = ModelRegistry.inMemory(sessionBAuth);
    sessionB.registerProvider("team-proxy", oauthProviderConfig("Team Proxy", "team"));

    expect(sessionAAuth.getOAuthProviders().map((provider) => provider.id)).toContain(
      "corporate-ai",
    );
    await expect(sessionA.getApiKeyForProvider("corporate-ai")).resolves.toBe(
      "corporate:test-token-placeholder",
    );

    sessionB.unregisterProvider("team-proxy");

    expect(sessionBAuth.getOAuthProviders().map((provider) => provider.id)).not.toContain(
      "team-proxy",
    );
    expect(sessionAAuth.getOAuthProviders().map((provider) => provider.id)).toContain(
      "corporate-ai",
    );
    await expect(sessionA.getApiKeyForProvider("corporate-ai")).resolves.toBe(
      "corporate:test-token-placeholder",
    );
  });

  it("keeps a built-in override local to its registry", () => {
    const sessionAAuth = AuthStorage.inMemory();
    const sessionA = ModelRegistry.inMemory(sessionAAuth);
    sessionA.registerProvider("anthropic", oauthProviderConfig("Corporate Anthropic", "corp"));

    const sessionBAuth = AuthStorage.inMemory();

    expect(
      sessionAAuth.getOAuthProviders().find((provider) => provider.id === "anthropic")?.name,
    ).toBe("Corporate Anthropic");
    expect(
      sessionBAuth.getOAuthProviders().find((provider) => provider.id === "anthropic")?.name,
    ).toBe("Anthropic (Claude Pro/Max)");
  });
});

describe("ModelRegistry API provider ownership", () => {
  it("rebuilds built-ins and lifecycle stream registrations on registry refresh", () => {
    const sessionA = ModelRegistry.inMemory(AuthStorage.inMemory());
    const sessionB = ModelRegistry.inMemory(AuthStorage.inMemory());
    const streamA = vi.fn(() => ({}) as never);
    const streamB = vi.fn(() => ({}) as never);

    sessionA.registerProvider("session-a", {
      api: "test-session-api",
      streamSimple: streamA,
    });
    sessionB.registerProvider("session-b", {
      api: "test-session-api",
      streamSimple: streamB,
    });
    const runtimeA = getModelRegistryRuntime(sessionA);
    const runtimeB = getModelRegistryRuntime(sessionB);

    sessionB.refresh();

    expect(runtimeB.apiRegistry.getApiProvider("openai-responses")).toBeDefined();
    expect(runtimeA.apiRegistry.getApiProvider("test-session-api")?.streamSimple).not.toBe(
      runtimeB.apiRegistry.getApiProvider("test-session-api")?.streamSimple,
    );
    expect(getApiProvider("test-session-api")).toBeUndefined();

    sessionB.unregisterProvider("session-b");

    expect(runtimeA.apiRegistry.getApiProvider("test-session-api")).toBeDefined();
    expect(runtimeB.apiRegistry.getApiProvider("test-session-api")).toBeUndefined();
  });
});
