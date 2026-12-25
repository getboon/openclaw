import fs from "node:fs/promises";
import path from "node:path";
import * as tar from "tar";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { writeArchiveStreamToFile } from "./backup-create-stream.js";
import { createBackupTarFs } from "./backup-tar-fs.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

// Wraps the real `fs` adapter tar.c() uses, but never resolves the read of a
// file's body: `maxReadSize: 1` below forces tar's Pack to stream that body
// through a `FileHandle` (its `#read` async generator keeps calling
// `handle.read(...)`) instead of inlining it into the small-file buffer it
// reads eagerly during `#load`, so this is reached only once an entry's
// header is already written and progress has already ticked past "entry" --
// matching a real stalled disk read mid-archive, not a stall before anything
// has happened.
function createStalledReadTarFs(): import("tar").CreateFS {
  const real = createBackupTarFs();
  return {
    ...real,
    open: async (filePath, flags, mode) => {
      const handle = await real.open(filePath, flags, mode);
      return {
        read: () => new Promise<{ bytesRead: number }>(() => {}),
        write: (buffer, offset, length, position) => handle.write(buffer, offset, length, position),
        stat: () => handle.stat(),
        close: () => handle.close(),
      };
    },
  };
}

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
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(unhandled).toStrictEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandledRejection);
    }

    await expect(fs.lstat(archivePath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects within the idle timeout when a real tar.c() entry's filesystem read stalls", async () => {
    const root = tempDirs.make("openclaw-backup-stream-real-stall-");
    const sourcePath = path.join(root, "source.txt");
    await fs.writeFile(sourcePath, "stalled read regression");
    const archivePath = path.join(root, "archive.tar.gz");

    const unhandled: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandledRejection);
    try {
      const startedAt = Date.now();
      await expect(
        writeArchiveStreamToFile({
          archivePath,
          createArchiveStream: () =>
            tar.c(
              {
                gzip: true,
                portable: true,
                preservePaths: true,
                fs: createStalledReadTarFs(),
                // Forces even this small file onto the lazily-read `FileHandle`
                // path (see createStalledReadTarFs above) instead of the
                // small-file buffer tar.c() would otherwise read eagerly.
                maxReadSize: 1,
              },
              [sourcePath],
            ),
          idleTimeoutMs: 30,
        }),
      ).rejects.toThrow(/Backup archive write stalled/);
      // destroy()/abort() cannot cancel the still-pending handle.read() above;
      // without the idle-deadline race in writeArchiveStreamToFile, this
      // would still be pending (or fail this test's own timeout) rather than
      // reject near idleTimeoutMs.
      expect(Date.now() - startedAt).toBeLessThan(5_000);

      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(unhandled).toStrictEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandledRejection);
    }

    await expect(fs.lstat(archivePath)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
