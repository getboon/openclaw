// Qa Lab tests cover confidence report plugin behavior: gateway-sentinel
// classification (environment-blocked vs product/plugin failures),
// corrupt/schema-invalid/empty/mismatched suite artifact handling, generic
// summary lane evidence requirements (runtime-parity, JSONL replay,
// confidence self-test), classified-vs-unclassified failing lanes, and
// self-test artifact writing. Strict zero-unknowns/global-pass gating, suite
// lifecycle/skip/backfill handling, and token-efficiency evidence live in
// confidence-report.test.ts.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildQaConfidenceReport,
  renderQaConfidenceMarkdownReport,
  writeQaConfidenceSelfTestArtifacts,
} from "./confidence-report.js";

describe("qa confidence report", () => {
  let tempRoot: string;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "qa-confidence-"));
  });

  afterEach(async () => {
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  async function writeJson(relativePath: string, payload: unknown) {
    const filePath = path.join(tempRoot, relativePath);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const value =
      relativePath.endsWith("qa-suite-summary.json") &&
      payload &&
      typeof payload === "object" &&
      !Array.isArray(payload) &&
      !("run" in payload)
        ? { run: { status: "completed" }, ...payload }
        : payload;
    await fs.writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    return filePath;
  }

  it("classifies environment-blocking gateway sentinels without turning them into unknowns", async () => {
    await writeJson("live/qa-suite-summary.json", {
      counts: { total: 1, passed: 1, skipped: 0, failed: 0 },
      gatewayLogSentinels: [
        {
          kind: "live-quota-or-subscription",
          verdict: "environment-blocked",
          owner: "environment",
          productImpact: "P4",
          qaImpact: "P0",
          line: 12,
          text: "OpenAI quota exceeded",
        },
      ],
    });

    const report = await buildQaConfidenceReport({
      manifest: {
        version: 1,
        profile: "codex-100",
        lanes: [
          {
            id: "first-hour-live",
            title: "First hour live",
            kind: "qa-suite-summary",
            artifact: "live/qa-suite-summary.json",
            required: true,
          },
        ],
      },
      artifactRoot: tempRoot,
      strictZeroUnknowns: true,
      generatedAt: "2026-05-13T00:00:00.000Z",
    });

    expect(report.pass).toBe(true);
    expect(report.globalPass).toBe(false);
    expect(report.counts).toMatchObject({ blocked: 1, unknown: 0 });
    expect(report.lanes[0]).toMatchObject({
      status: "blocked",
      verdict: "environment-blocked",
    });
  });

  it("does not let environment sentinels hide separate suite failures", async () => {
    await writeJson("live/qa-suite-summary.json", {
      counts: { total: 2, passed: 1, skipped: 0, failed: 1 },
      gatewayLogSentinels: [
        {
          kind: "live-quota-or-subscription",
          verdict: "environment-blocked",
          owner: "environment",
          line: 12,
          text: "OpenAI quota exceeded",
        },
      ],
      scenarios: [
        { name: "quota", status: "pass" },
        { name: "unrelated-drift", status: "fail" },
      ],
    });

    const report = await buildQaConfidenceReport({
      manifest: {
        version: 1,
        profile: "codex-100",
        lanes: [
          {
            id: "first-hour-live",
            title: "First hour live",
            kind: "qa-suite-summary",
            artifact: "live/qa-suite-summary.json",
            required: true,
            missingVerdict: "environment-blocked",
          },
        ],
      },
      artifactRoot: tempRoot,
      strictZeroUnknowns: true,
      generatedAt: "2026-05-13T00:00:00.000Z",
    });

    expect(report.pass).toBe(false);
    expect(report.counts).toMatchObject({ blocked: 0, unknown: 1 });
    expect(report.lanes[0]).toMatchObject({ status: "unknown" });
    expect(report.lanes[0]?.details).toContain("suite also reports failures");
  });

  it("classifies product and plugin gateway sentinels as known failing lanes", async () => {
    await writeJson("live/qa-suite-summary.json", {
      counts: { total: 1, passed: 1, skipped: 0, failed: 0 },
      scenarios: [
        {
          name: "plugin hook health sentinel",
          status: "pass",
          steps: [],
          runtimeParity: {
            scenarioId: "plugin-hook-health-sentinel",
            drift: "none",
            cells: {
              openclaw: { status: "pass", sentinelFindings: [] },
              codex: {
                status: "pass",
                sentinelFindings: [
                  {
                    kind: "plugin-hook-failure",
                    verdict: "qa-harness-bug",
                    owner: "plugin",
                    productImpact: "P1",
                    qaImpact: "P0",
                    line: 4,
                    text: "before_prompt_build hook failed",
                  },
                ],
              },
            },
          },
        },
      ],
    });

    const report = await buildQaConfidenceReport({
      manifest: {
        version: 1,
        profile: "codex-100",
        lanes: [
          {
            id: "first-hour-live",
            title: "First hour live",
            kind: "qa-suite-summary",
            artifact: "live/qa-suite-summary.json",
            required: true,
          },
        ],
      },
      artifactRoot: tempRoot,
      strictZeroUnknowns: true,
      generatedAt: "2026-05-13T00:00:00.000Z",
    });

    expect(report.pass).toBe(true);
    expect(report.globalPass).toBe(false);
    expect(report.counts).toMatchObject({ failed: 1, unknown: 0 });
    expect(report.lanes[0]).toMatchObject({
      status: "fail",
      verdict: "qa-harness-bug",
    });
  });

  it("treats corrupt artifacts as unknown instead of allowed missing lanes", async () => {
    const artifactPath = path.join(tempRoot, "live", "qa-suite-summary.json");
    await fs.mkdir(path.dirname(artifactPath), { recursive: true });
    await fs.writeFile(artifactPath, "{not-json", "utf8");

    const report = await buildQaConfidenceReport({
      manifest: {
        version: 1,
        profile: "codex-100",
        lanes: [
          {
            id: "first-hour-live",
            title: "First hour live",
            kind: "qa-suite-summary",
            artifact: "live/qa-suite-summary.json",
            required: true,
            missingVerdict: "environment-blocked",
          },
        ],
      },
      artifactRoot: tempRoot,
      strictZeroUnknowns: true,
      generatedAt: "2026-05-13T00:00:00.000Z",
    });

    expect(report.pass).toBe(false);
    expect(report.counts).toMatchObject({ blocked: 0, unknown: 1 });
    expect(report.lanes[0]).toMatchObject({
      status: "unknown",
    });
    expect(report.lanes[0]?.details).toContain("artifact unreadable");
  });

  it("treats schema-invalid suite artifacts as unknown", async () => {
    await writeJson("live/qa-suite-summary.json", {});

    const report = await buildQaConfidenceReport({
      manifest: {
        version: 1,
        profile: "codex-100",
        lanes: [
          {
            id: "first-hour-live",
            title: "First hour live",
            kind: "qa-suite-summary",
            artifact: "live/qa-suite-summary.json",
            required: true,
          },
        ],
      },
      artifactRoot: tempRoot,
      strictZeroUnknowns: true,
      generatedAt: "2026-05-13T00:00:00.000Z",
    });

    expect(report.pass).toBe(false);
    expect(report.counts.unknown).toBe(1);
    expect(report.lanes[0]?.details).toContain("missing counts.failed and scenarios[]");
  });

  it("treats empty suite artifacts as unknown", async () => {
    await writeJson("live/qa-suite-summary.json", {
      counts: { total: 0, passed: 0, skipped: 0, failed: 0 },
      scenarios: [],
    });

    const report = await buildQaConfidenceReport({
      manifest: {
        version: 1,
        profile: "codex-100",
        lanes: [
          {
            id: "first-hour-live",
            title: "First hour live",
            kind: "qa-suite-summary",
            artifact: "live/qa-suite-summary.json",
            required: true,
            failureVerdict: "qa-harness-bug",
          },
        ],
      },
      artifactRoot: tempRoot,
      strictZeroUnknowns: true,
      generatedAt: "2026-05-13T00:00:00.000Z",
    });

    expect(report.pass).toBe(false);
    expect(report.counts).toMatchObject({ failed: 0, unknown: 1 });
    expect(report.lanes[0]).toMatchObject({ status: "unknown" });
    expect(report.lanes[0]?.details).toContain("no executed scenarios");
  });

  it("treats suite count and scenario mismatches as unknown", async () => {
    await writeJson("live/qa-suite-summary.json", {
      counts: { total: 2, passed: 2, skipped: 0, failed: 0 },
      scenarios: [
        { name: "passing", status: "pass" },
        { name: "stale-failure", status: "fail" },
      ],
    });

    const report = await buildQaConfidenceReport({
      manifest: {
        version: 1,
        profile: "codex-100",
        lanes: [
          {
            id: "first-hour-live",
            title: "First hour live",
            kind: "qa-suite-summary",
            artifact: "live/qa-suite-summary.json",
            required: true,
            failureVerdict: "qa-harness-bug",
          },
        ],
      },
      artifactRoot: tempRoot,
      strictZeroUnknowns: true,
      generatedAt: "2026-05-13T00:00:00.000Z",
    });

    expect(report.pass).toBe(false);
    expect(report.counts).toMatchObject({ failed: 0, unknown: 1 });
    expect(report.lanes[0]).toMatchObject({ status: "unknown" });
    expect(report.lanes[0]?.details).toContain("count/scenario mismatch");
  });

  it("treats impossible suite counts as unknown", async () => {
    for (const [artifact, expectedDetail] of [
      [
        { counts: { total: 1, passed: -1, skipped: 0, failed: 0 } },
        "counts.passed must be a non-negative safe integer",
      ],
      [
        { counts: { total: 1, passed: 2, failed: 0 } },
        "counts.total=1 is less than provided count sum=2",
      ],
      [
        { counts: { total: 1, skipped: 2, failed: 0 } },
        "counts.total=1 is less than provided count sum=2",
      ],
      [
        { counts: { total: 5, passed: 2, skipped: 2, failed: 0 } },
        "counts.total=5 does not match counts.passed+counts.failed+counts.skipped=4",
      ],
    ] as const) {
      await writeJson("live/qa-suite-summary.json", artifact);

      const report = await buildQaConfidenceReport({
        manifest: {
          version: 1,
          profile: "codex-100",
          lanes: [
            {
              id: "first-hour-live",
              title: "First hour live",
              kind: "qa-suite-summary",
              artifact: "live/qa-suite-summary.json",
              required: true,
              failureVerdict: "qa-harness-bug",
            },
          ],
        },
        artifactRoot: tempRoot,
        strictZeroUnknowns: true,
        generatedAt: "2026-05-13T00:00:00.000Z",
      });

      expect(report.pass).toBe(false);
      expect(report.counts).toMatchObject({ failed: 0, unknown: 1 });
      expect(report.lanes[0]).toMatchObject({ status: "unknown" });
      expect(report.lanes[0]?.details).toContain(expectedDetail);
    }
  });

  it("requires generic summary lanes to expose an explicit pass signal", async () => {
    await writeJson("runtime/qa-runtime-parity-summary.json", {});

    const report = await buildQaConfidenceReport({
      manifest: {
        version: 1,
        profile: "codex-100",
        lanes: [
          {
            id: "runtime-parity",
            title: "Runtime parity",
            kind: "runtime-parity-summary",
            artifact: "runtime/qa-runtime-parity-summary.json",
            required: true,
          },
        ],
      },
      artifactRoot: tempRoot,
      strictZeroUnknowns: true,
      generatedAt: "2026-05-13T00:00:00.000Z",
    });

    expect(report.pass).toBe(false);
    expect(report.counts.unknown).toBe(1);
    expect(report.lanes[0]?.details).toContain("explicit pass signal");
  });

  it("requires JSONL replay summaries to contain replayed user turns", async () => {
    for (const [artifact, expectedDetail] of [
      [{ transcripts: [] }, "no transcripts"],
      [
        { transcripts: [{ transcriptPath: "empty.jsonl", userTurnCount: 0, drift: [] }] },
        "no replayed user turns",
      ],
      [
        { transcripts: [{ transcriptPath: "missing-drift.jsonl", userTurnCount: 1 }] },
        "missing drift array",
      ],
    ] as const) {
      await writeJson("jsonl/qa-jsonl-replay-summary.json", artifact);

      const report = await buildQaConfidenceReport({
        manifest: {
          version: 1,
          profile: "codex-100",
          lanes: [
            {
              id: "jsonl-expanded",
              title: "Expanded JSONL replay",
              kind: "jsonl-replay-summary",
              artifact: "jsonl/qa-jsonl-replay-summary.json",
              required: true,
              failureVerdict: "fixture-bug",
            },
          ],
        },
        artifactRoot: tempRoot,
        strictZeroUnknowns: true,
        generatedAt: "2026-05-13T00:00:00.000Z",
      });

      expect(report.pass).toBe(false);
      expect(report.counts).toMatchObject({ failed: 0, unknown: 1 });
      expect(report.lanes[0]).toMatchObject({ status: "unknown" });
      expect(report.lanes[0]?.details).toContain(expectedDetail);
    }
  });

  it("requires confidence self-test summaries to contain every seeded canary", async () => {
    for (const [artifact, expectedDetail] of [
      [{ pass: true, canaries: [] }, "no canaries"],
      [
        { pass: true, canaries: [{ id: "prompt-drift", detected: true }] },
        "missing expected canaries",
      ],
    ] as const) {
      await writeJson("confidence-self-test/qa-confidence-self-test-summary.json", artifact);

      const report = await buildQaConfidenceReport({
        manifest: {
          version: 1,
          profile: "codex-100",
          lanes: [
            {
              id: "confidence-self-test",
              title: "Confidence self-test",
              kind: "self-test-summary",
              artifact: "confidence-self-test/qa-confidence-self-test-summary.json",
              required: true,
              failureVerdict: "qa-harness-bug",
            },
          ],
        },
        artifactRoot: tempRoot,
        strictZeroUnknowns: true,
        generatedAt: "2026-05-13T00:00:00.000Z",
      });

      expect(report.pass).toBe(false);
      expect(report.counts).toMatchObject({ failed: 0, unknown: 1 });
      expect(report.lanes[0]).toMatchObject({ status: "unknown" });
      expect(report.lanes[0]?.details).toContain(expectedDetail);
    }
  });

  it("fails strict zero-unknowns for an unclassified failing lane", async () => {
    await writeJson("first-hour/qa-suite-summary.json", {
      counts: { total: 18, passed: 17, failed: 1 },
      scenarios: [{ name: "approval-turn-tool-followthrough", status: "fail", steps: [] }],
    });

    const report = await buildQaConfidenceReport({
      manifest: {
        version: 1,
        profile: "codex-100",
        lanes: [
          {
            id: "first-hour-20-direct",
            title: "First-hour 20 direct",
            kind: "qa-suite-summary",
            artifact: "first-hour/qa-suite-summary.json",
            required: true,
          },
        ],
      },
      artifactRoot: tempRoot,
      strictZeroUnknowns: true,
      generatedAt: "2026-05-12T00:00:00.000Z",
    });

    expect(report.pass).toBe(false);
    expect(report.counts.unknown).toBe(1);
    expect(report.failures[0]).toContain("first-hour-20-direct is unclassified");
  });

  it("accepts a classified failing lane without treating it as unknown", async () => {
    await writeJson("jsonl/qa-jsonl-replay-summary.json", {
      transcripts: [
        {
          transcriptPath: "curated.jsonl",
          userTurnCount: 2,
          drift: ["none", "tool-result-shape"],
          firstDriftAtTurn: 2,
        },
      ],
    });

    const report = await buildQaConfidenceReport({
      manifest: {
        version: 1,
        profile: "codex-100",
        lanes: [
          {
            id: "jsonl-expanded",
            title: "Expanded JSONL replay",
            kind: "jsonl-replay-summary",
            artifact: "jsonl/qa-jsonl-replay-summary.json",
            required: true,
            failureVerdict: "fixture-bug",
            productImpact: "P4",
            qaImpact: "P1",
          },
        ],
      },
      artifactRoot: tempRoot,
      strictZeroUnknowns: true,
      generatedAt: "2026-05-12T00:00:00.000Z",
    });

    expect(report.pass).toBe(true);
    expect(report.globalPass).toBe(false);
    expect(report.counts.failed).toBe(1);
    expect(report.counts.unknown).toBe(0);
    expect(report.lanes[0]).toMatchObject({
      status: "fail",
      verdict: "fixture-bug",
      productImpact: "P4",
      qaImpact: "P1",
    });
  });

  it("emits confidence self-test canaries for every drift class we need to catch", async () => {
    const { summary } = await writeQaConfidenceSelfTestArtifacts({
      outputDir: tempRoot,
      generatedAt: "2026-05-12T00:00:00.000Z",
    });

    expect(summary.pass).toBe(true);
    expect(summary.canaries.map((canary) => canary.id)).toEqual([
      "prompt-drift",
      "tool-description-schema-drift",
      "runtime-tool-call-drop",
      "tool-result-mismatch",
      "failure-mode-drift",
      "token-efficiency-regression",
      "jsonl-replay-ordering-drift",
    ]);
    expect(summary.canaries.every((canary) => canary.detected)).toBe(true);
  });

  it("escapes backslashes before pipes in markdown table cells", () => {
    const markdown = renderQaConfidenceMarkdownReport({
      generatedAt: "2026-05-12T00:00:00.000Z",
      profile: "codex-100",
      strictZeroUnknowns: true,
      strictGlobalPass: true,
      pass: true,
      zeroUnknowns: true,
      globalPass: true,
      counts: { total: 1, passed: 1, failed: 0, blocked: 0, missing: 0, unknown: 0 },
      failures: [],
      lanes: [
        {
          id: "escape-check",
          title: "Escape check",
          kind: "qa-suite-summary",
          artifact: "escape-check.json",
          artifactPath: "/tmp/escape-check.json",
          required: true,
          status: "pass",
          details: "ends with backslash\\ | next cell",
        },
      ],
    });

    expect(markdown).toContain("ends with backslash\\\\ \\| next cell");
  });

  it("writes confidence self-test artifacts", async () => {
    const result = await writeQaConfidenceSelfTestArtifacts({
      outputDir: tempRoot,
      generatedAt: "2026-05-12T00:00:00.000Z",
    });

    await expect(fs.stat(result.summaryPath)).resolves.toBeTruthy();
    await expect(fs.stat(result.reportPath)).resolves.toBeTruthy();
    const summary = JSON.parse(await fs.readFile(result.summaryPath, "utf8")) as { pass: boolean };
    expect(summary.pass).toBe(true);
  });
});
