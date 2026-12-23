// Edit tool tests cover line-ending preservation (CR/LF/CRLF mixes) across
// real-file edits, and prepareEditArguments alias normalization
// (file_path/old_string/new_string -> path/oldText/newText). Exact-match
// diagnostics, post-write recovery, and preview rendering live in
// edit.test.ts.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it } from "vitest";
import { createEditTool, createEditToolDefinition } from "./edit.js";
import type { EditToolInput } from "./tool-contracts.js";

describe("edit tool", () => {
  let tmpDir = "";

  afterEach(async () => {
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true });
      tmpDir = "";
    }
  });

  async function createTempFile(content: string | Buffer) {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-edit-tool-"));
    const filePath = path.join(tmpDir, "demo.txt");
    await fs.writeFile(filePath, content, "utf-8");
    return filePath;
  }

  it("applies real changes normally (no false positive for no-op)", async () => {
    const filePath = await createTempFile("old content\n");
    const tool = createEditTool(tmpDir);

    const result = await tool.execute(
      "call-1",
      {
        path: filePath,
        edits: [{ oldText: "old", newText: "new" }],
      },
      undefined,
    );

    const tc1 = expectDefined(result.content[0], "result.content[0] test invariant");
    expect("text" in tc1 ? tc1.text : "").toContain("Successfully replaced");
    await expect(fs.readFile(filePath, "utf-8")).resolves.toBe("new content\n");
  });

  const lineEndingCases = [
    {
      name: "keeps a lone carriage return that carries data",
      original: "start\n10%\r50%\r100%\ndone\n",
      edits: [{ oldText: "done", newText: "finished" }],
      expected: "start\n10%\r50%\r100%\nfinished\n",
    },
    {
      name: "keeps a lone carriage return that terminates the edited line",
      original: "prefix\rprogress\n",
      edits: [{ oldText: "prefix", newText: "PREFIX" }],
      expected: "PREFIX\rprogress\n",
    },
    {
      name: "keeps carriage return separators when a middle record is rewritten",
      original: "id=1\rid=2\rid=3\nfooter\n",
      edits: [{ oldText: "id=2", newText: "id=two" }],
      expected: "id=1\rid=two\rid=3\nfooter\n",
    },
    {
      name: "expands a carriage return terminated line into carriage return terminated lines",
      original: "id=1\rid=2\nfooter\n",
      edits: [{ oldText: "id=1", newText: "id=1a\nid=1b" }],
      expected: "id=1a\rid=1b\rid=2\nfooter\n",
    },
    {
      name: "keeps a lone carriage return at end of file on the edited line",
      original: "only\r",
      edits: [{ oldText: "only", newText: "ONLY" }],
      expected: "ONLY\r",
    },
    {
      name: "uses the first carriage return for a leading inserted line",
      original: "alpha\rbeta\r",
      edits: [{ oldText: "alpha", newText: "prefix\nalpha" }],
      expected: "prefix\ralpha\rbeta\r",
    },
    {
      name: "uses the retained target terminator for a prefixed line",
      original: "alpha\r\nbeta\ngamma\n",
      edits: [{ oldText: "beta", newText: "prefix\nbeta" }],
      expected: "alpha\r\nprefix\nbeta\ngamma\n",
    },
    {
      name: "uses the edited target terminator for an appended line",
      original: "alpha\r\nbeta\n",
      edits: [{ oldText: "alpha", newText: "alpha\nsuffix" }],
      expected: "alpha\r\nsuffix\r\nbeta\n",
    },
    {
      name: "keeps neighboring duplicate line terminators unchanged",
      original: "A\r\nB\nC\r",
      edits: [{ oldText: "A", newText: "B" }],
      expected: "B\r\nB\nC\r",
    },
    {
      name: "preserves mixed terminators during a fuzzy multi-line edit",
      original: "keep\r\ntarget   \nafter\r\n",
      edits: [{ oldText: "target\nafter", newText: "TARGET\nAFTER" }],
      expected: "keep\r\nTARGET\nAFTER\r\n",
    },
    {
      name: "keeps the trailing boundary when replacement collapses mixed lines",
      original: "alpha\r\nbeta\ngamma\n",
      edits: [{ oldText: "alpha\nbeta", newText: "merged" }],
      expected: "merged\ngamma\n",
    },
    {
      name: "uses the last consumed terminator when collapsing complete lines",
      original: "alpha\r\nbeta\ngamma\n",
      edits: [{ oldText: "alpha\nbeta\n", newText: "combined\n" }],
      expected: "combined\ngamma\n",
    },
    {
      name: "aligns an unterminated replacement at end of file",
      original: "h1\r\nh2\r\none\ntwo",
      edits: [{ oldText: "one\ntwo", newText: "x\ny" }],
      expected: "h1\r\nh2\r\nx\ny",
    },
    {
      name: "keeps trailing CRLF lines when the first line ends with LF",
      original: "alpha\nbeta\r\ngamma\r\n",
      edits: [{ oldText: "alpha", newText: "ALPHA" }],
      expected: "ALPHA\nbeta\r\ngamma\r\n",
    },
    {
      name: "keeps trailing LF lines when the first line ends with CRLF",
      original: "alpha\r\nbeta\ngamma\n",
      edits: [{ oldText: "gamma", newText: "GAMMA" }],
      expected: "alpha\r\nbeta\nGAMMA\n",
    },
    {
      name: "keeps untouched lines between two separate edits",
      original: "one\r\ntwo\nthree\r75%\rfour\nfive\r\n",
      edits: [
        { oldText: "one", newText: "ONE" },
        { oldText: "five", newText: "FIVE" },
      ],
      expected: "ONE\r\ntwo\nthree\r75%\rfour\nFIVE\r\n",
    },
    {
      name: "writes inserted lines with the terminator of the replaced line",
      original: "alpha\r\nbeta\r\ngamma\r\n",
      edits: [{ oldText: "beta", newText: "beta1\nbeta2" }],
      expected: "alpha\r\nbeta1\r\nbeta2\r\ngamma\r\n",
    },
    {
      name: "leaves a uniform CRLF file uniform",
      original: "alpha\r\nbeta\r\ngamma\r\n",
      edits: [{ oldText: "beta", newText: "BETA" }],
      expected: "alpha\r\nBETA\r\ngamma\r\n",
    },
    {
      name: "leaves a uniform LF file uniform",
      original: "alpha\nbeta\ngamma\n",
      edits: [{ oldText: "beta", newText: "BETA" }],
      expected: "alpha\nBETA\ngamma\n",
    },
  ];

  for (const testCase of lineEndingCases) {
    it(testCase.name, async () => {
      const filePath = await createTempFile(testCase.original);
      const tool = createEditTool(tmpDir);

      const result = await tool.execute(
        "call-line-endings",
        { path: filePath, edits: testCase.edits },
        undefined,
      );

      const first = expectDefined(result.content[0], "result.content[0] test invariant");
      expect("text" in first ? first.text : "").toContain("Successfully replaced");
      await expect(fs.readFile(filePath, "utf-8")).resolves.toBe(testCase.expected);
    });
  }

  it("preserves a lone carriage return on an edited line", async () => {
    const filePath = await createTempFile("start\nprogress 10%\rprogress 50%\ndone\n");
    const tool = createEditTool(tmpDir);

    await tool.execute(
      "call-cr-line",
      {
        path: filePath,
        edits: [{ oldText: "progress 50%", newText: "progress 90%" }],
      },
      undefined,
    );

    await expect(fs.readFile(filePath, "utf-8")).resolves.toBe(
      "start\nprogress 10%\rprogress 90%\ndone\n",
    );
  });
});

