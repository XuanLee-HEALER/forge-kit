import { accessSync, constants, lstatSync, readdirSync, readSync, type Stats } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { withBoundRegularFile } from "../shared/fs-safe";
import { withBoundDirectory, type RemovalPlan } from "../shared/fs-safe-directory";
import { canonicalizeMaybePath } from "../shared/path";
import { runGit } from "../git/git";
import type { LedgerReader } from "./types";

const MiB = 1024 ** 2;
const temporaryData = /\.(bin|raw|dat|tmp|ndarray|npy|parquet|arrow)$/i;
const receipt =
  /(?:^|[-_.])(?:receipts?|reports?|reviews?|evidence)(?:[-_.]|$)|\.(?:md|rst|log|jsonl?|txt|ya?ml|csv|xml|html|sha256|pdf|patch|diff)$/i;
type Candidate = { path: string; bytes: number; identity: Stats };
type Scan = { bytes: number; protected: boolean; candidates: Candidate[]; retained: string[] };

/** Refuse linked roots, including a redirected workbench. Missing runs need no initialization. */
function runsDirectory(root: string) {
  const workbench = join(root, ".workbench");
  const dir = join(workbench, "runs");
  if (!lstatSync(workbench).isDirectory()) throw new Error("Unsafe workbench directory");
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new Error("Unsafe runs directory");
  return stat ? dir : undefined;
}

/** Require Git’s initial clone reflog entry. An initialized repository can also have remotes. */
function independentClone(path: string) {
  const git = join(path, ".git");
  const config = join(git, "config");
  if (
    !lstatSync(git).isDirectory() ||
    lstatSync(join(git, "worktrees"), { throwIfNoEntry: false }) ||
    !lstatSync(join(git, "HEAD"), { throwIfNoEntry: false })?.isFile() ||
    !lstatSync(join(git, "objects"), { throwIfNoEntry: false })?.isDirectory() ||
    !lstatSync(join(git, "logs"), { throwIfNoEntry: false })?.isDirectory() ||
    !lstatSync(config, { throwIfNoEntry: false })?.isFile()
  )
    return false;
  const log = join(git, "logs", "HEAD");
  const stat = lstatSync(log, { throwIfNoEntry: false });
  if (!stat?.isFile()) return false;
  const cloned = withBoundRegularFile(log, stat, (fd) => {
    const prefix = Buffer.alloc(4096);
    const size = readSync(fd, prefix, 0, prefix.length, 0);
    return /^0{40}(?:0{24})? [^\n\t]+\tclone: from ./.test(prefix.toString("utf8", 0, size));
  });
  return (
    cloned &&
    runGit(
      path,
      ["config", "--file", config, "--no-includes", "--name-only", "--get-regexp", "^remote[.].+[.]url$"],
      3000,
      true,
    ).code === 0
  );
}

/** Exclude recorded reports regardless of file extension, even inside disposable directories. */
function reportContainers(ledger: LedgerReader, dir: string) {
  const keep = new Set<string>();
  const rows = ledger.db
    .query<{ path: string }, []>(
      "SELECT DISTINCT json_extract(payload_json,'$.meta.report_path') AS path FROM events WHERE event_type='EVIDENCE_CAPTURED' AND json_valid(payload_json) AND json_type(payload_json,'$.meta.report_path')='text'",
    )
    .all();
  const base = canonicalizeMaybePath(dir);
  for (const { path } of rows) {
    for (
      let parent = dirname(canonicalizeMaybePath(path));
      parent.startsWith(base + "/");
      parent = dirname(parent)
    )
      keep.add(join(dir, relative(base, parent)));
  }
  return keep;
}

/** Walk each subtree once. A retained container still hands up its independent temporary children. */
function scan(
  path: string,
  device: number,
  mode: "task" | "child" | "size",
  failed: string[],
  keep?: ReadonlySet<string>,
  plan?: RemovalPlan,
): Scan {
  const result: Scan = { bytes: 0, protected: false, candidates: [], retained: [] };
  const identity = lstatSync(path);
  if (!identity.isDirectory() || identity.dev !== device) throw new Error("Unsafe directory");
  const entries = readdirSync(path);
  const hasGit = entries.includes(".git");
  const temporary =
    mode === "child" && (basename(path) === "node_modules" || (hasGit && independentClone(path)));
  const failures = failed.length;
  for (const name of entries) {
    const file = join(path, name);
    try {
      const stat = lstatSync(file);
      if (plan) {
        const { dev, ino, size, mtimeMs } = stat;
        plan.set(file, { dev, ino, size, mtimeMs });
      }
      if (stat.dev !== device) throw new Error("Cross-device entry");
      if (stat.isDirectory()) {
        const child = scan(
          file,
          device,
          mode === "size" || temporary || name === ".git" ? "size" : "child",
          failed,
          keep,
          plan,
        );
        result.bytes += child.bytes;
        if (mode === "size" || temporary) continue;
        result.protected ||= child.protected;
        for (const entry of child.candidates) result.candidates.push(entry);
        if (!child.candidates.some((c) => c.path === file)) result.retained.push(file);
        for (const retained of child.retained) result.retained.push(retained);
      } else {
        if (stat.isFile()) result.bytes += stat.size;
        else if (!stat.isSymbolicLink()) throw new Error("Special file");
        if (mode === "size" || temporary) continue;
        if (mode === "task" || !stat.isFile() || receipt.test(name) || !temporaryData.test(name)) {
          result.retained.push(file);
          result.protected = true;
        }
      }
    } catch {
      failed.push(file);
      result.protected = true;
    }
  }
  result.protected ||= hasGit || receipt.test(basename(path)) || failed.length !== failures;
  if (
    mode === "child" &&
    !keep?.has(path) &&
    failed.length === failures &&
    (temporary || (!result.protected && !result.candidates.length && result.bytes >= 256 * MiB))
  ) {
    result.retained = [];
    result.candidates.push({ path, identity, bytes: result.bytes });
  }
  return result;
}

