import { type BigIntStats, fstatSync, lstatSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { isPathWithin, withBoundRegularFile } from "../../shared/fs-safe";

export const readBlock = 64 * 1024;
export const lineBudget = 256 * 1024;
const prefixBudget = 4096;
type Identity = { dev: bigint; ino: bigint };
type Directory = Identity & { path: string };
export type BoundSessionFile = Identity & {
  path: string;
  size: number;
  mtime: bigint;
  ctime: bigint;
  chain: Directory[];
  privateFile: boolean;
};

export class SessionFileChanged extends Error {
  constructor() {
    super("The session file could not be read safely.");
  }
}

/** Resolve the configured roots without falling back to an unselected Codex directory. */
export function sessionDirectories(): [string, string] {
  const configured = process.env.FORGE_CODEX_SESSIONS_DIR?.trim();
  const home = process.env.CODEX_HOME?.trim() || join(homedir(), ".codex");
  const selected = resolve(configured || join(home, "sessions"));
  // These two system directory aliases are also accepted by the audit reader.
  const root =
    process.platform === "darwin" && /^\/(?:tmp|var)(?:\/|$)/.test(selected)
      ? "/private" + selected
      : selected;
  return [root, join(dirname(root), "archived_sessions")];
}

function entry(path: string) {
  return lstatSync(path, { bigint: true, throwIfNoEntry: false });
}

function sameIdentity(a: Identity, b: Identity) {
  return a.dev === b.dev && a.ino === b.ino;
}

/** Bind every physical directory component so opening a file cannot follow a replaced parent. */
export function physicalDirectories(path: string): Directory[] | null {
  let current: string = sep;
  const chain: Directory[] = [];
  for (const part of path.split(sep).filter(Boolean)) {
    if (part === "." || part === "..") throw new SessionFileChanged();
    current = join(current, part);
    const checked = entry(current);
    if (!checked) return null;
    if (!checked.isDirectory() || !(checked.mode & 0o111n)) throw new SessionFileChanged();
    chain.push({ path: current, dev: checked.dev, ino: checked.ino });
  }
  return chain;
}

function physicalFile(stat: BigIntStats, privateFile: boolean) {
  const mode = stat.mode & 0o7777n;
  return (
    stat.isFile() &&
    (privateFile
      ? stat.nlink === 1n && (mode & 0o7022n) === 0n && (mode & 0o400n) !== 0n
      : (mode & 0o444n) !== 0n)
  );
}

/** Bind a regular file to an allowed root and capture the maximum readable byte offset. */
export function bindSessionFile(root: string, path: string, privateFile = false): BoundSessionFile | null {
  if (root === path || !isPathWithin(root, path)) throw new SessionFileChanged();
  const chain = physicalDirectories(dirname(path));
  if (!chain) return null;
  const stat = entry(path);
  if (!stat) return null;
  if (!physicalFile(stat, privateFile) || stat.size > BigInt(Number.MAX_SAFE_INTEGER))
    throw new SessionFileChanged();
  return {
    path,
    chain,
    privateFile,
    dev: stat.dev,
    ino: stat.ino,
    mtime: stat.mtimeNs,
    ctime: stat.ctimeNs,
    size: Number(stat.size),
  };
}

/** Read a checked snapshot and discard the result if the path chain, file or byte range changed. */
export function withSessionFile<T>(file: BoundSessionFile, read: (fd: number, size: number) => T): T {
  const sameSnapshot = (stat: BigIntStats) =>
    sameIdentity(file, stat) &&
    physicalFile(stat, file.privateFile) &&
    stat.size === BigInt(file.size) &&
    stat.mtimeNs === file.mtime &&
    stat.ctimeNs === file.ctime;
  const checkPath = () => {
    for (const expected of file.chain) {
      const checked = entry(expected.path);
      if (!checked?.isDirectory() || !(checked.mode & 0o111n) || !sameIdentity(expected, checked))
        throw new SessionFileChanged();
    }
    const checked = entry(file.path);
    if (!checked || !sameSnapshot(checked)) throw new SessionFileChanged();
  };
  checkPath();
  return withBoundRegularFile(file.path, file, (fd, opened) => {
    if (!sameSnapshot(opened)) throw new SessionFileChanged();
    const result = read(fd, file.size);
    if (!sameSnapshot(fstatSync(fd, { bigint: true }))) throw new SessionFileChanged();
    checkPath();
    return result;
  });
}

export type SessionLine = {
  line: number;
  start: number;
  end: number;
  text: string | null;
  oversized: boolean;
  prefix: Buffer | null;
};
export type LineState = {
  pending: Buffer | null;
  oversized: boolean;
  offset: number;
  completeEnd: number;
  line: number;
};

const decoder = new TextDecoder("utf-8", { fatal: true });

/**
 * Read an absolute interval in bounded blocks. Only LF terminates a record.
 * The next line is one-based. Pass the previous state to resume without reading its bytes again.
 */
export function scanSessionLines(
  fd: number,
  start: number,
  end: number,
  startLine: number,
  visit: (row: SessionLine) => unknown,
  previous?: LineState,
): LineState {
  const chunk = Buffer.allocUnsafe(readBlock);
  let offset = start;
  let completeEnd = previous?.completeEnd ?? start;
  let line = startLine;
  let oversized = previous?.oversized ?? false;
  let held = previous?.pending ?? null;
  let length = held?.length ?? 0;
  let scratch: Buffer | undefined;

  for (;;) {
    if (offset >= end) break;
    const count = readSync(fd, chunk, 0, Math.min(chunk.length, end - offset), offset);
    if (!count) throw new SessionFileChanged();
    const bytes = chunk.subarray(0, count);
    let pos = 0;
    while (pos < count) {
      const newline = bytes.indexOf(10, pos);
      const stop = newline === -1 ? count : newline;
      const part = bytes.subarray(pos, stop);
      const combined = length + part.length;
      if (combined > lineBudget && !oversized) {
        if (!scratch) scratch = Buffer.allocUnsafe(lineBudget);
        if (held && held !== scratch) held.copy(scratch);
        if (length < prefixBudget) part.copy(scratch, length, 0, prefixBudget - length);
        held = scratch;
        length = prefixBudget;
        oversized = true;
      } else if (!oversized && (newline === -1 || length)) {
        if (!scratch) scratch = Buffer.allocUnsafe(lineBudget);
        if (held && held !== scratch) held.copy(scratch);
        part.copy(scratch, length);
        held = scratch;
        length = combined;
      }
      if (newline !== -1) {
        let value: string | null = null;
        if (!oversized) {
          try {
            value = decoder.decode(held ? held.subarray(0, length) : part);
          } catch {
            // Invalid UTF-8 cannot supply trustworthy metadata.
          }
        }
        const next = offset + newline + 1;
        const result = visit({
          line: line++,
          start: completeEnd,
          end: next,
          text: value,
          oversized,
          prefix: oversized && held ? Buffer.from(held.subarray(0, length)) : null,
        });
        completeEnd = next;
        held = null;
        length = 0;
        oversized = false;
        if (result === false) return { line, completeEnd, offset: next, pending: null, oversized };
      }
      pos = stop + 1;
    }
    offset += count;
  }
  return {
    offset,
    completeEnd,
    line,
    pending: held && length ? Buffer.from(held.subarray(0, length)) : null,
    oversized,
  };
}
