import fs from "node:fs/promises";

function toBackupCreateStats(stat: import("node:fs").Stats): import("tar").CreateStats {
  return {
    isFile: () => stat.isFile(),
    isDirectory: () => stat.isDirectory(),
    isSymbolicLink: () => stat.isSymbolicLink(),
    dev: stat.dev,
    ino: stat.ino,
    // Backups always store full file content, never a tar `Link` entry, so a
    // restore never depends on hardlink order or on the remapped archive
    // layout preserving the source tree's inode relationships. Reporting
    // nlink 1 keeps tar's Pack from ever treating a later occurrence of the
    // same inode as a hardlink to an earlier one.
    nlink: 1,
    mode: stat.mode,
    uid: stat.uid,
    gid: stat.gid,
    size: stat.size,
    mtime: stat.mtime,
    atime: stat.atime,
    ctime: stat.ctime,
  };
}

async function backupTarLstat(filePath: string): Promise<import("tar").CreateStats>;
async function backupTarLstat(
  filePath: string,
  options: import("tar").BigIntOption,
): Promise<import("tar").FileId>;
async function backupTarLstat(
  filePath: string,
  options?: import("tar").BigIntOption,
): Promise<import("tar").CreateStats | import("tar").FileId> {
  if (options?.bigint) {
    const stat = await fs.lstat(filePath, { bigint: true });
    return { dev: stat.dev, ino: stat.ino };
  }
  return toBackupCreateStats(await fs.lstat(filePath));
}

async function backupTarStat(filePath: string): Promise<import("tar").CreateStats>;
async function backupTarStat(
  filePath: string,
  options: import("tar").BigIntOption,
): Promise<import("tar").FileId>;
async function backupTarStat(
  filePath: string,
  options?: import("tar").BigIntOption,
): Promise<import("tar").CreateStats | import("tar").FileId> {
  if (options?.bigint) {
    const stat = await fs.stat(filePath, { bigint: true });
    return { dev: stat.dev, ino: stat.ino };
  }
  return toBackupCreateStats(await fs.stat(filePath));
}

/**
 * node-tar's own `linkCache`/`statCache` options were removed in v8 (the
 * hardlink-dedup and stat lookups are now private to its Pack class), so a
 * custom `fs` reporting nlink 1 is the only remaining seam for the
 * "every backup entry independently restorable" contract shared by full-state
 * backup creation and fleet-cell backup creation.
 */
export function createBackupTarFs(): import("tar").CreateFS {
  return {
    open: (filePath, flags, mode) => fs.open(filePath, flags, mode),
    lstat: backupTarLstat,
    stat: backupTarStat,
    readdir: (dirPath) => fs.readdir(dirPath),
    readlink: (linkPath) => fs.readlink(linkPath),
  };
}
