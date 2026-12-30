// Qa Matrix plugin module implements scenario catalog transport scenarios behavior.
import type { MatrixQaConfigOverrides } from "../../substrate/config.js";
import {
  MATRIX_QA_BLOCK_ROOM_TOPOLOGY,
  MATRIX_QA_BOT_DM_TOPOLOGY,
  MATRIX_QA_DRIVER_DM_TOPOLOGY,
  MATRIX_QA_HOMESERVER_ROOM_TOPOLOGY,
  MATRIX_QA_MAIN_ROOM_KEY,
  MATRIX_QA_MEDIA_ROOM_TOPOLOGY,
  MATRIX_QA_MEMBERSHIP_ROOM_TOPOLOGY,
  MATRIX_QA_RESTART_ROOM_TOPOLOGY,
  MATRIX_QA_SECONDARY_ROOM_KEY,
  MATRIX_QA_SECONDARY_ROOM_TOPOLOGY,
  MATRIX_QA_STALE_SYNC_ROOM_TOPOLOGY,
} from "./scenario-catalog.topology.js";
import type { MatrixQaScenarioDefinition } from "./scenario-catalog.types.js";
import { MATRIX_QA_VOICE_PREFLIGHT_MENTION } from "./scenario-media-fixtures.js";

const MATRIX_QA_IMAGE_GENERATION_TIMEOUT_MS = 180_000;

const MATRIX_QA_APPROVAL_CHANNEL_CONFIG = {
  approvalForwarding: {
    exec: true,
  },
  dm: {
    enabled: true,
  },
  execApprovals: {
    enabled: true,
    target: "channel",
  },
} satisfies MatrixQaConfigOverrides;

const MATRIX_QA_APPROVAL_CHUNKED_CONFIG = {
  ...MATRIX_QA_APPROVAL_CHANNEL_CONFIG,
  chunkMode: "length",
  textChunkLimit: 280,
} satisfies MatrixQaConfigOverrides;

const MATRIX_QA_APPROVAL_PLUGIN_CONFIG = {
  approvalForwarding: {
    plugin: true,
  },
  dm: {
    enabled: true,
  },
  execApprovals: {
    enabled: true,
    target: "channel",
  },
} satisfies MatrixQaConfigOverrides;

const MATRIX_QA_APPROVAL_BOTH_CONFIG = {
  approvalForwarding: {
    exec: true,
  },
  dm: {
    enabled: true,
  },
  execApprovals: {
    enabled: true,
    target: "both",
  },
} satisfies MatrixQaConfigOverrides;

