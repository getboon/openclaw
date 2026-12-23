import { expectDefined } from "@openclaw/normalization-core";
import type { AgentMessage } from "openclaw/plugin-sdk/agent-core";
import { describe, expect, it, vi } from "vitest";
import { redactTranscriptMessage } from "../agents/transcript-redact.js";
import { createToolProbeNonce, hasExpectedToolNonce } from "./live-tool-probe.test-helpers.js";

const fixture = vi.hoisted(() => ({
  uuid: "81ec0f76-1bcb-41d5-91fc-ff88c022d50b",
}));

vi.mock("node:crypto", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:crypto")>()),
  randomUUID: () => fixture.uuid,
}));

function persistedText(text: string): string {
  const message = { role: "assistant", content: [{ type: "text", text }] } as AgentMessage;
  // logging.redactSensitive was retired (legacy-config-migrations.runtime.tier-eval.ts); "tools"
  // mode is now the unconditional default, so no config override is needed to exercise it.
  const persisted = redactTranscriptMessage(message);
  return expectDefined(
    (persisted as { content: Array<{ text: string }> }).content[0],
    "persisted content[0]",
  ).text;
}

describe("live tool probe nonce persistence", () => {
  // The UUID segment "...91fc-ff88c022d50b" once collided with the Firecrawl
  // `fc-` token pattern (fully redacted, no boundary check). Upstream commit
  // 7d8adb1ecef6 ("fix(logging): preserve embedded token-like identifiers")
  // added IDENTIFIER_SAFE_TOKEN_BOUNDARY so an `fc-` fragment preceded by an
  // alphanumeric character (as inside this UUID) is intentionally left
  // unredacted; see src/logging/redact-patterns.ts's `fc-` pattern. The
  // removed sibling case here asserted the old (now-reverted) collision
  // behavior and directly contradicted that fix.

  it("preserves complete probe markers through real transcript redaction", () => {
    const nonce = createToolProbeNonce();
    expect(nonce).toBe("81ec0f761bcb41d591fcff88c022d50b");
    const alpha = `tool-read-alpha-${nonce}`;
    const beta = `tool-read-beta-${nonce}`;
    const persisted = persistedText(`${alpha} ${beta}`);
    expect(hasExpectedToolNonce(persisted, alpha, beta)).toBe(true);
    expect(persistedText(nonce)).toBe(nonce);
    expect(hasExpectedToolNonce(persistedText(alpha), alpha, beta)).toBe(false);
  });
});
