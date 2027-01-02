// Plugin Boundary Report tests cover plugin boundary report script behavior.
import { beforeAll, describe, expect, it } from "vitest";
import {
  collectCompatDebt,
  createPluginBoundaryReport,
  extractCompatTokensFromValues,
  isPluginCompatEligibleForRemoval,
  resolveCompatRemovalEligibility,
  type PluginBoundaryReportResult,
} from "../../scripts/plugin-boundary-report.js";
import { listPluginCompatRecords } from "../../src/plugins/compat/registry.js";

const existingPendingCodes = new Set([
  "sdk-untrusted-context-identifier-aliases",
  "plugin-sdk-media-understanding-public-demotion",
  "plugin-sdk-memory-host-core-public-demotion",
  "plugin-sdk-channel-lifecycle-subpath",
  "plugin-sdk-channel-message-subpath",
  "plugin-sdk-channel-reply-pipeline-subpath",
  "plugin-sdk-config-runtime-subpath",
  "plugin-sdk-infra-runtime-subpath",
  "plugin-sdk-plugin-config-runtime-public-demotion",
]);

describe("plugin-boundary-report", () => {
  let summaryResult: PluginBoundaryReportResult;

  beforeAll(() => {
    summaryResult = createPluginBoundaryReport(["--summary", "--json"]);
  });

  it("emits compact CI-safe summary JSON", () => {
    const summary = JSON.parse(summaryResult.stdout) as {
      compat?: {
        removalPendingCount?: unknown;
        removalPendingDueCount?: unknown;
        removalPending?: Array<{
          code?: unknown;
          removeAfter?: unknown;
          blocker?: unknown;
          readerCount?: unknown;
          readerSample?: unknown;
          dueForReview?: unknown;
        }>;
      };
      memoryHostSdk?: {
        implementation?: unknown;
      };
    };

    expect(summaryResult.exitCode).toBe(0);
    expect(summaryResult.stderr).toBe("");
    expect(summary.compat?.removalPendingCount).toBe(20);
    expect(summary.compat?.removalPendingDueCount).toEqual(expect.any(Number));
    expect(summary.compat?.removalPending?.map((record) => record.code)).toEqual([
      "sdk-untrusted-context-identifier-aliases",
      "plugin-sdk-media-understanding-public-demotion",
      "plugin-sdk-memory-host-core-public-demotion",
      "agent-harness-terminal-result-aliases",
      "message-presentation-legacy-bridges",
      "official-plugin-export-aliases",
      "plugin-sdk-channel-lifecycle-subpath",
      "plugin-sdk-channel-message-subpath",
      "plugin-sdk-channel-reply-pipeline-subpath",
      "plugin-sdk-channel-setup-input-fields",
      "plugin-sdk-config-runtime-subpath",
      "plugin-runtime-api-compat-aliases",
      "plugin-provider-manifest-compat-aliases",
      "plugin-sdk-provider-owned-helper-shims",
      "media-legacy-projection",
      "memory-host-compatibility-aliases",
      "plugin-sdk-broad-runtime-barrels",
      "plugin-sdk-focused-compat-aliases",
      "plugin-sdk-infra-runtime-subpath",
      "plugin-sdk-plugin-config-runtime-public-demotion",
    ]);
    for (const record of summary.compat?.removalPending ?? []) {
      expect(record.removeAfter).toMatch(/^\d{4}-\d{2}-\d{2}$/u);
      expect(record.blocker).toEqual(expect.stringMatching(/retain|replacement/iu));
      expect(record.readerCount).toEqual(expect.any(Number));
      if (existingPendingCodes.has(String(record.code))) {
        expect(record.readerSample).toEqual(expect.arrayContaining([expect.any(String)]));
      } else {
        expect(record.removeAfter).toBe("2026-10-01");
        expect(Array.isArray(record.readerSample)).toBe(true);
        for (const reader of record.readerSample as unknown[]) {
          expect(reader).toEqual(expect.any(String));
        }
      }
      expect((record.readerSample as unknown[]).length).toBeLessThanOrEqual(5);
      expect(record.dueForReview).toEqual(expect.any(Boolean));
    }
    expect(["private-core-bridge", "private-package-core-integrated"]).toContain(
      summary.memoryHostSdk?.implementation,
    );
  });

  it("treats removeAfter as the final compatibility day", () => {
    expect(
      isPluginCompatEligibleForRemoval("2026-08-12", new Date("2026-08-12T23:59:59.999Z")),
    ).toBe(false);
    expect(
      isPluginCompatEligibleForRemoval("2026-08-12", new Date("2026-08-13T00:00:00.000Z")),
    ).toBe(true);
    expect(isPluginCompatEligibleForRemoval(undefined, new Date("2026-08-13T00:00:00.000Z"))).toBe(
      false,
    );
  });

  it("renders removal-pending blockers and reader references without changing fail gates", () => {
    const result = createPluginBoundaryReport(["--summary"]);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("removalPending=20");
    expect(result.stdout).not.toContain("agent-harness-sdk-alias");
    expect(result.stdout).toMatch(/blocker=.*retain the public/iu);
    expect(result.stdout).toMatch(/readerRefs=\d+ readers=/u);
  });

  it("reports the inbound reply dispatch major-version gate as date-ineligible", () => {
    const jsonResult = createPluginBoundaryReport(["--json", "--owner", "channel"]);
    const report = JSON.parse(jsonResult.stdout) as {
      compat?: {
        records?: Array<{
          code?: unknown;
          removeAfter?: unknown;
          removalGate?: unknown;
          eligibleForRemoval?: unknown;
        }>;
      };
    };
    const record = report.compat?.records?.find(
      (candidate) => candidate.code === "plugin-sdk-inbound-reply-dispatch-subpath",
    );

    expect(jsonResult.exitCode).toBe(0);
    expect(record).toMatchObject({
      removalGate: "next-plugin-sdk-major",
      eligibleForRemoval: false,
    });
    expect(record?.removeAfter).toBeUndefined();

    const textResult = createPluginBoundaryReport(["--owner", "channel"]);
    expect(textResult.stdout).toContain(
      "next-plugin-sdk-major plugin-sdk-inbound-reply-dispatch-subpath",
    );
    expect(textResult.stdout).not.toContain("no-date plugin-sdk-inbound-reply-dispatch-subpath");
  });

  it("no longer reports zero readers for removal-pending records with TypeName.member surfaces", () => {
    const result = createPluginBoundaryReport(["--summary"]);
    for (const code of [
      "agent-harness-terminal-result-aliases",
      "plugin-provider-manifest-compat-aliases",
      "plugin-sdk-channel-setup-input-fields",
    ]) {
      expect(result.stdout).not.toMatch(
        new RegExp(`${code} due=\\w+ blocker=.* readerRefs=0 readers=none`, "u"),
      );
    }
  });
});

