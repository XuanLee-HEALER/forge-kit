import type { WorkbenchConfig } from "../workbench/config";
import { writeTargets } from "./write-targets";
import { runGit } from "../git/git";
import { extractShellCommand, extractToolWorkdir, type CodexHookInput } from "../hook-protocol/hook-io";
import { activeSpecTaskIds } from "../ledger/spec/spec-state";
import { latestFreezeSeq, latestLockProjection, readPhysicalLock } from "../ledger/spec/spec-lock-snapshot";
import { withSpecReadScope } from "../ledger/spec/spec-read-scope";
import { readLedgerSchemaVersion, SCHEMA_VERSION } from "../ledger/base/schema-version";
import {
  coverageAtCheckout,
  excludedTestDirectories,
  ignorableTestPaths,
  ignoredCheckoutPaths,
  postFreezeTests,
} from "../ledger/spec/locked-test-membership";
import { Ledger } from "../ledger/store";
import { inspectShell } from "../command-analysis/shell-ast";
import { existsSync, lstatSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { canonicalizeMaybePath, matchesGlob } from "../shared/path";
import { relativePathWithin } from "../shared/fs-safe";

/** Index actual checkout roots by branch, returning null if the Git registry cannot be read. */
function registeredWorktreeRoots(repoRoot: string): Map<string, string[]> | null {
  const roots = new Map<string, string[]>();
  if (!existsSync(join(repoRoot, ".git"))) return roots;
  const listing = runGit(repoRoot, ["worktree", "list", "--porcelain", "-z"]);
  if (listing.code !== 0) return null;
  const branchPrefix = "branch refs/heads/";
  for (const record of listing.stdout.split("\0\0")) {
    const [worktree, ...fields] = record.split("\0");
    const ref = fields.find((field) => field.startsWith(branchPrefix));
    if (!worktree.startsWith("worktree ") || !ref) continue;
    const path = worktree.slice("worktree ".length);
    if (!existsSync(join(path, ".git"))) continue;
    const branch = ref.slice(branchPrefix.length);
    const branchRoots = roots.get(branch) ?? [];
    branchRoots.push(canonicalizeMaybePath(path));
    roots.set(branch, branchRoots);
  }
  return roots;
}

/**
 * Return the first frozen specification or test lock denial for the hook’s write targets.
 * Return null when no active lock applies. Ledger and path-check errors propagate.
 */
export function checkSpecAndTestLocks(
  workbenchRoot: string,
  input: CodexHookInput,
  cfg: WorkbenchConfig,
  commands = inspectShell(extractShellCommand(input) ?? "", extractToolWorkdir(input)),
  touchedFilePaths?: string[],
  directoryRemovals = new Set<string>(),
): string | null {
  if (!cfg.ledger.enabled) return null;
  const dbPath = join(workbenchRoot, ".workbench", "ledger", "ledger.sqlite");
  if (!existsSync(dbPath)) return null;

  const wbReal = canonicalizeMaybePath(workbenchRoot);
  const paths = touchedFilePaths ?? writeTargets(input, commands, directoryRemovals);
  if (!paths.length) return null;

  let ledger: Ledger | null = null;
  try {
    ledger = new Ledger(workbenchRoot, { readonly: true });
    const reader = ledger;
    return reader.db.transaction(() =>
      withSpecReadScope(() => checkLockSnapshot(reader, wbReal, paths, commands, directoryRemovals)),
    )();
  } finally {
    ledger?.closeDb();
  }
}

type LockRoot = {
  root: string;
  repo: string;
  branch: string;
  hasCoverage: boolean;
  isNew: (path: string) => boolean;
  mayIgnore: (path: string) => boolean;
};
type UnboundWorktreeMatcher = {
  worktreesDir: string;
  branch: string;
  repo: string;
};
type ResolvedLock = {
  task_id: string;
  hasAttachments: boolean;
  lockedSpecFiles: Array<{
    kind: "ssot" | "tech_spec" | "test_spec" | "scope" | "addendum";
    abs: string;
    rel: string;
  }>;
  lockedTestGlobs: string[];
  explicitRoots: LockRoot[];
  removalRoots: Set<string>;
  frozenTests: Record<string, string>;
  memberRoots: Array<{ root: string; repo: string }>;
  lockedKeys: string[];
  unboundWorktrees: UnboundWorktreeMatcher[];
};

/** Capture canonical attachments in ledger order, including open tasks without a freeze. */
function collectLockAttachments(reader: Ledger, wbReal: string) {
  const version = readLedgerSchemaVersion(reader.db);
  if (version === undefined || version > SCHEMA_VERSION) throw new Error("Unsupported newer ledger schema");
  const activeTasks = activeSpecTaskIds(reader).map(({ task_id }) => ({
    task_id,
    freezeSeq: latestFreezeSeq(reader, task_id),
  }));
  if (!activeTasks.some((task) => task.freezeSeq !== null)) return null;
  const tasks = activeTasks.map((task) => ({
    ...task,
    repos: reader.getTaskRepos(task.task_id).map((r) => {
      const repoRoot = canonicalizeMaybePath(resolve(wbReal, r.repo));
      return {
        ...r,
        repoRoot,
        root: r.worktree ? canonicalizeMaybePath(r.worktree) : repoRoot,
        worktreesDir: r.worktree ? null : canonicalizeMaybePath(resolve(wbReal, r.repo + ".worktrees")),
      };
    }),
  }));

  const allOpenBoundWorktrees = new Set<string>();
  for (const openTask of tasks) {
    for (const r of openTask.repos) {
      if (r.worktree) allOpenBoundWorktrees.add(r.root);
    }
  }
  return { tasks, allOpenBoundWorktrees };
}

type LockTask = NonNullable<ReturnType<typeof collectLockAttachments>>["tasks"][number];
type RegisteredRootsCache = Map<string, ReturnType<typeof registeredWorktreeRoots>>;

/** Read the active projection only after determining which attachments can cover the targets. */
function resolveTaskLock(
  reader: Ledger,
  wbReal: string,
  task: LockTask,
  paths: string[],
  directoryRemovals: Set<string>,
  registeredRootsByRepo: RegisteredRootsCache,
): ResolvedLock | null {
  if (task.freezeSeq === null) return null;
  const taskRepos = task.repos.filter((r) => {
    if (directoryRemovals.size) return true;
    return paths.some(
      (path) =>
        relativePathWithin(r.root, path) !== null ||
        (r.worktreesDir !== null && relativePathWithin(r.worktreesDir, path) !== null),
    );
  });
  const attachedRepos = task.repos.map((repo) => repo.repo);
  const latest = latestLockProjection(reader, task.task_id, task.freezeSeq, attachedRepos);
  const projection = latest.projection;
  if (projection && !projection.absorbed && !directoryRemovals.size) {
    const specFiles = ["ssot", "tech_spec", "test_spec", "scope", "addendum"].flatMap((kind) => {
      const rel =
        projection.files[kind] ??
        (kind === "addendum" && projection.files.ssot ? projection.spec_dir + "/addendum.md" : null);
      return rel ? [canonicalizeMaybePath(resolve(wbReal, rel))] : [];
    });
    const matches = (rel: string) => projection.locked_test_globs.some((g) => matchesGlob(rel, g));
    const possible = paths.some((path) => {
      if (specFiles.some((file) => path === file || file.startsWith(path + "/"))) return true;
      if (!projection.locked_test_globs.length) return false;
      if (!task.repos.length) {
        const rel = relativePathWithin(wbReal, path);
        return !!rel && !rel.startsWith("..") && matches(rel);
      }
      return taskRepos.some((r) => {
        const rel = relativePathWithin(r.root, path);
        if (
          rel !== null &&
          (Object.hasOwn(projection.locked_test_files, r.repo + "/" + rel) || (!!rel && matches(rel)))
        )
          return true;
        if (!r.worktreesDir) return false;
        const sub = relativePathWithin(r.worktreesDir, path);
        if (!sub) return false;
        // A canonical worktree can have a different physical root. Defer to the original branch check.
        return true;
      });
    });
    if (!possible) return null;
  }
  const st = readPhysicalLock(reader, task.task_id, latest, attachedRepos);
  const scopes = new Set(st.state === "AMENDED" ? st.amend_scopes : []);
  const unlockedSsot = scopes.has("requirement") || scopes.has("invariant");
  const unlockedAddendum = scopes.has("addendum");
  const unlockedTech = unlockedSsot || scopes.has("tech_spec") || unlockedAddendum;
  const unlockedTest = unlockedSsot || scopes.has("test_spec") || unlockedAddendum;

  const lockedSpecFiles: ResolvedLock["lockedSpecFiles"] = [];
  for (const kind of ["ssot", "tech_spec", "test_spec", "scope", "addendum"] as const) {
    if (
      (!st.files?.[kind] && !(kind === "addendum" && st.files?.ssot && st.spec_dir)) ||
      {
        ssot: unlockedSsot,
        tech_spec: unlockedTech,
        test_spec: unlockedTest,
        scope: unlockedSsot,
        addendum: unlockedAddendum,
      }[kind]
    )
      continue;
    const rel = st.files?.[kind] ?? st.spec_dir + "/addendum.md";
    lockedSpecFiles.push({ kind, rel, abs: canonicalizeMaybePath(resolve(wbReal, rel)) });
  }
  const explicitRoots: LockRoot[] = [];
  const removalRoots = new Set<string>();
  const coverage = st.coverage;
  const lockedTestGlobs = scopes.has("test_spec") || scopes.has("invariant") ? [] : st.locked_test_globs;
  const lockedKeys = Object.keys(st.locked_test_files);
  const memberRoots: ResolvedLock["memberRoots"] = [];
  const unboundWorktrees: UnboundWorktreeMatcher[] = [];
  for (const r of taskRepos) {
    const { repoRoot, root } = r;
    const scope = coverageAtCheckout(coverage, r.repo, r.branch, root);
    const mayIgnore = ignorableTestPaths(lockedTestGlobs, r.repo, st.locked_test_files);
    explicitRoots.push({
      root,
      repo: r.repo,
      branch: r.branch,
      hasCoverage: scope !== undefined,
      isNew: postFreezeTests(scope, st.locked_test_files, lockedTestGlobs),
      mayIgnore,
    });
    const roots = new Set([root]);
    if (directoryRemovals.size && lockedTestGlobs.length) {
      let registeredRoots = registeredRootsByRepo.get(repoRoot);
      if (registeredRoots === undefined) {
        registeredRoots = registeredWorktreeRoots(repoRoot);
        registeredRootsByRepo.set(repoRoot, registeredRoots);
      }
      for (const checkout of registeredRoots?.get(r.branch) ?? []) {
        if (checkout === root) continue;
        roots.add(checkout);
        removalRoots.add(checkout);
      }
    }
    if (directoryRemovals.size)
      for (const checkout of roots) memberRoots.push({ root: checkout, repo: r.repo });
    if (r.worktreesDir) {
      unboundWorktrees.push({
        worktreesDir: r.worktreesDir,
        branch: r.branch,
        repo: r.repo,
      });
    }
  }
  explicitRoots.sort((a, b) => b.root.length - a.root.length);

  return {
    task_id: st.task_id,
    hasAttachments: task.repos.length > 0,
    lockedSpecFiles,
    lockedTestGlobs,
    explicitRoots,
    removalRoots,
    frozenTests: st.locked_test_files,
    memberRoots,
    lockedKeys,
    unboundWorktrees,
  };
}

/** Resolve applicable locks and preserve unknown registries for fail-closed matching. */
function resolveLocks(
  reader: Ledger,
  wbReal: string,
  tasks: LockTask[],
  paths: string[],
  directoryRemovals: Set<string>,
) {
  const registeredRootsByRepo: RegisteredRootsCache = new Map();
  const resolvedLocks: ResolvedLock[] = [];
  for (const task of tasks) {
    const lock = resolveTaskLock(reader, wbReal, task, paths, directoryRemovals, registeredRootsByRepo);
    if (lock) resolvedLocks.push(lock);
  }
  let worktreeRegistryUnavailable = false;
  for (const registeredRoots of registeredRootsByRepo.values()) {
    if (!registeredRoots) worktreeRegistryUnavailable = true;
  }
  return { resolvedLocks, worktreeRegistryUnavailable };
}

function checkLockSnapshot(
  reader: Ledger,
  wbReal: string,
  paths: string[],
  commands: ReturnType<typeof inspectShell>,
  directoryRemovals: Set<string>,
): string | null {
  const attachments = collectLockAttachments(reader, wbReal);
  if (!attachments) return null;
  const { tasks, allOpenBoundWorktrees } = attachments;
  const { resolvedLocks, worktreeRegistryUnavailable } = resolveLocks(
    reader,
    wbReal,
    tasks,
    paths,
    directoryRemovals,
  );
  return matchLockedPaths(
    resolvedLocks,
    wbReal,
    paths,
    commands,
    directoryRemovals,
    allOpenBoundWorktrees,
    worktreeRegistryUnavailable,
  );
}

/** Match locks in target order with branch and ignore caches shared across all targets. */
function matchLockedPaths(
  resolvedLocks: ResolvedLock[],
  wbReal: string,
  paths: string[],
  commands: ReturnType<typeof inspectShell>,
  directoryRemovals: Set<string>,
  allOpenBoundWorktrees: Set<string>,
  worktreeRegistryUnavailable: boolean,
): string | null {
  const wtBranchCache = new Map<string, string | null>();
  const getWorktreeBranch = (wtRoot: string): string | null => {
    if (wtBranchCache.has(wtRoot)) return wtBranchCache.get(wtRoot)!;
    const res = runGit(wtRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
    const b = res.code === 0 ? res.stdout.trim() : null;
    wtBranchCache.set(wtRoot, b);
    return b;
  };

  const ignoreCache = new Map<string, Map<string, boolean | null>>();
  /** Use the nearest Git root inside the locked checkout and cache each indexed ignore decision. */
  const ignoredTarget = (root: string, target: string): boolean | null => {
    for (let dir = dirname(target); relativePathWithin(root, dir) !== null; dir = dirname(dir)) {
      if (existsSync(join(dir, ".git"))) {
        const path = relative(dir, target);
        const decisions = ignoreCache.get(dir) ?? new Map<string, boolean | null>();
        if (!ignoreCache.has(dir)) ignoreCache.set(dir, decisions);
        if (!decisions.has(path)) {
          const ignored = ignoredCheckoutPaths(dir, [path]);
          decisions.set(path, ignored ? ignored.has(path) : null);
        }
        return decisions.get(path)!;
      }
      if (dir === root) break;
    }
    return false;
  };

  /**
   * Protect frozen files and check their parent directories for subtree operations.
   * For removals, also follow a locked branch to its registered checkout.
   */
  const matchesLockedTest = (lock: ResolvedLock, absTarget: string): boolean => {
    const matches = (path: string) => lock.lockedTestGlobs.some((g) => matchesGlob(path, g));
    const removesDirectory = directoryRemovals.has(absTarget);
    if (removesDirectory) {
      if (
        lock.memberRoots.some(({ root, repo }) =>
          lock.lockedKeys.some(
            (key) =>
              key.startsWith(repo + "/") &&
              relativePathWithin(absTarget, join(root, key.slice(repo.length + 1))) !== null,
          ),
        )
      )
        return true;
      for (const root of lock.removalRoots) {
        const rel = relativePathWithin(root, absTarget);
        if (rel && matches(rel)) return true;
      }
    }
    if (!lock.hasAttachments) {
      const relFromWb = relativePathWithin(wbReal, absTarget);
      return !!relFromWb && !relFromWb.startsWith("..") && matches(relFromWb);
    }
    // Member keys and skipped-path hashes use native directory entry names.
    // Only matchesGlob applies the existing separator normalization.
    let matchedRoot = false;
    for (const { root, repo, branch, hasCoverage, isNew, mayIgnore } of lock.explicitRoots) {
      const rel = relativePathWithin(root, absTarget);
      if (rel === null) continue;
      matchedRoot = true;
      if (Object.hasOwn(lock.frozenTests, repo + "/" + rel)) return true;
      if (!rel || !matches(rel)) continue;
      if (!hasCoverage || !existsSync(join(root, ".git")) || getWorktreeBranch(root) !== branch) return true;
      const stat = lstatSync(absTarget, { throwIfNoEntry: false });
      // Removal candidates include ordinary unlinks. A missing subtree target stays protected.
      if (stat ? !stat.isFile() : removesDirectory) return true;
      if (isNew(rel)) continue;
      if (
        mayIgnore(rel) &&
        !rel.split("/").some((part) => excludedTestDirectories.has(part)) &&
        ignoredTarget(root, absTarget) === true
      )
        continue;
      return true;
    }
    if (matchedRoot) return false;
    for (const uw of lock.unboundWorktrees) {
      if (absTarget.startsWith(uw.worktreesDir + "/")) {
        const sub = relative(uw.worktreesDir, absTarget);
        const wtName = sub.split("/")[0];
        if (!wtName) continue;
        const wtRoot = canonicalizeMaybePath(join(uw.worktreesDir, wtName));
        if (allOpenBoundWorktrees.has(wtRoot)) continue;
        const b = getWorktreeBranch(wtRoot);
        if (b && b === uw.branch) {
          const rel = relative(wtRoot, absTarget);
          if (rel && (Object.hasOwn(lock.frozenTests, uw.repo + "/" + rel) || matches(rel))) return true;
          if (!removesDirectory) return false;
          const prefix = uw.repo + "/" + (rel ? rel + "/" : "");
          return lock.lockedKeys.some((key) => key.startsWith(prefix));
        }
      }
    }
    return false;
  };

  const amendTasks = new Set(
    commands.flatMap(({ prefix: { bin, args } }) =>
      bin === "forge" && args[0] === "ledger" && args[1] === "amend" && args[2] ? [args[2]] : [],
    ),
  );
  const amendHint = (id: string) =>
    amendTasks.has(id) ? "\n请先单独运行 amend，成功后再修改冻结文件。" : "";
  const matchLockedPath = (absTarget: string): string | null => {
    for (const lock of resolvedLocks) {
      for (const sf of lock.lockedSpecFiles) {
        if (absTarget === sf.abs || sf.abs.startsWith(absTarget + "/")) {
          const suggestedScope =
            sf.kind === "ssot" || sf.kind === "scope" ? "requirement|invariant" : sf.kind;
          return (
            `物理锁（冻结 Spec 保护）：任务 ${lock.task_id} 的 ${sf.rel} 处于周期冻结态，禁止直接修改。\n` +
            `如确需变更，请先经用户确认并执行 forge ledger amend ${lock.task_id} --scope ${suggestedScope} --reason "<变更原因>"` +
            amendHint(lock.task_id)
          );
        }
      }
      if (lock.lockedTestGlobs.length > 0) {
        if (matchesLockedTest(lock, absTarget)) {
          return (
            `物理锁（冻结测试防篡改）：任务 ${lock.task_id} 已锁定测试文件，实现/修 bug 阶段禁止私自修改测试断言迎合代码。\n` +
            `如确认是测试用例本身有误，请经用户确认后执行 forge ledger amend ${lock.task_id} --scope test_spec --reason "<原因>"` +
            amendHint(lock.task_id)
          );
        }
      }
    }
    return null;
  };

  for (const abs of paths) {
    const hit = matchLockedPath(abs);
    if (hit) return hit;
  }
  if (worktreeRegistryUnavailable) return "安全守卫（fail-closed）：无法核对冻结测试所在的 Git 工作树。";
  return null;
}
