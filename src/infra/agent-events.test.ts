// Covers agent event sequencing: run startup status, active-run projection
// ownership/generation transitions, output usage accumulation, audit-only
// event isolation, tracked-context ownership reclaim, exclusive run-id
// reservation, and stale-generation event dropping. Lifecycle generation
// stamping, queue-lease sweeping, duplicate-module sharing, and seqByRun
// cleanup live in agent-events.sequencing-cleanup.test.ts.
import { beforeEach, describe, expect, test, vi } from "vitest";
import {
  type AgentEventPayload,
  captureAgentRunLifecycleGeneration,
  emitAgentAuditEvent,
  emitAgentEvent,
  emitAgentEventForOwner,
  emitAgentEventIfCurrent,
  emitAgentRunOutputTokens,
  getAgentEventLifecycleGeneration,
  onAgentAuditEvent,
  onAgentEvent,
  resetAgentEventsForTest,
  rotateAgentEventLifecycleGeneration,
  runOncePerAgentRun,
  withAgentRunLifecycleGeneration,
} from "./agent-events.js";
import {
  claimAgentRunContext,
  clearAgentRunContext,
  getAgentRunContext,
  listAgentRunsForSession,
  readAgentRunIndexVersion,
  registerAgentRunContext,
  releaseAgentRunContext,
} from "./agent-run-registry.js";
import { emitAgentRunStatusEvent } from "./agent-run-status-events.js";

