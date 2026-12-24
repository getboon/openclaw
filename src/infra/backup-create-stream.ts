import fsSync, { createWriteStream, type Stats } from "node:fs";
import fs from "node:fs/promises";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { sameFileIdentity } from "./fs-safe-advanced.js";

const BACKUP_ARCHIVE_IDLE_TIMEOUT_MS = 5 * 60_000;

type DestroyableArchiveStream =
  | (NodeJS.ReadableStream & { destroy(error?: Error): unknown })
  | (ReadableStream<Uint8Array> & { cancel(reason?: unknown): unknown })
  | AsyncIterable<Uint8Array>;

// tar v8's WriteEntry is a plain data object, not a stream: a file-system Pack
// already assigns its body before `onWriteEntry` fires (whole-file `Uint8Array`
// for small files, or a lazy `AsyncIterable<Uint8Array>` for large ones read in
// chunks). Wrapping that body is the only way left to observe raw bytes as the
// entry streams out, mirroring what a v7 Minipass `"data"` listener gave for
// free.
type BackupTarEntryBody =
  | Uint8Array
  | Blob
  | ReadableStream<Uint8Array>
  | AsyncIterable<Uint8Array>
  | Iterable<Uint8Array>;

type BackupArchiveProgress = {
  bytes?: number;
  entryPath?: string;
  phase: "entry" | "output" | "raw" | "traversal";
};

export type BackupArchiveCleanupReceipt = {
  archivePath: string;
  identity?: Stats;
};

export type PreparedBackupArchive = BackupArchiveCleanupReceipt & {
  identity: Stats;
};

export function observeBackupTarEntryProgress(
  entry: { body?: BackupTarEntryBody },
  reportProgress: (bytes: number) => void,
): void {
  const body = entry.body;
  if (body === undefined) {
    return;
  }
  if (body instanceof Uint8Array) {
    // A whole small file already arrived in one chunk before this callback
    // ran, so there is nothing to observe mid-stream; report it as done.
    reportProgress(body.byteLength);
    return;
  }
  if (Symbol.asyncIterator in body) {
    const source = body;
    entry.body = (async function* observedBackupTarEntryBody() {
      for await (const chunk of source) {
        reportProgress(chunk.byteLength);
        yield chunk;
      }
    })();
  }
  // A Blob, a Web ReadableStream, or a sync Iterable body is not produced by
  // node-tar's own file-system Pack, so progress for it goes unobserved
  // rather than guessed.
}

// OpenClaw's one-user trust model treats hostile same-UID pathname rewrites as
// trusted host mutation. Keep the check and unlink synchronous so cooperative
// processes cannot interleave through an in-process await boundary.
export function removePreparedBackupArchive(prepared: PreparedBackupArchive): boolean {
  let currentIdentity: Stats;
  try {
    currentIdentity = fsSync.lstatSync(prepared.archivePath);
  } catch {
    return false;
  }
  if (!currentIdentity.isFile() || !sameFileIdentity(prepared.identity, currentIdentity)) {
    return false;
  }
  try {
    fsSync.unlinkSync(prepared.archivePath);
    return true;
  } catch {
    return false;
  }
}

