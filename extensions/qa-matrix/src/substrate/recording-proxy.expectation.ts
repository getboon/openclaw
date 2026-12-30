// Qa Matrix plugin module derives per-scenario route/state expectations from recorded exchanges.
import type { MatrixQaBodyShape } from "./recording-proxy.body-shape.js";

export type MatrixQaStateFamily = "backup" | "device" | "key" | "media" | "sync-token";

export type MatrixQaRouteExpectation = {
  count: number;
  method: string;
  route: string;
  statuses: number[];
};

export type MatrixQaOrderingExpectation = {
  categories: MatrixQaStateFamily[];
  count: number;
  method: string;
  requestBody: MatrixQaBodyShape;
  responseBody: MatrixQaBodyShape;
  route: string;
  status: number;
};

export type MatrixQaScenarioRouteStateExpectation = {
  errors: Array<{
    errcode?: string;
    method: string;
    route: string;
    status: number;
  }>;
  ordering: MatrixQaOrderingExpectation[];
  retries: Array<{
    attempts: number;
    kind: "retry";
    method: string;
    route: string;
    statuses: number[];
  }>;
  routes: MatrixQaRouteExpectation[];
  state: Record<MatrixQaStateFamily, string[]>;
  syncTokens: {
    continuityObserved: boolean;
    incrementalRequests: number;
    initialRequests: number;
    responseTokens: number;
  };
};

export type MatrixQaRecordedExchange = {
  categories: MatrixQaStateFamily[];
  request: {
    body: MatrixQaBodyShape;
    method: string;
    query: Record<string, string>;
    route: string;
  };
  response: {
    body: MatrixQaBodyShape;
    errcode?: string;
    status: number;
  };
  scenarioId: string;
  sequence: number;
  sync?: {
    continuity?: boolean;
    nextBatch?: string;
    since?: string;
  };
};

export type MatrixQaInternalRecordedExchange = MatrixQaRecordedExchange & {
  operationFingerprint: string;
};

export function resolveStateFamilies(params: {
  requestFields: string[];
  responseFields: string[];
  route: string;
}) {
  const fields = [...params.requestFields, ...params.responseFields].join(" ").toLowerCase();
  const route = params.route.toLowerCase();
  const families = new Set<MatrixQaStateFamily>();
  if (route.includes("/sync")) {
    families.add("sync-token");
  }
  if (route.includes("/room_keys/") || fields.includes("backup")) {
    families.add("backup");
  }
  if (route.includes("/account_data/m.megolm_backup.")) {
    families.add("backup");
  }
  if (
    route.includes("/keys/") ||
    route.includes("/sendtodevice/") ||
    route.includes("/account_data/m.cross_signing.") ||
    route.includes("/account_data/m.secret_storage.") ||
    fields.includes("one_time_key") ||
    fields.includes("device_one_time_keys_count") ||
    fields.includes("device_unused_fallback_key_types") ||
    fields.includes("device_keys") ||
    fields.includes("session_data")
  ) {
    families.add("key");
  }
  if (
    route.includes("/devices") ||
    fields.includes("device_id") ||
    fields.includes("device_lists")
  ) {
    families.add("device");
  }
  if (route.includes("/media/") || fields.includes("content_uri") || fields.includes("mimetype")) {
    families.add("media");
  }
  return [...families].toSorted();
}