describe("agent-events sequencing", () => {
  beforeEach(() => {
    resetAgentEventsForTest();
  });

  test("emits typed run startup status with run context", () => {
    registerAgentRunContext("run-status", { sessionKey: "session-status", agentId: "main" });
    const events: AgentEventPayload[] = [];
    const unsubscribe = onAgentEvent((event) => events.push(event));

    emitAgentRunStatusEvent({ runId: "run-status", phase: "preparing_workspace" });

    expect(events).toEqual([
      expect.objectContaining({
        runId: "run-status",
        seq: 1,
        stream: "run_status",
        sessionKey: "session-status",
        agentId: "main",
        data: { phase: "preparing_workspace" },
      }),
    ]);
    unsubscribe();
  });

  test("stores and clears run context", () => {
    registerAgentRunContext("run-1", { sessionKey: "main" });
    expect(getAgentRunContext("run-1")?.sessionKey).toBe("main");
    clearAgentRunContext("run-1");
    expect(getAgentRunContext("run-1")).toBeUndefined();
  });

  test("versions active-run projection ownership transitions", () => {
    let version = readAgentRunIndexVersion();
    registerAgentRunContext("projected-run", {
      projectSessionActive: true,
      sessionId: "projected-session-id",
      sessionKey: "agent:main:projected",
    });
    expect(readAgentRunIndexVersion()).toBeGreaterThan(version);
    version = readAgentRunIndexVersion();

    registerAgentRunContext("projected-run", { verboseLevel: "full" });
    expect(readAgentRunIndexVersion()).toBe(version);

    const claimId = claimAgentRunContext(
      "owned-projected-run",
      {
        projectSessionActive: true,
        sessionId: "owned-session-id",
        sessionKey: "agent:main:owned",
      },
      { ownsContext: true, trackOwner: true },
    );
    expect(readAgentRunIndexVersion()).toBeGreaterThan(version);
    version = readAgentRunIndexVersion();

    releaseAgentRunContext("owned-projected-run", claimId);
    expect(readAgentRunIndexVersion()).toBeGreaterThan(version);
    version = readAgentRunIndexVersion();

    clearAgentRunContext("projected-run");
    expect(readAgentRunIndexVersion()).toBeGreaterThan(version);
  });

  test("does not let an old execution clear a newer same-id context", () => {
    registerAgentRunContext("shared-run", {
      sessionKey: "main",
      lifecycleGeneration: "post-restart",
    });

    clearAgentRunContext("shared-run", "pre-restart");
    expect(getAgentRunContext("shared-run")?.lifecycleGeneration).toBe("post-restart");

    clearAgentRunContext("shared-run", "post-restart");
    expect(getAgentRunContext("shared-run")).toBeUndefined();
  });

  test("accumulates output usage across attempts and resets with run context", () => {
    const lifecycleGeneration = getAgentEventLifecycleGeneration();
    registerAgentRunContext("usage-run", { sessionKey: "main", lifecycleGeneration });
    const seen: number[] = [];
    const stop = onAgentEvent((event) => {
      if (event.runId === "usage-run" && event.stream === "usage") {
        seen.push(event.data.outputTokens as number);
      }
    });
    const emitUsage = (outputTokens: number, generation = lifecycleGeneration) =>
      emitAgentRunOutputTokens({
        runId: "usage-run",
        lifecycleGeneration: generation,
        outputTokens,
      });

    expect(emitUsage(12)).toEqual({ outputTokens: 12 });
    registerAgentRunContext("usage-run", { sessionKey: "main", lifecycleGeneration });
    emitUsage(8);
    clearAgentRunContext("usage-run", lifecycleGeneration);
    registerAgentRunContext("usage-run", { sessionKey: "main", lifecycleGeneration });
    emitUsage(3);
    const nextGeneration = rotateAgentEventLifecycleGeneration();
    claimAgentRunContext("usage-run", {
      sessionKey: "main",
      lifecycleGeneration: nextGeneration,
    });
    expect(emitUsage(100)).toBeUndefined();
    emitUsage(4, nextGeneration);
    stop();

    expect(seen).toEqual([12, 20, 3, 4]);
  });

  test("clears sequence state when guarded cleanup finds no run context", () => {
    const seen: number[] = [];
    const stop = onAgentEvent((event) => {
      if (event.runId === "contextless-run") {
        seen.push(event.seq);
      }
    });

    emitAgentEvent({ runId: "contextless-run", stream: "assistant", data: { text: "first" } });
    clearAgentRunContext("contextless-run", getAgentEventLifecycleGeneration());
    emitAgentEvent({ runId: "contextless-run", stream: "assistant", data: { text: "second" } });
    stop();

    expect(seen).toEqual([1, 1]);
  });

  test("keeps audit-only events off the shared agent event bus", () => {
    const shared: AgentEventPayload[] = [];
    const audit: AgentEventPayload[] = [];
    const stopShared = onAgentEvent((event) => shared.push(event));
    const stopAudit = onAgentAuditEvent((event) => audit.push(event));

    emitAgentAuditEvent({
      runId: "audit-only-run",
      sessionKey: "agent:main:acp:session",
      stream: "lifecycle",
      data: { phase: "start", startedAt: 1_000 },
    });
    emitAgentAuditEvent({
      runId: "audit-only-run",
      sessionKey: "agent:main:acp:session",
      stream: "lifecycle",
      data: { phase: "end" },
    });
    emitAgentAuditEvent({
      runId: "audit-only-run",
      sessionKey: "agent:main:acp:session",
      stream: "lifecycle",
      data: { phase: "start", startedAt: 1_000 },
    });

    stopShared();
    stopAudit();
    expect(shared).toEqual([]);
    expect(audit.map((event) => [event.data.phase, event.seq])).toEqual([
      ["start", 1],
      ["end", 2],
      ["start", 1],
    ]);
    expect(audit[0]).toMatchObject({
      runId: "audit-only-run",
      sessionKey: "agent:main:acp:session",
      stream: "lifecycle",
    });
  });

  test("preserves sequence state when same-generation ownership is reclaimed", () => {
    const lifecycleGeneration = getAgentEventLifecycleGeneration();
    claimAgentRunContext("retry-run", {
      sessionKey: "main",
      lifecycleGeneration,
    });
    const seen: number[] = [];
    const stop = onAgentEvent((event) => {
      if (event.runId === "retry-run") {
        seen.push(event.seq);
      }
    });

    emitAgentEvent({ runId: "retry-run", stream: "assistant", data: { text: "first" } });
    claimAgentRunContext("retry-run", {
      sessionKey: "main",
      lifecycleGeneration,
    });
    emitAgentEvent({ runId: "retry-run", stream: "assistant", data: { text: "second" } });
    stop();

    expect(seen).toEqual([1, 2]);
  });

  test("keeps a tracked context until every overlapping owner exits", () => {
    const lifecycleGeneration = getAgentEventLifecycleGeneration();
    const firstOwner = claimAgentRunContext(
      "shared-run",
      { sessionKey: "main", lifecycleGeneration },
      { trackOwner: true },
    );
    const secondOwner = claimAgentRunContext(
      "shared-run",
      { sessionKey: "main", lifecycleGeneration },
      { trackOwner: true },
    );

    clearAgentRunContext("shared-run", lifecycleGeneration);
    releaseAgentRunContext("shared-run", firstOwner);
    expect(getAgentRunContext("shared-run")).toBeDefined();

    releaseAgentRunContext("shared-run", secondOwner);
    expect(getAgentRunContext("shared-run")).toBeUndefined();
  });

  test("clears tracked context after an inner same-generation reclaim", () => {
    const lifecycleGeneration = getAgentEventLifecycleGeneration();
    const ownerToken = claimAgentRunContext(
      "shared-run",
      { sessionKey: "main", lifecycleGeneration },
      { trackOwner: true },
    );

    claimAgentRunContext("shared-run", {
      sessionKey: "main",
      lifecycleGeneration,
      verboseLevel: "off",
    });
    releaseAgentRunContext("shared-run", ownerToken);

    expect(getAgentRunContext("shared-run")).toBeUndefined();
  });

  test("honors a matching clear deferred behind a tracked owner", () => {
    const lifecycleGeneration = getAgentEventLifecycleGeneration();
    registerAgentRunContext("shared-run", {
      sessionKey: "main",
      lifecycleGeneration,
    });
    const ownerToken = claimAgentRunContext(
      "shared-run",
      { sessionKey: "main", lifecycleGeneration },
      { trackOwner: true },
    );

    clearAgentRunContext("shared-run", lifecycleGeneration);
    releaseAgentRunContext("shared-run", ownerToken);

    expect(getAgentRunContext("shared-run")).toBeUndefined();
  });

  test("reserves exclusive run ids for owner-only delivery and cleanup", () => {
    const lifecycleGeneration = getAgentEventLifecycleGeneration();
    const claimId = claimAgentRunContext(
      "exclusive-run",
      { sessionKey: "worker" },
      { exclusive: true, trackOwner: true },
    )!;
    expect(
      claimAgentRunContext("exclusive-run", { sessionKey: "local" }, { trackOwner: true }),
    ).toBeUndefined();
    const seen: unknown[] = [];
    const stop = onAgentEvent(({ data }) => seen.push(data.text));
    const event = (text: string) => ({
      runId: "exclusive-run",
      stream: "assistant" as const,
      data: { text },
    });

    emitAgentEvent(event("local"));
    emitAgentEventForOwner(event("worker"), claimId);

    clearAgentRunContext("exclusive-run", lifecycleGeneration);

    expect(getAgentRunContext("exclusive-run")?.sessionKey).toBe("worker");
    releaseAgentRunContext("exclusive-run", claimId);
    expect(getAgentRunContext("exclusive-run")).toBeUndefined();
    emitAgentEventForOwner(event("late"), claimId);
    stop();
    expect(seen).toEqual(["worker"]);
  });

  test("explicitly adopts only an unowned same-generation context", () => {
    const lifecycleGeneration = getAgentEventLifecycleGeneration();
    registerAgentRunContext("adopted-run", {
      agentId: "main",
      isControlUiVisible: false,
      lifecycleGeneration,
      sessionId: "session-adopted",
      sessionKey: "agent:main:adopted",
    });

    const claimId = claimAgentRunContext(
      "adopted-run",
      {
        agentId: "main",
        isControlUiVisible: false,
        lifecycleGeneration,
        sessionId: "session-adopted",
        sessionKey: "agent:main:adopted",
      },
      {
        adoptExistingUnowned: true,
        exclusive: true,
        ownsContext: true,
        trackOwner: true,
      },
    );
    expect(claimId).toBeDefined();
    expect(
      claimAgentRunContext(
        "adopted-run",
        { lifecycleGeneration, sessionKey: "agent:main:adopted" },
        { adoptExistingUnowned: true, exclusive: true, trackOwner: true },
      ),
    ).toBeUndefined();

    releaseAgentRunContext("adopted-run", claimId);
    expect(getAgentRunContext("adopted-run")).toBeUndefined();
  });

  test("full event reset clears tracked ownership", () => {
    const lifecycleGeneration = getAgentEventLifecycleGeneration();
    claimAgentRunContext(
      "shared-run",
      { sessionKey: "main", lifecycleGeneration },
      { trackOwner: true },
    );

    resetAgentEventsForTest();
    registerAgentRunContext("shared-run", {
      sessionKey: "main",
      lifecycleGeneration,
    });
    clearAgentRunContext("shared-run", lifecycleGeneration);

    expect(getAgentRunContext("shared-run")).toBeUndefined();
  });

  test("drops stale explicit-generation events before shared listeners", () => {
    const activeGeneration = getAgentEventLifecycleGeneration();
    registerAgentRunContext("shared-run", {
      sessionKey: "main",
      lifecycleGeneration: activeGeneration,
    });
    const seen: AgentEventPayload[] = [];
    const stop = onAgentEvent((event) => seen.push(event));

    expect(
      emitAgentEventIfCurrent({
        runId: "shared-run",
        lifecycleGeneration: "pre-restart",
        stream: "lifecycle",
        data: { phase: "end" },
      }),
    ).toBe(false);
    expect(
      emitAgentEventIfCurrent({
        runId: "shared-run",
        lifecycleGeneration: activeGeneration,
        stream: "lifecycle",
        data: { phase: "start", startedAt: 1_000 },
      }),
    ).toBe(true);
    stop();

    expect(seen).toHaveLength(1);
    expect(seen[0]?.seq).toBe(1);
    expect(seen[0]?.data.phase).toBe("start");
  });

  test("drops stale inherited-generation events from every stream", () => {
    const preRestartGeneration = getAgentEventLifecycleGeneration();
    claimAgentRunContext("shared-run", {
      sessionKey: "main",
      lifecycleGeneration: preRestartGeneration,
    });
    const seen: AgentEventPayload[] = [];
    const stop = onAgentEvent((event) => seen.push(event));

    rotateAgentEventLifecycleGeneration();
    const postRestartGeneration = getAgentEventLifecycleGeneration();
    withAgentRunLifecycleGeneration(preRestartGeneration, () => {
      emitAgentEvent({
        runId: "shared-run",
        stream: "assistant",
        data: { text: "stale" },
      });
    });
    claimAgentRunContext("shared-run", {
      sessionKey: "main",
      lifecycleGeneration: postRestartGeneration,
    });
    withAgentRunLifecycleGeneration(postRestartGeneration, () => {
      emitAgentEvent({
        runId: "shared-run",
        stream: "tool",
        data: { name: "current" },
      });
    });
    stop();

    expect(seen).toHaveLength(1);
    expect(seen[0]?.seq).toBe(1);
    expect(seen[0]?.stream).toBe("tool");
  });

  test("captures inherited lifecycle ownership for descendant runs", () => {
    const preRestartGeneration = getAgentEventLifecycleGeneration();
    rotateAgentEventLifecycleGeneration();

    const captured = withAgentRunLifecycleGeneration(preRestartGeneration, () =>
      captureAgentRunLifecycleGeneration("descendant-run"),
    );

    expect(captured).toBe(preRestartGeneration);
  });

  test("shares one run operation across nested fallback scopes", async () => {
    const lifecycleGeneration = getAgentEventLifecycleGeneration();
    const operation = vi.fn(async () => "claimed");

    const results = await withAgentRunLifecycleGeneration(lifecycleGeneration, async () => [
      await runOncePerAgentRun("run-1", "before_agent_reply", operation),
      await withAgentRunLifecycleGeneration(lifecycleGeneration, () =>
        runOncePerAgentRun("run-1", "before_agent_reply", operation),
      ),
    ]);

    expect(results).toEqual(["claimed", "claimed"]);
    expect(operation).toHaveBeenCalledTimes(1);
  });

  test("does not share run operations across admitted execution scopes", async () => {
    const lifecycleGeneration = getAgentEventLifecycleGeneration();
    const operation = vi.fn(async () => "declined");

    await withAgentRunLifecycleGeneration(lifecycleGeneration, () =>
      runOncePerAgentRun("run-1", "before_agent_reply", operation),
    );
    await withAgentRunLifecycleGeneration(lifecycleGeneration, () =>
      runOncePerAgentRun("run-1", "before_agent_reply", operation),
    );

    expect(operation).toHaveBeenCalledTimes(2);
  });

  test("lists only runs owned by the current lifecycle", () => {
    const preRestartGeneration = getAgentEventLifecycleGeneration();
    claimAgentRunContext("stale-run", {
      sessionKey: "main",
      lifecycleGeneration: preRestartGeneration,
    });
    const currentLifecycleGeneration = rotateAgentEventLifecycleGeneration();
    claimAgentRunContext("current-run", {
      sessionKey: "main",
      lifecycleGeneration: currentLifecycleGeneration,
    });

    expect(listAgentRunsForSession({ sessionKey: "main" })).toEqual([
      {
        runId: "current-run",
        lifecycleGeneration: currentLifecycleGeneration,
      },
    ]);
  });

  test("drops stale-generation terminal lifecycle after rotation", () => {
    const preRestartGeneration = getAgentEventLifecycleGeneration();
    claimAgentRunContext("interrupted-run", {
      sessionKey: "main",
      lifecycleGeneration: preRestartGeneration,
    });
    rotateAgentEventLifecycleGeneration();
    const seen: AgentEventPayload[] = [];
    const stop = onAgentEvent((event) => seen.push(event));

    withAgentRunLifecycleGeneration(preRestartGeneration, () => {
      emitAgentEvent({
        runId: "interrupted-run",
        stream: "lifecycle",
        data: { phase: "end" },
      });
    });
    stop();

    expect(seen).toHaveLength(0);
  });

  test("stamps the owning sessionId onto lifecycle events for reset-stale guarding (#88538)", () => {
    registerAgentRunContext("run-1", { sessionKey: "main", sessionId: "old-session-id" });
    const seen: Array<{ stream: string; sessionId?: string }> = [];
    const stop = onAgentEvent((evt) => {
      if (evt.runId === "run-1") {
        seen.push({ stream: evt.stream, sessionId: evt.sessionId });
      }
    });

    emitAgentEvent({ runId: "run-1", stream: "lifecycle", data: { phase: "error" } });
    emitAgentEvent({ runId: "run-1", stream: "item", data: {} });

    stop();

    expect(seen.find((evt) => evt.stream === "lifecycle")?.sessionId).toBe("old-session-id");
    // Only lifecycle events carry the sessionId; other streams stay unstamped.
    expect(seen.find((evt) => evt.stream === "item")?.sessionId).toBeUndefined();
  });

  test("rejects lifecycle starts without a finite producer timestamp", () => {
    const seen: unknown[] = [];
    const stop = onAgentEvent((evt) => seen.push(evt));

    emitAgentEvent({ runId: "missing", stream: "lifecycle", data: { phase: "start" } });
    emitAgentEvent({
      runId: "invalid",
      stream: "lifecycle",
      data: { phase: "start", startedAt: Number.NaN },
    });
    emitAgentEvent({
      runId: "valid",
      stream: "lifecycle",
      data: { phase: "start", startedAt: 1_234 },
    });
    stop();

    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      runId: "valid",
      data: { phase: "start", startedAt: 1_234 },
    });
  });

  test.each(["end", "error"] as const)(
    "stamps the owning start onto an older overlapping run's %s event",
    (phase) => {
      registerAgentRunContext("older-run", { sessionKey: "shared-session" });
      registerAgentRunContext("newer-run", { sessionKey: "shared-session" });
      const seen: AgentEventPayload[] = [];
      const stop = onAgentEvent((event) => seen.push(event));

      emitAgentEvent({
        runId: "older-run",
        stream: "lifecycle",
        data: { phase: "start", startedAt: 1_000 },
      });
      emitAgentEvent({
        runId: "newer-run",
        stream: "lifecycle",
        data: { phase: "start", startedAt: 2_000 },
      });
      emitAgentEvent({
        runId: "older-run",
        stream: "lifecycle",
        data: { phase, endedAt: 3_000 },
      });
      emitAgentEvent({
        runId: "newer-run",
        stream: "lifecycle",
        data: { phase: "end", endedAt: 4_000 },
      });
      stop();

      expect(seen.map((event) => [event.runId, event.data.phase, event.data.startedAt])).toEqual([
        ["older-run", "start", 1_000],
        ["newer-run", "start", 2_000],
        ["older-run", phase, 1_000],
        ["newer-run", "end", 2_000],
      ]);
    },
  );
});
