import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  readSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { relativePathWithin, withBoundRegularFile } from "../../shared/fs-safe";
import { changePath, type ChangeGit, GitReadUnavailable } from "../http/readonly-git";

const snapshotLimit = 128 * 1024 * 1024;

function unsafe(): never {
  throw new GitReadUnavailable("The tracked working tree could not be read safely.");
}

/** Inspect a literal path without following workflow-controlled symlinks in its parent directories. */
export function checkedChangePath(root: string, path: string) {
  if (!changePath(path)) return unsafe();
  let full = root;
  const parts = path.split("/");
  for (let i = 0; i < parts.length; i++) {
    full = join(full, parts[i]);
    const stat = lstatSync(full, { bigint: true, throwIfNoEntry: false });
    if (!stat) return null;
    if (i < parts.length - 1) {
      if (stat.isSymbolicLink()) return unsafe();
      if (!stat.isDirectory()) return null;
    } else if (stat.isSymbolicLink()) {
      const target = readlinkSync(full);
      const lexical = resolve(dirname(full), target);
      if (relativePathWithin(root, lexical) === null) return unsafe();
      // Check existing prefixes as a dangling target can still escape through an intermediate symlink.
      let physical = isAbsolute(target) ? root : dirname(full);
      const remainder = isAbsolute(target) ? target.slice(root.length + 1) : target;
      if (isAbsolute(target) && target !== root && !target.startsWith(root + "/")) return unsafe();
      for (const part of remainder.split("/")) {
        physical = resolve(physical, part);
        if (relativePathWithin(root, physical) === null) return unsafe();
        const next = lstatSync(physical, { throwIfNoEntry: false });
        if (next?.isSymbolicLink()) {
          physical = realpathSync.native(physical);
          if (relativePathWithin(root, physical) === null) return unsafe();
        } else if (next && !next.isDirectory()) break;
      }
      return { full, stat, target };
    } else return { full, stat, target: null };
  }
  return null;
}

/**
 * Compare a private copy of the tracked input with the real object's trees. Git receives no live
 * worktree paths, external filters, untracked file content, or submodule checkout metadata.
 */
export function withWorkingSnapshot<T>(
  git: ChangeGit,
  dir: string,
  head: string,
  config: string,
  read: (snapshot: string) => T,
): T {
  const source = git.worktree(dir);
  const records = git.tracked(dir);
  if (records && !records.endsWith("\0")) return unsafe();
  const entries = new Map<string, boolean>();
  for (const record of records.split("\0").slice(0, -1)) {
    const match = /^(100644|100755|120000|160000) [0-9a-f]{40}(?:[0-9a-f]{24})? [0-3]\t([\s\S]+)$/.exec(
      record,
    );
    if (!match || !changePath(match[2])) return unsafe();
    entries.set(match[2], match[1] === "160000" && (entries.get(match[2]) ?? true));
  }

  const snapshot = mkdtempSync(join(tmpdir(), "forge-ui-compare-"));
  const deadline = Date.now() + 4000;
  let totalRead = 0;
  const account = (size: number) => {
    totalRead += size;
    if (totalRead > snapshotLimit || Date.now() > deadline)
      throw new GitReadUnavailable("The tracked working tree exceeds the read limits.");
  };
  const attributes = new Set<string>([".gitattributes"]);
  const observed = new Map<string, ReturnType<typeof checkedChangePath>>();
  try {
    const metadata = join(snapshot, ".git");
    mkdirSync(join(metadata, "objects"), { recursive: true });
    mkdirSync(join(metadata, "refs"));
    mkdirSync(join(metadata, "info"));
    const index = source.read(join(source.privateDir, "index"));
    if (!index) return unsafe();
    account(index.length);
    writeFileSync(join(metadata, "index"), index);
    writeFileSync(join(metadata, "HEAD"), head + "\n");
    const algorithm = head.length === 64 ? "[extensions]\n\tobjectformat = sha256\n" : "";
    writeFileSync(
      join(metadata, "config"),
      "[core]\n\trepositoryformatversion = " + (algorithm ? "1" : "0") + "\n" + config + algorithm,
    );
    const infoAttributes = source.read(join(source.common, "info", "attributes"));
    if (infoAttributes) {
      account(infoAttributes.length);
      writeFileSync(join(metadata, "info", "attributes"), infoAttributes);
    }

    for (const [path, gitlink] of entries) {
      account(0);
      for (let parent = dirname(path); parent !== "."; parent = dirname(parent))
        attributes.add(join(parent, ".gitattributes"));
      const entry = checkedChangePath(dir, path);
      observed.set(path, entry);
      const destination = join(snapshot, path);
      if (gitlink) {
        // Keep a directory placeholder so Git can compare the staged gitlink without inspecting a child Git repo.
        if (entry?.stat.isDirectory()) mkdirSync(destination, { recursive: true });
        continue;
      }
      if (!entry || entry.stat.isDirectory() || path.endsWith("/.gitattributes") || path === ".gitattributes")
        continue;
      mkdirSync(dirname(destination), { recursive: true });
      if (entry.target !== null) {
        symlinkSync(entry.target, destination);
        continue;
      }
      if (!entry.stat.isFile()) return unsafe();
      const before = source.track(entry.full);
      if (before?.ino !== entry.stat.ino || before.dev !== entry.stat.dev) return unsafe();
      const bytes = withBoundRegularFile(entry.full, before, (fd, opened) => {
        const size = Number(opened.size);
        account(size);
        const buffer = Buffer.allocUnsafe(size);
        for (let offset = 0; offset < size; ) {
          account(0);
          const read = readSync(fd, buffer, offset, size - offset, offset);
          if (!read) return unsafe();
          offset += read;
        }
        return buffer;
      });
      account(0);
      writeFileSync(destination, bytes, { mode: Number(entry.stat.mode) & 0o777 });
    }
    for (const path of attributes) {
      const entry = checkedChangePath(dir, path);
      observed.set(path, entry);
      if (!entry) continue;
      if (entry.target !== null || !entry.stat.isFile()) return unsafe();
      account(Number(entry.stat.size));
      const bytes = source.read(entry.full);
      if (!bytes || bytes.length !== Number(entry.stat.size)) return unsafe();
      const destination = join(snapshot, path);
      mkdirSync(dirname(destination), { recursive: true });
      writeFileSync(destination, bytes, { mode: Number(entry.stat.mode) & 0o777 });
    }
    const result = read(snapshot);
    for (const [path, original] of observed) {
      const current = checkedChangePath(dir, path);
      if (
        original?.target !== current?.target ||
        original?.stat.dev !== current?.stat.dev ||
        original?.stat.ino !== current?.stat.ino ||
        original?.stat.ctimeNs !== current?.stat.ctimeNs
      )
        throw new GitReadUnavailable("The working tree changed during the comparison.");
    }
    return result;
  } finally {
    rmSync(snapshot, { recursive: true, force: true });
  }
}
