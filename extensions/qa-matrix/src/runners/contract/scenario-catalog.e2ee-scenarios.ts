// Qa Matrix plugin module implements scenario catalog e2ee scenarios behavior.
import type { MatrixQaConfigOverrides } from "../../substrate/config.js";
import {
  buildMatrixQaE2eeScenarioTopology,
  MATRIX_QA_E2EE_VERIFICATION_DM_TOPOLOGY,
} from "./scenario-catalog.topology.js";
import type { MatrixQaScenarioDefinition } from "./scenario-catalog.types.js";

const MATRIX_QA_E2EE_REPLY_TIMEOUT_MS = 150_000;
const MATRIX_QA_E2EE_MEDIA_TIMEOUT_MS = 180_000;

const MATRIX_QA_E2EE_CONFIG = {
  encryption: true,
  startupVerification: "off",
} satisfies MatrixQaConfigOverrides;

const MATRIX_QA_E2EE_CLI_SETUP_CONFIG = {
  encryption: false,
  startupVerification: "off",
} satisfies MatrixQaConfigOverrides;

export const MATRIX_QA_E2EE_SCENARIOS: MatrixQaScenarioDefinition[] = [
  {
    id: "matrix-e2ee-basic-reply",
    timeoutMs: 75_000,
    title: "Matrix E2EE encrypted room replies decrypt end-to-end",
    topology: buildMatrixQaE2eeScenarioTopology({
      scenarioId: "matrix-e2ee-basic-reply",
      name: "Matrix QA E2EE Basic Reply Room",
    }),
    configOverrides: MATRIX_QA_E2EE_CONFIG,
  },
  {
    id: "matrix-e2ee-state-after-missing-encryption",
    timeoutMs: MATRIX_QA_E2EE_REPLY_TIMEOUT_MS,
    title: "Matrix E2EE sync state_after opt-in stays disabled for encrypted rooms",
    topology: buildMatrixQaE2eeScenarioTopology({
      scenarioId: "matrix-e2ee-state-after-missing-encryption",
      name: "Matrix QA E2EE State After Missing Encryption Room",
    }),
    configOverrides: MATRIX_QA_E2EE_CONFIG,
  },
  {
    id: "matrix-e2ee-thread-follow-up",
    timeoutMs: 75_000,
    title: "Matrix E2EE encrypted threads preserve reply shape",
    topology: buildMatrixQaE2eeScenarioTopology({
      scenarioId: "matrix-e2ee-thread-follow-up",
      name: "Matrix QA E2EE Thread Follow-up Room",
    }),
    configOverrides: MATRIX_QA_E2EE_CONFIG,
  },
  {
    id: "matrix-e2ee-bootstrap-success",
    timeoutMs: 90_000,
    title: "Matrix E2EE bootstrap verifies the owner device and backup",
    topology: buildMatrixQaE2eeScenarioTopology({
      scenarioId: "matrix-e2ee-bootstrap-success",
      name: "Matrix QA E2EE Bootstrap Success Room",
    }),
    configOverrides: MATRIX_QA_E2EE_CONFIG,
  },
  {
    id: "matrix-e2ee-recovery-key-lifecycle",
    timeoutMs: 90_000,
    title: "Matrix E2EE recovery key restores and resets room-key backup",
    topology: buildMatrixQaE2eeScenarioTopology({
      scenarioId: "matrix-e2ee-recovery-key-lifecycle",
      name: "Matrix QA E2EE Recovery Key Lifecycle Room",
    }),
    configOverrides: MATRIX_QA_E2EE_CONFIG,
  },
  {
    id: "matrix-e2ee-recovery-owner-verification-required",
    timeoutMs: 90_000,
    title: "Matrix E2EE recovery key backup access still requires Matrix identity trust",
    topology: buildMatrixQaE2eeScenarioTopology({
      scenarioId: "matrix-e2ee-recovery-owner-verification-required",
      name: "Matrix QA E2EE Recovery Owner Verification Room",
    }),
    configOverrides: MATRIX_QA_E2EE_CONFIG,
  },
  {
    id: "matrix-e2ee-cli-account-add-enable-e2ee",
    timeoutMs: 120_000,
    title: "Matrix E2EE CLI account add enables encryption and bootstraps verification",
    topology: buildMatrixQaE2eeScenarioTopology({
      scenarioId: "matrix-e2ee-cli-account-add-enable-e2ee",
      name: "Matrix QA E2EE CLI Account Add Room",
    }),
    configOverrides: MATRIX_QA_E2EE_CONFIG,
  },
  {
    id: "matrix-e2ee-cli-encryption-setup",
    timeoutMs: 120_000,
    title: "Matrix E2EE CLI encryption setup upgrades an existing account",
    topology: buildMatrixQaE2eeScenarioTopology({
      scenarioId: "matrix-e2ee-cli-encryption-setup",
      name: "Matrix QA E2EE CLI Encryption Setup Room",
    }),
    configOverrides: MATRIX_QA_E2EE_CONFIG,
  },
  {
    id: "matrix-e2ee-cli-encryption-setup-idempotent",
    timeoutMs: 120_000,
    title: "Matrix E2EE CLI encryption setup is idempotent on encrypted accounts",
    topology: buildMatrixQaE2eeScenarioTopology({
      scenarioId: "matrix-e2ee-cli-encryption-setup-idempotent",
      name: "Matrix QA E2EE CLI Encryption Setup Idempotent Room",
    }),
    configOverrides: MATRIX_QA_E2EE_CONFIG,
  },
  {
    id: "matrix-e2ee-cli-encryption-setup-bootstrap-failure",
    timeoutMs: 120_000,
    title: "Matrix E2EE CLI encryption setup reports bootstrap failures",
    topology: buildMatrixQaE2eeScenarioTopology({
      scenarioId: "matrix-e2ee-cli-encryption-setup-bootstrap-failure",
      name: "Matrix QA E2EE CLI Encryption Setup Failure Room",
    }),
    configOverrides: MATRIX_QA_E2EE_CONFIG,
  },
  {
    id: "matrix-e2ee-cli-recovery-key-setup",
    timeoutMs: 120_000,
    title: "Matrix E2EE CLI encryption setup accepts a recovery key on a second device",
    topology: buildMatrixQaE2eeScenarioTopology({
      scenarioId: "matrix-e2ee-cli-recovery-key-setup",
      name: "Matrix QA E2EE CLI Recovery Key Setup Room",
    }),
    configOverrides: MATRIX_QA_E2EE_CONFIG,
  },
  {
    id: "matrix-e2ee-cli-recovery-key-invalid",
    timeoutMs: 120_000,
    title: "Matrix E2EE CLI encryption setup rejects an invalid recovery key",
    topology: buildMatrixQaE2eeScenarioTopology({
      scenarioId: "matrix-e2ee-cli-recovery-key-invalid",
      name: "Matrix QA E2EE CLI Invalid Recovery Key Room",
    }),
    configOverrides: MATRIX_QA_E2EE_CONFIG,
  },
  {
    id: "matrix-e2ee-cli-encryption-setup-multi-account",
    timeoutMs: 120_000,
    title: "Matrix E2EE CLI encryption setup targets one account in a multi-account config",
    topology: buildMatrixQaE2eeScenarioTopology({
      scenarioId: "matrix-e2ee-cli-encryption-setup-multi-account",
      name: "Matrix QA E2EE CLI Multi Account Setup Room",
    }),
    configOverrides: MATRIX_QA_E2EE_CONFIG,
  },
  {
    id: "matrix-e2ee-cli-setup-then-gateway-reply",
    timeoutMs: 180_000,
    title: "Matrix E2EE CLI setup leaves the gateway able to reply in encrypted rooms",
    topology: buildMatrixQaE2eeScenarioTopology({
      scenarioId: "matrix-e2ee-cli-setup-then-gateway-reply",
      name: "Matrix QA E2EE CLI Setup Gateway Reply Room",
    }),
    configOverrides: MATRIX_QA_E2EE_CLI_SETUP_CONFIG,
  },
  {
    id: "matrix-e2ee-cli-self-verification",
    timeoutMs: 180_000,
    title: "Matrix E2EE CLI interactive self-verification establishes identity trust",
    topology: buildMatrixQaE2eeScenarioTopology({
      scenarioId: "matrix-e2ee-cli-self-verification",
      name: "Matrix QA E2EE CLI Self Verification Room",
    }),
  },
  {
    id: "matrix-e2ee-state-loss-external-recovery-key",
    timeoutMs: 180_000,
    title: "Matrix E2EE total state loss restores backup with an external recovery key",
    topology: buildMatrixQaE2eeScenarioTopology({
      scenarioId: "matrix-e2ee-state-loss-external-recovery-key",
      name: "Matrix QA E2EE State Loss External Key Room",
    }),
    configOverrides: MATRIX_QA_E2EE_CONFIG,
  },
  {
    id: "matrix-e2ee-state-loss-stored-recovery-key",
    timeoutMs: 180_000,
    title: "Matrix E2EE crypto state loss restores backup from a surviving recovery key",
    topology: buildMatrixQaE2eeScenarioTopology({
      scenarioId: "matrix-e2ee-state-loss-stored-recovery-key",
      name: "Matrix QA E2EE State Loss Stored Key Room",
    }),
    configOverrides: MATRIX_QA_E2EE_CONFIG,
  },
  {
    id: "matrix-e2ee-state-loss-no-recovery-key",
    timeoutMs: 120_000,
    title: "Matrix E2EE total state loss without a recovery key fails closed",
    topology: buildMatrixQaE2eeScenarioTopology({
      scenarioId: "matrix-e2ee-state-loss-no-recovery-key",
      name: "Matrix QA E2EE State Loss No Key Room",
    }),
    configOverrides: MATRIX_QA_E2EE_CONFIG,
  },
  {
    id: "matrix-e2ee-stale-recovery-key-after-backup-reset",
    timeoutMs: 180_000,
    title: "Matrix E2EE stale recovery key is rejected after server backup reset",
    topology: buildMatrixQaE2eeScenarioTopology({
      scenarioId: "matrix-e2ee-stale-recovery-key-after-backup-reset",
      name: "Matrix QA E2EE Stale Recovery Key Room",
    }),
    configOverrides: MATRIX_QA_E2EE_CONFIG,
  },
  {
    id: "matrix-e2ee-server-backup-deleted-local-state-intact",
    timeoutMs: 120_000,
    title: "Matrix E2EE local crypto survives server backup deletion",
    topology: buildMatrixQaE2eeScenarioTopology({
      scenarioId: "matrix-e2ee-server-backup-deleted-local-state-intact",
      name: "Matrix QA E2EE Server Backup Deleted Room",
    }),
    configOverrides: MATRIX_QA_E2EE_CONFIG,
  },
  {
    id: "matrix-e2ee-server-backup-deleted-local-reupload-restores",
    timeoutMs: 180_000,
    title: "Matrix E2EE local keys re-upload after server backup deletion",
    topology: buildMatrixQaE2eeScenarioTopology({
      scenarioId: "matrix-e2ee-server-backup-deleted-local-reupload-restores",
      name: "Matrix QA E2EE Server Backup Reupload Room",
    }),
    configOverrides: MATRIX_QA_E2EE_CONFIG,
  },
  {
    id: "matrix-e2ee-corrupt-crypto-idb-snapshot",
    timeoutMs: 180_000,
    title: "Matrix E2EE corrupt crypto snapshot repairs through backup restore",
    topology: buildMatrixQaE2eeScenarioTopology({
      scenarioId: "matrix-e2ee-corrupt-crypto-idb-snapshot",
      name: "Matrix QA E2EE Corrupt IDB Snapshot Room",
    }),
    configOverrides: MATRIX_QA_E2EE_CONFIG,
  },
  {
    id: "matrix-e2ee-server-device-deleted-local-state-intact",
    timeoutMs: 120_000,
    title: "Matrix E2EE server-side device deletion invalidates surviving local state",
    topology: buildMatrixQaE2eeScenarioTopology({
      scenarioId: "matrix-e2ee-server-device-deleted-local-state-intact",
      name: "Matrix QA E2EE Server Device Deleted Room",
    }),
    configOverrides: MATRIX_QA_E2EE_CONFIG,
  },
  {
    id: "matrix-e2ee-server-device-deleted-relogin-recovers",
    timeoutMs: 180_000,
    title: "Matrix E2EE server-side device deletion recovers through re-login and backup restore",
    topology: buildMatrixQaE2eeScenarioTopology({
      scenarioId: "matrix-e2ee-server-device-deleted-relogin-recovers",
      name: "Matrix QA E2EE Server Device Relogin Recovery Room",
    }),
    configOverrides: MATRIX_QA_E2EE_CONFIG,
  },
  {
    id: "matrix-e2ee-sync-state-loss-crypto-intact",
    timeoutMs: MATRIX_QA_E2EE_REPLY_TIMEOUT_MS,
    title: "Matrix E2EE sync cursor loss keeps crypto decryptability intact",
    topology: buildMatrixQaE2eeScenarioTopology({
      scenarioId: "matrix-e2ee-sync-state-loss-crypto-intact",
      name: "Matrix QA E2EE Sync State Loss Room",
    }),
    configOverrides: MATRIX_QA_E2EE_CONFIG,
  },
  {
    id: "matrix-e2ee-history-exists-backup-empty",
    timeoutMs: 180_000,
    title: "Matrix E2EE backup reset preserves encrypted history via local key re-upload",
    topology: buildMatrixQaE2eeScenarioTopology({
      scenarioId: "matrix-e2ee-history-exists-backup-empty",
      name: "Matrix QA E2EE Empty Backup Room",
    }),
    configOverrides: MATRIX_QA_E2EE_CONFIG,
  },
  {
    id: "matrix-e2ee-device-sas-verification",
    timeoutMs: 90_000,
    title: "Matrix E2EE device verification completes SAS emoji compare",
    topology: buildMatrixQaE2eeScenarioTopology({
      scenarioId: "matrix-e2ee-device-sas-verification",
      name: "Matrix QA E2EE Device SAS Verification Room",
    }),
    configOverrides: MATRIX_QA_E2EE_CONFIG,
  },
  {
    id: "matrix-e2ee-qr-verification",
    timeoutMs: 90_000,
    title: "Matrix E2EE QR verification completes identity scan",
    topology: buildMatrixQaE2eeScenarioTopology({
      scenarioId: "matrix-e2ee-qr-verification",
      name: "Matrix QA E2EE QR Verification Room",
    }),
    configOverrides: MATRIX_QA_E2EE_CONFIG,
  },
  {
    id: "matrix-e2ee-stale-device-hygiene",
    timeoutMs: 90_000,
    title: "Matrix E2EE stale own devices can be removed without deleting the current device",
    topology: buildMatrixQaE2eeScenarioTopology({
      scenarioId: "matrix-e2ee-stale-device-hygiene",
      name: "Matrix QA E2EE Stale Device Hygiene Room",
    }),
    configOverrides: MATRIX_QA_E2EE_CONFIG,
  },
  {
    id: "matrix-e2ee-dm-sas-verification",
    timeoutMs: 90_000,
    title: "Matrix E2EE DM verification notices stay scoped and complete SAS",
    topology: MATRIX_QA_E2EE_VERIFICATION_DM_TOPOLOGY,
    configOverrides: MATRIX_QA_E2EE_CONFIG,
  },
  {
    id: "matrix-e2ee-restart-resume",
    timeoutMs: MATRIX_QA_E2EE_REPLY_TIMEOUT_MS,
    title: "Matrix E2EE encrypted rooms resume after gateway restart",
    topology: buildMatrixQaE2eeScenarioTopology({
      scenarioId: "matrix-e2ee-restart-resume",
      name: "Matrix QA E2EE Restart Resume Room",
    }),
    configOverrides: MATRIX_QA_E2EE_CONFIG,
  },
  {
    id: "matrix-e2ee-verification-notice-no-trigger",
    timeoutMs: 30_000,
    title: "Matrix E2EE verification notices do not trigger replies",
    topology: buildMatrixQaE2eeScenarioTopology({
      scenarioId: "matrix-e2ee-verification-notice-no-trigger",
      name: "Matrix QA E2EE Verification Notice Room",
    }),
    configOverrides: MATRIX_QA_E2EE_CONFIG,
  },
  {
    id: "matrix-e2ee-artifact-redaction",
    timeoutMs: MATRIX_QA_E2EE_REPLY_TIMEOUT_MS,
    title: "Matrix E2EE decrypted payloads stay out of default event artifacts",
    topology: buildMatrixQaE2eeScenarioTopology({
      scenarioId: "matrix-e2ee-artifact-redaction",
      name: "Matrix QA E2EE Artifact Redaction Room",
    }),
    configOverrides: MATRIX_QA_E2EE_CONFIG,
  },
  {
    id: "matrix-e2ee-media-image",
    timeoutMs: MATRIX_QA_E2EE_MEDIA_TIMEOUT_MS,
    title: "Matrix E2EE encrypted image attachments reach the model vision path",
    topology: buildMatrixQaE2eeScenarioTopology({
      scenarioId: "matrix-e2ee-media-image",
      name: "Matrix QA E2EE Media Image Room",
    }),
    configOverrides: MATRIX_QA_E2EE_CONFIG,
  },
  {
    id: "matrix-e2ee-key-bootstrap-failure",
    timeoutMs: 90_000,
    title: "Matrix E2EE bootstrap reports room-key backup failures",
    topology: buildMatrixQaE2eeScenarioTopology({
      scenarioId: "matrix-e2ee-key-bootstrap-failure",
      name: "Matrix QA E2EE Key Bootstrap Failure Room",
    }),
    configOverrides: MATRIX_QA_E2EE_CONFIG,
  },
  {
    id: "matrix-e2ee-wrong-account-recovery-key",
    timeoutMs: 180_000,
    title: "Matrix E2EE rejects a recovery key from a different account",
    topology: buildMatrixQaE2eeScenarioTopology({
      scenarioId: "matrix-e2ee-wrong-account-recovery-key",
      name: "Matrix QA E2EE Wrong Account Key Room",
    }),
    configOverrides: MATRIX_QA_E2EE_CONFIG,
  },
];
