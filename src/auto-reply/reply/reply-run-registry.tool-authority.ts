import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type {
  ReplyToolAuthorityOverlay,
  ReplyToolAuthorityProjector,
  ReplyToolAuthorityRoute,
} from "./reply-run-registry.contracts.js";

/**
 * Binds a reply operation's tool-authority fingerprint, projector, and route.
 * `hasResult` gates projection the same way the owning operation gates every
 * other post-terminal mutation: once a result lands, authority is frozen.
 */
export function createReplyOperationToolAuthorityBinding(hasResult: () => boolean) {
  let fingerprint: string | undefined;
  let projector: ReplyToolAuthorityProjector | undefined;
  let route: { provider: string; model: string } | undefined;

  return {
    get fingerprint(): string | undefined {
      return fingerprint;
    },
    get route(): { provider: string; model: string } | undefined {
      return route;
    },
    /** Backend-reported fingerprint adoption: overwrites without the admission-time conflict check. */
    setFingerprint(next: string | undefined): void {
      fingerprint = next;
    },
    bindFingerprint(candidate: string): void {
      const normalized = normalizeOptionalString(candidate);
      if (!normalized) {
        throw new Error("Reply operation tool authority fingerprint is required");
      }
      if (fingerprint && fingerprint !== normalized) {
        throw new Error("Reply operation cannot change tool authority after admission");
      }
      fingerprint = normalized;
    },
    bindProjector(candidate: ReplyToolAuthorityProjector): void {
      if (projector && projector !== candidate) {
        throw new Error("Reply operation cannot change tool authority projector after admission");
      }
      projector = candidate;
    },
    projectFingerprint(overlay: ReplyToolAuthorityOverlay): string | undefined {
      if (hasResult() || !projector || !route) {
        return undefined;
      }
      try {
        return normalizeOptionalString(projector(overlay, route));
      } catch {
        return undefined;
      }
    },
    bindRoute(candidate: ReplyToolAuthorityRoute): void {
      const provider = normalizeOptionalString(candidate.provider);
      const model = normalizeOptionalString(candidate.model);
      if (!provider || !model) {
        throw new Error("Reply operation tool authority route is required");
      }
      route = { provider, model };
    },
  };
}
