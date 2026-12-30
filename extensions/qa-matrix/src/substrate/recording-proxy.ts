// Qa Matrix plugin module records redacted Matrix protocol behavior.
import { createHash } from "node:crypto";
import {
  startMatrixQaFaultProxy,
  type MatrixQaFaultProxyExchange,
  type MatrixQaFaultProxyObserver,
  type MatrixQaFaultProxyRule,
  type MatrixQaFaultProxyRuleHandle,
} from "./fault-proxy.js";
import {
  buildBodyShape,
  extractErrcode,
  extractNextBatch,
  extractStateFieldMarkers,
} from "./recording-proxy.body-shape.js";
import {
  buildExpectation,
  resolveStateFamilies,
  type MatrixQaInternalRecordedExchange,
  type MatrixQaRecordedExchange,
  type MatrixQaScenarioRouteStateExpectation,
} from "./recording-proxy.expectation.js";
import {
  buildRedactedQuery,
  normalizeMatrixQaRoute,
} from "./recording-proxy.route-normalization.js";

export { normalizeMatrixQaRoute };

const MATRIX_QA_RECORDING_PROFILE = "matrix-qa-v1";

export type { MatrixQaRecordedExchange };

type MatrixQaRouteStateManifest = {
  generatedAt: string;
  phases: Record<string, MatrixQaScenarioRouteStateExpectation>;
  profile: {
    derivedFrom: "observed-request-response-traffic";
    id: typeof MATRIX_QA_RECORDING_PROFILE;
  };
  requestedProfile: string;
  scenarios: Record<string, MatrixQaScenarioRouteStateExpectation>;
  substrate: {
    id: string;
    version: string;
  };
};

export type MatrixQaRecordingProxy = MatrixQaFaultProxyObserver & {
  baseUrl: string;
  buildManifest(params: {
    generatedAt?: string;
    requestedProfile: string;
    scenarioIds: string[];
    substrate: MatrixQaRouteStateManifest["substrate"];
  }): MatrixQaRouteStateManifest;
  installFaultRule(rule: MatrixQaFaultProxyRule): MatrixQaFaultProxyRuleHandle;
  records(): MatrixQaRecordedExchange[];
  setScenarioId(scenarioId: string): void;
  stop(): Promise<void>;
};

