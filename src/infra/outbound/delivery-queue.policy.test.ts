// Covers delivery retry policy: permanent-error classification, backoff timing,
// and first-replay eligibility after crashes.
import { describe, expect, it } from "vitest";
import {
  isDeliveryRecoveryRetryEligible,
  isProvenDeliveryNotSentError,
} from "../delivery-recovery.shared.js";
import { recordRetryAttemptErrors } from "../retry-attempt-errors.js";
import { PlatformMessageNotDispatchedError } from "./deliver-types.js";

describe("delivery-queue policy", () => {
  describe("isProvenDeliveryNotSentError", () => {
    const createMarker = () =>
      new PlatformMessageNotDispatchedError("upload stopped before finalization", {
        cause: new Error("request timed out"),
      });

    it("accepts the channel-owned marker", () => {
      expect(isProvenDeliveryNotSentError(createMarker())).toBe(true);
    });

    it("rejects a platform error that copies only the marker code", () => {
      const forged = Object.assign(new Error("remote platform failure"), {
        code: createMarker().code,
      });
      expect(isProvenDeliveryNotSentError(forged)).toBe(false);
    });

    it.each(["connection reset after write", null])(
      "rejects a marked aggregate with an unproven %s branch",
      (unprovenBranch) => {
        expect(
          isProvenDeliveryNotSentError(new AggregateError([createMarker(), unprovenBranch])),
        ).toBe(false);
      },
    );

    it("rejects a marker that follows an ambiguous retry attempt", () => {
      const marker = createMarker();
      recordRetryAttemptErrors(marker, [new Error("connection reset after write"), marker]);
      expect(isProvenDeliveryNotSentError(marker)).toBe(false);
    });
  });

  describe("isDeliveryRecoveryRetryEligible", () => {
    it("allows first replay after crash for retryCount=0 without lastAttemptAt", () => {
      const now = Date.now();
      const result = isDeliveryRecoveryRetryEligible(
        {
          id: "entry-1",
          enqueuedAt: now,
          retryCount: 0,
        },
        now,
      );
      expect(result).toEqual({ eligible: true });
    });

    it("defers retry entries until backoff window elapses", () => {
      const now = Date.now();
      const result = isDeliveryRecoveryRetryEligible(
        {
          id: "entry-2",
          enqueuedAt: now - 30_000,
          retryCount: 3,
          lastAttemptAt: now,
        },
        now,
      );
      expect(result.eligible).toBe(false);
      if (result.eligible) {
        throw new Error("Expected ineligible retry entry");
      }
      expect(result.remainingBackoffMs).toBe(120_000);
    });
  });
});
