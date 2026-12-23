import { describe, expect, it } from "vitest";
import { isRunnerAbortError } from "./abort.js";

describe("isRunnerAbortError", () => {
  it("matches an AbortError by name", () => {
    const err = new Error("whatever");
    err.name = "AbortError";
    expect(isRunnerAbortError(err)).toBe(true);
  });

  it("matches a lower-level message mentioning aborted", () => {
    expect(isRunnerAbortError(new Error("tool run was aborted"))).toBe(true);
  });

  it("does not match an unrelated error", () => {
    expect(isRunnerAbortError(new Error("provider 500"))).toBe(false);
  });
});
