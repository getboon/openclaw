// Covers agent event lifecycle-generation stamping, rejection of
// old/non-finite-timestamp starts, private session-fact stamping, monotonic
// seq-per-run, Control-UI sessionKey hiding/fallback behavior, duplicate
// module-instance sharing, stale run-context/queue-lease sweeping, and
// seqByRun cleanup on run-context clear (#63643). Run startup status,
// active-run projection ownership, output usage accumulation, and
// exclusive run-id reservation live in agent-events.test.ts.
import { beforeEach, describe, expect, test, vi } from "vitest";
import {
  type AgentEventPayload,
  emitAgentEvent,
  getAgentEventLifecycleGeneration,
  onAgentEvent,
  onAgentRuntimeEvent,
  resetAgentEventsForTest,
  rotateAgentEventLifecycleGeneration,
} from "./agent-events.js";
import {
  claimAgentRunContext,
  clearAgentRunContext,
  getAgentRunContext,
  readAgentRunIndexVersion,
  registerAgentRunContext,
  resetAgentRunRegistryForTest,
  retainQueuedAgentRunContext,
  sweepStaleRunContexts,
} from "./agent-run-registry.js";

type AgentEventsModule = {
  events: typeof import("./agent-events.js");
  registry: typeof import("./agent-run-registry.js");
};

const agentEventsModuleUrl = new URL("./agent-events.ts", import.meta.url).href;
const agentRunRegistryModuleUrl = new URL("./agent-run-registry.ts", import.meta.url).href;

async function importAgentEventsModule(cacheBust: string): Promise<AgentEventsModule> {
  const [events, registry] = await Promise.all([
    import(`${agentEventsModuleUrl}?t=${cacheBust}`),
    import(`${agentRunRegistryModuleUrl}?t=${cacheBust}`),
  ]);
  return { events, registry } as AgentEventsModule;
}

