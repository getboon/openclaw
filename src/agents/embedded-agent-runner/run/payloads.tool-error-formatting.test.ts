// Error payload tests cover mutating tool-error suppression, exec/bg-process
// raw-metadata and command-text formatting, recovered-tool status badges, and
// verbose-detail gating. Provider error sanitization and non-mutating/
// sessions_spawn tool-error suppression live in payloads.errors.test.ts.
import type { AssistantMessage } from "openclaw/plugin-sdk/llm";
import { describe, expect, it, vi } from "vitest";
// Classification fixtures here exercise message/status tables. Provider-attributed
// structured signals otherwise cross the plugin-consult gate and cold-materialize
// the full bundled provider runtime, timing the unit test out under CI load
// (src/agents/CLAUDE.md: no full-runtime cold loads for table coverage).
vi.mock("../../../plugins/provider-hook-runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../plugins/provider-hook-runtime.js")>();
  return {
    ...actual,
    resolveProviderHookPlugin: () => undefined,
    resolveProviderPluginsForHooks: () => [],
  };
});

import { getReplyPayloadMetadata } from "../../../auto-reply/reply-payload.js";
import { TOOL_LOOP_RUN_ENDED_CODE, TOOL_LOOP_RUN_ENDED_NOTICE } from "../../tool-loop-detection.js";
import {
  buildPayloads,
  expectSinglePayloadText,
  expectSingleToolErrorPayload,
} from "./payloads.test-helpers.js";

