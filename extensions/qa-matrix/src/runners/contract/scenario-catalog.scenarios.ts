// Qa Matrix plugin module implements scenario catalog scenarios behavior.
import { MATRIX_QA_E2EE_SCENARIOS } from "./scenario-catalog.e2ee-scenarios.js";
import { MATRIX_QA_TRANSPORT_SCENARIOS } from "./scenario-catalog.transport-scenarios.js";
import type { MatrixQaScenarioDefinition } from "./scenario-catalog.types.js";

export const MATRIX_QA_SCENARIOS: MatrixQaScenarioDefinition[] = [
  ...MATRIX_QA_TRANSPORT_SCENARIOS,
  ...MATRIX_QA_E2EE_SCENARIOS,
];
