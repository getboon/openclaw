// Tests progress-nudge scheduling: threshold gating, interval cap, maxNudges cap,
// progress-text sourcing, and timer/subscription cleanup.
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReplyRunTerminalEvent } from "../auto-reply/reply/reply-run-registry.js";
import type { OpenClawConfig } from "../config/config.js";
import type { AgentEventPayload } from "./agent-events.js";
import { startProgressNudgeRunner, type ProgressNudgeDeps } from "./progress-nudge-runner.js";

describe("startProgressNudgeRunner scheduler", () => {
  const SESSION = "agent:main:main";

  function config(overrides?: Record<string, unknown>): OpenClawConfig {
    return {
      agents: {
        defaults: {
          progressNudge: {
            enabled: true,
            thresholdSeconds: 45,
            intervalSeconds: 30,
            maxNudges: 3,
            target: "last",
            ...overrides,
          },
        },
      },
    } as OpenClawConfig;
  }

  function makeDeps(over?: Partial<ProgressNudgeDeps>) {
    const sendMessage = vi.fn().mockResolvedValue({
      status: "sent",
      results: [],
      receipt: { primaryPlatformMessageId: "nudge-1" },
    });
    const resolveDeliveryTarget = vi.fn().mockResolvedValue({
      channel: "slack",
      to: "C123",
      threadId: "thread-1",
    });
    const startedAt = { value: 0 as number | undefined };
    const active = { keys: [SESSION] };
    const phase = { value: "running" };
    let agentListener: ((evt: AgentEventPayload) => void) | undefined;
    let terminalListener: ((evt: ReplyRunTerminalEvent) => void) | undefined;
    const deps: ProgressNudgeDeps = {
      listActiveSessionKeys: () => active.keys,
      resolveStartedAt: () => startedAt.value,
      resolveThreadId: () => "thread-1",
      getRunPhase: () => phase.value,
      subscribeAgentEvents: (l) => {
        agentListener = l;
        return () => {
          agentListener = undefined;
        };
      },
      subscribeTerminal: (l) => {
        terminalListener = l;
        return () => {
          terminalListener = undefined;
        };
      },
      resolveDeliveryTarget:
        resolveDeliveryTarget as unknown as ProgressNudgeDeps["resolveDeliveryTarget"],
      // Defaults to "supports edit" so existing anchor/send behavior is
      // unaffected; the edit-support gate tests below override this directly.
      channelSupportsEdit: () => true,
      sendMessage: sendMessage as unknown as ProgressNudgeDeps["sendMessage"],
      ...over,
    };
    return {
      deps,
      sendMessage,
      resolveDeliveryTarget,
      startedAt,
      active,
      phase,
      emitAgentEvent: (evt: AgentEventPayload) => agentListener?.(evt),
      emitTerminal: (evt: ReplyRunTerminalEvent) => terminalListener?.(evt),
    };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(0));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("does not nudge before the threshold elapses", async () => {
    const { deps, sendMessage } = makeDeps();
    const runner = startProgressNudgeRunner({ cfg: config(), deps });
    await vi.advanceTimersByTimeAsync(40_000);
    expect(sendMessage).not.toHaveBeenCalled();
    runner.stop();
  });

  it("sends exactly one nudge once the threshold is crossed, even for a fully silent tool call", async () => {
    // Eligibility below (thresholdMs/intervalMs/maxNudges/activeHours/phase) is
    // purely wall-clock from run start — a "tool" stream event only ever
    // supplies the progressText copy, never the timing. So a run with zero
    // token generation (e.g. a long silent exec/tool call) nudges exactly the
    // same as a run that streamed the whole time.
    const { deps, sendMessage, emitAgentEvent } = makeDeps();
    const runner = startProgressNudgeRunner({ cfg: config(), deps });
    emitAgentEvent({
      runId: "r1",
      seq: 1,
      stream: "tool",
      ts: 0,
      data: { progressText: "your 40 pages" },
      sessionKey: SESSION,
    });
    await vi.advanceTimersByTimeAsync(46_000);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(
      expectDefined(sendMessage.mock.calls[0], "sendMessage first call")[0].payloads[0].text,
    ).toContain("your 40 pages");
    runner.stop();
  });

  it("uses generic copy for raw command item progress", async () => {
    const { deps, sendMessage, emitAgentEvent } = makeDeps();
    const runner = startProgressNudgeRunner({ cfg: config(), deps });
    const command =
      "pdf-tools page-text ~/.boon-agent/workspace/scratch/waseca_98099/E5.10.pdf --pages=1 2>&1 | head -100";
    emitAgentEvent({
      runId: "r1",
      seq: 1,
      stream: "item",
      ts: 0,
      data: {
        kind: "command",
        title: `command ${command}`,
        progressText: "raw command output",
      },
      sessionKey: SESSION,
    });

    await vi.advanceTimersByTimeAsync(46_000);
    const text = expectDefined(sendMessage.mock.calls[0], "sendMessage first call")[0].payloads[0]
      .text;
    expect(text).toBe("Still working on your request…");
    expect(text).not.toContain("pdf-tools");
    expect(text).not.toContain("~/.boon-agent");
    expect(text).not.toContain("2>&1");
    expect(text).not.toContain("| head");
    expect(text).not.toContain("--pages=");
    runner.stop();
  });

  it("uses safe command metadata instead of raw command progress", async () => {
    const { deps, sendMessage, emitAgentEvent } = makeDeps();
    const runner = startProgressNudgeRunner({ cfg: config(), deps });
    emitAgentEvent({
      runId: "r1",
      seq: 1,
      stream: "item",
      ts: 0,
      data: {
        kind: "command",
        title: "command pdf-tools page-text ~/.boon-agent/workspace/file.pdf",
        meta: "extracting text from E5.10.pdf",
        progressText: "raw command output",
      },
      sessionKey: SESSION,
    });

    await vi.advanceTimersByTimeAsync(46_000);
    expect(
      expectDefined(sendMessage.mock.calls[0], "sendMessage first call")[0].payloads[0].text,
    ).toBe("Still working on extracting text from E5.10.pdf…");
    runner.stop();
  });

  it("keeps safe progress when a later raw command candidate is rejected", async () => {
    const { deps, sendMessage, emitAgentEvent } = makeDeps();
    const runner = startProgressNudgeRunner({ cfg: config(), deps });
    emitAgentEvent({
      runId: "r1",
      seq: 1,
      stream: "item",
      ts: 0,
      data: { kind: "command", meta: "extracting text from E5.10.pdf" },
      sessionKey: SESSION,
    });
    emitAgentEvent({
      runId: "r1",
      seq: 2,
      stream: "item",
      ts: 0,
      data: {
        kind: "command",
        title: "command pdf-tools page-text ~/.boon-agent/workspace/file.pdf",
        progressText: "raw command output | details",
      },
      sessionKey: SESSION,
    });

    await vi.advanceTimersByTimeAsync(46_000);
    expect(
      expectDefined(sendMessage.mock.calls[0], "sendMessage first call")[0].payloads[0].text,
    ).toBe("Still working on extracting text from E5.10.pdf…");
    runner.stop();
  });

  it("respects the interval cap between nudges", async () => {
    const editMessage = vi.fn().mockResolvedValue(true);
    const { deps, sendMessage } = makeDeps({ editMessage });
    const runner = startProgressNudgeRunner({ cfg: config(), deps });
    await vi.advanceTimersByTimeAsync(46_000); // first nudge at ~45s
    expect(sendMessage).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(20_000); // < 30s interval → no new nudge
    expect(sendMessage).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(20_000); // now past the interval
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(editMessage).toHaveBeenCalledTimes(1);
    runner.stop();
  });

  it("reuses the progress anchor when a follow-up run on an unfinished turn crosses the threshold", async () => {
    // A prior run that did NOT complete (failed/aborted/no-result) is the
    // impatient-follow-up pattern the anchor exists to collapse — without this,
    // a stuck run plus a retry goes back to a fresh "Still working…" per
    // attempt, the exact spam this anchor was built to fix.
    const editMessage = vi.fn().mockResolvedValue(true);
    const { deps, sendMessage, active, startedAt, emitTerminal } = makeDeps({ editMessage });
    const runner = startProgressNudgeRunner({ cfg: config(), deps });

    await vi.advanceTimersByTimeAsync(46_000);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(editMessage).not.toHaveBeenCalled();

    active.keys = [];
    emitTerminal({
      sessionKey: SESSION,
      sessionId: "first-session",
      result: { kind: "aborted", code: "aborted_for_restart" },
      startedAtMs: 0,
    });

    startedAt.value = 46_000;
    active.keys = [SESSION];
    await vi.advanceTimersByTimeAsync(60_000);

    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(editMessage).toHaveBeenCalledTimes(1);
    expect(expectDefined(editMessage.mock.calls[0], "editMessage first call")[0]).toMatchObject({
      messageId: "nudge-1",
      text: "Still working on your request…",
    });
    runner.stop();
  });

  it("posts a fresh visible nudge for a new run after the prior run completed", async () => {
    // A `completed` prior run delivered its real answer — the exchange is over,
    // so the next long turn on this sessionKey is new work and must NOT edit a
    // message the user already saw resolved (the anchor-delivery gap: within
    // the anchor's retention window, a later long turn silently rewrote an
    // earlier, already-answered "Still working…" instead of posting visibly).
    const editMessage = vi.fn().mockResolvedValue(true);
    const { deps, sendMessage, active, startedAt, emitTerminal } = makeDeps({ editMessage });
    const runner = startProgressNudgeRunner({ cfg: config(), deps });

    await vi.advanceTimersByTimeAsync(46_000);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(editMessage).not.toHaveBeenCalled();

    active.keys = [];
    emitTerminal({
      sessionKey: SESSION,
      sessionId: "first-session",
      result: { kind: "completed" },
      startedAtMs: 0,
    });

    startedAt.value = 46_000;
    active.keys = [SESSION];
    await vi.advanceTimersByTimeAsync(60_000);

    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(editMessage).not.toHaveBeenCalled();
    runner.stop();
  });

  it("caps at maxNudges", async () => {
    const editMessage = vi.fn().mockResolvedValue(true);
    const { deps, sendMessage } = makeDeps({ editMessage });
    const runner = startProgressNudgeRunner({ cfg: config({ maxNudges: 2 }), deps });
    await vi.advanceTimersByTimeAsync(300_000);
    // The anchor is sent once, then edited once more (maxNudges: 2 total
    // refreshes) — exercise the anchor path explicitly rather than relying on
    // the default editMessage falling through to a real (plugin-less) send.
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(editMessage).toHaveBeenCalledTimes(1);
    runner.stop();
  });

  it("uses a generic message when no progress text is available", async () => {
    const { deps, sendMessage } = makeDeps();
    const runner = startProgressNudgeRunner({ cfg: config(), deps });
    await vi.advanceTimersByTimeAsync(46_000);
    expect(
      expectDefined(sendMessage.mock.calls[0], "sendMessage first call")[0].payloads[0].text,
    ).toBe("Still working on your request…");
    runner.stop();
  });

  it("stops the timer and stops nudging after stop()", async () => {
    const { deps, sendMessage } = makeDeps();
    const runner = startProgressNudgeRunner({ cfg: config(), deps });
    runner.stop();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("does nothing when disabled", async () => {
    const { deps, sendMessage } = makeDeps();
    const runner = startProgressNudgeRunner({ cfg: config({ enabled: false }), deps });
    await vi.advanceTimersByTimeAsync(300_000);
    expect(sendMessage).not.toHaveBeenCalled();
    runner.stop();
  });

  it("suppresses a nudge when the run reached a terminal phase (final-reply race)", async () => {
    const { deps, sendMessage, phase } = makeDeps();
    phase.value = "completed";
    const runner = startProgressNudgeRunner({ cfg: config(), deps });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sendMessage).not.toHaveBeenCalled();
    runner.stop();
  });

  it("still nudges during a long non-terminal phase (memory_flushing)", async () => {
    // memory_flushing / preflight_compacting are legitimate long waits — exactly
    // the silent gaps this feature targets — so a nudge must still fire.
    const { deps, sendMessage, phase } = makeDeps();
    phase.value = "memory_flushing";
    const runner = startProgressNudgeRunner({ cfg: config(), deps });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    runner.stop();
  });

  it("does not deliver when the target resolves to none", async () => {
    const resolveDeliveryTarget = vi.fn().mockResolvedValue({ channel: "none" });
    const { deps, sendMessage } = makeDeps({
      resolveDeliveryTarget:
        resolveDeliveryTarget as unknown as ProgressNudgeDeps["resolveDeliveryTarget"],
    });
    const runner = startProgressNudgeRunner({ cfg: config(), deps });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sendMessage).not.toHaveBeenCalled();
    runner.stop();
  });

  describe("edit-support gate (ENG-18950)", () => {
    it("suppresses in-turn nudges entirely on a channel that cannot edit", async () => {
      // A progress nudge only works as one self-updating line. A channel
      // without edit support (e.g. anychat-boon-web, which only declares
      // "send") would otherwise turn every repeat nudge into a brand-new
      // persisted message — suppress it outright instead.
      const editMessage = vi.fn().mockResolvedValue(true);
      const { deps, sendMessage } = makeDeps({
        channelSupportsEdit: () => false,
        editMessage,
      });
      const runner = startProgressNudgeRunner({ cfg: config({ maxNudges: 3 }), deps });
      await vi.advanceTimersByTimeAsync(300_000);
      expect(sendMessage).not.toHaveBeenCalled();
      expect(editMessage).not.toHaveBeenCalled();
      runner.stop();
    });

    it("still uses the anchor/edit path normally when the channel supports edit", async () => {
      const editMessage = vi.fn().mockResolvedValue(true);
      const { deps, sendMessage } = makeDeps({
        channelSupportsEdit: () => true,
        editMessage,
      });
      const runner = startProgressNudgeRunner({ cfg: config({ maxNudges: 2 }), deps });
      await vi.advanceTimersByTimeAsync(300_000);
      expect(sendMessage).toHaveBeenCalledTimes(1);
      expect(editMessage).toHaveBeenCalledTimes(1);
      runner.stop();
    });

    it("checks edit support per-channel, using the resolved delivery channel", async () => {
      const supportsEdit = vi.fn().mockReturnValue(false);
      const { deps, sendMessage } = makeDeps({ channelSupportsEdit: supportsEdit });
      const runner = startProgressNudgeRunner({ cfg: config(), deps });
      await vi.advanceTimersByTimeAsync(46_000);
      expect(sendMessage).not.toHaveBeenCalled();
      expect(supportsEdit).toHaveBeenCalledWith(expect.objectContaining({ channel: "slack" }));
      runner.stop();
    });

    it("still delivers the one-shot terminal failure nudge on a channel that cannot edit", async () => {
      const { deps, sendMessage, active, emitTerminal } = makeDeps({
        channelSupportsEdit: () => false,
      });
      const runner = startProgressNudgeRunner({ cfg: config(), deps });
      await vi.advanceTimersByTimeAsync(46_000);
      expect(sendMessage).not.toHaveBeenCalled();

      active.keys = [];
      emitTerminal({
        sessionKey: SESSION,
        sessionId: "s1",
        result: { kind: "failed", code: "run_failed" },
        startedAtMs: 0,
      });
      await vi.advanceTimersByTimeAsync(1000);

      expect(sendMessage).toHaveBeenCalledTimes(1);
      runner.stop();
    });
  });
});