// editSchema/replaceEditSchema are additionalProperties: false, so
// Claude-Code-style names (file_path, old_string, new_string) — which the
// tool's own TUI renderers already read, e.g. RenderableEditArgs.file_path —
// were hard schema rejections. prepareArguments now aliases them the same way
// it already rescues top-level oldText/newText and a stringified edits[].
describe("prepareEditArguments alias normalization", () => {
  function prepare(input: unknown): EditToolInput {
    const definition = createEditToolDefinition("/workspace");
    return definition.prepareArguments?.(input) as EditToolInput;
  }

  it("never mutates the caller's raw arguments object", () => {
    const raw = {
      file_path: "notes.txt",
      edits: [{ old_string: "alpha", new_string: "ALPHA" }],
    };
    const snapshot = structuredClone(raw);
    prepare(raw);
    expect(raw).toEqual(snapshot);
  });

  it("maps file_path to path", () => {
    const prepared = prepare({
      file_path: "notes.txt",
      edits: [{ oldText: "a", newText: "b" }],
    });
    expect(prepared).toEqual({
      path: "notes.txt",
      edits: [{ oldText: "a", newText: "b" }],
    });
  });

  it("does not override an explicit path with file_path", () => {
    const prepared = prepare({
      path: "real.txt",
      file_path: "ignored.txt",
      edits: [{ oldText: "a", newText: "b" }],
    });
    expect(prepared.path).toBe("real.txt");
  });

  it("maps old_string/new_string inside each edits[] entry", () => {
    const prepared = prepare({
      path: "notes.txt",
      edits: [
        { old_string: "alpha", new_string: "ALPHA" },
        { oldText: "beta", newText: "BETA" },
      ],
    });
    expect(prepared).toEqual({
      path: "notes.txt",
      edits: [
        { oldText: "alpha", newText: "ALPHA" },
        { oldText: "beta", newText: "BETA" },
      ],
    });
  });

  it("maps top-level file_path/old_string/new_string with no edits[] wrapper (Claude Code's single-edit shape)", () => {
    const prepared = prepare({
      file_path: "notes.txt",
      old_string: "alpha",
      new_string: "ALPHA",
    });
    expect(prepared).toEqual({
      path: "notes.txt",
      edits: [{ oldText: "alpha", newText: "ALPHA" }],
    });
  });

  it("does not merge top-level old_string/new_string into an edits[] array that is already present", () => {
    // A model that (unusually) sends both would otherwise get its top-level
    // pair silently appended as an extra, unintended edit on top of the real
    // edits[] array. The stray top-level pair is still discarded by the
    // strict provider schema, same as any other model-added metadata.
    const prepared = prepare({
      path: "notes.txt",
      edits: [{ oldText: "alpha", newText: "ALPHA" }],
      old_string: "unrelated",
      new_string: "should not apply",
    });
    expect(prepared).toEqual({
      path: "notes.txt",
      edits: [{ oldText: "alpha", newText: "ALPHA" }],
    });
  });

  it("still rescues edits sent as a JSON string alongside snake_case fields", () => {
    const prepared = prepare({
      path: "notes.txt",
      edits: JSON.stringify([{ old_string: "alpha", new_string: "ALPHA" }]),
    });
    expect(prepared).toEqual({
      path: "notes.txt",
      edits: [{ oldText: "alpha", newText: "ALPHA" }],
    });
  });
});
