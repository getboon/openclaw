// Qa Matrix plugin module implements scenario catalog topology behavior.
import {
  buildDefaultMatrixQaTopologySpec,
  findMatrixQaProvisionedRoom,
  mergeMatrixQaTopologySpecs,
  type MatrixQaProvisionedTopology,
  type MatrixQaTopologySpec,
} from "../../substrate/topology.js";
import type {
  MatrixQaE2eeScenarioId,
  MatrixQaScenarioDefinition,
} from "./scenario-catalog.types.js";

export const MATRIX_QA_BLOCK_ROOM_KEY = "block";
export const MATRIX_QA_BOT_DM_ROOM_KEY = "bot-dm";
export const MATRIX_QA_DRIVER_DM_ROOM_KEY = "driver-dm";
export const MATRIX_QA_DRIVER_DM_SHARED_ROOM_KEY = "driver-dm-shared";
const MATRIX_QA_E2EE_ROOM_KEY = "e2ee";
export const MATRIX_QA_E2EE_VERIFICATION_DM_ROOM_KEY = "e2ee-verification-dm";
export const MATRIX_QA_HOMESERVER_ROOM_KEY = "homeserver";
export const MATRIX_QA_MAIN_ROOM_KEY = "main";
export const MATRIX_QA_MEDIA_ROOM_KEY = "media";
export const MATRIX_QA_MEMBERSHIP_ROOM_KEY = "membership";
export const MATRIX_QA_RESTART_ROOM_KEY = "restart";
export const MATRIX_QA_SECONDARY_ROOM_KEY = "secondary";
export const MATRIX_QA_STALE_SYNC_ROOM_KEY = "stale-sync";

function buildMatrixQaDmTopology(
  rooms: Array<{
    key: string;
    members?: ["driver" | "observer", "sut"];
    name: string;
  }>,
): MatrixQaTopologySpec {
  return {
    defaultRoomKey: MATRIX_QA_MAIN_ROOM_KEY,
    rooms: rooms.map((room) => ({
      key: room.key,
      kind: "dm" as const,
      members: room.members ?? ["driver", "sut"],
      name: room.name,
    })),
  };
}

function buildMatrixQaSingleGroupTopology(params: {
  encrypted?: boolean;
  key: string;
  name: string;
  requireMention: boolean;
}): MatrixQaTopologySpec {
  return {
    defaultRoomKey: MATRIX_QA_MAIN_ROOM_KEY,
    rooms: [
      {
        encrypted: params.encrypted === true,
        key: params.key,
        kind: "group",
        members: ["driver", "observer", "sut"],
        name: params.name,
        requireMention: params.requireMention,
      },
    ],
  };
}

export function buildMatrixQaE2eeScenarioRoomKey(scenarioId: MatrixQaE2eeScenarioId) {
  const suffix = scenarioId.replace(/^matrix-e2ee-/, "").replace(/[^A-Za-z0-9_-]/g, "-");
  return `${MATRIX_QA_E2EE_ROOM_KEY}-${suffix}`;
}

export function buildMatrixQaE2eeScenarioTopology(params: {
  scenarioId: MatrixQaE2eeScenarioId;
  name: string;
}): MatrixQaTopologySpec {
  return buildMatrixQaSingleGroupTopology({
    encrypted: true,
    key: buildMatrixQaE2eeScenarioRoomKey(params.scenarioId),
    name: params.name,
    requireMention: true,
  });
}

export const MATRIX_QA_DRIVER_DM_TOPOLOGY = buildMatrixQaDmTopology([
  {
    key: MATRIX_QA_DRIVER_DM_ROOM_KEY,
    name: "Matrix QA Driver/SUT DM",
  },
]);

export const MATRIX_QA_BOT_DM_TOPOLOGY = buildMatrixQaDmTopology([
  {
    key: MATRIX_QA_BOT_DM_ROOM_KEY,
    members: ["observer", "sut"],
    name: "Matrix QA Observer/SUT Bot DM",
  },
]);

export const MATRIX_QA_SECONDARY_ROOM_TOPOLOGY = buildMatrixQaSingleGroupTopology({
  key: MATRIX_QA_SECONDARY_ROOM_KEY,
  name: "Matrix QA Secondary Room",
  requireMention: true,
});

export const MATRIX_QA_BLOCK_ROOM_TOPOLOGY = buildMatrixQaSingleGroupTopology({
  key: MATRIX_QA_BLOCK_ROOM_KEY,
  name: "Matrix QA Block Streaming Room",
  requireMention: true,
});

export const MATRIX_QA_MEMBERSHIP_ROOM_TOPOLOGY = buildMatrixQaSingleGroupTopology({
  key: MATRIX_QA_MEMBERSHIP_ROOM_KEY,
  name: "Matrix QA Membership Room",
  requireMention: true,
});

export const MATRIX_QA_MEDIA_ROOM_TOPOLOGY = buildMatrixQaSingleGroupTopology({
  key: MATRIX_QA_MEDIA_ROOM_KEY,
  name: "Matrix QA Media Room",
  requireMention: true,
});

export const MATRIX_QA_RESTART_ROOM_TOPOLOGY = buildMatrixQaSingleGroupTopology({
  key: MATRIX_QA_RESTART_ROOM_KEY,
  name: "Matrix QA Restart Room",
  requireMention: true,
});

export const MATRIX_QA_STALE_SYNC_ROOM_TOPOLOGY = buildMatrixQaSingleGroupTopology({
  key: MATRIX_QA_STALE_SYNC_ROOM_KEY,
  name: "Matrix QA Stale Sync Room",
  requireMention: true,
});

export const MATRIX_QA_HOMESERVER_ROOM_TOPOLOGY = buildMatrixQaSingleGroupTopology({
  key: MATRIX_QA_HOMESERVER_ROOM_KEY,
  name: "Matrix QA Homeserver Restart Room",
  requireMention: true,
});

export const MATRIX_QA_E2EE_VERIFICATION_DM_TOPOLOGY: MatrixQaTopologySpec = {
  defaultRoomKey: "main",
  rooms: [
    {
      encrypted: true,
      key: MATRIX_QA_E2EE_VERIFICATION_DM_ROOM_KEY,
      kind: "dm",
      members: ["driver", "observer"],
      name: "Matrix QA E2EE Verification DM",
    },
  ],
};

export function buildMatrixQaTopologyForScenarios(params: {
  defaultRoomName: string;
  scenarios: MatrixQaScenarioDefinition[];
}): MatrixQaTopologySpec {
  return mergeMatrixQaTopologySpecs([
    buildDefaultMatrixQaTopologySpec({
      defaultRoomName: params.defaultRoomName,
    }),
    ...params.scenarios.flatMap((scenario) => (scenario.topology ? [scenario.topology] : [])),
  ]);
}

export function resolveMatrixQaScenarioRoomId(
  context: Pick<{ roomId: string; topology: MatrixQaProvisionedTopology }, "roomId" | "topology">,
  roomKey?: string,
) {
  if (!roomKey) {
    return context.roomId;
  }
  return findMatrixQaProvisionedRoom(context.topology, roomKey).roomId;
}
