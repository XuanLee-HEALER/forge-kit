import {
  accessSync,
  constants,
  lstatSync,
  readdirSync,
  readlinkSync,
  readSync,
  realpathSync,
  type Stats,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isPathWithin, withBoundRegularFile } from "../shared/fs-safe";
import { matchesEntrySnapshot, withBoundDirectory } from "../shared/fs-safe-directory";
import { canonicalizeMaybePath, canonicalizeOsPath } from "../shared/path";
import { runGit } from "../git/git";
import { loadRunsCleanup, type RunsCleanup } from "../workbench/instance-runs-cleanup";
import type { LedgerReader } from "./types";

const MiB = 1024 ** 2;
const temporaryData = /\.(bin|raw|dat|tmp|ndarray|npy|parquet|arrow)$/i;
const receipt =
  /(?:^|[-_.])(?:receipts?|reports?|reviews?|evidence)(?:[-_.]|$)|\.(?:md|rst|log|jsonl?|txt|ya?ml|csv|xml|html|sha256|pdf|patch|diff)$/i;

/** Refuse linked roots, including a redirected workbench. Missing runs need no initialization. */
function runsDirectory(root: string) {
  const workbench = join(root, ".workbench");
  const dir = join(workbench, "runs");
  const rootStat = lstatSync(root);
  if (!rootStat.isDirectory()) throw new Error("Unsafe workbench directory");
  const workbenchStat = lstatSync(workbench);
  if (!workbenchStat.isDirectory() || workbenchStat.dev !== rootStat.dev)
    throw new Error("Unsafe workbench directory");
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (stat && (!stat.isDirectory() || stat.dev !== workbenchStat.dev))
    throw new Error("Unsafe runs directory");
  return stat ? dir : undefined;
}

