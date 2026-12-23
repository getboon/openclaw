/**
 * Regression coverage for persisted session JSONL repair.
 * Exercises malformed lines, backup retention, trusted-append fast path,
 * blank/corrupted turns, and image-block repair. Trailing-assistant-message
 * preservation, code-mode/Responses tool-result synthesis, and envelope/role
 * repair live in session-file-repair.trailing-messages.test.ts.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { repairSessionFileIfNeeded } from "./session-file-repair.js";

const BLANK_USER_FALLBACK_TEXT = "(continue)";
const CORRUPTED_IMAGE_FALLBACK_TEXT = "[image omitted: corrupted base64 payload]";

function buildSessionHeaderAndMessage() {
  const header = {
    type: "session",
    version: 7,
    id: "session-1",
    timestamp: new Date().toISOString(),
    cwd: "/tmp",
  };
  const message = {
    type: "message",
    id: "msg-1",
    parentId: null,
    timestamp: new Date().toISOString(),
    message: { role: "user", content: "hello" },
  };
  return { header, message };
}

const tempDirs: string[] = [];

async function readTrustedSnapshot(file: string) {
  const stat = await fs.stat(file, { bigint: true });
  return {
    dev: stat.dev,
    ino: stat.ino,
    size: stat.size,
    mtimeNs: stat.mtimeNs,
    ctimeNs: stat.ctimeNs,
  };
}

async function createTempSessionPath() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-session-repair-"));
  tempDirs.push(dir);
  return { dir, file: path.join(dir, "session.jsonl") };
}

async function expectNoRetainedBackup(
  file: string,
  result: { backupPath?: string },
): Promise<void> {
  expect(result.backupPath).toBeUndefined();
  const siblings = await fs.readdir(path.dirname(file));
  const leftover = siblings.filter((name) => name.includes(".bak-"));
  expect(leftover).toEqual([]);
}

function requireFirstLogMessage(log: ReturnType<typeof vi.fn>): string {
  const message = log.mock.calls[0]?.[0];
  if (typeof message !== "string") {
    throw new Error("expected first log message");
  }
  return message;
}

const PNG_1X1 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGNgYAAAAAMAASsJTYQAAAAASUVORK5CYII=";
const BMP_HEADER = Buffer.from("BMfixture", "ascii").toString("base64");

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("repairSessionFileIfNeeded", () => {
  it("rewrites session files that contain malformed lines", async () => {
    const { file } = await createTempSessionPath();
    const { header, message } = buildSessionHeaderAndMessage();

    const content = `${JSON.stringify(header)}\n${JSON.stringify(message)}\n{"type":"message"`;
    await fs.writeFile(file, content, "utf-8");

    const result = await repairSessionFileIfNeeded({ sessionFile: file });
    expect(result.repaired).toBe(true);
    expect(result.droppedLines).toBe(1);
    expect(result.validatedSnapshot).toEqual(await readTrustedSnapshot(file));

    const repaired = await fs.readFile(file, "utf-8");
    const repairedLines = repaired
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(repairedLines).toEqual([header, message]);

    await expectNoRetainedBackup(file, result);
  });

  it("does not accumulate backups across repeated repairs of a persistently corrupted file", async () => {
    // Regression for #80960: a stuck session with a writer that keeps
    // appending a malformed line caused every repair invocation to leave a
    // ~1.8 MB `.bak-<pid>-<ts>` snapshot, accumulating 2,180 files / 2.1 GB
    // on a single agent over ~25 hours.
    const { file } = await createTempSessionPath();
    const { header, message } = buildSessionHeaderAndMessage();
    const malformedTail = '{"type":"message"';

    for (let i = 0; i < 5; i++) {
      const content = `${JSON.stringify(header)}\n${JSON.stringify(message)}\n${malformedTail}`;
      await fs.writeFile(file, content, "utf-8");
      const result = await repairSessionFileIfNeeded({ sessionFile: file });
      expect(result.repaired).toBe(true);
      expect(result.droppedLines).toBe(1);
      await expectNoRetainedBackup(file, result);
    }
  });

  it("reports retained backup path when successful repair backup cleanup fails", async () => {
    const { file } = await createTempSessionPath();
    const { header, message } = buildSessionHeaderAndMessage();
    const content = `${JSON.stringify(header)}\n${JSON.stringify(message)}\n{"type":"message"`;
    await fs.writeFile(file, content, "utf-8");
    vi.spyOn(fs, "unlink").mockRejectedValueOnce(new Error("simulated cleanup failure"));

    const debug = vi.fn();
    const result = await repairSessionFileIfNeeded({ sessionFile: file, debug });

    expect(result.repaired).toBe(true);
    expect(result.backupPath).toMatch(/session\.jsonl\.bak-/);
    expect(
      debug.mock.calls.some(([messageLocal]) => String(messageLocal).includes("cleanup failed")),
    ).toBe(true);
    const siblings = await fs.readdir(path.dirname(file));
    expect(siblings.filter((name) => name.includes(".bak-"))).toHaveLength(1);
  });

  it("does not drop CRLF-terminated JSONL lines", async () => {
    const { file } = await createTempSessionPath();
    const { header, message } = buildSessionHeaderAndMessage();
    const content = `${JSON.stringify(header)}\r\n${JSON.stringify(message)}\r\n`;
    await fs.writeFile(file, content, "utf-8");

    const result = await repairSessionFileIfNeeded({ sessionFile: file });
    expect(result.repaired).toBe(false);
    expect(result.droppedLines).toBe(0);
  });

  it("validates only trusted appended entries after a clean repair pass", async () => {
    const { file } = await createTempSessionPath();
    const { header, message } = buildSessionHeaderAndMessage();
    await fs.writeFile(file, `${JSON.stringify(header)}\n${JSON.stringify(message)}\n`, "utf-8");

    const originalParse = JSON.parse;
    let parseCount = 0;
    JSON.parse = function countedParse(...args: Parameters<typeof JSON.parse>) {
      parseCount += 1;
      return originalParse.apply(originalParse, args);
    } as typeof JSON.parse;
    try {
      const initial = await repairSessionFileIfNeeded({ sessionFile: file });
      expect(parseCount).toBe(2);
      expect(initial.validatedSnapshot).toEqual(await readTrustedSnapshot(file));

      parseCount = 0;
      await fs.appendFile(
        file,
        `${JSON.stringify({
          type: "message",
          id: "msg-2",
          parentId: message.id,
          timestamp: new Date().toISOString(),
          message: { role: "assistant", content: "hello back" },
        })}\n`,
        "utf-8",
      );
      const trustedSnapshot = await readTrustedSnapshot(file);
      const result = await repairSessionFileIfNeeded({
        sessionFile: file,
        trustedSnapshot,
      });

      expect(result).toMatchObject({ repaired: false, droppedLines: 0 });
      expect(result.validatedSnapshot).toEqual(trustedSnapshot);
      expect(parseCount).toBe(1);
    } finally {
      JSON.parse = originalParse;
    }
  });

  it("falls back to full repair when a trusted append needs rewriting", async () => {
    const { file } = await createTempSessionPath();
    const { header, message } = buildSessionHeaderAndMessage();
    await fs.writeFile(file, `${JSON.stringify(header)}\n${JSON.stringify(message)}\n`, "utf-8");
    await repairSessionFileIfNeeded({ sessionFile: file });
    await fs.appendFile(
      file,
      `${JSON.stringify({
        type: "message",
        id: "msg-2",
        parentId: message.id,
        timestamp: new Date().toISOString(),
        message: { role: "assistant", content: [], stopReason: "error" },
      })}\n`,
      "utf-8",
    );
    const trustedSnapshot = await readTrustedSnapshot(file);

    const result = await repairSessionFileIfNeeded({
      sessionFile: file,
      trustedSnapshot,
    });

    expect(result).toMatchObject({ repaired: true, rewrittenAssistantMessages: 1 });
    expect(await fs.readFile(file, "utf-8")).toContain(
      "[assistant turn failed before producing content]",
    );
  });

  it("rejects incremental repair when the trusted fingerprint becomes stale", async () => {
    const { file } = await createTempSessionPath();
    const { header, message } = buildSessionHeaderAndMessage();
    const original = `${JSON.stringify(header)}\n${JSON.stringify(message)}\n`;
    await fs.writeFile(file, original, "utf-8");
    await repairSessionFileIfNeeded({ sessionFile: file });
    const trustedSnapshot = await readTrustedSnapshot(file);

    const invalidMessage = {
      ...message,
      message: { role: null, content: "invalid prefix replacement" },
    };
    const appendedMessage = {
      ...message,
      id: "msg-2",
      parentId: message.id,
      message: { role: "assistant", content: "valid tail" },
    };
    await fs.writeFile(
      file,
      `${JSON.stringify(header)}\n${JSON.stringify(invalidMessage)}\n${JSON.stringify(appendedMessage)}\n`,
      "utf-8",
    );

    const result = await repairSessionFileIfNeeded({ sessionFile: file, trustedSnapshot });

    expect(result).toMatchObject({ repaired: true, droppedLines: 1 });
  });

  it("does not retain oversized tool-result ID indexes", async () => {
    const { file } = await createTempSessionPath();
    const { header } = buildSessionHeaderAndMessage();
    const entries = Array.from({ length: 4_097 }, (_, index) => ({
      type: "message",
      id: `result-${index}`,
      parentId: index > 0 ? `result-${index - 1}` : null,
      timestamp: new Date().toISOString(),
      message: {
        role: "toolResult",
        toolCallId: `call-${index}`,
        toolName: "test",
        content: [{ type: "text", text: "ok" }],
        isError: false,
      },
    }));
    await fs.writeFile(
      file,
      `${[header, ...entries].map((entry) => JSON.stringify(entry)).join("\n")}\n`,
      "utf-8",
    );
    await repairSessionFileIfNeeded({ sessionFile: file });

    const originalParse = JSON.parse;
    let parseCount = 0;
    JSON.parse = function countedParse(...args: Parameters<typeof JSON.parse>) {
      parseCount += 1;
      return originalParse.apply(originalParse, args);
    } as typeof JSON.parse;
    try {
      await repairSessionFileIfNeeded({ sessionFile: file });
      expect(parseCount).toBe(entries.length + 1);
    } finally {
      JSON.parse = originalParse;
    }
  });

  it("warns and skips repair when the session header is invalid", async () => {
    const { file } = await createTempSessionPath();
    const badHeader = {
      type: "message",
      id: "msg-1",
      timestamp: new Date().toISOString(),
      message: { role: "user", content: "hello" },
    };
    const content = `${JSON.stringify(badHeader)}\n{"type":"message"`;
    await fs.writeFile(file, content, "utf-8");

    const warn = vi.fn();
    const result = await repairSessionFileIfNeeded({ sessionFile: file, warn });

    expect(result.repaired).toBe(false);
    expect(result.reason).toBe("invalid session header");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(requireFirstLogMessage(warn)).toContain("invalid session header");
  });

  it("returns a detailed reason when read errors are not ENOENT", async () => {
    const { dir } = await createTempSessionPath();
    const warn = vi.fn();

    const result = await repairSessionFileIfNeeded({ sessionFile: dir, warn });

    expect(result.repaired).toBe(false);
    expect(result.reason).toContain("failed to read session file");
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("rewrites persisted assistant messages with empty content arrays", async () => {
    const { file } = await createTempSessionPath();
    const { header, message } = buildSessionHeaderAndMessage();
    const poisonedAssistantEntry = {
      type: "message",
      id: "msg-2",
      parentId: null,
      timestamp: new Date().toISOString(),
      message: {
        role: "assistant",
        content: [],
        api: "bedrock-converse-stream",
        provider: "amazon-bedrock",
        model: "anthropic.claude-3-haiku-20240307-v1:0",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
        stopReason: "error",
        errorMessage: "transient stream failure",
      },
    };
    // Follow-up keeps this case focused on empty error-turn repair.
    const followUp = {
      type: "message",
      id: "msg-3",
      parentId: null,
      timestamp: new Date().toISOString(),
      message: { role: "user", content: "retry" },
    };
    const original = `${JSON.stringify(header)}\n${JSON.stringify(message)}\n${JSON.stringify(poisonedAssistantEntry)}\n${JSON.stringify(followUp)}\n`;
    await fs.writeFile(file, original, "utf-8");

    const debug = vi.fn();
    const result = await repairSessionFileIfNeeded({ sessionFile: file, debug });

    expect(result.repaired).toBe(true);
    expect(result.droppedLines).toBe(0);
    expect(result.rewrittenAssistantMessages).toBe(1);
    await expectNoRetainedBackup(file, result);
    expect(debug).toHaveBeenCalledTimes(1);
    const debugMessage = requireFirstLogMessage(debug);
    expect(debugMessage).toContain("rewrote 1 assistant message(s)");
    expect(debugMessage).not.toContain("dropped");

    const repaired = await fs.readFile(file, "utf-8");
    const repairedLines = repaired.trim().split("\n");
    expect(repairedLines).toHaveLength(4);
    const repairedEntry: { message: { content: { type: string; text: string }[] } } = JSON.parse(
      expectDefined(repairedLines[2], "repaired line 2"),
    );
    expect(repairedEntry.message.content).toEqual([
      { type: "text", text: "[assistant turn failed before producing content]" },
    ]);
  });

  it("rewrites blank-only user text messages to synthetic placeholder instead of dropping", async () => {
    const { file } = await createTempSessionPath();
    const { header, message } = buildSessionHeaderAndMessage();
    const blankUserEntry = {
      type: "message",
      id: "msg-blank",
      parentId: null,
      timestamp: new Date().toISOString(),
      message: {
        role: "user",
        content: [{ type: "text", text: "" }],
      },
    };
    const original = `${JSON.stringify(header)}\n${JSON.stringify(blankUserEntry)}\n${JSON.stringify(message)}\n`;
    await fs.writeFile(file, original, "utf-8");

    const debug = vi.fn();
    const result = await repairSessionFileIfNeeded({ sessionFile: file, debug });

    expect(result.repaired).toBe(true);
    expect(result.rewrittenUserMessages).toBe(1);
    expect(result.droppedBlankUserMessages).toBe(0);
    expect(requireFirstLogMessage(debug)).toContain("rewrote 1 user message(s)");

    const repaired = await fs.readFile(file, "utf-8");
    const repairedLines = repaired.trim().split("\n");
    expect(repairedLines).toHaveLength(3);
    const rewrittenEntry = JSON.parse(expectDefined(repairedLines[1], "repaired line 1"));
    expect(rewrittenEntry.id).toBe("msg-blank");
    expect(rewrittenEntry.message.content).toEqual([
      { type: "text", text: BLANK_USER_FALLBACK_TEXT },
    ]);
  });

  it("rewrites blank string-content user messages to placeholder", async () => {
    const { file } = await createTempSessionPath();
    const { header, message } = buildSessionHeaderAndMessage();
    const blankStringUserEntry = {
      type: "message",
      id: "msg-blank-str",
      parentId: null,
      timestamp: new Date().toISOString(),
      message: {
        role: "user",
        content: "   ",
      },
    };
    const original = `${JSON.stringify(header)}\n${JSON.stringify(blankStringUserEntry)}\n${JSON.stringify(message)}\n`;
    await fs.writeFile(file, original, "utf-8");

    const result = await repairSessionFileIfNeeded({ sessionFile: file });

    expect(result.repaired).toBe(true);
    expect(result.rewrittenUserMessages).toBe(1);

    const repaired = await fs.readFile(file, "utf-8");
    const repairedLines = repaired.trim().split("\n");
    expect(repairedLines).toHaveLength(3);
    const rewrittenEntry = JSON.parse(expectDefined(repairedLines[1], "repaired line 1"));
    expect(rewrittenEntry.message.content).toBe(BLANK_USER_FALLBACK_TEXT);
  });

  it("removes blank user text blocks while preserving media blocks", async () => {
    const { file } = await createTempSessionPath();
    const { header } = buildSessionHeaderAndMessage();
    const mediaUserEntry = {
      type: "message",
      id: "msg-media",
      parentId: null,
      timestamp: new Date().toISOString(),
      message: {
        role: "user",
        content: [
          { type: "text", text: "   " },
          { type: "image", data: PNG_1X1, mimeType: "image/png" },
        ],
      },
    };
    const original = `${JSON.stringify(header)}\n${JSON.stringify(mediaUserEntry)}\n`;
    await fs.writeFile(file, original, "utf-8");

    const result = await repairSessionFileIfNeeded({ sessionFile: file });

    expect(result.repaired).toBe(true);
    expect(result.rewrittenUserMessages).toBe(1);
    const repaired = await fs.readFile(file, "utf-8");
    const repairedEntry = JSON.parse(repaired.trim().split("\n")[1] ?? "{}");
    expect(repairedEntry.message.content).toEqual([
      { type: "image", data: PNG_1X1, mimeType: "image/png" },
    ]);
  });

  it("rewrites corrupted image blocks so replay can continue", async () => {
    const { file } = await createTempSessionPath();
    const { header } = buildSessionHeaderAndMessage();
    const poisonedUserEntry = {
      type: "message",
      id: "msg-poisoned-image",
      parentId: null,
      timestamp: new Date().toISOString(),
      message: {
        role: "user",
        content: [
          { type: "text", text: "inspect this" },
          { type: "image", data: "iVBORw0KGgoAKID…MNOPAAA=", mimeType: "image/png" },
        ],
      },
    };
    const original = `${JSON.stringify(header)}\n${JSON.stringify(poisonedUserEntry)}\n`;
    await fs.writeFile(file, original, "utf-8");

    const debug = vi.fn();
    const result = await repairSessionFileIfNeeded({ sessionFile: file, debug });

    expect(result.repaired).toBe(true);
    expect(result.removedCorruptedImageBlocks).toBe(1);
    expect(requireFirstLogMessage(debug)).toContain("removed 1 corrupted image block(s)");
    const repaired = await fs.readFile(file, "utf-8");
    const repairedEntry = JSON.parse(repaired.trim().split("\n")[1] ?? "{}");
    expect(repairedEntry.message.content).toEqual([
      { type: "text", text: "inspect this" },
      { type: "text", text: CORRUPTED_IMAGE_FALLBACK_TEXT },
    ]);
  });

  it("preserves valid image blocks during repair", async () => {
    const { file } = await createTempSessionPath();
    const { header } = buildSessionHeaderAndMessage();
    const validUserEntry = {
      type: "message",
      id: "msg-valid-image",
      parentId: null,
      timestamp: new Date().toISOString(),
      message: {
        role: "user",
        content: [
          { type: "text", text: "inspect this" },
          { type: "image", data: PNG_1X1, mimeType: "image/png" },
        ],
      },
    };
    const original = `${JSON.stringify(header)}\n${JSON.stringify(validUserEntry)}\n`;
    await fs.writeFile(file, original, "utf-8");

    const result = await repairSessionFileIfNeeded({ sessionFile: file });

    expect(result.repaired).toBe(false);
    const repaired = await fs.readFile(file, "utf-8");
    expect(repaired).toBe(original);
  });

  it("preserves valid non-browser image blocks during repair", async () => {
    const { file } = await createTempSessionPath();
    const { header } = buildSessionHeaderAndMessage();
    const validUserEntry = {
      type: "message",
      id: "msg-valid-bmp",
      parentId: null,
      timestamp: new Date().toISOString(),
      message: {
        role: "user",
        content: [
          { type: "text", text: "inspect this" },
          { type: "image", data: BMP_HEADER, mimeType: "image/bmp" },
        ],
      },
    };
    const original = `${JSON.stringify(header)}\n${JSON.stringify(validUserEntry)}\n`;
    await fs.writeFile(file, original, "utf-8");

    const result = await repairSessionFileIfNeeded({ sessionFile: file });

    expect(result.repaired).toBe(false);
    const repaired = await fs.readFile(file, "utf-8");
    expect(repaired).toBe(original);
  });

  it("rewrites syntactically valid base64 that is not image bytes", async () => {
    const { file } = await createTempSessionPath();
    const { header } = buildSessionHeaderAndMessage();
    const fakeImageUserEntry = {
      type: "message",
      id: "msg-fake-image",
      parentId: null,
      timestamp: new Date().toISOString(),
      message: {
        role: "user",
        content: [
          { type: "text", text: "inspect this" },
          { type: "image", data: "SGVsbG8=", mimeType: "image/png" },
        ],
      },
    };
    const original = `${JSON.stringify(header)}\n${JSON.stringify(fakeImageUserEntry)}\n`;
    await fs.writeFile(file, original, "utf-8");

    const result = await repairSessionFileIfNeeded({ sessionFile: file });

    expect(result.repaired).toBe(true);
    expect(result.removedCorruptedImageBlocks).toBe(1);
    const repaired = await fs.readFile(file, "utf-8");
    const repairedEntry = JSON.parse(repaired.trim().split("\n")[1] ?? "{}");
    expect(repairedEntry.message.content).toEqual([
      { type: "text", text: "inspect this" },
      { type: "text", text: CORRUPTED_IMAGE_FALLBACK_TEXT },
    ]);
  });

  it("reports both drops and rewrites in the debug message when both occur", async () => {
    const { file } = await createTempSessionPath();
    const { header } = buildSessionHeaderAndMessage();
    const poisonedAssistantEntry = {
      type: "message",
      id: "msg-2",
      parentId: null,
      timestamp: new Date().toISOString(),
      message: {
        role: "assistant",
        content: [],
        api: "bedrock-converse-stream",
        provider: "amazon-bedrock",
        model: "anthropic.claude-3-haiku-20240307-v1:0",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
        stopReason: "error",
      },
    };
    const original = `${JSON.stringify(header)}\n${JSON.stringify(poisonedAssistantEntry)}\n{"type":"message"`;
    await fs.writeFile(file, original, "utf-8");

    const debug = vi.fn();
    const result = await repairSessionFileIfNeeded({ sessionFile: file, debug });

    expect(result.repaired).toBe(true);
    expect(result.droppedLines).toBe(1);
    expect(result.rewrittenAssistantMessages).toBe(1);
    const debugMessage = requireFirstLogMessage(debug);
    expect(debugMessage).toContain("dropped 1 malformed line(s)");
    expect(debugMessage).toContain("rewrote 1 assistant message(s)");
  });
});