describe("agent-events sequencing", () => {
  beforeEach(() => {
    resetAgentEventsForTest();
  });

  test("does not invent or replace producer-owned lifecycle start timestamps", () => {
    registerAgentRunContext("unstarted-run", { sessionKey: "shared-session" });
    registerAgentRunContext("started-run", { sessionKey: "shared-session" });
    const seen: AgentEventPayload[] = [];
    const stop = onAgentEvent((event) => seen.push(event));

    emitAgentEvent({ runId: "unstarted-run", stream: "lifecycle", data: { phase: "end" } });
    emitAgentEvent({
      runId: "started-run",
      stream: "lifecycle",
      data: { phase: "start", startedAt: 1_000 },
    });
    emitAgentEvent({
      runId: "started-run",
      stream: "lifecycle",
      data: { phase: "end", startedAt: 1_500 },
    });
    stop();

    expect(seen[0]?.data).toEqual({ phase: "end" });
    expect(seen[2]?.data.startedAt).toBe(1_500);
  });

  test("rejects old runs after restart and stamps the new generation", () => {
    const oldGeneration = getAgentEventLifecycleGeneration();
    registerAgentRunContext("old-run", { sessionKey: "main" });
    const newGeneration = rotateAgentEventLifecycleGeneration();
    registerAgentRunContext("new-run", { sessionKey: "main" });
    const seen = new Map<string, { generation?: string; keys: string[] }>();
    const stop = onAgentEvent((evt) => {
      if (evt.stream === "lifecycle") {
        seen.set(evt.runId, {
          generation: evt.lifecycleGeneration,
          keys: Object.keys(evt),
        });
      }
    });

    emitAgentEvent({ runId: "old-run", stream: "lifecycle", data: { phase: "end" } });
    emitAgentEvent({
      runId: "new-run",
      stream: "lifecycle",
      data: { phase: "start", startedAt: 1_234 },
    });
    stop();

    expect(newGeneration).not.toBe(oldGeneration);
    expect(seen.has("old-run")).toBe(false);
    expect(seen.get("new-run")?.generation).toBe(newGeneration);
    expect(seen.get("new-run")?.keys).not.toContain("lifecycleGeneration");
  });

  test("stamps private session lifecycle facts without serializing them", () => {
    registerAgentRunContext("maintenance-run", {
      mainSessionRestartRecovery: true,
      projectSessionLifecycle: false,
      projectSessionMessages: false,
      sessionKey: "main",
    });
    let received:
      | {
          projectSessionLifecycle?: boolean;
          projectSessionMessages?: boolean;
          mainSessionRestartRecovery?: true;
          keys: string[];
        }
      | undefined;
    const stop = onAgentRuntimeEvent((evt) => {
      received = {
        projectSessionLifecycle: evt.projectSessionLifecycle,
        projectSessionMessages: evt.projectSessionMessages,
        mainSessionRestartRecovery: evt.mainSessionRestartRecovery,
        keys: Object.keys(evt),
      };
    });

    emitAgentEvent({
      runId: "maintenance-run",
      stream: "lifecycle",
      data: { phase: "start", startedAt: 1_234 },
    });
    stop();

    expect(received?.projectSessionLifecycle).toBe(false);
    expect(received?.projectSessionMessages).toBe(false);
    expect(received?.mainSessionRestartRecovery).toBe(true);
    expect(received?.keys).not.toContain("projectSessionLifecycle");
    expect(received?.keys).not.toContain("projectSessionMessages");
    expect(received?.keys).not.toContain("mainSessionRestartRecovery");
  });

  test("lets a newly admitted retry claim an explicit lifecycle generation", () => {
    registerAgentRunContext("shared-run-id", { sessionKey: "main" });
    const oldGeneration = getAgentRunContext("shared-run-id")?.lifecycleGeneration;
    const newGeneration = rotateAgentEventLifecycleGeneration();

    claimAgentRunContext("shared-run-id", {
      sessionKey: "main",
      lifecycleGeneration: newGeneration,
    });

    expect(newGeneration).not.toBe(oldGeneration);
    expect(getAgentRunContext("shared-run-id")?.lifecycleGeneration).toBe(newGeneration);
  });

  test("does not let an older execution reclaim a newly admitted run id", () => {
    claimAgentRunContext("shared-run-id", {
      sessionKey: "new-session",
      lifecycleGeneration: "post-restart",
    });

    registerAgentRunContext("shared-run-id", {
      sessionKey: "old-session",
      lifecycleGeneration: "pre-restart",
      isControlUiVisible: false,
    });

    expect(getAgentRunContext("shared-run-id")).toEqual(
      expect.objectContaining({
        sessionKey: "new-session",
        lifecycleGeneration: "post-restart",
      }),
    );
    expect(getAgentRunContext("shared-run-id")?.isControlUiVisible).toBeUndefined();
  });

  test("refreshes the stamped sessionId when run context is re-registered (#88538)", () => {
    registerAgentRunContext("run-1", { sessionKey: "main", sessionId: "start-id" });
    // Callers that already persisted a rotation can re-register the new owner.
    registerAgentRunContext("run-1", { sessionId: "rotated-id" });
    let stamped: string | undefined;
    const stop = onAgentEvent((evt) => {
      if (evt.runId === "run-1" && evt.stream === "lifecycle") {
        stamped = evt.sessionId;
      }
    });

    emitAgentEvent({ runId: "run-1", stream: "lifecycle", data: { phase: "end" } });

    stop();
    // Terminal event carries the rotated id, so persistence won't treat the
    // run as stale against the row it rotated to.
    expect(stamped).toBe("rotated-id");
  });

  test("maintains monotonic seq per runId", () => {
    const seen: Record<string, number[]> = {};
    const stop = onAgentEvent((evt) => {
      const list = seen[evt.runId] ?? [];
      seen[evt.runId] = list;
      list.push(evt.seq);
    });

    emitAgentEvent({ runId: "run-1", stream: "lifecycle", data: {} });
    emitAgentEvent({ runId: "run-1", stream: "lifecycle", data: {} });
    emitAgentEvent({ runId: "run-2", stream: "lifecycle", data: {} });
    emitAgentEvent({ runId: "run-1", stream: "lifecycle", data: {} });

    stop();

    expect(seen["run-1"]).toEqual([1, 2, 3]);
    expect(seen["run-2"]).toEqual([1]);
  });

  test("preserves compaction ordering on the event bus", () => {
    const phases: Array<string> = [];
    const stop = onAgentEvent((evt) => {
      if (evt.runId !== "run-1") {
        return;
      }
      if (evt.stream !== "compaction") {
        return;
      }
      if (typeof evt.data?.phase === "string") {
        phases.push(evt.data.phase);
      }
    });

    emitAgentEvent({ runId: "run-1", stream: "compaction", data: { phase: "start" } });
    emitAgentEvent({
      runId: "run-1",
      stream: "compaction",
      data: { phase: "end", willRetry: false },
    });

    stop();

    expect(phases).toEqual(["start", "end"]);
  });

  test("omits sessionKey for non-lifecycle runs hidden from Control UI", () => {
    registerAgentRunContext("run-hidden", {
      sessionKey: "session-quietchat",
      isControlUiVisible: false,
    });

    let receivedSessionKey: string | undefined;
    const stop = onAgentEvent((evt) => {
      receivedSessionKey = evt.sessionKey;
    });
    emitAgentEvent({
      runId: "run-hidden",
      stream: "assistant",
      data: { text: "hi" },
      sessionKey: "session-quietchat",
    });
    stop();

    expect(receivedSessionKey).toBeUndefined();
  });

  test("preserves sessionKey for hidden progress events", () => {
    resetAgentRunRegistryForTest();
    registerAgentRunContext("run-hidden-progress", {
      sessionKey: "session-quietchat-progress",
      isControlUiVisible: false,
    });

    let receivedSessionKey: string | undefined;
    const stop = onAgentEvent((evt) => {
      receivedSessionKey = evt.sessionKey;
    });
    emitAgentEvent({
      runId: "run-hidden-progress",
      stream: "tool",
      data: { progressText: "the uploaded documents" },
      sessionKey: "session-quietchat-progress",
    });
    stop();

    expect(receivedSessionKey).toBe("session-quietchat-progress");
  });

  test("preserves sessionKey for lifecycle events hidden from Control UI", () => {
    registerAgentRunContext("run-hidden-lifecycle", {
      sessionKey: "session-quietchat",
      isControlUiVisible: false,
    });

    let receivedSessionKey: string | undefined;
    const stop = onAgentEvent((evt) => {
      receivedSessionKey = evt.sessionKey;
    });
    emitAgentEvent({
      runId: "run-hidden-lifecycle",
      stream: "lifecycle",
      data: { phase: "end" },
      sessionKey: "session-quietchat",
    });
    stop();

    expect(receivedSessionKey).toBe("session-quietchat");
  });

  test("falls back to registered sessionKey for hidden lifecycle events", () => {
    registerAgentRunContext("run-hidden-lifecycle-context", {
      sessionKey: "session-quietchat-context",
      isControlUiVisible: false,
    });

    let receivedSessionKey: string | undefined;
    const stop = onAgentEvent((evt) => {
      receivedSessionKey = evt.sessionKey;
    });
    emitAgentEvent({
      runId: "run-hidden-lifecycle-context",
      stream: "lifecycle",
      data: { phase: "error", error: "boom" },
    });
    stop();

    expect(receivedSessionKey).toBe("session-quietchat-context");
  });

  test("stamps the resolved agent owner for unscoped session keys", () => {
    registerAgentRunContext("run-unscoped", {
      sessionKey: "global",
      agentId: "support",
    });

    let received: AgentEventPayload | undefined;
    const stop = onAgentEvent((event) => {
      received = event;
    });
    emitAgentEvent({
      runId: "run-unscoped",
      stream: "lifecycle",
      data: { phase: "start", startedAt: 1_000 },
    });
    stop();

    expect(received).toMatchObject({ sessionKey: "global", agentId: "support" });
  });

  test("merges later run context updates into existing runs", () => {
    registerAgentRunContext("run-ctx", {
      sessionKey: "session-main",
      isControlUiVisible: true,
    });
    registerAgentRunContext("run-ctx", {
      verboseLevel: "full",
      isHeartbeat: true,
      lastActiveAt: 12_345,
    });

    const context = getAgentRunContext("run-ctx");
    expect(context?.sessionKey).toBe("session-main");
    expect(context?.verboseLevel).toBe("full");
    expect(context?.isHeartbeat).toBe(true);
    expect(context?.isControlUiVisible).toBe(true);
    expect(context?.lastActiveAt).toBe(12_345);
  });

  test("falls back to registered sessionKey when event sessionKey is blank", () => {
    registerAgentRunContext("run-ctx", { sessionKey: "session-main" });

    let receivedSessionKey: string | undefined;
    const stop = onAgentEvent((evt) => {
      receivedSessionKey = evt.sessionKey;
    });
    emitAgentEvent({
      runId: "run-ctx",
      stream: "assistant",
      data: { text: "hi" },
      sessionKey: "   ",
    });
    stop();

    expect(receivedSessionKey).toBe("session-main");
  });

  test("keeps notifying later listeners when one throws", () => {
    const seen: string[] = [];
    const stopBad = onAgentEvent(() => {
      throw new Error("boom");
    });
    const stopGood = onAgentEvent((evt) => {
      seen.push(evt.runId);
    });

    expect(
      emitAgentEvent({
        runId: "run-safe",
        stream: "assistant",
        data: { text: "hi" },
      }),
    ).toBeUndefined();

    stopGood();
    stopBad();

    expect(seen).toEqual(["run-safe"]);
  });

  test("shares run context, listeners, and sequence state across duplicate module instances", async () => {
    const first = await importAgentEventsModule(`first-${Date.now()}`);
    const second = await importAgentEventsModule(`second-${Date.now()}`);

    first.events.resetAgentEventsForTest();
    first.registry.registerAgentRunContext("run-dup", { sessionKey: "session-dup" });

    const seen: Array<{ seq: number; sessionKey?: string }> = [];
    const stop = first.events.onAgentEvent((evt) => {
      if (evt.runId === "run-dup") {
        seen.push({ seq: evt.seq, sessionKey: evt.sessionKey });
      }
    });

    second.events.emitAgentEvent({
      runId: "run-dup",
      stream: "assistant",
      data: { text: "from second" },
      sessionKey: "   ",
    });
    first.events.emitAgentEvent({
      runId: "run-dup",
      stream: "assistant",
      data: { text: "from first" },
      sessionKey: "   ",
    });

    stop();

    expect(second.registry.getAgentRunContext("run-dup")?.sessionKey).toBe("session-dup");
    expect(seen).toEqual([
      { seq: 1, sessionKey: "session-dup" },
      { seq: 2, sessionKey: "session-dup" },
    ]);

    first.events.resetAgentEventsForTest();
  });

  test("sweeps stale run contexts and clears their sequence state", () => {
    const stop = vi.spyOn(Date, "now");
    stop.mockReturnValue(100);
    registerAgentRunContext("run-stale", { sessionKey: "session-stale", registeredAt: 100 });
    registerAgentRunContext("run-active", { sessionKey: "session-active", registeredAt: 100 });

    stop.mockReturnValue(200);
    emitAgentEvent({ runId: "run-stale", stream: "assistant", data: { text: "stale" } });

    stop.mockReturnValue(900);
    emitAgentEvent({ runId: "run-active", stream: "assistant", data: { text: "active" } });

    stop.mockReturnValue(1_000);
    const versionBeforeSweep = readAgentRunIndexVersion();
    expect(sweepStaleRunContexts(500)).toBe(1);
    expect(readAgentRunIndexVersion()).toBeGreaterThan(versionBeforeSweep);
    expect(getAgentRunContext("run-stale")).toBeUndefined();
    expect(getAgentRunContext("run-active")?.sessionKey).toBe("session-active");

    const seen: Array<{ runId: string; seq: number }> = [];
    const unsubscribe = onAgentEvent((evt) => {
      if (evt.runId === "run-stale" || evt.runId === "run-active") {
        seen.push({ runId: evt.runId, seq: evt.seq });
      }
    });

    emitAgentEvent({ runId: "run-stale", stream: "assistant", data: { text: "restarted" } });
    emitAgentEvent({ runId: "run-active", stream: "assistant", data: { text: "continued" } });

    unsubscribe();
    stop.mockRestore();

    expect(seen).toEqual([
      { runId: "run-stale", seq: 1 },
      { runId: "run-active", seq: 2 },
    ]);
  });

  test("protects only active queue leases while stale tracked and abandoned owners expire", () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(100);
    const lifecycleGeneration = getAgentEventLifecycleGeneration();
    registerAgentRunContext("queued-run", { lifecycleGeneration, registeredAt: 100 });
    registerAgentRunContext("abandoned-run", { lifecycleGeneration, registeredAt: 100 });
    claimAgentRunContext(
      "tracked-worker-run",
      { lifecycleGeneration, registeredAt: 100 },
      { exclusive: true, ownsContext: true, trackOwner: true },
    );
    const versionBeforeLease = readAgentRunIndexVersion();

    const firstLease = retainQueuedAgentRunContext("queued-run", lifecycleGeneration);
    const secondLease = retainQueuedAgentRunContext("queued-run", lifecycleGeneration);
    expect(firstLease).toBeTypeOf("function");
    expect(secondLease).toBeTypeOf("function");
    expect(retainQueuedAgentRunContext("missing-run", lifecycleGeneration)).toBeUndefined();
    expect(retainQueuedAgentRunContext("queued-run", "stale-generation")).toBeUndefined();
    expect(readAgentRunIndexVersion()).toBe(versionBeforeLease);

    clock.mockReturnValue(1_000);
    expect(sweepStaleRunContexts(500)).toBe(2);
    expect(readAgentRunIndexVersion()).toBeGreaterThan(versionBeforeLease);
    expect(getAgentRunContext("queued-run")).toBeDefined();
    expect(getAgentRunContext("abandoned-run")).toBeUndefined();
    expect(getAgentRunContext("tracked-worker-run")).toBeUndefined();

    const versionAfterSweep = readAgentRunIndexVersion();
    firstLease?.("admitted");
    firstLease?.("abandoned");
    expect(getAgentRunContext("queued-run")?.lastActiveAt).toBe(1_000);
    expect(readAgentRunIndexVersion()).toBe(versionAfterSweep);

    clock.mockReturnValue(1_501);
    expect(sweepStaleRunContexts(500)).toBe(0);
    expect(readAgentRunIndexVersion()).toBe(versionAfterSweep);
    secondLease?.("abandoned");
    expect(readAgentRunIndexVersion()).toBe(versionAfterSweep);
    expect(sweepStaleRunContexts(500)).toBe(1);
    expect(readAgentRunIndexVersion()).toBeGreaterThan(versionAfterSweep);
    expect(getAgentRunContext("queued-run")).toBeUndefined();
    clock.mockRestore();
  });

  test("never protects a retired lifecycle or refreshes a recycled run context", () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(100);
    const originalGeneration = getAgentEventLifecycleGeneration();
    registerAgentRunContext("recycled-run", {
      lifecycleGeneration: originalGeneration,
      registeredAt: 100,
    });
    const releaseOriginalLease = retainQueuedAgentRunContext("recycled-run", originalGeneration);

    clock.mockReturnValue(1_000);
    expect(sweepStaleRunContexts(500)).toBe(0);

    const replacementGeneration = rotateAgentEventLifecycleGeneration();
    expect(sweepStaleRunContexts(500)).toBe(1);
    claimAgentRunContext("recycled-run", {
      lifecycleGeneration: replacementGeneration,
      registeredAt: 100,
    });

    releaseOriginalLease?.("admitted");
    expect(getAgentRunContext("recycled-run")).toMatchObject({
      lifecycleGeneration: replacementGeneration,
      registeredAt: 100,
    });
    expect(getAgentRunContext("recycled-run")?.lastActiveAt).toBeUndefined();
    expect(sweepStaleRunContexts(500)).toBe(1);
    clock.mockRestore();
  });

  test("shares queue leases across duplicate modules without leaking through test resets", async () => {
    const first = await importAgentEventsModule(`queued-first-${Date.now()}`);
    const second = await importAgentEventsModule(`queued-second-${Date.now()}`);
    const clock = vi.spyOn(Date, "now").mockReturnValue(100);
    const lifecycleGeneration = first.events.getAgentEventLifecycleGeneration();
    first.registry.registerAgentRunContext("duplicate-module-run", {
      lifecycleGeneration,
      registeredAt: 100,
    });
    const releaseOriginalLease = second.registry.retainQueuedAgentRunContext(
      "duplicate-module-run",
      lifecycleGeneration,
    );

    clock.mockReturnValue(1_000);
    expect(first.registry.sweepStaleRunContexts(500)).toBe(0);

    first.events.resetAgentEventsForTest();
    first.registry.registerAgentRunContext("duplicate-module-run", {
      lifecycleGeneration,
      registeredAt: 100,
    });
    releaseOriginalLease?.("admitted");

    expect(first.registry.getAgentRunContext("duplicate-module-run")?.lastActiveAt).toBeUndefined();
    expect(first.registry.sweepStaleRunContexts(500)).toBe(1);
    first.events.resetAgentEventsForTest();
    clock.mockRestore();
  });
});

test("clearAgentRunContext also cleans up seqByRun to prevent memory leak (#63643)", () => {
  // Regression test: seqByRun entries were never deleted when a run ended,
  // causing unbounded growth over time.
  registerAgentRunContext("run-leak", { sessionKey: "main" });
  emitAgentEvent({ runId: "run-leak", stream: "lifecycle", data: {} });
  emitAgentEvent({ runId: "run-leak", stream: "lifecycle", data: {} });

  // After clearing run context, the sequence counter should also be removed.
  clearAgentRunContext("run-leak");

  // Emitting a new event on the same runId should start seq from 1 again,
  // proving the old entry was deleted.
  const seqs: number[] = [];
  const stop = onAgentEvent((evt) => {
    if (evt.runId === "run-leak") {
      seqs.push(evt.seq);
    }
  });
  emitAgentEvent({ runId: "run-leak", stream: "lifecycle", data: {} });
  stop();

  expect(seqs).toEqual([1]);
});
