// Qa Matrix plugin module implements scenario catalog behavior.
export {
  MATRIX_QA_STANDARD_SCENARIO_IDS,
  findMatrixQaScenarios,
  matrixQaProfileTesting,
} from "./scenario-catalog.profiles.js";
export { MATRIX_QA_SCENARIOS } from "./scenario-catalog.scenarios.js";
export {
  MATRIX_QA_BLOCK_ROOM_KEY,
  MATRIX_QA_BOT_DM_ROOM_KEY,
  MATRIX_QA_DRIVER_DM_ROOM_KEY,
  MATRIX_QA_DRIVER_DM_SHARED_ROOM_KEY,
  MATRIX_QA_E2EE_VERIFICATION_DM_ROOM_KEY,
  MATRIX_QA_HOMESERVER_ROOM_KEY,
  MATRIX_QA_MEDIA_ROOM_KEY,
  MATRIX_QA_MEMBERSHIP_ROOM_KEY,
  MATRIX_QA_RESTART_ROOM_KEY,
  MATRIX_QA_SECONDARY_ROOM_KEY,
  MATRIX_QA_STALE_SYNC_ROOM_KEY,
  buildMatrixQaE2eeScenarioRoomKey,
  buildMatrixQaTopologyForScenarios,
  resolveMatrixQaScenarioRoomId,
} from "./scenario-catalog.topology.js";
export type {
  MatrixQaE2eeScenarioId,
  MatrixQaScenarioDefinition,
} from "./scenario-catalog.types.js";