export function buildExpectation(
  records: MatrixQaInternalRecordedExchange[],
): MatrixQaScenarioRouteStateExpectation {
  const orderedRecords = records.toSorted((left, right) => left.sequence - right.sequence);
  const routeGroups = new Map<string, MatrixQaRouteExpectation>();
  const ordering: MatrixQaOrderingExpectation[] = [];
  const state = {
    backup: new Set<string>(),
    device: new Set<string>(),
    key: new Set<string>(),
    media: new Set<string>(),
    "sync-token": new Set<string>(),
  } satisfies Record<MatrixQaStateFamily, Set<string>>;

  for (const record of orderedRecords) {
    const routeKey = `${record.request.method} ${record.request.route}`;
    const route = routeGroups.get(routeKey) ?? {
      count: 0,
      method: record.request.method,
      route: record.request.route,
      statuses: [],
    };
    route.count += 1;
    if (!route.statuses.includes(record.response.status)) {
      route.statuses.push(record.response.status);
      route.statuses.sort((left, right) => left - right);
    }
    routeGroups.set(routeKey, route);
    for (const category of record.categories) {
      state[category].add(record.request.route);
    }
    const previous = ordering.at(-1);
    if (
      previous?.method === record.request.method &&
      previous.route === record.request.route &&
      previous.status === record.response.status &&
      JSON.stringify(previous.requestBody) === JSON.stringify(record.request.body) &&
      JSON.stringify(previous.responseBody) === JSON.stringify(record.response.body) &&
      previous.categories.join("\0") === record.categories.join("\0")
    ) {
      previous.count += 1;
    } else {
      ordering.push({
        categories: record.categories,
        count: 1,
        method: record.request.method,
        requestBody: record.request.body,
        responseBody: record.response.body,
        route: record.request.route,
        status: record.response.status,
      });
    }
  }

  const routes = [...routeGroups.values()].toSorted((left, right) =>
    `${left.method} ${left.route}`.localeCompare(`${right.method} ${right.route}`),
  );
  const retries: MatrixQaScenarioRouteStateExpectation["retries"] = [];
  const adjacentOperationRuns: MatrixQaInternalRecordedExchange[][] = [];
  for (const record of orderedRecords) {
    const currentRun = adjacentOperationRuns.at(-1);
    if (currentRun?.[0]?.operationFingerprint === record.operationFingerprint) {
      currentRun.push(record);
    } else {
      adjacentOperationRuns.push([record]);
    }
  }
  for (const attempts of adjacentOperationRuns) {
    if (attempts[0]?.request.route.endsWith("/sync")) {
      continue;
    }
    for (let index = 0; index < attempts.length; index += 1) {
      const first = attempts[index];
      if (!first || first.response.status < 400) {
        continue;
      }
      const recoveryOffset = attempts
        .slice(index + 1)
        .findIndex((attempt) => attempt.response.status < 400);
      const retryEndIndex = recoveryOffset < 0 ? attempts.length : index + recoveryOffset + 2;
      const retryAttempts = attempts.slice(index, retryEndIndex);
      if (retryAttempts.length < 2) {
        continue;
      }
      retries.push({
        attempts: retryAttempts.length,
        kind: "retry",
        method: first.request.method,
        route: first.request.route,
        statuses: retryAttempts.map((attempt) => attempt.response.status),
      });
      index = retryEndIndex - 1;
    }
  }
  const incrementalSyncRecords = orderedRecords.filter(
    (record) => record.sync?.since !== undefined,
  );
  return {
    errors: orderedRecords
      .filter((record) => record.response.status >= 400)
      .map((record) => {
        const error: MatrixQaScenarioRouteStateExpectation["errors"][number] = {
          method: record.request.method,
          route: record.request.route,
          status: record.response.status,
        };
        if (record.response.errcode) {
          error.errcode = record.response.errcode;
        }
        return error;
      }),
    ordering,
    retries,
    routes,
    state: Object.fromEntries(
      Object.entries(state).map(([key, values]) => [key, [...values].toSorted()]),
    ) as Record<MatrixQaStateFamily, string[]>, // SAFETY: state's keys are exhaustively the MatrixQaStateFamily union per its `satisfies` constraint above; Object.entries/fromEntries just widen the key type to string along the way.
    syncTokens: {
      continuityObserved:
        incrementalSyncRecords.length > 0 &&
        incrementalSyncRecords.every((record) => record.sync?.continuity === true),
      incrementalRequests: incrementalSyncRecords.length,
      initialRequests: orderedRecords.filter(
        (record) => record.categories.includes("sync-token") && record.sync?.since === undefined,
      ).length,
      responseTokens: orderedRecords.filter((record) => record.sync?.nextBatch !== undefined)
        .length,
    },
  };
}
