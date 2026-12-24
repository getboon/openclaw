import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { writeArchiveStreamToFile } from "./backup-create-stream.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

describe("writeArchiveStreamToFile idle timeout", () => {
  it("rejects with the stall error for a stalled WHATWG ReadableStream source without an unhandled rejection", async () => {
    const root = tempDirs.make("openclaw-backup-stream-stall-");
    const archivePath = path.join(root, "archive.tar.gz");

    // node-tar v8's tar.c() returns a WHATWG ReadableStream (not a Node
    // stream), which is the shape pipeline() locks via its own reader.
    const archiveStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]));
        // Never close or enqueue again: the producer stalls forever, the
        // same shape a real tar.c() read stall takes.
      },
      cancel() {
        // A real tar stream's cancel() just stops pumping; nothing to
        // assert here beyond "this must not be called while locked".
      },
    });

    const unhandled: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandledRejection);
    try {
      await expect(
        writeArchiveStreamToFile({
          archivePath,
          createArchiveStream: () => archiveStream,
          idleTimeoutMs: 20,
        }),
      ).rejects.toThrow(/Backup archive write stalled/);

      // Let any fire-and-forget rejection from the idle-timeout cancellation
      // path surface before asserting on it.
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toStrictEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandledRejection);
    }

    await expect(fs.lstat(archivePath)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
