// Canonical file ownership for the non-isolated Gateway server Vitest project.
export const gatewayServerBackedHttpTestFiles = [
  "src/gateway/embeddings-http.test.ts",
  "src/gateway/models-http.test.ts",
  "src/gateway/openai-http.test.ts",
  "src/gateway/openresponses-http.test.ts",
  "src/gateway/probe.auth.integration.test.ts",
];

// Gateway method tests whose deep module mocks can be defeated by a neighbour's
// shared cache. These keep the shared methods runner but use a fresh module graph.
export const gatewayMethodsIsolatedTestFiles = [
  "src/gateway/server-methods/agent.test.ts",
  "src/gateway/server-methods/board.runtime-boundaries.test.ts",
  // Starts a real Gateway kernel and can hang (ENG-23886); a hung test body
  // never reaches its `finally` cleanup, so its Gateway's plugin-metadata
  // ownership is never released. In the shared non-isolated worker that
  // permanently stales every later file's plugin-manifest snapshot cache.
  "src/gateway/server-methods/chat.abort-live-proof.test.ts",
];

// Gateway server tests that replace a module the Gateway reaches only through
// re-exports. These need both a fresh graph and the plain Vitest runner.
export const gatewayServerIsolatedTestFiles = [
  "src/gateway/server.sessions.compaction-read-errors.test.ts",
];

export const gatewayServerExcludedTestFiles = [
  "src/gateway/gateway.test.ts",
  "src/gateway/server.startup-matrix-migration.integration.test.ts",
  "src/gateway/sessions-history-http.test.ts",
];

const gatewayServerBackedHttpTestFileSet = new Set(gatewayServerBackedHttpTestFiles);
const gatewayServerExcludedTestFileSet = new Set(gatewayServerExcludedTestFiles);
const gatewayServerIsolatedTestFileSet = new Set(gatewayServerIsolatedTestFiles);

export function isGatewayServerBackedHttpTestFile(file) {
  return gatewayServerBackedHttpTestFileSet.has(file.replaceAll("\\", "/"));
}

export function isGatewayServerTestFile(file) {
  const normalized = file.replaceAll("\\", "/");
  if (
    gatewayServerExcludedTestFileSet.has(normalized) ||
    gatewayServerIsolatedTestFileSet.has(normalized) ||
    normalized.startsWith("src/gateway/server-methods/") ||
    normalized.endsWith(".e2e.test.ts")
  ) {
    return false;
  }
  const basename = normalized.slice(normalized.lastIndexOf("/") + 1);
  return (
    isGatewayServerBackedHttpTestFile(normalized) ||
    (normalized.startsWith("src/gateway/") &&
      basename.includes("server") &&
      normalized.endsWith(".test.ts"))
  );
}