/** Check every ancestor again before removal. Never follow a replacement symlink or switch devices. */
function recheck(root: string, candidate: Candidate) {
  let current = root;
  for (const name of relative(root, candidate.path).split("/")) {
    current = join(current, name);
    const stat = lstatSync(current);
    if (
      !stat.isDirectory() ||
      stat.dev !== candidate.identity.dev ||
      (current === candidate.path && stat.ino !== candidate.identity.ino)
    )
      throw new Error("Run changed");
  }
  const errors: string[] = [];
  const plan: RemovalPlan = new Map();
  plan.set(current, candidate.identity);
  const fresh = scan(current, candidate.identity.dev, "child", errors, undefined, plan);
  if (errors.length || fresh.bytes !== candidate.bytes || fresh.candidates[0]?.path !== current)
    throw new Error("Candidate changed");
  return plan;
}

/** Preview or delete disposable CLOSED-task subtrees, leaving ledger rows and retention policy intact. */
export function pruneHeavyRuns(ledger: LedgerReader, apply: boolean) {
  const root = canonicalizeMaybePath(ledger.workbenchRoot);
  const dir = runsDirectory(root);
  const candidates: string[] = [],
    deleted: string[] = [],
    retained: string[] = [],
    failed: string[] = [];
  let estimated_bytes = 0,
    deleted_bytes = 0;
  if (dir) {
    const device = lstatSync(dir).dev;
    const keep = reportContainers(ledger, dir);
    for (const task of readdirSync(dir)) {
      const path = join(dir, task);
      try {
        if (ledger.getTask(task)?.status !== "CLOSED" || !lstatSync(path).isDirectory()) {
          retained.push(path);
          continue;
        }
        const plan = scan(path, device, "task", failed, keep);
        for (const entry of plan.retained) retained.push(entry);
        for (const item of plan.candidates) {
          candidates.push(item.path);
          estimated_bytes += item.bytes;
          if (!apply) continue;
          try {
            const entries = recheck(root, item);
            accessSync(dirname(item.path), constants.W_OK | constants.X_OK);
            if (ledger.getTask(task)?.status !== "CLOSED") throw new Error("Task changed");
            withBoundDirectory(
              root,
              relative(root, dirname(item.path)).split("/"),
              (parent) => {
                parent.removeTree(basename(item.path), entries, (bytes) => {
                  deleted_bytes += bytes;
                });
              },
              false,
            );
            deleted.push(item.path);
          } catch {
            failed.push(item.path);
          }
        }
      } catch {
        failed.push(path);
      }
    }
  }
  const paths = (entries: string[]) => entries.map((path) => relative(root, path));
  return {
    apply,
    candidates: paths(candidates),
    retained: paths(retained),
    failed: paths(failed),
    deleted: paths(deleted),
    estimated_bytes,
    deleted_bytes,
  };
}

/** Measure logical file sizes across all tasks without following links or changing doctor status. */
export function runsWarning(ledger: LedgerReader) {
  try {
    const dir = runsDirectory(ledger.workbenchRoot);
    if (!dir) return;
    const device = lstatSync(dir).dev;
    let total = 0;
    const closed: { task: string; bytes: number }[] = [];
    const failed: string[] = [];
    for (const task of readdirSync(dir)) {
      const path = join(dir, task);
      const stat = lstatSync(path);
      if (stat.isFile()) total += stat.size;
      if (!stat.isDirectory() || stat.dev !== device) continue;
      const { bytes } = scan(path, device, "size", failed);
      total += bytes;
      if (ledger.getTask(task)?.status === "CLOSED") closed.push({ task, bytes });
    }
    if (total > 1024 * MiB) {
      const top = closed
        .sort((a, b) => b.bytes - a.bytes)
        .slice(0, 5)
        .map(({ task, bytes }) => task + " (" + bytes + " bytes)");
      return `.workbench/runs exceeds 1 GiB (${total} bytes). Largest CLOSED tasks: ${top.join(", ") || "none"}. Preview: forge ledger prune --heavy-runs`;
    }
    if (failed.length) return "Incomplete .workbench/runs size scan";
  } catch {
    return "Cannot measure .workbench/runs safely";
  }
}
