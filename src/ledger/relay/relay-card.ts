import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, readFileSync, type BigIntStats } from "node:fs";
import { replaceWithTemporaryFile } from "../../shared/fs-safe";
import { withBoundDirectory } from "../../shared/fs-safe-directory";

const name = "relay.md";
type Directory = Parameters<Parameters<typeof withBoundDirectory>[2]>[0];

function checkRegular(fd: number): BigIntStats {
  const stat = fstatSync(fd, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n) throw new Error("Expected a regular relay file with one link");
  return stat;
}

function sameFile(actual: BigIntStats, expected: BigIntStats): boolean {
  return actual.dev === expected.dev && actual.ino === expected.ino;
}

function sameVersion(actual: BigIntStats | undefined, expected: BigIntStats | undefined): boolean {
  if (!actual || !expected) return actual === expected;
  return (
    sameFile(actual, expected) &&
    actual.size === expected.size &&
    actual.mtimeNs === expected.mtimeNs &&
    actual.ctimeNs === expected.ctimeNs
  );
}

function inspect<T>(dir: Directory, file: string, read: (fd: number, stat: BigIntStats) => T): T | undefined {
  const fd = dir.open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  if (fd === undefined) return;
  try {
    return read(fd, checkRegular(fd));
  } finally {
    closeSync(fd);
  }
}

/** Replace the relay card only if the checked destination still matches its observed version. */
function replaceCard(dir: Directory, bytes: Uint8Array, expected: BigIntStats | undefined): BigIntStats {
  const temporary = name + "." + randomUUID() + ".tmp";
  let written: BigIntStats;
  replaceWithTemporaryFile(bytes, {
    fsync: true,
    create: () => {
      const created = dir.open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
      if (created === undefined) throw new Error("Cannot create temporary relay file");
      try {
        written = checkRegular(created);
        return created;
      } catch (error) {
        closeSync(created);
        dir.remove(temporary);
        throw error;
      }
    },
    publish: () => {
      const candidate = inspect(dir, temporary, (_, stat) => stat);
      if (!candidate || !sameFile(candidate, written))
        throw new Error("Temporary relay file changed before publication");
      if (
        !sameVersion(
          inspect(dir, name, (_, stat) => stat),
          expected,
        )
      )
        throw new Error("Relay file changed before publication");
      dir.rename(temporary, name);
      written = candidate;
    },
    remove: () => dir.remove(temporary),
  });
  return written!;
}

/** Publish the card and return a guarded undo for a failed ledger commit. */
export function publishRelayCard(root: string, taskId: string, markdown: string): () => void {
  if (!/^[a-zA-Z0-9._-]{3,80}$/.test(taskId)) throw new Error("Invalid task ID");
  const path = [".workbench", "runs", taskId];
  const bytes = Buffer.from(markdown);
  return withBoundDirectory(root, path, (dir) => {
    const previous = inspect(dir, name, (fd, stat) => ({ bytes: readFileSync(fd), stat }));
    const published = replaceCard(dir, bytes, previous?.stat);
    return () =>
      withBoundDirectory(
        root,
        path,
        (dir) => {
          const current = inspect(dir, name, (fd, stat) =>
            sameFile(stat, published) && readFileSync(fd).equals(bytes)
              ? { stat, snapshot: fstatSync(fd) }
              : undefined,
          );
          if (!current) return;
          if (previous) replaceCard(dir, previous.bytes, current.stat);
          else dir.removeFile(name, current.snapshot, () => {});
        },
        false,
      );
  });
}
