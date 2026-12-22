// Transcript file state tests cover cycle detection between canonical and
// opaque rows, dropping missing-parent/dangling-reference rows and labels,
// leaf-control application to active/marker-linked descendants, and legacy
// root/suffix ancestry recovery. Tolerant JSONL reads, malformed/opaque entry
// handling, and compaction-keep-marker remapping past malformed rows live in
// transcript-file-state.test.ts.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  persistTranscriptStateMutation,
  readTranscriptFileState,
} from "./transcript-file-state.js";

const roots: string[] = [];

async function makeRoot(prefix: string): Promise<string> {
  // Each file-state case writes a full JSONL transcript under its own root so
  // orphan/leaf behavior stays isolated.
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe("readTranscriptFileState", () => {
  it("remaps compaction keep markers through consecutive malformed rows", async () => {
    const root = await makeRoot("openclaw-transcript-state-compaction-chain-marker-");
    const sessionFile = path.join(root, "session.jsonl");
    await fs.writeFile(
      sessionFile,
      [
        JSON.stringify({
          type: "session",
          version: 3,
          id: "session-1",
          timestamp: "2026-05-16T00:00:00.000Z",
          cwd: root,
        }),
        JSON.stringify({
          type: "message",
          id: "bad-root",
          parentId: null,
          timestamp: "2026-05-16T00:00:01.000Z",
          message: { role: "user" },
        }),
        JSON.stringify({
          type: "message",
          id: "bad-child",
          parentId: "bad-root",
          timestamp: "2026-05-16T00:00:02.000Z",
          message: { role: "assistant" },
        }),
        JSON.stringify({
          type: "message",
          id: "user-1",
          parentId: "bad-child",
          timestamp: "2026-05-16T00:00:03.000Z",
          message: { role: "user", content: "first valid kept turn" },
        }),
        JSON.stringify({
          type: "message",
          id: "assistant-1",
          parentId: "user-1",
          timestamp: "2026-05-16T00:00:04.000Z",
          message: { role: "assistant", content: [{ type: "text", text: "valid reply" }] },
        }),
        JSON.stringify({
          type: "compaction",
          id: "compact-1",
          parentId: "assistant-1",
          timestamp: "2026-05-16T00:00:05.000Z",
          summary: "summary",
          firstKeptEntryId: "bad-root",
          tokensBefore: 200,
        }),
      ].join("\n"),
      "utf-8",
    );

    const state = await readTranscriptFileState(sessionFile);
    const compaction = state.getEntries().find((entry) => entry.type === "compaction");

    expect(compaction).toMatchObject({ firstKeptEntryId: "user-1" });
    expect(state.buildSessionContext().messages).toMatchObject([
      { role: "compactionSummary", summary: "summary" },
      { role: "user", content: "first valid kept turn" },
      { role: "assistant", content: [{ type: "text", text: "valid reply" }] },
    ]);
  });

  it("remaps malformed compaction markers to descendants on the active branch", async () => {
    const root = await makeRoot("openclaw-transcript-state-compaction-branch-marker-");
    const sessionFile = path.join(root, "session.jsonl");
    await fs.writeFile(
      sessionFile,
      [
        JSON.stringify({
          type: "session",
          version: 3,
          id: "session-1",
          timestamp: "2026-05-16T00:00:00.000Z",
          cwd: root,
        }),
        JSON.stringify({
          type: "message",
          id: "bad-message",
          parentId: null,
          timestamp: "2026-05-16T00:00:01.000Z",
          message: { role: "user" },
        }),
        JSON.stringify({
          type: "message",
          id: "branch-a-user",
          parentId: "bad-message",
          timestamp: "2026-05-16T00:00:02.000Z",
          message: { role: "user", content: "other branch" },
        }),
        JSON.stringify({
          type: "message",
          id: "branch-b-user",
          parentId: "bad-message",
          timestamp: "2026-05-16T00:00:03.000Z",
          message: { role: "user", content: "active branch kept turn" },
        }),
        JSON.stringify({
          type: "message",
          id: "branch-b-assistant",
          parentId: "branch-b-user",
          timestamp: "2026-05-16T00:00:04.000Z",
          message: { role: "assistant", content: [{ type: "text", text: "active reply" }] },
        }),
        JSON.stringify({
          type: "compaction",
          id: "compact-1",
          parentId: "branch-b-assistant",
          timestamp: "2026-05-16T00:00:05.000Z",
          summary: "summary",
          firstKeptEntryId: "bad-message",
          tokensBefore: 200,
        }),
      ].join("\n"),
      "utf-8",
    );

    const state = await readTranscriptFileState(sessionFile);
    const compaction = state.getEntries().find((entry) => entry.type === "compaction");

    expect(compaction).toMatchObject({ firstKeptEntryId: "branch-b-user" });
    expect(state.buildSessionContext().messages).toMatchObject([
      { role: "compactionSummary", summary: "summary" },
      { role: "user", content: "active branch kept turn" },
      { role: "assistant", content: [{ type: "text", text: "active reply" }] },
    ]);
  });

  it("does not hang on rejected parent cycles", async () => {
    const root = await makeRoot("openclaw-transcript-state-rejected-cycle-");
    const sessionFile = path.join(root, "session.jsonl");
    await fs.writeFile(
      sessionFile,
      [
        JSON.stringify({
          type: "session",
          version: 3,
          id: "session-1",
          timestamp: "2026-05-16T00:00:00.000Z",
          cwd: root,
        }),
        JSON.stringify({
          type: "message",
          id: "bad-message",
          parentId: "bad-message",
          timestamp: "2026-05-16T00:00:01.000Z",
          message: { role: "user" },
        }),
        JSON.stringify({
          type: "message",
          id: "user-1",
          parentId: "bad-message",
          timestamp: "2026-05-16T00:00:02.000Z",
          message: { role: "user", content: "kept after cycle" },
        }),
      ].join("\n"),
      "utf-8",
    );

    const state = await readTranscriptFileState(sessionFile);

    expect(state.getEntries().map((entry) => ({ id: entry.id, parentId: entry.parentId }))).toEqual(
      [{ id: "user-1", parentId: null }],
    );
    expect(state.getBranch().map((entry) => entry.id)).toEqual(["user-1"]);
  });

  it("breaks cycles between canonical and opaque rows", async () => {
    const root = await makeRoot("openclaw-transcript-state-canonical-opaque-cycle-");
    const sessionFile = path.join(root, "session.jsonl");
    await fs.writeFile(
      sessionFile,
      [
        {
          type: "session",
          version: 3,
          id: "session-1",
          timestamp: "2026-06-15T00:00:00.000Z",
          cwd: root,
        },
        {
          type: "message",
          id: "active-entry",
          parentId: "opaque-cycle",
          timestamp: "2026-06-15T00:00:01.000Z",
          message: { role: "user", content: "kept through cycle" },
        },
        {
          type: "metadata",
          id: "opaque-cycle",
          parentId: "active-entry",
          payload: { source: "plugin" },
        },
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n") + "\n",
      "utf-8",
    );

    const state = await readTranscriptFileState(sessionFile);

    expect(state.getBranch().map((entry) => ({ id: entry.id, parentId: entry.parentId }))).toEqual([
      { id: "active-entry", parentId: null },
    ]);
    expect(state.buildSessionContext().messages).toMatchObject([
      { role: "user", content: "kept through cycle" },
    ]);
    const appended = state.appendMessage({
      role: "user",
      content: "continued",
      timestamp: Date.now(),
    });
    expect(appended.parentId).toBe("opaque-cycle");
    expect(state.getBranch().map((entry) => entry.id)).toEqual(["active-entry", appended.id]);
  });

  it("drops missing parents reached through rejected rows", async () => {
    const root = await makeRoot("openclaw-transcript-state-rejected-missing-parent-");
    const sessionFile = path.join(root, "session.jsonl");
    await fs.writeFile(
      sessionFile,
      [
        JSON.stringify({
          type: "session",
          version: 3,
          id: "session-1",
          timestamp: "2026-05-16T00:00:00.000Z",
          cwd: root,
        }),
        JSON.stringify({
          type: "message",
          id: "bad-message",
          parentId: "missing-parent",
          timestamp: "2026-05-16T00:00:01.000Z",
          message: { role: "user" },
        }),
        JSON.stringify({
          type: "message",
          id: "user-1",
          parentId: "bad-message",
          timestamp: "2026-05-16T00:00:02.000Z",
          message: { role: "user", content: "kept after missing malformed parent" },
        }),
      ].join("\n"),
      "utf-8",
    );

    const state = await readTranscriptFileState(sessionFile);

    expect(state.getEntries().map((entry) => ({ id: entry.id, parentId: entry.parentId }))).toEqual(
      [{ id: "user-1", parentId: null }],
    );
    expect(state.getBranch().map((entry) => entry.id)).toEqual(["user-1"]);
  });

  it("drops labels targeting rejected entries", async () => {
    const root = await makeRoot("openclaw-transcript-state-rejected-label-");
    const sessionFile = path.join(root, "session.jsonl");
    await fs.writeFile(
      sessionFile,
      [
        JSON.stringify({
          type: "session",
          version: 3,
          id: "session-1",
          timestamp: "2026-05-16T00:00:00.000Z",
          cwd: root,
        }),
        JSON.stringify({
          type: "message",
          id: "user-1",
          parentId: null,
          timestamp: "2026-05-16T00:00:01.000Z",
          message: { role: "user", content: "before malformed row" },
        }),
        JSON.stringify({
          type: "message",
          id: "bad-message",
          parentId: "user-1",
          timestamp: "2026-05-16T00:00:02.000Z",
          message: { role: "user" },
        }),
        JSON.stringify({
          type: "message",
          id: "user-2",
          parentId: "bad-message",
          timestamp: "2026-05-16T00:00:03.000Z",
          message: { role: "user", content: "after malformed row" },
        }),
        JSON.stringify({
          type: "label",
          id: "label-1",
          parentId: "user-2",
          timestamp: "2026-05-16T00:00:04.000Z",
          targetId: "bad-message",
          label: "bad",
        }),
        JSON.stringify({
          type: "message",
          id: "user-3",
          parentId: "label-1",
          timestamp: "2026-05-16T00:00:05.000Z",
          message: { role: "user", content: "after poisoned label" },
        }),
      ].join("\n"),
      "utf-8",
    );

    const state = await readTranscriptFileState(sessionFile);

    expect(state.getEntries().map((entry) => ({ id: entry.id, parentId: entry.parentId }))).toEqual(
      [
        { id: "user-1", parentId: null },
        { id: "user-2", parentId: "user-1" },
        { id: "user-3", parentId: "user-2" },
      ],
    );
    expect(state.getLabel("bad-message")).toBeUndefined();
  });

  it("applies leaf controls to active state and marker-linked descendants", async () => {
    const root = await makeRoot("openclaw-transcript-state-leaf-");
    const sessionFile = path.join(root, "session.jsonl");
    const header = {
      type: "session",
      version: 3,
      id: "session-1",
      timestamp: "2026-05-16T00:00:00.000Z",
      cwd: root,
    };
    const rootEntry = {
      type: "message",
      id: "root-user",
      parentId: null,
      timestamp: "2026-05-16T00:00:01.000Z",
      message: { role: "user", content: "root question" },
    };
    const abandonedEntry = {
      type: "message",
      id: "abandoned-assistant",
      parentId: rootEntry.id,
      timestamp: "2026-05-16T00:00:02.000Z",
      message: { role: "assistant", content: "abandoned answer" },
    };
    const leafEntry = {
      type: "leaf",
      id: "leaf-1",
      parentId: abandonedEntry.id,
      timestamp: "2026-05-16T00:00:03.000Z",
      targetId: rootEntry.id,
    };
    await fs.writeFile(
      sessionFile,
      [header, rootEntry, abandonedEntry, leafEntry]
        .map((entry) => JSON.stringify(entry))
        .join("\n") + "\n",
      "utf8",
    );

    const selectedState = await readTranscriptFileState(sessionFile);
    expect(selectedState.getLeafId()).toBe(rootEntry.id);
    expect(selectedState.getBranch().map((entry) => entry.id)).toEqual([rootEntry.id]);

    const replacementEntry = {
      type: "message",
      id: "replacement-assistant",
      parentId: leafEntry.id,
      timestamp: "2026-05-16T00:00:04.000Z",
      message: { role: "assistant", content: "replacement answer" },
    };
    await fs.appendFile(sessionFile, `${JSON.stringify(replacementEntry)}\n`, "utf8");

    const reopened = await readTranscriptFileState(sessionFile);
    expect(reopened.getEntries().find((entry) => entry.id === replacementEntry.id)).toEqual(
      expect.objectContaining({ parentId: rootEntry.id }),
    );
    expect(reopened.getBranch().map((entry) => entry.id)).toEqual([
      rootEntry.id,
      replacementEntry.id,
    ]);
  });

  it("keeps parentless canonical ancestry", async () => {
    const root = await makeRoot("openclaw-transcript-state-parentless-leaf-");
    const sessionFile = path.join(root, "session.jsonl");
    await fs.writeFile(
      sessionFile,
      [
        {
          type: "session",
          version: 3,
          id: "session-1",
          timestamp: "2026-06-15T00:00:00.000Z",
          cwd: root,
        },
        {
          type: "message",
          id: "user-1",
          timestamp: "2026-06-15T00:00:01.000Z",
          message: { role: "user", content: "question", timestamp: 1 },
        },
        {
          type: "message",
          id: "assistant-1",
          timestamp: "2026-06-15T00:00:02.000Z",
          message: { role: "assistant", content: "answer", timestamp: 2 },
        },
        {
          type: "leaf",
          id: "active-leaf",
          parentId: "assistant-1",
          timestamp: "2026-06-15T00:00:03.000Z",
          targetId: "assistant-1",
        },
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n") + "\n",
      "utf8",
    );

    const state = await readTranscriptFileState(sessionFile);
    expect(state.getBranch().map((entry) => entry.id)).toEqual(["user-1", "assistant-1"]);
  });

  it("preserves marked side ancestry without capturing the next active append", async () => {
    const root = await makeRoot("openclaw-transcript-state-side-append-");
    const sessionFile = path.join(root, "session.jsonl");
    await fs.writeFile(
      sessionFile,
      [
        {
          type: "session",
          version: 3,
          id: "session-1",
          timestamp: "2026-06-15T00:00:00.000Z",
          cwd: root,
        },
        {
          type: "message",
          id: "active-root",
          parentId: null,
          timestamp: "2026-06-15T00:00:01.000Z",
          message: { role: "assistant", content: "active" },
        },
        {
          type: "message",
          id: "side-one",
          parentId: "active-root",
          timestamp: "2026-06-15T00:00:02.000Z",
          message: { role: "assistant", content: "first side delivery" },
        },
        {
          type: "leaf",
          id: "first-leaf",
          parentId: "side-one",
          timestamp: "2026-06-15T00:00:03.000Z",
          targetId: "active-root",
          appendParentId: "side-one",
          appendMode: "side",
        },
        {
          type: "message",
          id: "side-two",
          parentId: "side-one",
          timestamp: "2026-06-15T00:00:04.000Z",
          appendMode: "side",
          message: { role: "assistant", content: "second side delivery" },
        },
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n") + "\n",
      "utf8",
    );

    const state = await readTranscriptFileState(sessionFile);

    expect(state.getBranch("side-two").map((entry) => entry.id)).toEqual([
      "active-root",
      "side-one",
      "side-two",
    ]);
    expect(state.getBranch().map((entry) => entry.id)).toEqual(["active-root"]);
    expect(state.getLeafId()).toBe("active-root");
    expect(state.getAppendParentId()).toBe("side-two");
    expect(state.getAppendMode()).toBe("side");

    const nextUser = state.appendMessage({
      role: "user",
      content: "next question",
      timestamp: Date.now(),
    });
    expect(state.getBranch(nextUser.id).map((entry) => entry.id)).toEqual([
      "active-root",
      nextUser.id,
    ]);
  });

  it("keeps a terminal leaf control's opaque append parent", async () => {
    const root = await makeRoot("openclaw-transcript-state-opaque-append-parent-");
    const sessionFile = path.join(root, "session.jsonl");
    await fs.writeFile(
      sessionFile,
      [
        {
          type: "session",
          version: 3,
          id: "session-1",
          timestamp: "2026-06-15T00:00:00.000Z",
          cwd: root,
        },
        {
          type: "message",
          id: "active-root",
          parentId: null,
          timestamp: "2026-06-15T00:00:01.000Z",
          message: { role: "assistant", content: "active" },
        },
        {
          type: "metadata",
          id: "plugin-metadata",
          parentId: null,
          payload: { source: "plugin" },
        },
        {
          type: "message",
          id: "side-delivery",
          parentId: "active-root",
          timestamp: "2026-06-15T00:00:02.000Z",
          message: { role: "assistant", content: "side delivery" },
        },
        {
          type: "leaf",
          id: "active-leaf",
          parentId: "side-delivery",
          timestamp: "2026-06-15T00:00:03.000Z",
          targetId: "active-root",
          appendParentId: "plugin-metadata",
        },
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n") + "\n",
      "utf8",
    );

    const state = await readTranscriptFileState(sessionFile);
    const appended = state.appendMessage({
      role: "user",
      content: "continued",
      timestamp: Date.now(),
    });
    await persistTranscriptStateMutation({
      sessionFile,
      state,
      appendedEntries: [appended],
    });
    const persisted = (await fs.readFile(sessionFile, "utf8"))
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as Record<string, unknown>);

    expect(state.getLeafId()).toBe(appended.id);
    expect(appended.parentId).toBe("plugin-metadata");
    expect(state.getBranch().map((entry) => entry.id)).toEqual(["active-root", appended.id]);
    expect(persisted.at(-1)).toMatchObject({ id: appended.id, parentId: "plugin-metadata" });
  });

  it("ignores leaf controls with dangling target or append references", async () => {
    const root = await makeRoot("openclaw-transcript-state-invalid-leaf-");
    const sessionFile = path.join(root, "session.jsonl");
    await fs.writeFile(
      sessionFile,
      [
        {
          type: "session",
          version: 3,
          id: "session-1",
          timestamp: "2026-06-15T00:00:00.000Z",
          cwd: root,
        },
        {
          type: "message",
          id: "active-root",
          parentId: null,
          timestamp: "2026-06-15T00:00:01.000Z",
          message: { role: "assistant", content: "active" },
        },
        {
          type: "metadata",
          id: "plugin-metadata",
          parentId: "active-root",
          payload: { source: "plugin" },
        },
        {
          type: "leaf",
          id: "missing-target",
          parentId: "plugin-metadata",
          timestamp: "2026-06-15T00:00:02.000Z",
          targetId: "missing",
        },
        {
          type: "leaf",
          id: "missing-append",
          parentId: "missing-target",
          timestamp: "2026-06-15T00:00:03.000Z",
          targetId: "active-root",
          appendParentId: "missing",
        },
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n") + "\n",
      "utf8",
    );

    const state = await readTranscriptFileState(sessionFile);
    const appended = state.appendMessage({
      role: "user",
      content: "continued",
      timestamp: Date.now(),
    });
    await persistTranscriptStateMutation({
      sessionFile,
      state,
      appendedEntries: [appended],
    });

    expect(appended.parentId).toBe("plugin-metadata");
    expect(state.getBranch().map((entry) => entry.id)).toEqual(["active-root", appended.id]);
    const reopened = await readTranscriptFileState(sessionFile);
    expect(reopened.getLeafId()).toBe(appended.id);
    expect(reopened.getBranch().map((entry) => entry.id)).toEqual(["active-root", appended.id]);
  });

  it("keeps legacy roots that are missing tree metadata", async () => {
    const root = await makeRoot("openclaw-transcript-state-legacy-root-");
    const sessionFile = path.join(root, "session.jsonl");
    await fs.writeFile(
      sessionFile,
      [
        JSON.stringify({
          type: "session",
          version: 3,
          id: "session-1",
          timestamp: "2026-05-16T00:00:00.000Z",
          cwd: root,
        }),
        JSON.stringify({
          type: "message",
          id: "legacy-root",
          message: { role: "user", content: "legacy prompt" },
        }),
        JSON.stringify({
          type: "message",
          id: "tree-child",
          parentId: "legacy-root",
          timestamp: "2026-05-16T00:00:01.000Z",
          message: { role: "assistant", content: [{ type: "text", text: "tree reply" }] },
        }),
      ].join("\n"),
      "utf-8",
    );

    const state = await readTranscriptFileState(sessionFile);

    expect(state.getEntries().map((entry) => entry.id)).toEqual(["legacy-root", "tree-child"]);
    expect(state.getLeafId()).toBe("tree-child");
    expect(state.getBranch().map((entry) => entry.id)).toEqual(["legacy-root", "tree-child"]);
  });

  it("relinks migrated legacy suffixes past malformed rows", async () => {
    const root = await makeRoot("openclaw-transcript-state-legacy-suffix-");
    const sessionFile = path.join(root, "session.jsonl");
    await fs.writeFile(
      sessionFile,
      [
        JSON.stringify({
          type: "session",
          version: 1,
          id: "session-1",
          timestamp: "2026-05-16T00:00:00.000Z",
          cwd: root,
        }),
        JSON.stringify({
          type: "message",
          timestamp: "2026-05-16T00:00:01.000Z",
          message: { role: "user", content: "before malformed row" },
        }),
        JSON.stringify({
          type: "message",
          timestamp: "2026-05-16T00:00:02.000Z",
          message: { content: "missing role" },
        }),
        JSON.stringify({
          type: "message",
          timestamp: "2026-05-16T00:00:03.000Z",
          message: { role: "user", content: "after malformed row" },
        }),
      ].join("\n"),
      "utf-8",
    );

    const state = await readTranscriptFileState(sessionFile);

    const branchText = state.getBranch().map((entry) => {
      const message = entry.type === "message" ? entry.message : null;
      if (!message || message.role !== "user" || typeof message.content !== "string") {
        throw new Error("expected string message branch");
      }
      return message.content;
    });
    expect(branchText).toEqual(["before malformed row", "after malformed row"]);
  });
});
