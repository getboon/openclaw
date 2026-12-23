// Msteams type declarations define plugin contracts.
import type { InboundMediaFailure } from "../../runtime-api.js";

export type MSTeamsAttachmentLike = {
  id?: string | null;
  contentType?: string | null;
  contentUrl?: string | null;
  name?: string | null;
  thumbnailUrl?: string | null;
  content?: unknown;
};

export type MSTeamsAccessTokenProvider = {
  getAccessToken: (scope: string) => Promise<string>;
};

/** Back-compat diagnostic logger shape used by older Graph-media tests/callers. */
export type MSTeamsGraphMediaLogger = {
  debug?: (message: string, meta?: Record<string, unknown>) => void;
};

export type MSTeamsInboundMedia = {
  path?: string;
  contentType?: string;
  kind: Extract<import("openclaw/plugin-sdk/media-runtime").MediaKind, "image" | "document">;
  /** Transport resource identity used only to align fallback downloads. */
  sourceId?: string;
  /** Inline text shown in place of the media while the agent processes it. */
  placeholder?: string;
};

/**
 * One inbound attachment download attempted and failed. A direct alias of
 * core's `InboundMediaFailure` (same shape, not a reimplementation) —
 * matches the Slack pattern (extensions/slack/src/monitor/media-types.ts).
 */
export type MSTeamsAttachmentFailure = InboundMediaFailure;

export type MSTeamsHtmlAttachmentSummary = {
  htmlAttachments: number;
  imgTags: number;
  dataImages: number;
  cidImages: number;
  srcHosts: string[];
  attachmentTags: number;
  attachmentIds: string[];
};

export type MSTeamsGraphMediaResult = {
  media: MSTeamsInboundMedia[];
  /** Downloads attempted and failed; see `MSTeamsAttachmentFailure`. */
  failures: MSTeamsAttachmentFailure[];
  hostedCount?: number;
  attachmentCount?: number;
  hostedStatus?: number;
  attachmentStatus?: number;
  messageUrl?: string;
  tokenError?: boolean;
};