/** Require Git’s initial clone reflog entry. An initialized repository can also have remotes. */
function independentClone(path: string, device: number) {
  const git = join(path, ".git");
  const config = join(git, "config");
  const sameDevice = (entry: string) => {
    const stat = lstatSync(entry, { throwIfNoEntry: false });
    return stat?.dev === device ? stat : undefined;
  };
  if (
    !sameDevice(git)?.isDirectory() ||
    lstatSync(join(git, "worktrees"), { throwIfNoEntry: false }) ||
    !sameDevice(join(git, "HEAD"))?.isFile() ||
    !sameDevice(join(git, "objects"))?.isDirectory() ||
    !sameDevice(join(git, "logs"))?.isDirectory() ||
    !sameDevice(config)?.isFile()
  )
    return false;
  const log = join(git, "logs", "HEAD");
  const stat = sameDevice(log);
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

/**
 * Record lookup dependencies before dot-dot can discard them. Cleanup can still select safe
 * children of directory dependencies and must retain every symlink in the lookup.
 */
function protectReportLookup(raw: string, dir: string, entries: Set<string>, containers: Set<string>) {
  const absolute = isAbsolute(raw) ? raw : `${process.cwd()}/${raw}`;
  const parts = absolute.split("/").reverse();
  let parent = "/";
  let links = 0;
  while (parts.length) {
    const part = parts.pop();
    if (!part || part === ".") continue;
    if (part === "..") {
      parent = dirname(parent);
      continue;
    }
    const entry = join(parent, part);
    const stat = lstatSync(entry);
    if (stat.isSymbolicLink()) {
      // Bound expansion if a resolved path changes into a symlink cycle during lookup.
      if (++links > 40) throw new Error("Registered evidence path changed");
      if (isPathWithin(dir, entry)) entries.add(entry);
      const target = readlinkSync(entry);
      if (isAbsolute(target)) parent = "/";
      parts.push(...target.split("/").reverse());
    } else if (stat.isDirectory()) {
      parent = realpathSync.native(entry);
      if (isPathWithin(dir, parent)) containers.add(parent);
    }
  }
}

/**
 * Read newly appended evidence by indexed event id, retaining its registered and physical
 * names and any directory or symlink required to resolve the original path.
 */
function trackReports(ledger: LedgerReader, dir: string) {
  const entries = new Set<string>();
  const containers = new Set<string>();
  let checkedThrough = 0;
  const highWater = ledger.db.query<{ id: number | null }, []>("SELECT MAX(id) AS id FROM events");
  const reports = ledger.db.query<{ path: string }, [number, number]>(
    `SELECT DISTINCT json_extract(payload_json,'$.meta.report_path') AS path
     FROM events WHERE id > ? AND id <= ? AND json_valid(payload_json)
     AND json_type(payload_json,'$.meta.report_path') = 'text'`,
  );
  return {
    entries,
    containers,
    refresh() {
      const end = highWater.get()?.id ?? 0;
      if (end <= checkedThrough) return;
      for (const { path } of reports.all(checkedThrough, end)) {
        const bases = isAbsolute(path) ? [process.cwd()] : [process.cwd(), ledger.workbenchRoot];
        for (const base of bases) {
          const lexical = resolve(base, path);
          const physical = canonicalizeOsPath(base, path);
          const raw = isAbsolute(path) ? path : `${base}/${path}`;
          if (physical && (physical !== lexical || raw.split("/").includes("..")))
            protectReportLookup(raw, dir, entries, containers);
          for (const entry of [lexical, physical ?? canonicalizeMaybePath(lexical)]) {
            if (!isPathWithin(dir, entry)) continue;
            entries.add(entry);
            for (let parent = dirname(entry); isPathWithin(dir, parent); parent = dirname(parent))
              containers.add(parent);
          }
        }
      }
      checkedThrough = end;
    },
    protects(path: string) {
      if (containers.has(path)) return true;
      for (let entry = path; isPathWithin(dir, entry); entry = dirname(entry)) {
        if (entries.has(entry)) return true;
      }
      return false;
    },
  };
}

/** Global patterns apply to all tasks. Only explicitly configured attached repositories override the threshold. */
function taskRules(ledger: LedgerReader, task: string, config: RunsCleanup) {
  const select = new Set(config.extra_globs);
  const protect = new Set(config.protect_globs);
  let override: number | undefined;
  const attachments = Object.keys(config.repos).length ? ledger.getTaskRepos(task) : [];
  for (const { repo } of attachments) {
    if (!Object.hasOwn(config.repos, repo)) continue;
    const rules = config.repos[repo];
    if (rules.min_dir_mb !== undefined) override = Math.max(override ?? 0, rules.min_dir_mb);
    for (const glob of rules.extra_globs) select.add(glob);
    for (const glob of rules.protect_globs) protect.add(glob);
  }
  return {
    minimumBytes: (override ?? config.min_dir_mb) * MiB,
    select: Array.from(select, (glob) => new Bun.Glob(glob)),
    protect: Array.from(protect, (glob) => new Bun.Glob(glob)),
  };
}

type Candidate = { path: string; bytes: number; identity: Stats };
type Tree = {
  bytes: number;
  pureTemporary: boolean;
  hasHardProtection: boolean;
  hasLink: boolean;
  hasBuiltinCandidate: boolean;
};
type Scan = {
  taskRoot: string;
  device: number;
  rules: ReturnType<typeof taskRules>;
  reports: ReturnType<typeof trackReports>;
  snapshots: Map<string, Stats>;
  directorySizes: Map<string, number>;
  candidates: Candidate[];
  retained: string[];
  failed: string[];
};

/**
 * Scan one directory and collect candidates bottom-up. Built-in clone and dependency trees
 * suppress independent built-in selection below them. Explicit selection can still descend
 * into their safe children when the container itself must be retained.
 */
function scanDirectory(
  path: string,
  identity: Stats,
  scan: Scan,
  inherited: boolean,
  allowBuiltins: boolean,
): Tree {
  const { taskRoot, device, rules, reports, snapshots, directorySizes, candidates, retained, failed } = scan;
  const isTaskRoot = path === taskRoot;
  const local = relative(taskRoot, path);
  if (reports.entries.has(path)) {
    retained.push(path);
    return {
      bytes: 0,
      pureTemporary: false,
      hasHardProtection: true,
      hasLink: false,
      hasBuiltinCandidate: false,
    };
  }

  const names = readdirSync(path);
  directorySizes.set(path, names.length);
  const name = basename(path);
  const hasGit = names.includes(".git");
  const builtin =
    !isTaskRoot && allowBuiltins && (name === "node_modules" || (hasGit && independentClone(path, device)));
  const selected = !isTaskRoot && (inherited || rules.select.some((glob) => glob.match(local)));
  const tree = {
    bytes: 0,
    pureTemporary: !hasGit && !receipt.test(name),
    hasHardProtection: reports.containers.has(path),
    hasLink: false,
    hasBuiltinCandidate: false,
  };
  const candidateStart = candidates.length;
  const retainedStart = retained.length;
  const failureStart = failed.length;

  for (const child of names) {
    const entry = join(path, child);
    const childLocal = relative(taskRoot, entry);
    try {
      const stat = lstatSync(entry);
      if (stat.dev !== device) throw new Error("Cross-device entry");
      snapshots.set(entry, stat);
      const protectedEntry =
        (isTaskRoot && child === "memory.md") ||
        reports.entries.has(entry) ||
        rules.protect.some((glob) => glob.match(childLocal));
      if (protectedEntry) {
        if (!stat.isDirectory() && !stat.isFile() && !stat.isSymbolicLink()) throw new Error("Special file");
        tree.hasHardProtection = true;
        retained.push(entry);
      } else if (stat.isDirectory()) {
        const subtree = scanDirectory(
          entry,
          stat,
          scan,
          selected,
          allowBuiltins && !builtin && child !== ".git",
        );
        tree.bytes += subtree.bytes;
        tree.pureTemporary &&= subtree.pureTemporary;
        tree.hasHardProtection ||= subtree.hasHardProtection;
        tree.hasLink ||= subtree.hasLink;
        tree.hasBuiltinCandidate ||= subtree.hasBuiltinCandidate;
      } else if (stat.isFile()) {
        accessSync(entry, constants.R_OK);
        tree.bytes += stat.size;
        const temporary = !receipt.test(child) && temporaryData.test(child);
        if (selected || rules.select.some((glob) => glob.match(childLocal)))
          candidates.push({ path: entry, identity: stat, bytes: stat.size });
        else if ((isTaskRoot || (allowBuiltins && !builtin)) && (isTaskRoot || !temporary))
          retained.push(entry);
        tree.pureTemporary &&= temporary;
      } else if (stat.isSymbolicLink()) {
        tree.hasLink = true;
        tree.pureTemporary = false;
        if (selected || (allowBuiltins && !builtin) || rules.select.some((glob) => glob.match(childLocal)))
          retained.push(entry);
      } else {
        throw new Error("Special file");
      }
    } catch {
      failed.push(entry);
    }
  }

  // Keep the built-in threshold's bottom-up selection even when globs select extra entries.
  const pureCandidate =
    allowBuiltins && tree.pureTemporary && !tree.hasBuiltinCandidate && tree.bytes >= rules.minimumBytes;
  if (
    !isTaskRoot &&
    !tree.hasHardProtection &&
    failed.length === failureStart &&
    (builtin || (selected && !tree.hasLink) || pureCandidate)
  ) {
    tree.hasBuiltinCandidate ||= builtin || pureCandidate;
    candidates.length = candidateStart;
    retained.length = retainedStart;
    candidates.push({ path, identity, bytes: tree.bytes });
  } else if (!isTaskRoot && (allowBuiltins || selected || name === ".git" || tree.hasHardProtection)) {
    retained.splice(retainedStart, 0, path);
  }
  return tree;
}

/** Verify original ancestors by identity. Changes to unrelated siblings can update ancestor metadata. */
function recheckAncestors(root: string, path: string, snapshots: Scan["snapshots"]) {
  let current = root;
  const check = () => {
    const stat = lstatSync(current);
    const expected = snapshots.get(current);
    if (!expected || !stat.isDirectory() || stat.dev !== expected.dev || stat.ino !== expected.ino)
      throw new Error("Run ancestor changed");
  };
  check();
  for (const name of relative(root, dirname(path)).split("/")) {
    current = join(current, name);
    check();
  }
}

/** Reject updates before any unlink, including changes that preserve a tree's total logical bytes. */
function recheckContents(path: string, scan: Scan) {
  const stat = lstatSync(path);
  const expected = scan.snapshots.get(path);
  if (!expected || !matchesEntrySnapshot(stat, expected)) throw new Error("Candidate changed");
  if (stat.isFile()) accessSync(path, constants.R_OK);
  if (!stat.isDirectory()) return;
  const children = readdirSync(path);
  if (children.length !== scan.directorySizes.get(path)) throw new Error("Candidate contents changed");
  for (const child of children) recheckContents(join(path, child), scan);
}

/** Preview or delete disposable CLOSED-task entries using the scan's original identities. */
export function pruneHeavyRuns(ledger: LedgerReader, apply: boolean, taskIds?: string[]) {
  const selected = taskIds?.length ? new Set(taskIds) : undefined;
  if (selected) {
    const invalid: string[] = [];
    for (const taskId of selected) {
      const task = ledger.getTask(taskId);
      if (task?.status !== "CLOSED")
        invalid.push(`${JSON.stringify(taskId)} (${task?.status ?? "unknown task"})`);
    }
    if (invalid.length)
      throw new Error(`--task requires CLOSED tasks. Invalid task IDs: ${invalid.join(", ")}`);
  }

  const configuredRuns = runsDirectory(ledger.workbenchRoot);
  const config = loadRunsCleanup(ledger.workbenchRoot);
  const root = canonicalizeMaybePath(ledger.workbenchRoot);
  const dir = configuredRuns && join(root, ".workbench", "runs");
  const candidates: string[] = [],
    deleted: string[] = [],
    retained: string[] = [],
    failed: string[] = [];
  let estimated_bytes = 0,
    deleted_bytes = 0;
  if (dir) {
    const ancestors = new Map([root, dirname(dir), dir].map((path) => [path, lstatSync(path)]));
    const device = ancestors.get(dir)!.dev;
    const reports = trackReports(ledger, dir);
    reports.refresh();
    // Task IDs are ASCII and case-sensitive in the ledger. The volume may resolve aliases.
    const aliases = ledger.db.query<{ task_id: string }, [string]>(
      "SELECT task_id FROM tasks WHERE task_id = ? COLLATE NOCASE",
    );
    const hasSharedDirectory = (task: string, identity: Stats) => {
      const matchingIds = aliases.all(task);
      if (matchingIds.length < 2) return false;
      let owners = 0;
      for (const { task_id } of matchingIds) {
        const stat = task_id === task ? identity : lstatSync(join(dir, task_id), { throwIfNoEntry: false });
        if (stat?.isDirectory() && stat.dev === identity.dev && stat.ino === identity.ino) {
          owners++;
          if (owners === 2) return true;
        }
      }
      return false;
    };
    // Match exact entry names before touching any task directory. The volume may ignore case.
    for (const task of readdirSync(dir)) {
      if (selected && !selected.has(task)) continue;
      const path = join(dir, task);
      try {
        const identity = lstatSync(path);
        if (identity.isDirectory() && hasSharedDirectory(task, identity)) {
          retained.push(path);
          failed.push(path);
          continue;
        }
        if (ledger.getTask(task)?.status !== "CLOSED" || !identity.isDirectory()) {
          retained.push(path);
          continue;
        }
        if (identity.dev !== device) throw new Error("Cross-device task directory");
        if (reports.entries.has(dir)) {
          retained.push(path);
          continue;
        }
        const scan: Scan = {
          taskRoot: path,
          device,
          rules: taskRules(ledger, task, config),
          reports,
          snapshots: new Map(ancestors),
          directorySizes: new Map(),
          retained,
          failed,
          candidates: [],
        };
        scan.snapshots.set(path, identity);
        scanDirectory(path, identity, scan, false, true);
        for (const item of scan.candidates) {
          candidates.push(item.path);
          estimated_bytes += item.bytes;
          if (!apply) continue;
          try {
            if (ledger.getTask(task)?.status !== "CLOSED") throw new Error("Task changed");
            recheckAncestors(root, item.path, scan.snapshots);
            accessSync(dirname(item.path), constants.W_OK | constants.X_OK);
            withBoundDirectory(
              root,
              relative(root, dirname(item.path)).split("/"),
              (parent) => {
                recheckAncestors(root, item.path, scan.snapshots);
                recheckContents(item.path, scan);
                reports.refresh();
                if (reports.protects(item.path))
                  throw new Error("Candidate now protects registered evidence");
                if (hasSharedDirectory(task, identity)) {
                  if (!retained.includes(path)) retained.push(path);
                  throw new Error("Task directory is shared");
                }
                if (ledger.getTask(task)?.status !== "CLOSED") throw new Error("Task changed");
                const onDeleted = (bytes: number) => {
                  deleted_bytes += bytes;
                };
                if (item.identity.isDirectory())
                  parent.removeTree(basename(item.path), scan.snapshots, onDeleted);
                else parent.removeFile(basename(item.path), item.identity, onDeleted);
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

/** Measure logical bytes without using selection rules or following links. */
function measureTree(path: string, identity: Stats, device: number, failed: string[]): number {
  if (identity.dev !== device) throw new Error("Cross-device entry");
  if (identity.isFile()) return identity.size;
  if (identity.isSymbolicLink()) return 0;
  if (!identity.isDirectory()) throw new Error("Special file");
  let bytes = 0;
  for (const name of readdirSync(path)) {
    const child = join(path, name);
    try {
      bytes += measureTree(child, lstatSync(child), device, failed);
    } catch {
      failed.push(child);
    }
  }
  return bytes;
}

/** Measure logical file sizes across all tasks without following links or changing doctor status. */
export function runsWarning(ledger: LedgerReader, warnTotalMb = 1024) {
  try {
    const dir = runsDirectory(ledger.workbenchRoot);
    if (!dir) return;
    const device = lstatSync(dir).dev;
    let total = 0;
    const closed: { task: string; bytes: number }[] = [];
    const failed: string[] = [];
    for (const task of readdirSync(dir)) {
      const path = join(dir, task);
      try {
        const stat = lstatSync(path);
        const bytes = measureTree(path, stat, device, failed);
        total += bytes;
        if (stat.isDirectory() && ledger.getTask(task)?.status === "CLOSED") closed.push({ task, bytes });
      } catch {
        failed.push(path);
      }
    }
    if (total > warnTotalMb * MiB) {
      const top = closed
        .sort((a, b) => b.bytes - a.bytes)
        .slice(0, 5)
        .map(({ task, bytes }) => task + " (" + bytes + " bytes)");
      const threshold = warnTotalMb === 1024 ? "1 GiB" : `${warnTotalMb} MiB`;
      return `.workbench/runs exceeds ${threshold} (${total} bytes). Largest CLOSED tasks: ${top.join(", ") || "none"}. Preview: forge ledger prune --heavy-runs`;
    }
    if (failed.length) return "Incomplete .workbench/runs size scan";
  } catch {
    return "Cannot measure .workbench/runs safely";
  }
}