describe("buildEmbeddedRunPayloads", () => {
  function expectSinglePayloadSummary(
    payloads: ReturnType<typeof buildPayloads>,
    expected: { text: string; isError?: boolean },
  ) {
    expectSinglePayloadText(payloads, expected.text);
    if (expected.isError === undefined) {
      expect(payloads[0]?.isError).toBeUndefined();
      return;
    }
    expect(payloads[0]?.isError).toBe(expected.isError);
  }

  function expectNoPayloads(params: Parameters<typeof buildPayloads>[0]) {
    // Many suppression cases should produce no channel reply at all; keep the
    // assertion explicit so accidental fallback text is obvious.
    const payloads = buildPayloads(params);
    expect(payloads).toHaveLength(0);
  }

  it("suppresses non-mutating non-recoverable tool errors when messages.suppressToolErrors is enabled", () => {
    expectNoPayloads({
      lastToolError: { toolName: "browser", error: "connection timeout" },
      config: { messages: { suppressToolErrors: true } },
    });
  });

  it("suppresses genuinely-failed sessions_spawn errors when messages.suppressToolErrors is enabled", () => {
    // sessions_spawn honest-failure badge must still respect the operator's
    // global suppressToolErrors config (ENG-16868 review finding).
    expectNoPayloads({
      assistantTexts: [],
      lastToolError: { toolName: "sessions_spawn", error: "sub-agent step errored" },
      config: { messages: { suppressToolErrors: true } },
    });
  });

  it("suppresses mutating tool errors when suppressToolErrorWarnings is enabled", () => {
    expectNoPayloads({
      lastToolError: { toolName: "exec", error: "command not found" },
      suppressToolErrorWarnings: true,
    });
  });

  it.each([
    {
      name: "suppresses mutating tool errors when messages.suppressToolErrors is enabled",
      payload: {
        lastToolError: { toolName: "write", error: "connection timeout" },
        config: { messages: { suppressToolErrors: true } },
      },
      title: "Write",
      absentDetail: "connection timeout",
      suppressed: true,
    },
    {
      name: "shows recoverable tool errors for mutating tools",
      payload: {
        lastToolError: { toolName: "message", meta: "reply", error: "text required" },
      },
      title: "Message",
      absentDetail: "required",
    },
    {
      name: "shows non-recoverable tool failure summaries to the user",
      payload: {
        lastToolError: { toolName: "browser", error: "connection timeout" },
      },
      title: "Browser",
      absentDetail: "connection timeout",
    },
  ])("$name", ({ payload, title, absentDetail, suppressed }) => {
    const payloads = buildPayloads(payload);
    if (suppressed) {
      expect(payloads).toEqual([]);
      return;
    }
    expectSingleToolErrorPayload(payloads, { title, absentDetail });
  });

  it("does not surface a stale tool error when the turn yielded to a spawned subagent (ENG-19495)", () => {
    // Repro of thread 2445: the agent's own incidental message-tool status update
    // failed validation, then the agent spawned a subagent and yielded. The turn
    // has no answer text (the subagent answers later) — this must NOT be reported
    // to the user as a failure.
    const payloads = buildPayloads({
      yieldDetected: true,
      hasAcceptedSessionSpawn: true,
      runAborted: false, // yield forces runAborted=false and strips its synthetic aborted turn — not an abort
      assistantTexts: [],
      lastToolError: {
        toolName: "message",
        meta: "status update",
        error: "Boon Web message sends require two to five valid suggested replies",
      },
    });
    expect(payloads).toEqual([]);
  });

  it("still surfaces a tool error on a yield WITHOUT a spawned subagent (narrow gate) — ENG-19495", () => {
    // A plain yield-to-wait has no continuation, so a genuine failure must still show.
    const payloads = buildPayloads({
      yieldDetected: true,
      hasAcceptedSessionSpawn: false,
      lastToolError: { toolName: "message", meta: "reply", error: "text required" },
    });
    expectSingleToolErrorPayload(payloads, { title: "Message" });
  });

  it("still surfaces a tool error on a normal (non-yield) turn even if a subagent was spawned — ENG-19495", () => {
    const payloads = buildPayloads({
      yieldDetected: false,
      hasAcceptedSessionSpawn: true,
      lastToolError: { toolName: "browser", error: "connection timeout" },
    });
    expectSingleToolErrorPayload(payloads, { title: "Browser" });
  });

  it("shows mutating tool errors when assistant output claims success", () => {
    const payloads = buildPayloads({
      assistantTexts: ["Done."],
      lastAssistant: { stopReason: "end_turn" } as unknown as AssistantMessage,
      lastToolError: { toolName: "write", error: "file missing" },
    });

    expect(payloads).toHaveLength(2);
    expect(payloads[0]?.text).toBe("Done.");
    expect(payloads[1]?.isError).toBe(true);
    expect(payloads[1]?.text).toContain("Write");
    expect(payloads[1]?.text).not.toContain("missing");
    expect(getReplyPayloadMetadata(payloads[1] as object)?.nonTerminalToolErrorWarning).toBe(
      undefined,
    );
  });

  it("still shows write tool errors when timedOut is true but no fileTarget was recorded", () => {
    // Without `fileTarget` we cannot distinguish a confirmed file write from
    // an unrelated mutating-tool timeout, so the default-visible warning is
    // preserved to avoid hiding real failures.
    const payloads = buildPayloads({
      assistantTexts: ["Done."],
      lastAssistant: { stopReason: "end_turn" } as unknown as AssistantMessage,
      lastToolError: {
        toolName: "write",
        error: "invoke timed out",
        timedOut: true,
        mutatingAction: true,
      },
    });

    expect(payloads).toHaveLength(2);
    expect(payloads[1]?.isError).toBe(true);
    expect(payloads[1]?.text).toContain("Write");
  });

  it("still shows write tool errors when timedOut and fileTarget only prove the attempted path", () => {
    const payloads = buildPayloads({
      assistantTexts: ["Done."],
      lastAssistant: { stopReason: "end_turn" } as unknown as AssistantMessage,
      lastToolError: {
        toolName: "write",
        error: "invoke timed out",
        timedOut: true,
        mutatingAction: true,
        fileTarget: { path: "/tmp/openclaw/output.md" },
      },
    });

    expect(payloads).toHaveLength(2);
    expect(payloads[1]?.isError).toBe(true);
    expect(payloads[1]?.text).toContain("Write");
  });

  it("reframes a recovered exec timeout on a successful turn as an intermediate status", () => {
    // A recovered exec/bash/process error on a turn that still produced a
    // real reply is non-terminal — the deliverable is the answer, not the command
    // call. Reframe the false "⚠️ Exec failed" badge into a note that names the
    // step and the classified reason, not a terminal warning.
    const payloads = buildPayloads({
      assistantTexts: ["The script is ready."],
      lastAssistant: { stopReason: "end_turn" } as unknown as AssistantMessage,
      lastToolError: {
        toolName: "exec",
        error: "command timed out",
        timedOut: true,
        mutatingAction: true,
      },
    });

    expect(payloads).toHaveLength(2);
    const warning = payloads[1];
    expect(getReplyPayloadMetadata(warning as object)?.nonTerminalToolErrorWarning).toBe(true);
    expect(warning?.text).not.toContain("⚠️");
    expect(warning?.text).not.toContain("failed");
    // Names the step, the classified reason, and the impact on the reply above.
    expect(warning?.text).toContain("Step:");
    expect(warning?.text).toContain("timed out");
    expect(warning?.text).toMatch(/reply above|redo that step/i);
  });

  it("attaches a Retry button to the non-terminal step-failure note", () => {
    const payloads = buildPayloads({
      assistantTexts: ["The script is ready."],
      lastAssistant: { stopReason: "end_turn" } as unknown as AssistantMessage,
      lastToolError: {
        toolName: "exec",
        error: "command timed out",
        timedOut: true,
        mutatingAction: true,
      },
    });

    const warning = payloads[1];
    expect(warning?.presentation?.blocks).toEqual([
      {
        type: "buttons",
        buttons: [{ label: "Retry", action: { type: "command", command: "/retry" } }],
      },
    ]);
  });

  it("attaches a Retry button and a suppression-bypass mark to a terminal '⚠️ … failed' badge", () => {
    // A terminal badge means no usable reply exists at all — that is exactly
    // the state a failed mutating send (e.g. the message tool failing to
    // deliver a generated file) leaves the user in, so it needs Retry and
    // must survive message_tool_only delivery suppression just like the
    // non-terminal reframe does.
    const payloads = buildPayloads({
      lastToolError: {
        toolName: "process",
        meta: "salty-shore",
        error: "Process exited with code 1.",
      },
    });

    expect(payloads).toHaveLength(1);
    expect(payloads[0]?.presentation?.blocks).toEqual([
      {
        type: "buttons",
        buttons: [{ label: "Retry", action: { type: "command", command: "/retry" } }],
      },
    ]);
    expect(
      getReplyPayloadMetadata(payloads[0] as object)?.deliverDespiteSourceReplySuppression,
    ).toBe(true);
  });

  it("reframes a recovered exec error as an intermediate status when the turn claims success", () => {
    const payloads = buildPayloads({
      assistantTexts: ["The script is ready to use and saved in your workspace."],
      lastAssistant: { stopReason: "end_turn" } as unknown as AssistantMessage,
      lastToolError: {
        toolName: "exec",
        error: "/bin/bash: line 1: python: command not found",
        mutatingAction: true,
      },
    });

    expect(payloads).toHaveLength(2);
    expect(payloads[0]?.text).toBe("The script is ready to use and saved in your workspace.");
    const warning = payloads[1];
    expect(getReplyPayloadMetadata(warning as object)?.nonTerminalToolErrorWarning).toBe(true);
    expect(warning?.text).not.toContain("⚠️");
    expect(warning?.text).not.toContain("failed");
    // Raw error text stays hidden at default verbosity; only the fixed,
    // classified reason ("not found") is user-safe to surface.
    expect(warning?.text).not.toContain("python: command not found");
    expect(warning?.text).toContain("not found");
  });

  it("suppresses the recovered-exec note entirely when the failing step was benign housekeeping (ENG-16318)", () => {
    // The customer symptom: a correct triage answer followed by a trailing
    // `find /` that exited non-zero on permission-denied. The failing step is
    // bookkeeping, not the task — so no ⚠️ badge AND no "↻ kept going" note.
    const payloads = buildPayloads({
      assistantTexts: ["Here is the discipline-by-discipline breakdown of the permit set."],
      lastAssistant: { stopReason: "end_turn" } as unknown as AssistantMessage,
      lastToolError: {
        toolName: "exec",
        error: "find: '/proc': Permission denied",
        benignHousekeepingError: true,
      },
    });

    expect(payloads).toHaveLength(1);
    expect(payloads[0]?.text).toBe(
      "Here is the discipline-by-discipline breakdown of the permit set.",
    );
    expect(payloads[0]?.isError).toBeFalsy();
  });

  it("keeps the recovered-exec note when the failing step was NOT benign housekeeping (ENG-16318)", () => {
    // A recovered exec whose failing tail was real work (not read-only) still
    // gets the named-step note — only benign housekeeping is silent.
    const payloads = buildPayloads({
      assistantTexts: ["The build script is ready."],
      lastAssistant: { stopReason: "end_turn" } as unknown as AssistantMessage,
      lastToolError: {
        toolName: "exec",
        error: "python: command not found",
      },
    });

    expect(payloads).toHaveLength(2);
    const warning = payloads[1];
    expect(getReplyPayloadMetadata(warning as object)?.nonTerminalToolErrorWarning).toBe(true);
    expect(warning?.text).toContain("Step:");
  });

  it("still flushes a terminal badge for a benign-housekeeping exec error when NO reply exists (ENG-16318 guard)", () => {
    // No user-facing reply → the turn did not recover into a real answer, so the
    // honest terminal badge must still surface even for read-only housekeeping.
    const payloads = buildPayloads({
      lastToolError: {
        toolName: "exec",
        error: "find: '/proc': Permission denied",
        benignHousekeepingError: true,
      },
      verboseLevel: "full",
    });

    expect(payloads).toHaveLength(1);
    expect(payloads[0]?.isError).toBe(true);
    expect(payloads[0]?.text).toContain("⚠️");
    expect(payloads[0]?.text).toContain("failed");
  });

  it("shows mutating tool errors when assistant output does not acknowledge the failure", () => {
    const payloads = buildPayloads({
      assistantTexts: ["No issues found. The update is complete."],
      lastAssistant: { stopReason: "end_turn" } as unknown as AssistantMessage,
      lastToolError: { toolName: "edit", error: "file missing" },
    });

    expect(payloads).toHaveLength(2);
    expect(payloads[0]?.text).toBe("No issues found. The update is complete.");
    expect(payloads[1]?.isError).toBe(true);
    expect(payloads[1]?.text).toContain("Edit");
    expect(payloads[1]?.text).not.toContain("missing");
  });

  it("shows mutating tool errors when assistant says it did not find issues in the file", () => {
    const text = "I did not find any issues in the file. The update is complete.";
    const payloads = buildPayloads({
      assistantTexts: [text],
      lastAssistant: { stopReason: "end_turn" } as unknown as AssistantMessage,
      lastToolError: { toolName: "edit", error: "file missing" },
    });

    expect(payloads).toHaveLength(2);
    expect(payloads[0]?.text).toBe(text);
    expect(payloads[1]?.isError).toBe(true);
    expect(payloads[1]?.text).toContain("Edit");
    expect(payloads[1]?.text).not.toContain("missing");
  });

  it.each([
    "I did not need to update the file; it is already correct.",
    "I did not have to edit the file because it was already correct.",
  ])("shows mutating tool errors when assistant output uses no-op phrasing: %s", (text) => {
    const payloads = buildPayloads({
      assistantTexts: [text],
      lastAssistant: { stopReason: "end_turn" } as unknown as AssistantMessage,
      lastToolError: { toolName: "edit", error: "file missing" },
    });

    expect(payloads).toHaveLength(2);
    expect(payloads[0]?.text).toBe(text);
    expect(payloads[1]?.isError).toBe(true);
    expect(payloads[1]?.text).toContain("Edit");
    expect(payloads[1]?.text).not.toContain("missing");
  });

  it("suppresses mutating tool errors when assistant output explicitly acknowledges the failed action", () => {
    const text = "I couldn't update the file, so no changes were applied.";
    const payloads = buildPayloads({
      assistantTexts: [text],
      lastAssistant: { stopReason: "end_turn" } as unknown as AssistantMessage,
      lastToolError: { toolName: "edit", error: "file missing" },
      sourceReplyDeliveryMode: "automatic",
    });

    expectSinglePayloadSummary(payloads, { text });
  });

  it("still shows a failed message-tool send when the acknowledging prose is message_tool_only-private", () => {
    // message_tool_only prose is dropped at dispatch (only payloads marked
    // deliverDespiteSourceReplySuppression survive). A model writing
    // "I couldn't send the file" there is not an acknowledgement the user saw
    // — it is text nobody will ever see, so it must not disable the failure
    // badge for the one signal that actually reaches the user.
    const text = "I couldn't send the spreadsheet, so it wasn't delivered.";
    const payloads = buildPayloads({
      assistantTexts: [text],
      lastAssistant: { stopReason: "end_turn" } as unknown as AssistantMessage,
      lastToolError: { toolName: "message", error: "Unknown target", mutatingAction: true },
      sourceReplyDeliveryMode: "message_tool_only",
    });

    const warning = payloads.find((payload) => payload.isError === true);
    expect(warning).toBeDefined();
    expect(warning?.text).toContain("failed");
    expect(getReplyPayloadMetadata(warning as object)?.deliverDespiteSourceReplySuppression).toBe(
      true,
    );
  });

  it("suppresses exec warnings when assistant output explicitly acknowledges the command failure", () => {
    const text = "I couldn't run the command because python was not found.";
    const payloads = buildPayloads({
      assistantTexts: [text],
      lastAssistant: { stopReason: "end_turn" } as unknown as AssistantMessage,
      lastToolError: { toolName: "exec", error: "/bin/bash: line 1: python: command not found" },
    });

    expectSinglePayloadSummary(payloads, { text });
  });

  it("does not treat session_status read failures as mutating when explicitly flagged", () => {
    const payloads = buildPayloads({
      assistantTexts: ["Status loaded."],
      lastAssistant: { stopReason: "end_turn" } as unknown as AssistantMessage,
      lastToolError: {
        toolName: "session_status",
        error: "model required",
        mutatingAction: false,
      },
    });

    expectSinglePayloadSummary(payloads, { text: "Status loaded." });
  });

  it("dedupes identical tool warning text already present in assistant output", () => {
    const seed = buildPayloads({
      lastToolError: {
        toolName: "write",
        error: "file missing",
        mutatingAction: true,
      },
    });
    const warningText = seed[0]?.text;
    expect(warningText).toBe("⚠️ ✍️ Write failed");

    const payloads = buildPayloads({
      assistantTexts: [warningText ?? ""],
      lastAssistant: { stopReason: "end_turn" } as unknown as AssistantMessage,
      lastToolError: {
        toolName: "write",
        error: "file missing",
        mutatingAction: true,
      },
    });

    expectSinglePayloadSummary(payloads, { text: warningText ?? "" });
  });

  it("suppresses a middleware (post-processing) tool failure entirely once a reply was delivered", () => {
    // A middleware failure means the tool's result couldn't be sanitized — not
    // that the tool itself failed (buildMiddlewareFailureResult). Its outcome
    // is genuinely unknown, so "a step didn't complete" overstates the
    // evidence. Once a real reply was delivered, drop the note entirely —
    // same precedent as the sessions_spawn suppression above.
    const payloads = buildPayloads({
      assistantTexts: ["Here's the summary you asked for."],
      lastAssistant: { stopReason: "end_turn" } as unknown as AssistantMessage,
      currentAssistant: { stopReason: "end_turn" } as unknown as AssistantMessage,
      toolMetas: [
        { toolName: "bash", meta: "run migration" },
        { toolName: "read", meta: "config.json" },
        { toolName: "message", meta: undefined },
      ],
      lastToolError: {
        toolName: "message",
        error: "transient send failure",
        middlewareError: true,
        mutatingAction: true,
      },
    });

    expect(payloads).toHaveLength(1);
    expect(payloads[0]?.text).toBe("Here's the summary you asked for.");
    expect(getReplyPayloadMetadata(payloads[0] as object)?.nonTerminalToolErrorWarning).toBe(
      undefined,
    );
  });

  it("still surfaces a middleware tool failure honestly when the turn produced NO reply", () => {
    // No user-facing reply → the outcome is not "unknown but fine", it's a
    // genuine failure. The suppression above only applies once a reply exists.
    const payloads = buildPayloads({
      lastToolError: {
        toolName: "message",
        error: "transient send failure",
        middlewareError: true,
        mutatingAction: true,
      },
    });

    expect(payloads).toHaveLength(1);
    expect(payloads[0]?.isError).toBe(true);
    expect(payloads[0]?.text).toContain("⚠️");
    expect(payloads[0]?.text).toContain("failed");
  });

  it("keeps tool identity + raw error detail in the non-terminal status when verbose (operator debug)", () => {
    // Middleware failures are suppressed outright (see above), so the verbose
    // operator-detail path is now proven on a recovered exec/process failure —
    // the class of failure that still reaches the non-terminal builder.
    const payloads = buildPayloads({
      assistantTexts: ["Here's the summary you asked for."],
      lastAssistant: { stopReason: "end_turn" } as unknown as AssistantMessage,
      currentAssistant: { stopReason: "end_turn" } as unknown as AssistantMessage,
      toolMetas: [
        { toolName: "bash", meta: "run migration" },
        { toolName: "process", meta: undefined },
      ],
      lastToolError: {
        toolName: "process",
        error: "transient send failure",
      },
      verboseLevel: "full",
    });

    const warning = payloads.find(
      (p) => getReplyPayloadMetadata(p)?.nonTerminalToolErrorWarning === true,
    );
    expect(warning).toBeDefined();
    // Still a continuation, still no terminal "failed".
    expect(warning?.text).not.toContain("⚠️");
    // But verbose retains the raw detail for the operator, beyond the fixed
    // classified reason.
    expect(warning?.text).toContain("transient send failure");
  });

  it("counts only successfully-completed tools when MULTIPLE calls errored in the turn", () => {
    // Two transient failures in one turn: bash ok, read errored, process errored.
    // toolMetas carries an `errored` flag per call, so the count must be the
    // number of non-errored tools (1), not toolMetas.length - 1 (which assumes
    // a single failure and would wrongly say 2).
    //
    // This test only supplies the legacy single `lastToolError` (not the full
    // `toolFailures` list a real turn now collects — ENG-18812), so the
    // digest can only name ONE of the two failures toolMetas implies. It must
    // say so ("…and 1 more") rather than silently presenting "Step:" as if it
    // were the complete list — the exact swallow being fixed.
    const payloads = buildPayloads({
      assistantTexts: ["Here's the summary you asked for."],
      lastAssistant: { stopReason: "end_turn" } as unknown as AssistantMessage,
      currentAssistant: { stopReason: "end_turn" } as unknown as AssistantMessage,
      toolMetas: [
        { toolName: "bash", meta: "run migration" },
        { toolName: "read", meta: "config.json", errored: true },
        { toolName: "process", meta: undefined, errored: true },
      ],
      lastToolError: {
        toolName: "process",
        error: "transient send failure",
      },
    });

    const warning = payloads.find(
      (p) => getReplyPayloadMetadata(p)?.nonTerminalToolErrorWarning === true,
    );
    expect(warning).toBeDefined();
    expect(warning?.text).toContain("1 of 3 steps completed");
    // Header pluralizes with the count of steps that didn't finish (2), not a
    // hardcoded singular "One step" regardless of how many actually failed.
    expect(warning?.text).toContain("2 steps didn't finish");
    // Named failure (from the single lastToolError this test provides) plus
    // an honest "…and 1 more" for the second toolMetas-implied failure the
    // digest was never told about.
    expect(warning?.text).toContain("Steps:");
    expect(warning?.text).toContain("process");
    expect(warning?.text).toContain("…and 1 more");
    expect(warning?.text).toMatch(/redo them/i);
    expect(warning?.text).not.toMatch(/redo that step/i);
  });

  it("uses every surfaced failure when legacy tool metadata has no outcomes", () => {
    const toolFailures = [
      {
        toolName: "write",
        error: "permission denied",
        mutatingAction: true,
      },
      {
        toolName: "process",
        error: "connection timed out",
        timedOut: true,
        mutatingAction: true,
      },
    ];
    const payloads = buildPayloads({
      assistantTexts: ["Here's the summary you asked for."],
      lastAssistant: { stopReason: "end_turn" } as unknown as AssistantMessage,
      currentAssistant: { stopReason: "end_turn" } as unknown as AssistantMessage,
      toolMetas: [
        { toolName: "bash", meta: "run migration" },
        { toolName: "write", meta: "config.json" },
        { toolName: "process", meta: "worker" },
      ],
      lastToolError: toolFailures[1],
      toolFailures,
    });

    const warning = payloads.find(
      (payload) => getReplyPayloadMetadata(payload)?.nonTerminalToolErrorWarning === true,
    );
    expect(warning).toBeDefined();
    expect(warning?.text).toContain("2 steps didn't finish");
    expect(warning?.text).toContain("1 of 3 steps completed");
    expect(warning?.text).not.toContain("2 of 3 steps completed");
  });

  it("does not emit a step note for legacy tool metadata without recorded failures", () => {
    const payloads = buildPayloads({
      assistantTexts: ["Everything completed successfully."],
      lastAssistant: { stopReason: "end_turn" } as unknown as AssistantMessage,
      currentAssistant: { stopReason: "end_turn" } as unknown as AssistantMessage,
      toolMetas: [{ toolName: "read" }, { toolName: "write" }],
    });

    expect(
      payloads.some(
        (payload) => getReplyPayloadMetadata(payload)?.nonTerminalToolErrorWarning === true,
      ),
    ).toBe(false);
    expect(payloads.map((payload) => payload.text ?? "").join("\n")).not.toContain("didn't finish");
  });

  it("keeps exec failure labels outside markdown command text", () => {
    const payloads = buildPayloads({
      lastToolError: {
        toolName: "exec",
        meta: "run python3 /path/to/daily-cost-audit.py",
        error: "Command exited with code 1",
        mutatingAction: true,
      },
      toolResultFormat: "markdown",
    });

    expectSinglePayloadSummary(payloads, {
      text: "⚠️ 🛠️ Exec failed: `python3 /path/to/daily-cost-audit.py` (exit 1)",
      isError: true,
    });
    expect(payloads[0]?.text).not.toContain("`run python3");
  });

  it("prefers raw exec metadata when tool progress detail includes it", () => {
    const payloads = buildPayloads({
      lastToolError: {
        toolName: "exec",
        meta: "run python3 /tmp/audit.py · `python3 /tmp/audit.py`",
        error: "Command exited with code 1",
        mutatingAction: true,
      },
      toolResultFormat: "markdown",
    });

    expectSinglePayloadSummary(payloads, {
      text: "⚠️ 🛠️ Exec failed: `python3 /tmp/audit.py` (exit 1)",
      isError: true,
    });
  });

  it("prefers raw exec metadata when the literal command contains backticks", () => {
    const payloads = buildPayloads({
      lastToolError: {
        toolName: "exec",
        meta: "run node inline script, `node -e 'console.log(1, `x`)'`",
        error: "Command exited with code 1",
        mutatingAction: true,
      },
      toolResultFormat: "markdown",
    });

    expectSinglePayloadSummary(payloads, {
      text: "⚠️ 🛠️ Exec failed: ``node -e 'console.log(1, `x`)'`` (exit 1)",
      isError: true,
    });
  });

  it("preserves raw exec context before trailing raw command metadata", () => {
    const payloads = buildPayloads({
      lastToolError: {
        toolName: "exec",
        meta: "run python3 /tmp/audit.py, node: mac-1, `python3 /tmp/audit.py`",
        error: "Command exited with code 1",
        mutatingAction: true,
      },
      toolResultFormat: "markdown",
    });

    expectSinglePayloadSummary(payloads, {
      text: "⚠️ 🛠️ Exec failed: `node: mac-1 · python3 /tmp/audit.py` (exit 1)",
      isError: true,
    });
  });

  it("preserves raw exec cwd context before trailing raw command metadata", () => {
    const cwdPayloads = buildPayloads({
      lastToolError: {
        toolName: "exec",
        meta: "run python3 audit.py (in /tmp/build) · `python3 audit.py`",
        error: "Command exited with code 1",
        mutatingAction: true,
      },
      toolResultFormat: "markdown",
    });
    const workspaceNodePayloads = buildPayloads({
      lastToolError: {
        toolName: "exec",
        meta: "run python3 audit.py (workspace), node: mac-1, `python3 audit.py`",
        error: "Command exited with code 1",
        mutatingAction: true,
      },
      toolResultFormat: "markdown",
    });
    const semanticCompactPayloads = buildPayloads({
      lastToolError: {
        toolName: "exec",
        meta: "check git status (repo), `git status`",
        error: "Command exited with code 1",
        mutatingAction: true,
      },
      toolResultFormat: "markdown",
    });

    expectSinglePayloadSummary(cwdPayloads, {
      text: "⚠️ 🛠️ Exec failed: `python3 audit.py (in /tmp/build)` (exit 1)",
      isError: true,
    });
    expectSinglePayloadSummary(workspaceNodePayloads, {
      text: "⚠️ 🛠️ Exec failed: `node: mac-1 · python3 audit.py (workspace)` (exit 1)",
      isError: true,
    });
    expectSinglePayloadSummary(semanticCompactPayloads, {
      text: "⚠️ 🛠️ Exec failed: `git status (repo)` (exit 1)",
      isError: true,
    });
  });

  it("does not promote display-summary commas into raw exec context", () => {
    const payloads = buildPayloads({
      lastToolError: {
        toolName: "exec",
        meta: 'search "foo,bar" in src, `rg "foo,bar" src`',
        error: "Command exited with code 1",
        mutatingAction: true,
      },
      toolResultFormat: "markdown",
    });

    expectSinglePayloadSummary(payloads, {
      text: '⚠️ 🛠️ Exec failed: `rg "foo,bar" src` (exit 1)',
      isError: true,
    });
  });

  it("does not treat parenthesized raw command arguments as cwd context", () => {
    const payloads = buildPayloads({
      lastToolError: {
        toolName: "exec",
        meta: 'list files in (in progress) · `ls "(in progress)"`',
        error: "Command exited with code 1",
        mutatingAction: true,
      },
      toolResultFormat: "markdown",
    });

    expectSinglePayloadSummary(payloads, {
      text: '⚠️ 🛠️ Exec failed: `ls "(in progress)"` (exit 1)',
      isError: true,
    });
  });

  it("does not duplicate compact cwd labels already present in raw command arguments", () => {
    const payloads = buildPayloads({
      lastToolError: {
        toolName: "exec",
        meta: 'print text (repo) · `printf "%s" "(repo)"`',
        error: "Command exited with code 1",
        mutatingAction: true,
      },
      toolResultFormat: "markdown",
    });

    expectSinglePayloadSummary(payloads, {
      text: '⚠️ 🛠️ Exec failed: `printf "%s" "(repo)"` (exit 1)',
      isError: true,
    });
  });

  it("strips literal synthetic run prefixes without stripping semantic run summaries", () => {
    const genericPayloads = buildPayloads({
      lastToolError: {
        toolName: "exec",
        meta: "run make build",
        error: "Command failed with exit code 2",
        mutatingAction: true,
      },
      toolResultFormat: "markdown",
    });
    const semanticPayloads = buildPayloads({
      lastToolError: {
        toolName: "exec",
        meta: "run tests",
        error: "Command failed with exit code 1",
        mutatingAction: true,
      },
      toolResultFormat: "markdown",
    });
    const scriptPayloads = buildPayloads({
      lastToolError: {
        toolName: "exec",
        meta: "run deploy",
        error: "Command failed with exit code 1",
        mutatingAction: true,
      },
      toolResultFormat: "markdown",
    });
    const compoundPayloads = buildPayloads({
      lastToolError: {
        toolName: "exec",
        meta: "run tests → install dependencies",
        error: "Command failed with exit code 1",
        mutatingAction: true,
      },
      toolResultFormat: "markdown",
    });
    const inlineScriptPayloads = buildPayloads({
      lastToolError: {
        toolName: "exec",
        meta: "run node inline script",
        error: "Command failed with exit code 1",
        mutatingAction: true,
      },
      toolResultFormat: "markdown",
    });
    const heredocPayloads = buildPayloads({
      lastToolError: {
        toolName: "exec",
        meta: "run python3 inline script (heredoc)",
        error: "Command failed with exit code 1",
        mutatingAction: true,
      },
      toolResultFormat: "markdown",
    });
    const sedSummaryPayloads = buildPayloads({
      lastToolError: {
        toolName: "exec",
        meta: "run sed on file",
        error: "Command failed with exit code 1",
        mutatingAction: true,
      },
      toolResultFormat: "markdown",
    });
    const pipelineSummaryPayloads = buildPayloads({
      lastToolError: {
        toolName: "exec",
        meta: "run tests -> show first 3 lines",
        error: "Command failed with exit code 1",
        mutatingAction: true,
      },
      toolResultFormat: "markdown",
    });

    expectSinglePayloadSummary(genericPayloads, {
      text: "⚠️ 🛠️ Exec failed: `make build` (exit 2)",
      isError: true,
    });
    expectSinglePayloadSummary(semanticPayloads, {
      text: "⚠️ 🛠️ Exec failed: `run tests` (exit 1)",
      isError: true,
    });
    expectSinglePayloadSummary(scriptPayloads, {
      text: "⚠️ 🛠️ Exec failed: `run deploy` (exit 1)",
      isError: true,
    });
    expectSinglePayloadSummary(compoundPayloads, {
      text: "⚠️ 🛠️ Exec failed: `run tests → install dependencies` (exit 1)",
      isError: true,
    });
    expectSinglePayloadSummary(inlineScriptPayloads, {
      text: "⚠️ 🛠️ Exec failed: `run node inline script` (exit 1)",
      isError: true,
    });
    expectSinglePayloadSummary(heredocPayloads, {
      text: "⚠️ 🛠️ Exec failed: `run python3 inline script (heredoc)` (exit 1)",
      isError: true,
    });
    expectSinglePayloadSummary(sedSummaryPayloads, {
      text: "⚠️ 🛠️ Exec failed: `run sed on file` (exit 1)",
      isError: true,
    });
    expectSinglePayloadSummary(pipelineSummaryPayloads, {
      text: "⚠️ 🛠️ Exec failed: `run tests -> show first 3 lines` (exit 1)",
      isError: true,
    });
  });

  it("keeps arbitrary exec cwd suffixes inside markdown command text", () => {
    const payloads = buildPayloads({
      lastToolError: {
        toolName: "exec",
        meta: "run python3 /tmp/audit.py (in /tmp/build @everyone)",
        error: "Command exited with code 1",
        mutatingAction: true,
      },
      toolResultFormat: "markdown",
    });

    expectSinglePayloadSummary(payloads, {
      text: "⚠️ 🛠️ Exec failed: `python3 /tmp/audit.py (in /tmp/build @everyone)` (exit 1)",
      isError: true,
    });
  });

  it("wraps markdown-capable mutating tool warnings so mention-looking names stay inert", () => {
    const payloads = buildPayloads({
      lastToolError: {
        toolName: "bash",
        meta: "show matrix-progress-@room-@alice:matrix-qa.test-!room:matrix-qa.test.txt (workspace)",
        error: "file missing",
        mutatingAction: true,
      },
      toolResultFormat: "markdown",
    });

    expectSinglePayloadSummary(payloads, {
      text: "⚠️ 🛠️ Bash failed: `show matrix-progress-@room-@alice:matrix-qa.test-!room:matrix-qa.test.txt` (workspace)",
      isError: true,
    });
  });

  it("reframes a recovered bg-process non-zero exit as a classified intermediate status", () => {
    // The gandalf `salty-shore` case: a backgrounded process session exits
    // non-zero, the agent RECOVERS (produces a real final reply), the turn
    // succeeds — yet core rendered "⚠️ 🧰 Process: salty-shore failed", giving the
    // user the wrong intuition ("the agent broke"). A recovered exec/bash/process
    // error on a successful turn is non-terminal.
    //
    // ENG-18812: the note now enumerates EVERY unrecovered failure in the
    // turn, not just this one — which means it can no longer safely include
    // each failure's redacted `meta` (a per-tool action label like a shell
    // flag or a process nickname): a leak-safety guarantee that must hold
    // across an unbounded list can't rely on per-tool redaction heuristics
    // the way the old single-failure note could. Tool name + classified
    // reason only, matching the fix's confirmed scope. The process's own
    // identity ("salty-shore") is intentionally no longer named here — a
    // narrower but leak-safe regression from PR #115's single-failure copy.
    const payloads = buildPayloads({
      assistantTexts: ["Here's the honest status while the draft work runs."],
      lastAssistant: { stopReason: "end_turn" } as unknown as AssistantMessage,
      currentAssistant: { stopReason: "end_turn" } as unknown as AssistantMessage,
      toolMetas: [
        { toolName: "read", meta: "plan.md" },
        { toolName: "process", meta: "salty-shore" },
      ],
      lastToolError: {
        toolName: "process",
        meta: "salty-shore",
        error: "Process exited with code 1.",
      },
    });

    const warning = payloads.find(
      (p) => getReplyPayloadMetadata(p)?.nonTerminalToolErrorWarning === true,
    );
    expect(warning).toBeDefined();
    expect(warning?.text).not.toContain("⚠️");
    expect(warning?.text).not.toContain("failed");
    expect(warning?.text).not.toContain("salty-shore");
    expect(warning?.text).toContain("process");
    expect(warning?.text).toContain("exited with an error");
  });

  it("reframes a recovered exec non-zero exit as a named intermediate status on a successful turn", () => {
    const payloads = buildPayloads({
      assistantTexts: ["The script is ready to use and saved in your workspace."],
      lastAssistant: { stopReason: "end_turn" } as unknown as AssistantMessage,
      currentAssistant: { stopReason: "end_turn" } as unknown as AssistantMessage,
      toolMetas: [{ toolName: "exec", meta: "python build.py" }],
      lastToolError: {
        toolName: "exec",
        error: "/bin/bash: line 1: python: command not found",
      },
    });

    const warning = payloads.find(
      (p) => getReplyPayloadMetadata(p)?.nonTerminalToolErrorWarning === true,
    );
    expect(warning).toBeDefined();
    expect(warning?.text).not.toContain("⚠️");
    expect(warning?.text).not.toContain("failed");
    expect(warning?.text).toContain("Step:");
    expect(warning?.text).toContain("not found");
  });

  it("still flushes a terminal '⚠️ … failed' badge for a recovered tool when the turn produced NO reply (regression guard)", () => {
    // No user-facing reply → the turn did not recover into a real answer, so the
    // honest terminal badge must still surface (no #53/#47/#48/#50 regression).
    const payloads = buildPayloads({
      lastToolError: {
        toolName: "process",
        meta: "salty-shore",
        error: "Process exited with code 1.",
      },
    });

    expect(payloads).toHaveLength(1);
    expect(payloads[0]?.isError).toBe(true);
    expect(payloads[0]?.text).toContain("⚠️");
    expect(payloads[0]?.text).toContain("failed");
    expect(getReplyPayloadMetadata(payloads[0] as object)?.nonTerminalToolErrorWarning).toBe(
      undefined,
    );
  });

  it("keeps non-recoverable tool errors compact when verbose mode is on", () => {
    const payloads = buildPayloads({
      lastToolError: { toolName: "browser", error: "connection timeout" },
      verboseLevel: "on",
    });

    expectSingleToolErrorPayload(payloads, {
      title: "Browser",
      absentDetail: "connection timeout",
    });
  });

  it("includes non-recoverable tool error details when verbose mode is full", () => {
    const payloads = buildPayloads({
      lastToolError: { toolName: "browser", error: "connection timeout" },
      verboseLevel: "full",
    });

    expectSingleToolErrorPayload(payloads, {
      title: "Browser",
      detail: "connection timeout",
    });
  });

  it("surfaces the loop-guard run-termination reason without verbose", () => {
    const payloads = buildPayloads({
      lastToolError: {
        toolName: "read",
        errorCode: TOOL_LOOP_RUN_ENDED_CODE,
        error: `CRITICAL: Called read with identical arguments and identical outcomes 20 times. Session execution blocked to prevent runaway loops. ${TOOL_LOOP_RUN_ENDED_NOTICE}`,
      },
      verboseLevel: "off",
    });

    expectSingleToolErrorPayload(payloads, {
      title: "failed",
      detail: TOOL_LOOP_RUN_ENDED_NOTICE,
    });
  });

  it("keeps the raw-detail gate shut for a tool error that merely quotes the notice", () => {
    const payloads = buildPayloads({
      lastToolError: {
        toolName: "read",
        error: `remote said: ${TOOL_LOOP_RUN_ENDED_NOTICE}`,
      },
      verboseLevel: "off",
    });

    expectSingleToolErrorPayload(payloads, {
      title: "failed",
      absentDetail: TOOL_LOOP_RUN_ENDED_NOTICE,
    });
  });
});
