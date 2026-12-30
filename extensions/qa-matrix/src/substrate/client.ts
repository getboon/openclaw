// Qa Matrix plugin module implements client behavior.
import { resolveNextRegistrationAuth } from "./client.auth.js";
import { createMatrixQaClient } from "./client.core.js";
import {
  buildMatrixQaMessageContent,
  buildMatrixQaReplacementMessageContent,
  buildMatrixReactionRelation,
  buildMatrixReplacementRelation,
  buildMatrixThreadRelation,
} from "./client.message-content.js";
import { provisionMatrixQaRoom } from "./client.provisioning.js";
import { createMatrixQaRoomObserver } from "./sync.js";

export type { MatrixQaRoomObserver } from "./sync.js";
export type { MatrixQaProvisionResult } from "./client.provisioning.js";
export { createMatrixQaClient, provisionMatrixQaRoom, buildMatrixQaMessageContent };

export const testing = {
  buildMatrixQaMessageContent,
  buildMatrixQaReplacementMessageContent,
  buildMatrixReactionRelation,
  buildMatrixReplacementRelation,
  buildMatrixThreadRelation,
  createMatrixQaRoomObserver,
  resolveNextRegistrationAuth,
};
export { testing as __testing };
