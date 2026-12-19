import { dlopen, ptr, read } from "bun:ffi";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  realpathSync,
  type Stats,
} from "node:fs";
import { constants as osConstants } from "node:os";
import { join, resolve } from "node:path";

/** Entries approved in one physical tree, keyed by absolute path. */
export type EntrySnapshot = Pick<Stats, "dev" | "ino" | "size" | "mtimeMs">;
export type RemovalPlan = Map<string, EntrySnapshot>;

/** Compare the identity and contents metadata approved by a cleanup scan. */
export function matchesEntrySnapshot(actual: EntrySnapshot, expected: EntrySnapshot): boolean {
  return (
    actual.dev === expected.dev &&
    actual.ino === expected.ino &&
    actual.size === expected.size &&
    actual.mtimeMs === expected.mtimeMs
  );
}

const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

function loadDirectoryOperations() {
  const darwin = process.platform === "darwin";
  if (!darwin && process.platform !== "linux")
    throw new Error("Descriptor-relative filesystem operations are unavailable on this platform");
  const libc = darwin ? "/usr/lib/libSystem.B.dylib" : "libc.so.6";
  const { symbols } = dlopen(libc, {
    // Darwin arm64 passes the variadic mode on the stack, after eight argument registers.
    openat: { args: ["i32", "ptr", "i32", "i32", "i32", "i32", "i32", "i32", "i32"], returns: "i32" },
    mkdirat: { args: ["i32", "ptr", "i32"], returns: "i32" },
    renameat: { args: ["i32", "ptr", "i32", "ptr"], returns: "i32" },
    unlinkat: { args: ["i32", "ptr", "i32"], returns: "i32" },
  });
  const errno = darwin
    ? dlopen(libc, { __error: { returns: "ptr", args: [] } }).symbols.__error
    : dlopen(libc, { __errno_location: { returns: "ptr", args: [] } }).symbols.__errno_location;
  const address = errno();
  if (!address) throw new Error("Cannot obtain filesystem error state");
  return { ...symbols, errno: () => read.i32(address) };
}

let loaded: ReturnType<typeof loadDirectoryOperations> | undefined;

function component(name: string): Buffer {
  if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\0"))
    throw new Error("Invalid directory entry name");
  return Buffer.from(name + "\0");
}

function openEntry(fd: number, name: Buffer, flags: number, mode: number): number | undefined {
  const operations = (loaded ??= loadDirectoryOperations());
  const entry = operations.openat(fd, ptr(name), flags, mode, 0, 0, 0, 0, mode);
  if (entry >= 0) return entry;
  if (operations.errno() === osConstants.errno.ENOENT) return undefined;
  throw new Error("Cannot open directory entry safely (unsupported identity or denied access)");
}

function sameDirectory(path: string, fd: number): boolean {
  const named = lstatSync(path, { bigint: true });
  const bound = fstatSync(fd, { bigint: true });
  return named.isDirectory() && bound.isDirectory() && named.dev === bound.dev && named.ino === bound.ino;
}

/**
 * Open each component relative to a held parent descriptor. Operations always address the
 * original directory, even if a pathname is replaced. Recheck the visible ancestry before
 * mutations so a directory known to have moved is rejected. Cleanup callers must pass
 * createMissing=false and supply the physical paths and identities they inspected. removeTree
 * unlinks files relative to pinned parents and reports bytes even before a later error.
 */
