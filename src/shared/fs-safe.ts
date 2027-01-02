import { randomUUID } from "node:crypto";
import * as safeFs from "node:fs";
import { basename, dirname, isAbsolute, relative, sep } from "node:path";

/** Return the offset of an already resolved path, including an empty string for the root, or null outside it. */
export function relativePathWithin(root: string, target: string): string | null {
  const offset = relative(root, target);
  return offset === ".." || offset.startsWith(".." + sep) || isAbsolute(offset) ? null : offset;
}

/** Accept the root itself and its descendants. Callers supply already resolved paths. */
export function isPathWithin(root: string, target: string): boolean {
  return relativePathWithin(root, target) !== null;
}

/**
 * Resolve existing paths without collapsing `..` across symlinks. Return null outside
 * the physical root, or for the root itself when excluded. Filesystem errors propagate.
 */
export function realpathWithin(root: string, path: string, { includeRoot = true } = {}): string | null {
  const realRoot = safeFs.realpathSync.native(root);
  const target = safeFs.realpathSync.native(path);
  const offset = relativePathWithin(realRoot, target);
  return offset !== null && (offset !== "" || includeRoot) ? target : null;
}

type FileIdentity = { dev: number | bigint; ino: number | bigint };

/** Read the original device and inode values without losing precision. */
export function physicalFileIdentity(stat: FileIdentity) {
  return [stat.dev, stat.ino] as const;
}

/** Compare physical identities using the original numeric representations. */
export function samePhysicalFile(a: FileIdentity, b: FileIdentity): boolean {
  const [device, inode] = physicalFileIdentity(a);
  const [otherDevice, otherInode] = physicalFileIdentity(b);
  return device === otherDevice && inode === otherInode;
}

type FileStats<I> = I extends bigint ? safeFs.BigIntStats : safeFs.Stats;

/**
 * Run a synchronous reader only when the opened regular file matches the caller's checked identity.
 * The caller owns path validation, any extra descriptor checks, and error translation. The
 * descriptor stays open through the callback and is closed on both success and failure.
 */
export function withBoundRegularFile<T, I extends number | bigint>(
  path: string,
  expected: { dev: I; ino: I },
  read: (fd: number, opened: FileStats<I>) => T,
  mismatchMessage = "File changed before it could be read",
): T {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = safeFs.constants;
  const fd = safeFs.openSync(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const opened =
      typeof expected.dev === "bigint" ? safeFs.fstatSync(fd, { bigint: true }) : safeFs.fstatSync(fd);
    if (!opened.isFile() || !samePhysicalFile(opened, expected)) throw new Error(mismatchMessage);
    return read(fd, opened as FileStats<I>);
  } finally {
    safeFs.closeSync(fd);
  }
}

type AtomicWriteOptions = {
  mode?: number;
  temporaryPath?: string;
  fsync?: boolean;
  directory?: {
    open(name: string, flags: number, mode: number): number | undefined;
    rename(source: string, target: string): void;
    remove(name: string): void;
  };
};

/**
 * Publish UTF-8 text or raw bytes by renaming a new file within the target directory.
 * Callers validate the destination and supply a trusted parent directory. The mode
 * defaults to 0600 and is subject to umask. By default no fsync is issued. With
 * fsync enabled, sync only the temporary file before rename. The parent directory
 * receives no sync in either case. On failure, remove the temporary file created
 * by this call and propagate the publication error.
 */
export function atomicWriteFile(
  path: string,
  bytes: string | Uint8Array,
  options: AtomicWriteOptions = {},
): void {
  const { mode = 0o600, temporaryPath = path + "." + randomUUID() + ".tmp", fsync = false } = options;
  if (dirname(path) !== dirname(temporaryPath) || basename(path) === basename(temporaryPath))
    throw new Error("Expected a distinct temporary file in the destination directory");
  const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = safeFs.constants;
  const directory = options.directory;
  if (directory) {
    const temporary = basename(temporaryPath);
    replaceWithTemporaryFile(bytes, {
      create: () => {
        const fd = directory.open(temporary, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, mode);
        if (fd === undefined) throw new Error("Cannot create bound temporary file");
        return fd;
      },
      publish: () => directory.rename(temporary, basename(path)),
      remove: () => directory.remove(temporary),
      fsync,
    });
    return;
  }
  replaceWithTemporaryFile(bytes, {
    create: () => safeFs.openSync(temporaryPath, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, mode),
    publish: () => safeFs.renameSync(temporaryPath, path),
    remove: () => safeFs.rmSync(temporaryPath, { force: true }),
    fsync,
  });
}

/**
 * Write a newly created temporary file, then publish it. Callers bind the file operations
 * to a trusted parent and own destination validation. Only failed publications are removed.
 */
export function replaceWithTemporaryFile(
  bytes: string | Uint8Array,
  operations: { create: () => number; publish: () => void; remove: () => void; fsync?: boolean },
): void {
  const fd = operations.create();
  try {
    try {
      safeFs.writeFileSync(fd, bytes);
      if (operations.fsync) safeFs.fsyncSync(fd);
    } finally {
      safeFs.closeSync(fd);
    }
    operations.publish();
  } catch (error) {
    try {
      operations.remove();
    } catch {
      // Preserve the failure that prevented publication.
    }
    throw error;
  }
}
