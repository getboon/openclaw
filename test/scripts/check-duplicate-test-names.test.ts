// Check Duplicate Test Names tests cover the describe/it duplicate scanner.
import { describe, expect, it } from "vitest";
import { findDuplicateTestNames } from "../../scripts/check-duplicate-test-names.mts";

describe("findDuplicateTestNames", () => {
  it("flags a repeated test name under the same describe path", () => {
    const groups = findDuplicateTestNames(
      `
      describe("suite", () => {
        it("does the thing", () => {});
        it("does the thing", () => {});
      });
      `,
      "fixture.test.ts",
    );
    expect(groups).toEqual([{ describePath: "suite", name: "does the thing", lines: [3, 4] }]);
  });

  it("does not flag the same test name under different nested describe scopes", () => {
    const groups = findDuplicateTestNames(
      `
      describe("outer", () => {
        describe("variant a", () => {
          it("handles input", () => {});
        });
        describe("variant b", () => {
          it("handles input", () => {});
        });
      });
      `,
      "fixture.test.ts",
    );
    expect(groups).toEqual([]);
  });

  it("does not flag it.each rows as duplicates of each other", () => {
    const groups = findDuplicateTestNames(
      `
      describe("suite", () => {
        it.each([1, 2, 3])("handles %s", (value) => {});
      });
      `,
      "fixture.test.ts",
    );
    expect(groups).toEqual([]);
  });

  it("scopes literal tests under a describe.each suite separately per suite", () => {
    const groups = findDuplicateTestNames(
      `
      describe.each(["a", "b"])("%s runner", (variant) => {
        it("boots cleanly", () => {});
      });
      describe.each(["c", "d"])("%s runner", (variant) => {
        it("boots cleanly", () => {});
      });
      `,
      "fixture.test.ts",
    );
    expect(groups).toEqual([]);
  });

  it("scopes literal tests under a dynamically titled describe separately per suite", () => {
    const groups = findDuplicateTestNames(
      `
      for (const mode of ["a", "b"]) {
        describe(\`mode \${mode}\`, () => {
          it("boots cleanly", () => {});
        });
      }
      `,
      "fixture.test.ts",
    );
    expect(groups).toEqual([]);
  });

  it("does not alias distinct describe-path/title pairs through unescaped delimiters", () => {
    const groups = findDuplicateTestNames(
      `
      describe("a::b", () => {
        it("c", () => {});
      });
      describe("a", () => {
        it("b::c", () => {});
      });
      `,
      "fixture.test.ts",
    );
    expect(groups).toEqual([]);
  });
});
