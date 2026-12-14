import type { WorkbenchConfig } from "../workbench/config";
import { writeTargets } from "./write-targets";
import { runGit } from "../git/git";
import { extractShellCommand, extractToolWorkdir, type CodexHookInput } from "../hooks/hook-io";
import { activeSpecTaskIds, listActiveSpecLocks } from "../ledger/spec";
import { Ledger } from "../ledger/store";
import { inspectShell } from "../shared/shell-ast";
import { existsSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { canonicalizeMaybePath, matchesGlob } from "../shared/path";
import { relativePathWithin } from "../shared/fs-safe";

/**
 * Return the first frozen specification or test lock denial for the hook’s write targets.
 * Return null when no active lock applies. Ledger and path-check errors propagate.
 */
export function checkSpecAndTestLocks(
  workbenchRoot: string,
  input: CodexHookInput,
  cfg: WorkbenchConfig,
  commands = inspectShell(extractShellCommand(input) ?? "", extractToolWorkdir(input, null)),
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
    ledger = new Ledger(workbenchRoot);
    const activeLocks = listActiveSpecLocks(ledger, true);
    if (activeLocks.length === 0) return null;

    const allOpenBoundWorktrees = new Set<string>();
    for (const openTask of activeSpecTaskIds(ledger)) {
      for (const r of ledger.getTaskRepos(openTask.task_id)) {
        if (r.worktree) allOpenBoundWorktrees.add(canonicalizeMaybePath(r.worktree));
      }
    }

    type UnboundWorktreeMatcher = { worktreesDir: string; branch: string; repo: string };
    type ResolvedLock = {
      task_id: string;
      lockedSpecFiles: Array<{
        kind: "ssot" | "tech_spec" | "test_spec" | "scope";
        abs: string;
        rel: string;
      }>;
      lockedTestGlobs: string[];
      explicitRoots: string[];
      lockedFiles: string[];
      lockedKeys: string[];
      unboundWorktrees: UnboundWorktreeMatcher[];
    };

    const resolvedLocks: ResolvedLock[] = activeLocks.map((st) => {
      const scopes = new Set(st.state === "AMENDED" ? st.amend_scopes : []);
      const unlockedSsot = scopes.has("requirement") || scopes.has("invariant");
      const unlockedTech = unlockedSsot || scopes.has("tech_spec");
      const unlockedTest = unlockedSsot || scopes.has("test_spec");

      const lockedSpecFiles: ResolvedLock["lockedSpecFiles"] = [];
      for (const kind of ["ssot", "tech_spec", "test_spec", "scope"] as const) {
        if (
          !st.files?.[kind] ||
          { ssot: unlockedSsot, tech_spec: unlockedTech, test_spec: unlockedTest, scope: unlockedSsot }[kind]
        )
          continue;
        const rel = st.files[kind];
        lockedSpecFiles.push({ kind, rel, abs: canonicalizeMaybePath(resolve(wbReal, rel)) });
      }
      const taskRepos = ledger!.getTaskRepos(st.task_id);
      const explicitRoots: string[] = [];
      const lockedKeys = Object.keys(st.locked_test_files);
      const lockedFiles: string[] = [];
      const unboundWorktrees: UnboundWorktreeMatcher[] = [];
      for (const r of taskRepos) {
        const root = canonicalizeMaybePath(r.worktree ?? resolve(wbReal, r.repo));
        explicitRoots.push(root);
        for (const key of lockedKeys) {
          if (key.startsWith(r.repo + "/")) lockedFiles.push(join(root, key.slice(r.repo.length + 1)));
        }
        if (!r.worktree) {
          unboundWorktrees.push({
            worktreesDir: canonicalizeMaybePath(resolve(wbReal, `${r.repo}.worktrees`)),
            branch: r.branch,
            repo: r.repo,
          });
        }
      }
      explicitRoots.sort((a, b) => b.length - a.length);

      return {
        task_id: st.task_id,
        lockedSpecFiles,
        lockedTestGlobs: scopes.has("test_spec") || scopes.has("invariant") ? [] : st.locked_test_globs,
        explicitRoots,
        lockedFiles,
        lockedKeys,
        unboundWorktrees,
      };
    });

    const wtBranchCache = new Map<string, string | null>();
    const getWorktreeBranch = (wtRoot: string): string | null => {
      if (wtBranchCache.has(wtRoot)) return wtBranchCache.get(wtRoot)!;
      const res = runGit(wtRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
      const b = res.code === 0 ? res.stdout.trim() : null;
      wtBranchCache.set(wtRoot, b);
      return b;
    };

    /**
     * Protect frozen files and check their parent directories when rm targets them.
     * Use the workbench for unattached tasks and match unbound worktrees by branch.
     */
    const matchesLockedTest = (lock: ResolvedLock, absTarget: string): boolean => {
      const matches = (path: string) => lock.lockedTestGlobs.some((g) => matchesGlob(path, g));
      const removesDirectory = directoryRemovals.has(absTarget);
      if (removesDirectory && lock.lockedFiles.some((file) => file.startsWith(absTarget + "/"))) return true;
      if (lock.explicitRoots.length === 0 && lock.unboundWorktrees.length === 0) {
        const relFromWb = relativePathWithin(wbReal, absTarget)?.replace(/\\/g, "/");
        return !!relFromWb && !relFromWb.startsWith("..") && matches(relFromWb);
      }
      for (const rr of lock.explicitRoots) {
        if (absTarget === rr || absTarget.startsWith(rr + "/")) {
          const rel = relative(rr, absTarget).replace(/\\/g, "/");
          return !!rel && matches(rel);
        }
      }
      for (const uw of lock.unboundWorktrees) {
        if (absTarget.startsWith(uw.worktreesDir + "/")) {
          const sub = relative(uw.worktreesDir, absTarget).replace(/\\/g, "/");
          const wtName = sub.split("/")[0];
          if (!wtName) continue;
          const wtRoot = canonicalizeMaybePath(join(uw.worktreesDir, wtName));
          if (allOpenBoundWorktrees.has(wtRoot)) continue;
          const b = getWorktreeBranch(wtRoot);
          if (b && b === uw.branch) {
            const rel = relative(wtRoot, absTarget).replace(/\\/g, "/");
            if (rel && matches(rel)) return true;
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
  } finally {
    ledger?.closeDb();
  }

  return null;
}