export function withBoundDirectory<T>(
  root: string,
  directories: string[],
  use: (directory: {
    open: (name: string, flags: number, mode?: number) => number | undefined;
    rename: (source: string, target: string) => void;
    remove: (name: string) => void;
    removeFile: (name: string, expected: EntrySnapshot, onDeleted: (bytes: number) => void) => void;
    removeTree: (name: string, plan: RemovalPlan, onDeleted: (bytes: number) => void) => void;
  }) => T,
  createMissing = true,
): T {
  const names = directories.map(component);
  const operations = (loaded ??= loadDirectoryOperations());
  const rootPath = resolve(root);
  const physicalRoot = realpathSync.native(rootPath);
  const opened = [{ path: physicalRoot, fd: openSync(physicalRoot, directoryFlags) }];
  const checkAncestry = () => {
    if (
      !sameDirectory(rootPath, opened[0].fd) ||
      realpathSync.native(rootPath) !== physicalRoot ||
      opened.some(({ path, fd }) => !sameDirectory(path, fd))
    )
      throw new Error("Directory changed while publishing a file");
  };
  try {
    for (const [index, name] of names.entries()) {
      checkAncestry();
      const parent = opened[opened.length - 1];
      let fd = openEntry(parent.fd, name, directoryFlags, 0);
      if (fd === undefined) {
        if (!createMissing) throw new Error("Missing directory");
        if (
          operations.mkdirat(parent.fd, ptr(name), 0o700) !== 0 &&
          operations.errno() !== osConstants.errno.EEXIST
        )
          throw new Error("Cannot create directory safely");
        fd = openEntry(parent.fd, name, directoryFlags, 0);
        if (fd === undefined) throw new Error("Directory disappeared during creation");
      }
      opened.push({ path: join(parent.path, directories[index]), fd });
    }

    const { fd } = opened[opened.length - 1];
    return use({
      open(name, flags, mode = 0) {
        checkAncestry();
        return openEntry(fd, component(name), flags | constants.O_NOFOLLOW, mode);
      },
      rename(source, target) {
        checkAncestry();
        const from = component(source);
        const to = component(target);
        if (operations.renameat(fd, ptr(from), fd, ptr(to)) !== 0)
          throw new Error("Cannot replace file atomically");
      },
      removeFile(name, expected, onDeleted) {
        checkAncestry();
        removeFileAt(fd, opened[opened.length - 1].path, name, expected, onDeleted);
      },
      removeTree(name, plan, onDeleted) {
        checkAncestry();
        removeTreeAt(fd, opened[opened.length - 1].path, name, plan, onDeleted);
      },
      remove(name) {
        const file = component(name);
        operations.unlinkat(fd, ptr(file), 0);
      },
    });
  } finally {
    for (const { fd } of opened.reverse()) closeSync(fd);
  }
}

/** Open the file without following links and verify its snapshot before unlinking it in the pinned parent. */
function removeFileAt(
  parent: number,
  path: string,
  name: string,
  expected: EntrySnapshot,
  onDeleted: (bytes: number) => void,
) {
  const entry = component(name);
  const file = join(path, name);
  const ops = loaded!;
  if (!lstatSync(file).isFile()) throw new Error("Cleanup file changed");
  const fd = openEntry(parent, entry, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0);
  if (fd === undefined) throw new Error("Missing cleanup file");
  try {
    const actual = fstatSync(fd);
    const named = lstatSync(file);
    if (
      !actual.isFile() ||
      !named.isFile() ||
      !matchesEntrySnapshot(actual, expected) ||
      !matchesEntrySnapshot(named, expected) ||
      ops.unlinkat(parent, ptr(entry), 0) !== 0
    )
      throw new Error("Cannot remove cleanup file safely");
    onDeleted(actual.size);
  } finally {
    closeSync(fd);
  }
}

/** Unlink only through pinned parent descriptors. Never descend into links or other devices.
 * Report regular-file bytes as each unlink succeeds, including partial failures. */
function removeTreeAt(
  parent: number,
  path: string,
  name: string,
  plan: RemovalPlan,
  onDeleted: (bytes: number) => void,
) {
  const entry = component(name);
  const dir = join(path, name);
  const expected = plan.get(dir);
  if (!expected) throw new Error("Unplanned directory");
  const fd = openEntry(parent, entry, directoryFlags, 0);
  if (fd === undefined) throw new Error("Missing cleanup directory");
  const ops = loaded!;
  try {
    const actual = fstatSync(fd);
    if (!matchesEntrySnapshot(actual, expected) || !sameDirectory(dir, fd))
      throw new Error("Cleanup directory changed");
    const children = readdirSync(dir);
    if (!sameDirectory(dir, fd)) throw new Error("Cleanup directory moved");
    for (const child of children) {
      const path = join(dir, child);
      const known = plan.get(path);
      const stat = lstatSync(path);
      if (!known || stat.dev !== actual.dev || !matchesEntrySnapshot(stat, known))
        throw new Error("Cleanup entry changed");
      if (stat.isDirectory()) {
        removeTreeAt(fd, dir, child, plan, onDeleted);
        continue;
      }
      if ((!stat.isFile() && !stat.isSymbolicLink()) || ops.unlinkat(fd, ptr(component(child)), 0) !== 0)
        throw new Error("Cannot remove cleanup entry");
      if (stat.isFile()) onDeleted(stat.size);
    }
    const atRemoveDir = process.platform === "darwin" ? 0x80 : 0x200;
    if (!sameDirectory(dir, fd) || ops.unlinkat(parent, ptr(entry), atRemoveDir) !== 0)
      throw new Error("Cannot remove cleanup directory");
  } finally {
    closeSync(fd);
  }
}