export const MATRIX_QA_TRANSPORT_SCENARIOS: MatrixQaScenarioDefinition[] = [
  {
    id: "matrix-thread-root-preservation",
    timeoutMs: 60_000,
    title: "Matrix threaded replies keep the original root event",
  },
  {
    id: "matrix-thread-nested-reply-shape",
    timeoutMs: 60_000,
    title: "Matrix nested threaded replies keep fallback replies on the root event",
  },
  {
    id: "matrix-room-partial-streaming-preview",
    timeoutMs: 45_000,
    title: "Matrix partial streaming emits text previews before finalizing",
    configOverrides: {
      streaming: "partial",
    },
  },
  {
    id: "matrix-room-quiet-streaming-preview",
    timeoutMs: 45_000,
    title: "Matrix quiet streaming emits notice previews before finalizing",
    configOverrides: {
      streaming: "quiet",
    },
  },
  {
    id: "matrix-room-tool-progress-preview",
    timeoutMs: 60_000,
    title: "Matrix streaming folds tool progress into the preview message",
    configOverrides: {
      streaming: "quiet",
      toolProfile: "coding",
    },
  },
  {
    id: "matrix-room-tool-progress-command-preview",
    timeoutMs: 60_000,
    title: "Matrix streaming replaces command progress lines inside the preview message",
    configOverrides: {
      streaming: "quiet",
      toolProfile: "coding",
    },
  },
  {
    id: "matrix-room-tool-progress-preview-opt-out",
    timeoutMs: 60_000,
    title: "Matrix streaming can opt out of preview tool progress",
    configOverrides: {
      streaming: {
        mode: "quiet",
        preview: {
          toolProgress: false,
        },
      },
      toolProfile: "coding",
    },
  },
  {
    id: "matrix-room-tool-progress-error",
    timeoutMs: 60_000,
    title: "Matrix streaming finalizes previews after tool errors",
    configOverrides: {
      streaming: "quiet",
      toolProfile: "coding",
    },
  },
  {
    id: "matrix-room-tool-progress-mention-safety",
    timeoutMs: 60_000,
    title: "Matrix streaming keeps tool-progress mentions inert",
    configOverrides: {
      streaming: "partial",
      toolProfile: "coding",
    },
  },
  {
    id: "matrix-room-block-streaming",
    timeoutMs: 75_000,
    title: "Matrix block streaming preserves completed quiet preview blocks",
    topology: MATRIX_QA_BLOCK_ROOM_TOPOLOGY,
    providerMode: "mock-openai",
    configOverrides: {
      agentDefaults: {
        blockStreamingChunk: {
          breakPreference: "newline",
          maxChars: 48,
          minChars: 1,
        },
        blockStreamingCoalesce: {
          idleMs: 0,
          maxChars: 48,
          minChars: 1,
        },
      },
      blockStreaming: true,
      streaming: "quiet",
      toolProfile: "coding",
    },
  },
  {
    id: "matrix-room-image-understanding-attachment",
    timeoutMs: 60_000,
    title: "Matrix captioned image attachments reach the model vision path",
    topology: MATRIX_QA_MEDIA_ROOM_TOPOLOGY,
  },
  {
    id: "matrix-room-generated-image-delivery",
    timeoutMs: MATRIX_QA_IMAGE_GENERATION_TIMEOUT_MS,
    title: "Matrix generated images deliver as real image attachments while streaming",
    topology: MATRIX_QA_MEDIA_ROOM_TOPOLOGY,
    configOverrides: {
      agentDefaults: {
        imageGenerationModel: {
          primary: "openai/gpt-image-1",
        },
      },
      requiredPluginIds: ["openai"],
      streaming: "quiet",
    },
  },
  {
    id: "matrix-media-type-coverage",
    timeoutMs: 90_000,
    title: "Matrix media attachments cover image, audio, video, PDF, and EPUB transport",
    topology: MATRIX_QA_MEDIA_ROOM_TOPOLOGY,
  },
  {
    id: "matrix-voice-preflight-mention",
    configOverrides: {
      audio: {
        enabled: true,
        echoTranscript: true,
        prompt: "MATRIX_QA_VOICE_PREFLIGHT_TRIGGER",
      },
      mediaModels: [{ model: "gpt-4o-transcribe", provider: "openai", capabilities: ["audio"] }],
      groupMentionPatterns: [MATRIX_QA_VOICE_PREFLIGHT_MENTION],
      requiredPluginIds: ["openai"],
    },
    providerMode: "mock-openai",
    timeoutMs: 90_000,
    title: "Matrix voice notes can trigger mention gating through transcription",
    topology: MATRIX_QA_MEDIA_ROOM_TOPOLOGY,
  },
  {
    id: "matrix-attachment-only-ignored",
    timeoutMs: 8_000,
    title: "Matrix attachment-only group media does not bypass mention gating",
    topology: MATRIX_QA_MEDIA_ROOM_TOPOLOGY,
  },
  {
    id: "matrix-unsupported-media-safe",
    timeoutMs: 45_000,
    title: "Matrix unsupported media attachments do not block caption replies",
    topology: MATRIX_QA_MEDIA_ROOM_TOPOLOGY,
  },
  {
    id: "matrix-room-autojoin-invite",
    timeoutMs: 60_000,
    title: "Matrix invite auto-join accepts fresh group rooms",
    configOverrides: {
      autoJoin: "always",
      groupPolicy: "open",
    },
  },
  {
    id: "matrix-secondary-room-open-trigger",
    timeoutMs: 45_000,
    title: "Matrix secondary room can opt out of mention gating",
    topology: MATRIX_QA_SECONDARY_ROOM_TOPOLOGY,
    configOverrides: {
      groupsByKey: {
        [MATRIX_QA_SECONDARY_ROOM_KEY]: {
          requireMention: false,
        },
      },
    },
  },
  {
    id: "matrix-reaction-notification",
    standardId: "reaction-observation",
    timeoutMs: 45_000,
    title: "Matrix reactions on bot replies are observed",
  },
  {
    id: "matrix-reaction-threaded",
    timeoutMs: 45_000,
    title: "Matrix reactions preserve threaded reply targets",
  },
  {
    id: "matrix-reaction-not-a-reply",
    timeoutMs: 8_000,
    title: "Matrix reactions do not trigger a fresh bot reply",
  },
  {
    id: "matrix-reaction-redaction-observed",
    timeoutMs: 45_000,
    title: "Matrix reaction removals are observed as redactions",
  },
  {
    id: "matrix-approval-exec-metadata-single-event",
    timeoutMs: 75_000,
    title: "Matrix exec approval prompt carries structured metadata on one event",
    configOverrides: MATRIX_QA_APPROVAL_CHANNEL_CONFIG,
  },
  {
    id: "matrix-approval-exec-metadata-chunked",
    timeoutMs: 90_000,
    title: "Matrix exec approval prompt fallback keeps metadata on the first chunk",
    configOverrides: MATRIX_QA_APPROVAL_CHUNKED_CONFIG,
  },
  {
    id: "matrix-approval-plugin-metadata-single-event",
    timeoutMs: 75_000,
    title: "Matrix plugin approval prompt carries plugin metadata",
    configOverrides: MATRIX_QA_APPROVAL_PLUGIN_CONFIG,
  },
  {
    id: "matrix-approval-deny-reaction",
    timeoutMs: 75_000,
    title: "Matrix approval deny reaction resolves the metadata-bearing event",
    configOverrides: MATRIX_QA_APPROVAL_CHANNEL_CONFIG,
  },
  {
    id: "matrix-approval-thread-target",
    timeoutMs: 75_000,
    title: "Matrix approval prompt preserves thread targeting metadata",
    configOverrides: MATRIX_QA_APPROVAL_CHANNEL_CONFIG,
  },
  {
    id: "matrix-approval-channel-target-both",
    timeoutMs: 90_000,
    title: "Matrix approval target=both delivers channel and DM metadata once",
    topology: MATRIX_QA_DRIVER_DM_TOPOLOGY,
    configOverrides: MATRIX_QA_APPROVAL_BOTH_CONFIG,
  },
  {
    id: "matrix-initial-catchup-then-incremental",
    timeoutMs: 90_000,
    title: "Matrix initial catchup is followed by incremental replies",
    topology: MATRIX_QA_RESTART_ROOM_TOPOLOGY,
  },
  {
    id: "matrix-stale-sync-replay-dedupe",
    timeoutMs: 90_000,
    title: "Matrix stale sync replay is absorbed by inbound dedupe",
    topology: MATRIX_QA_STALE_SYNC_ROOM_TOPOLOGY,
  },
  {
    id: "matrix-room-membership-loss",
    timeoutMs: 75_000,
    title: "Matrix room membership loss recovers after re-invite",
    topology: MATRIX_QA_MEMBERSHIP_ROOM_TOPOLOGY,
  },
  {
    id: "matrix-homeserver-restart-resume",
    timeoutMs: 75_000,
    title: "Matrix lane resumes after homeserver restart",
    topology: MATRIX_QA_HOMESERVER_ROOM_TOPOLOGY,
  },
  {
    id: "matrix-allowbots-default-block",
    timeoutMs: 8_000,
    title: "Matrix allowBots default blocks configured bot senders",
    configOverrides: {
      configuredBotRoles: ["observer"],
      groupAllowRoles: ["driver", "observer"],
    },
  },
  {
    id: "matrix-allowbots-true-unmentioned-open-room",
    timeoutMs: 45_000,
    title: "Matrix allowBots=true accepts unmentioned configured bot messages in open rooms",
    configOverrides: {
      allowBots: true,
      configuredBotRoles: ["observer"],
      groupAllowRoles: ["driver", "observer"],
      groupsByKey: {
        [MATRIX_QA_MAIN_ROOM_KEY]: {
          requireMention: false,
        },
      },
    },
  },
  {
    id: "matrix-allowbots-mentions-mentioned-room",
    timeoutMs: 45_000,
    title: "Matrix allowBots=mentions accepts mentioned configured bot messages",
    configOverrides: {
      allowBots: "mentions",
      configuredBotRoles: ["observer"],
      groupAllowRoles: ["driver", "observer"],
    },
  },
  {
    id: "matrix-allowbots-mentions-unmentioned-open-room-block",
    timeoutMs: 8_000,
    title: "Matrix allowBots=mentions blocks unmentioned configured bot messages in open rooms",
    configOverrides: {
      allowBots: "mentions",
      configuredBotRoles: ["observer"],
      groupAllowRoles: ["driver", "observer"],
      groupsByKey: {
        [MATRIX_QA_MAIN_ROOM_KEY]: {
          requireMention: false,
        },
      },
    },
  },
  {
    id: "matrix-allowbots-mentions-dm-unmentioned",
    timeoutMs: 45_000,
    title: "Matrix allowBots=mentions accepts unmentioned configured bot DMs",
    topology: MATRIX_QA_BOT_DM_TOPOLOGY,
    configOverrides: {
      allowBots: "mentions",
      configuredBotRoles: ["observer"],
    },
  },
  {
    id: "matrix-allowbots-room-override-blocks-account-true",
    timeoutMs: 8_000,
    title: "Matrix room allowBots=false overrides account allowBots=true",
    configOverrides: {
      allowBots: true,
      configuredBotRoles: ["observer"],
      groupAllowRoles: ["driver", "observer"],
      groupsByKey: {
        [MATRIX_QA_MAIN_ROOM_KEY]: {
          allowBots: false,
          requireMention: false,
        },
      },
    },
  },
  {
    id: "matrix-allowbots-room-override-enables-account-off",
    timeoutMs: 45_000,
    title: "Matrix room allowBots=mentions overrides account allowBots off",
    configOverrides: {
      configuredBotRoles: ["observer"],
      groupAllowRoles: ["driver", "observer"],
      groupsByKey: {
        [MATRIX_QA_MAIN_ROOM_KEY]: {
          allowBots: "mentions",
          requireMention: true,
        },
      },
    },
  },
  {
    id: "matrix-allowbots-self-sender-ignored",
    timeoutMs: 8_000,
    title: "Matrix allowBots=true still ignores messages from the SUT user id",
    configOverrides: {
      allowBots: true,
      groupAllowRoles: ["driver", "observer", "sut"],
      groupsByKey: {
        [MATRIX_QA_MAIN_ROOM_KEY]: {
          requireMention: false,
        },
      },
    },
  },
  {
    id: "matrix-mxid-prefixed-command-block",
    timeoutMs: 8_000,
    title: "Matrix MXID-prefixed control commands stay gated",
    configOverrides: {
      groupPolicy: "open",
    },
  },
  {
    id: "matrix-mention-metadata-spoof-block",
    timeoutMs: 8_000,
    title: "Matrix metadata-only mention spoof does not trigger",
  },
  {
    id: "matrix-inbound-edit-ignored",
    timeoutMs: 8_000,
    title: "Matrix inbound edits cannot turn ignored messages into triggers",
  },
  {
    id: "matrix-inbound-edit-no-duplicate-trigger",
    timeoutMs: 45_000,
    title: "Matrix inbound edits do not duplicate already handled triggers",
  },
];
