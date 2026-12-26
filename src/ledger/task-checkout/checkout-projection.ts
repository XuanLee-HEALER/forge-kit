import { readSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { isOid } from "../../git/git";
import { isPathWithin, withBoundRegularFile } from "../../shared/fs-safe";
import { lstatSync, observePath, readdirSync, realpathSync } from "../../shared/read-observer";
import type { TaskRepoRecord } from "../base/types";

const metadataLimit = 8192;
const packedRefsLimit = 8 * 1024 * 1024;

/** Only inspect physical regular metadata files, with a bounded descriptor read. */
function readMetadata(path: string, limit = metadataLimit): string | null {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.size > limit || realpathSync.native(path) !== path)
    throw new Error("Unavailable checkout metadata");
  observePath(path, "bound-content");
  return withBoundRegularFile(path, stat, (fd, opened) => {
    if (opened.size > limit) throw new Error("Unavailable checkout metadata");
    const bytes = Buffer.alloc(opened.size + 1);
    const count = readSync(fd, bytes, 0, bytes.length, 0);
    if (count !== opened.size) throw new Error("Checkout metadata changed during read");
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, count));
  });
}

function line(path: string): string | null {
  const value = readMetadata(path)?.replace(/\r?\n$/, "") ?? null;
  if (value !== null && (!value || /[\r\n\0]/.test(value))) throw new Error("Invalid checkout metadata");
  return value;
}

function physicalDirectory(path: string): boolean {
  return (
    lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true && realpathSync.native(path) === path
  );
}

/** Resolve a physical gitfile target without collapsing away symlink traversal. */
function gitfileDirectory(dir: string): string {
  const marker = join(dir, ".git");
  const pointer = line(marker);
  if (!pointer?.startsWith("gitdir: ") || pointer.length === 8) throw new Error("Invalid worktree metadata");
  const target = pointer.slice(8);
  const raw = isAbsolute(target) ? target : dir + "/" + target;
  const physical = resolve(dir, target);
  if (!physicalDirectory(physical) || realpathSync.native(raw) !== physical)
    throw new Error("Invalid worktree metadata");
  return physical;
}

/** The primary gitfile itself binds submodule and separate Git directory metadata. */
function primaryCommon(dir: string): string {
  const marker = join(dir, ".git");
  const common = physicalDirectory(marker) ? marker : gitfileDirectory(dir);
  // A linked checkout has private metadata that must be reached through a common registry.
  if (lstatSync(join(common, "commondir"), { throwIfNoEntry: false }))
    throw new Error("Invalid primary checkout metadata");
  return common;
}

function attachedWorktree(common: string, dir: string): string {
  const marker = join(dir, ".git");
  const privateDir = gitfileDirectory(dir);
  if (dirname(privateDir) !== join(common, "worktrees"))
    throw new Error("Worktree belongs to a different repository");
  const commonLink = line(join(privateDir, "commondir"));
  const gitLink = line(join(privateDir, "gitdir"));
  if (
    !commonLink ||
    !gitLink ||
    resolve(privateDir, commonLink) !== common ||
    resolve(privateDir, gitLink) !== marker
  )
    throw new Error("Invalid worktree registration");
  return privateDir;
}

/** Resolve a checked-out branch from the files ref store. A missing ref may be packed. */
function branchHead(common: string, ref: string): string {
  const loose = line(join(common, ref));
  if (loose !== null) {
    if (!isOid(loose)) throw new Error("Invalid branch head");
    return loose;
  }
  const packed = readMetadata(join(common, "packed-refs"), packedRefsLimit);
  const heads = (packed ?? "").split(/\r?\n/).filter((row) => row.endsWith(" " + ref));
  const head = heads.length === 1 ? heads[0].slice(0, -(ref.length + 1)) : "";
  if (!isOid(head)) throw new Error("Unavailable branch head");
  return head;
}

/** Read primary and registered linked checkout HEADs for memory, without invoking Git. */
export function projectedTaskCheckout(
  root: string,
  attachment: Pick<TaskRepoRecord, "repo" | "branch" | "worktree">,
) {
  const { repo, branch } = attachment;
  const unavailable = "Missing or changed attached checkout for " + repo + ":" + branch;
  if (
    !branch ||
    branch.includes("..") ||
    /[ ~^:?*\[\\\u0000-\u001f\u007f]/u.test(branch) ||
    branch.split("/").some((part) => !part || part.startsWith(".") || part.endsWith(".lock")) ||
    branch.endsWith(".") ||
    branch.includes("@{")
  )
    throw new Error(unavailable);
  const physicalRoot = realpathSync.native(root);
  const primary = resolve(physicalRoot, repo);
  if (!isPathWithin(physicalRoot, primary) || !physicalDirectory(primary)) throw new Error(unavailable);
  const common = primaryCommon(primary);
  if (
    !physicalDirectory(join(common, "objects")) ||
    lstatSync(join(common, "reftable"), { throwIfNoEntry: false })
  )
    throw new Error(unavailable);
  const ref = "refs/heads/" + branch;
  const matches = (privateDir: string) => line(join(privateDir, "HEAD")) === "ref: " + ref;
  const result = (dir: string, privateDir: string) => {
    const head = branchHead(common, ref);
    if (!matches(privateDir)) throw new Error(unavailable);
    return { repo, branch, dir, head };
  };
  if (attachment.worktree && lstatSync(attachment.worktree, { throwIfNoEntry: false })) {
    const dir = realpathSync.native(attachment.worktree);
    const privateDir = dir === primary ? common : attachedWorktree(common, dir);
    if (matches(privateDir)) return result(dir, privateDir);
  }
  if (matches(common)) return result(primary, common);
  const registry = join(common, "worktrees");
  if (physicalDirectory(registry)) {
    for (const name of readdirSync(registry)) {
      const privateDir = join(registry, name);
      if (!physicalDirectory(privateDir) || !matches(privateDir)) continue;
      const gitLink = line(join(privateDir, "gitdir"));
      if (!gitLink) throw new Error(unavailable);
      const marker = resolve(privateDir, gitLink);
      if (basename(marker) !== ".git") throw new Error(unavailable);
      const dir = dirname(marker);
      if (!physicalDirectory(dir) || attachedWorktree(common, dir) !== privateDir)
        throw new Error(unavailable);
      return result(dir, privateDir);
    }
  }
  throw new Error(unavailable);
}