export async function startMatrixQaRecordingProxy(params: {
  targetBaseUrl: string;
}): Promise<MatrixQaRecordingProxy> {
  let scenarioId = "setup";
  let sequence = 0;
  const records: MatrixQaInternalRecordedExchange[] = [];
  const syncTokensByPrincipal = new Map<string, Map<string, string>>();
  const observer: Required<MatrixQaFaultProxyObserver> = {
    createExchangeContext: () => ({ scenarioId, sequence: ++sequence }),
    onExchange(exchange: MatrixQaFaultProxyExchange) {
      recordExchange(exchange);
    },
  };
  const recordExchange = (exchange: MatrixQaFaultProxyExchange) => {
    const context =
      typeof exchange.context === "object" && exchange.context !== null
        ? (exchange.context as { scenarioId?: unknown; sequence?: unknown })
        : undefined;
    const exchangeSequence = typeof context?.sequence === "number" ? context.sequence : ++sequence;
    const route = normalizeMatrixQaRoute(exchange.request.path);
    const exchangeScenarioId = route.endsWith("/sync")
      ? scenarioId
      : typeof context?.scenarioId === "string"
        ? context.scenarioId
        : "unattributed";
    const requestBody = buildBodyShape(exchange.request.body, exchange.request.headers, route);
    const responseBody = buildBodyShape(exchange.response.body, exchange.response.headers, route);
    const requestFields = extractStateFieldMarkers(exchange.request.body, exchange.request.headers);
    const responseFields = extractStateFieldMarkers(
      exchange.response.body,
      exchange.response.headers,
    );
    const syncPrincipal = exchange.request.bearerToken ?? "anonymous";
    const syncTokens = syncTokensByPrincipal.get(syncPrincipal) ?? new Map<string, string>();
    syncTokensByPrincipal.set(syncPrincipal, syncTokens);
    const sinceRaw = new URLSearchParams(exchange.request.search).get("since") ?? undefined;
    const since = sinceRaw ? (syncTokens.get(sinceRaw) ?? "sync-unknown") : undefined;
    const nextBatch = extractNextBatch(exchange.response.body, exchange.response.headers);
    if (nextBatch && !syncTokens.has(nextBatch)) {
      syncTokens.set(nextBatch, `sync-${syncTokens.size + 1}`);
    }
    const nextBatchAlias = nextBatch ? syncTokens.get(nextBatch) : undefined;
    const responseErrcode = extractErrcode(exchange.response.body, exchange.response.headers);
    const operationFingerprint = createHash("sha256")
      .update(exchange.request.method)
      .update("\0")
      .update(exchange.request.path)
      .update("\0")
      .update(exchange.request.search)
      .update("\0")
      .update(exchange.request.body)
      .update("\0")
      .update(exchange.request.bearerToken ?? "anonymous")
      .digest("hex");
    records.push({
      categories: resolveStateFamilies({ requestFields, responseFields, route }),
      request: {
        body: requestBody,
        method: exchange.request.method,
        query: buildRedactedQuery(exchange.request.search, syncTokens),
        route,
      },
      response: {
        body: responseBody,
        ...(responseErrcode ? { errcode: responseErrcode } : {}),
        status: exchange.response.status,
      },
      scenarioId: exchangeScenarioId,
      sequence: exchangeSequence,
      operationFingerprint,
      ...(route.endsWith("/sync")
        ? {
            sync: {
              ...(since ? { since } : {}),
              ...(nextBatchAlias ? { nextBatch: nextBatchAlias } : {}),
              ...(since && nextBatchAlias ? { continuity: since !== "sync-unknown" } : {}),
            },
          }
        : {}),
    });
  };
  const proxy = await startMatrixQaFaultProxy({
    targetBaseUrl: params.targetBaseUrl,
    rules: [],
    ...observer,
  });

  return {
    baseUrl: proxy.baseUrl,
    ...observer,
    buildManifest({ generatedAt, requestedProfile, scenarioIds, substrate }) {
      const selectedIds = new Set(scenarioIds);
      const byScenario = new Map<string, MatrixQaInternalRecordedExchange[]>();
      for (const record of records) {
        const entries = byScenario.get(record.scenarioId) ?? [];
        entries.push(record);
        byScenario.set(record.scenarioId, entries);
      }
      const scenarios = Object.fromEntries(
        scenarioIds.map((id) => [id, buildExpectation(byScenario.get(id) ?? [])]),
      );
      const phases = Object.fromEntries(
        [...byScenario.entries()]
          .filter(([id]) => !selectedIds.has(id))
          .toSorted(([left], [right]) => left.localeCompare(right))
          .map(([id, entries]) => [id, buildExpectation(entries)]),
      );
      return {
        generatedAt: generatedAt ?? new Date().toISOString(),
        phases,
        profile: {
          derivedFrom: "observed-request-response-traffic",
          id: MATRIX_QA_RECORDING_PROFILE,
        },
        requestedProfile,
        scenarios,
        substrate,
      };
    },
    installFaultRule: (rule) => proxy.installRule(rule),
    records: () =>
      structuredClone(
        records
          .toSorted((left, right) => left.sequence - right.sequence)
          .map(({ operationFingerprint: _operationFingerprint, ...record }) => record),
      ),
    setScenarioId(nextScenarioId) {
      scenarioId = nextScenarioId;
    },
    stop: () => proxy.stop(),
  };
}

export const testing = {
  buildExpectation,
  normalizeMatrixQaRoute,
};
export { testing as __testing };