export async function writeArchiveStreamToFile(params: {
  archivePath: string;
  createArchiveStream: (
    reportProgress: (progress?: BackupArchiveProgress) => void,
  ) => DestroyableArchiveStream;
  idleTimeoutMs?: number;
  onPartialArchive?: (receipt: BackupArchiveCleanupReceipt) => void;
}): Promise<PreparedBackupArchive> {
  // Own both stream lifecycles so a tar read error closes the output handle
  // before retry cleanup touches the partial archive. Exclusive creation also
  // refuses a pre-existing path instead of following a symlink.
  const idleTimeoutMs = params.idleTimeoutMs ?? BACKUP_ARCHIVE_IDLE_TIMEOUT_MS;
  const controller = new AbortController();
  let archiveStream: DestroyableArchiveStream | undefined;
  let openedIdentity: Stats | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let idleTimeoutError: Error | undefined;
  let rejectIdleDeadline: ((error: Error) => void) | undefined;
  // destroy()/abort() below only ask the producer to stop; neither can
  // preempt a filesystem read it is already awaiting (e.g. a stalled or
  // slow disk), so pipeline()'s promise can stay pending well past this
  // deadline until that read settles on its own, if it ever does. Race it
  // against this deadline instead of awaiting it directly, so a stuck
  // producer still bounds this function's settlement; Promise.race
  // subscribes to pipelinePromise synchronously, so its eventual settlement
  // in the background is always handled, never an unhandled rejection.
  const idleDeadline = new Promise<never>((_resolve, reject) => {
    rejectIdleDeadline = reject;
  });
  let lastEntryPath: string | undefined;
  let lastProgress: BackupArchiveProgress | undefined;
  let outputBytes = 0;
  let producerBytes = 0;
  let settled = false;
  const reportProgress = (progress?: BackupArchiveProgress) => {
    // A destroyed producer may finish an in-flight filesystem callback later;
    // do not let that callback rearm the watchdog after cleanup has completed.
    if (settled) {
      return;
    }
    if (progress) {
      lastProgress = progress;
      if (progress.entryPath) {
        lastEntryPath = progress.entryPath;
      }
      if (progress.bytes) {
        if (progress.phase === "output") {
          outputBytes += progress.bytes;
        } else if (progress.phase === "raw") {
          producerBytes += progress.bytes;
        }
      }
    }
    if (idleTimer) {
      clearTimeout(idleTimer);
    }
    idleTimer = setTimeout(() => {
      const entrySuffix = lastEntryPath
        ? `, entry=${JSON.stringify(lastEntryPath.slice(-512))}`
        : "";
      idleTimeoutError = new Error(
        `Backup archive write stalled: no progress observed for ${idleTimeoutMs}ms (phase=${lastProgress?.phase ?? "starting"}${entrySuffix}, rawBytes=${producerBytes}, outputBytes=${outputBytes})`,
      );
      if (archiveStream && "destroy" in archiveStream) {
        archiveStream.destroy(idleTimeoutError);
      }
      controller.abort(idleTimeoutError);
      rejectIdleDeadline?.(idleTimeoutError);
    }, idleTimeoutMs);
  };
  const progress = new Transform({
    transform(chunk, _encoding, callback) {
      reportProgress({ phase: "output", bytes: chunk.length });
      callback(null, chunk);
    },
  });

  const archiveWriteStream = createWriteStream(params.archivePath, {
    flags: "wx",
    flush: true,
    mode: 0o600,
  });
  archiveWriteStream.once("open", (fileDescriptor) => {
    try {
      openedIdentity = fsSync.fstatSync(fileDescriptor);
    } catch (error) {
      archiveWriteStream.destroy(error as Error);
    }
  });
  try {
    const createdArchiveStream = params.createArchiveStream(reportProgress);
    // pipeline()'s `signal` option only cancels a raw WHATWG ReadableStream
    // source by first racing it through the Node Readable it builds
    // internally; given the WHATWG stream directly, abort() never reaches
    // its reader and the pipeline promise hangs forever past the idle
    // timeout. Readable.fromWeb() gives it that reader up front, so our own
    // destroy() below and pipeline's own abort handling both take effect.
    archiveStream =
      !("destroy" in createdArchiveStream) && "cancel" in createdArchiveStream
        ? Readable.fromWeb(createdArchiveStream as WebReadableStream<Uint8Array>)
        : createdArchiveStream;
    const pipelinePromise = pipeline(archiveStream, progress, archiveWriteStream, {
      signal: controller.signal,
    });
    reportProgress();
    await Promise.race([pipelinePromise, idleDeadline]);
    const currentIdentity = await fs.lstat(params.archivePath);
    if (
      !openedIdentity?.isFile() ||
      !currentIdentity.isFile() ||
      !sameFileIdentity(openedIdentity, currentIdentity)
    ) {
      throw new Error(`Backup archive path changed while writing: ${params.archivePath}`);
    }
    return { archivePath: params.archivePath, identity: currentIdentity };
  } catch (err) {
    archiveWriteStream.destroy();
    let cleanupReceipt: BackupArchiveCleanupReceipt | undefined = openedIdentity
      ? { archivePath: params.archivePath, identity: openedIdentity }
      : undefined;
    if (!cleanupReceipt) {
      try {
        const currentIdentity = fsSync.lstatSync(params.archivePath);
        cleanupReceipt = currentIdentity.isFile()
          ? {
              archivePath: params.archivePath,
              identity: currentIdentity,
            }
          : { archivePath: params.archivePath };
      } catch (cleanupError) {
        if ((cleanupError as NodeJS.ErrnoException).code !== "ENOENT") {
          // Preserve the cleanup obligation even when the filesystem cannot
          // supply an identity until a later outer-cleanup attempt.
          cleanupReceipt = { archivePath: params.archivePath };
        }
      }
    }
    if (
      cleanupReceipt &&
      (!cleanupReceipt.identity ||
        !removePreparedBackupArchive(cleanupReceipt as PreparedBackupArchive))
    ) {
      params.onPartialArchive?.(cleanupReceipt);
    }
    if (cleanupReceipt && !cleanupReceipt.identity) {
      // The outer cleanup owns the retry because this scope cannot safely
      // unlink a pathname whose identity is temporarily unavailable.
      if (!params.onPartialArchive) {
        try {
          const currentIdentity = fsSync.lstatSync(cleanupReceipt.archivePath);
          if (currentIdentity.isFile()) {
            removePreparedBackupArchive({
              archivePath: cleanupReceipt.archivePath,
              identity: currentIdentity,
            });
          }
        } catch {
          // No outer owner was provided; preserve the original write error.
        }
      }
    }
    throw idleTimeoutError ?? err;
  } finally {
    settled = true;
    if (idleTimer) {
      clearTimeout(idleTimer);
    }
  }
}