describe("extractCompatTokensFromValues", () => {
  it.each([
    [
      "a TypeName.member surface",
      "AgentHarnessAttemptResult.aborted",
      ["AgentHarnessAttemptResult.aborted", "aborted"],
    ],
    [
      "a TypeName.member surface with a longer member name",
      "AgentHarnessDeliveryDefaults.sourceVisibleReplies",
      ["AgentHarnessDeliveryDefaults.sourceVisibleReplies", "sourceVisibleReplies"],
    ],
    [
      "a backticked call surface",
      "`getSessionEntry(...)`",
      ["getSessionEntry", "getSessionEntry(...)"],
    ],
    [
      "an openclaw subpath followed by its exported symbol",
      "openclaw/plugin-sdk/session-store-runtime loadSessionStore",
      ["loadSessionStore", "openclaw/plugin-sdk/session-store-runtime"],
    ],
    ["an OPENCLAW_ env var", "OPENCLAW_A2UI_BUNDLE_HASH_FILE", ["OPENCLAW_A2UI_BUNDLE_HASH_FILE"]],
    [
      "a bare uppercase snake-case constant without the OPENCLAW_ prefix",
      "GOOGLE_THINKING_STREAM_HOOKS",
      ["GOOGLE_THINKING_STREAM_HOOKS"],
    ],
    [
      "a bare camelCase identifier with no dot or underscore",
      "isOpenAICompatibleThinkingEnabled",
      ["isOpenAICompatibleThinkingEnabled"],
    ],
    ["plain lowercase prose", "plugin boundary report compatibility inventory", []],
  ])("tokenizes %s", (_label, input, expected) => {
    expect(extractCompatTokensFromValues([input])).toEqual(expected);
  });
});

describe("collectCompatDebt", () => {
  it("keeps the two real blocking records ineligible once their date passes, given their real readers", () => {
    const records = listPluginCompatRecords().filter(
      (record) =>
        record.code === "deprecated-session-store-beta5-api" ||
        record.code === "plugin-sdk-session-agent-resolution-aliases",
    );
    expect(records).toHaveLength(2);

    const farFuture = new Date("2099-01-01T00:00:00Z");
    const files = [
      {
        file: "/repo/extensions/example/src/index.ts",
        relativeFile: "extensions/example/src/index.ts",
        source: "await loadSessionStore(ctx)",
      },
      {
        file: "/repo/src/agents/example.ts",
        relativeFile: "src/agents/example.ts",
        source: "resolveSessionAgentIds(params)",
      },
    ];

    const debt = collectCompatDebt(records, files, farFuture);

    expect(debt).toHaveLength(2);
    for (const record of debt) {
      expect(record.eligibleForRemoval).toBe(false);
    }
  });

  it("becomes eligible only once its real readers are gone, independent of wall-clock date", () => {
    const [record] = listPluginCompatRecords().filter(
      (candidate) => candidate.code === "deprecated-session-store-beta5-api",
    );
    expect(record).toBeDefined();
    const farFuture = new Date("2099-01-01T00:00:00Z");

    expect(collectCompatDebt([record!], [], farFuture)[0]?.eligibleForRemoval).toBe(true);
  });
});

describe("resolveCompatRemovalEligibility", () => {
  it("never authorizes removal when no token could be extracted for the record", () => {
    // A record this report cannot search for at all must never be treated as safe to delete,
    // regardless of its date or how many files happen to match an empty token set.
    expect(resolveCompatRemovalEligibility([], [], true)).toBe(false);
  });

  it("authorizes removal only once the record is date-eligible and has zero measured readers", () => {
    expect(resolveCompatRemovalEligibility(["token"], [], true)).toBe(true);
    expect(resolveCompatRemovalEligibility(["token"], ["some/file.ts"], true)).toBe(false);
    expect(resolveCompatRemovalEligibility(["token"], [], false)).toBe(false);
  });
});
