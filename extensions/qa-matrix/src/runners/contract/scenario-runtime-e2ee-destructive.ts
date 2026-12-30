// Qa Matrix plugin module implements scenario runtime e2ee destructive behavior.
import { findMatrixQaCliAccountRoot } from "./scenario-runtime-e2ee-destructive.account-state.js";

export {
  runMatrixQaE2eeServerBackupDeletedLocalReuploadRestoresScenario,
  runMatrixQaE2eeServerBackupDeletedLocalStateIntactScenario,
  runMatrixQaE2eeCorruptCryptoIdbSnapshotScenario,
  runMatrixQaE2eeHistoryExistsBackupEmptyScenario,
} from "./scenario-runtime-e2ee-destructive.backup-restore-scenarios.js";
export {
  runMatrixQaE2eeServerDeviceDeletedLocalStateIntactScenario,
  runMatrixQaE2eeServerDeviceDeletedReloginRecoversScenario,
} from "./scenario-runtime-e2ee-destructive.device-scenarios.js";
export {
  runMatrixQaE2eeStateLossExternalRecoveryKeyScenario,
  runMatrixQaE2eeStateLossStoredRecoveryKeyScenario,
  runMatrixQaE2eeStateLossNoRecoveryKeyScenario,
  runMatrixQaE2eeStaleRecoveryKeyAfterBackupResetScenario,
  runMatrixQaE2eeWrongAccountRecoveryKeyScenario,
} from "./scenario-runtime-e2ee-destructive.recovery-key-scenarios.js";
export { runMatrixQaE2eeSyncStateLossCryptoIntactScenario } from "./scenario-runtime-e2ee-destructive.sync-state-scenario.js";

export const testing = {
  findMatrixQaCliAccountRoot,
};
