import type { createTestSession } from "./agent-session-loop-correctness.test-support.js";
import {
  createCompactionHandlers,
  type TestCompactionPreparation,
} from "./agent-session-loop-resource-loader.test-support.js";
import type { AgentSessionEvent } from "./agent-session-types.js";

export function createResultHandlers(
  summary: string,
  firstKeptEntryId?: string,
  onPreparation?: (preparation: TestCompactionPreparation) => void,
) {
  return createCompactionHandlers(summary, firstKeptEntryId, onPreparation);
}

export function collectCompactionEnds(
  session: Awaited<ReturnType<typeof createTestSession>>["session"],
) {
  const events: Array<Extract<AgentSessionEvent, { type: "compaction_end" }>> = [];
  session.subscribe((event) => {
    if (event.type === "compaction_end") {
      events.push(event);
    }
  });
  return events;
}
