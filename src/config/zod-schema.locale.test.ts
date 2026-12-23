import { afterEach, describe, expect, it, vi } from "vitest";

function firstIssueMessage(result: {
  success: boolean;
  error?: { issues: Array<{ message: string }> };
}): string {
  if (result.success) {
    throw new Error("expected parse failure");
  }
  return result.error?.issues[0]?.message ?? "";
}

describe("zod default locale", () => {
  afterEach(() => {
    vi.resetModules();
  });

  it("keeps OpenClawSchema issue messages human-readable", async () => {
    vi.resetModules();
    // zod@4.6.7 hooks its default-locale registration into ZodType's own
    // constructor rather than a tree-shakeable top-level side effect, so by
    // the time any schema parses, a locale is already present; this checks
    // that OpenClaw's own explicit installZodDefaultLocale() call
    // (zod-schema.ts) still leaves one registered as a defense-in-depth
    // guarantee, and that real config validation reads as useful English.
    const { z } = await import("zod");
    const { OpenClawSchema } = await import("./zod-schema.js");
    expect(z.config().localeError).toBeDefined();

    const unrecognizedKey = OpenClawSchema.safeParse({
      agents: { defaults: { session: { pruneAfter: "1d" } } },
    });
    expect(firstIssueMessage(unrecognizedKey)).toBe('Unrecognized key: "session"');
    const typeError = OpenClawSchema.safeParse({ gateway: { port: "not-a-number" } });
    expect(firstIssueMessage(typeError)).toBe("Invalid input: expected number, received string");
  });
});
