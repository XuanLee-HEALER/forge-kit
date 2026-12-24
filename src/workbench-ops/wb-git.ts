import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { loadWorkbenchConfig } from "../workbench/config";
import { listWorkbenchRepos, runGit } from "../git/git";
import { repoOrigin } from "../git/remote";
import {
  defaultGitRef,
  keptGitBranches,
  queryOpenPrs,
  readGitRefs,
  readGitWorktrees,
  type OpenPr,
  type WorktreeInfo,
} from "./wb-git-probe";

export type { WorktreeInfo } from "./wb-git-probe";
export { sweepMergedBranches } from "./wb-git-sweep";

export interface RepoGitFact {
  repo: string;
  defaultBranch: string;
  branch: string | null;
  dirtyCount: number;
  worktrees: WorktreeInfo[];
  mergedLocal: Array<{ branch: string; date: string; inWorktree: boolean }>;
  mergedRemote: Array<{ branch: string; date: string; sha: string }>;
  prStatus: "ok" | "skipped" | "no-remote" | "unknown";
  prs?: OpenPr[] | null;
}

/** Report Git facts for registered repositories and optionally include unregistered checkouts and PRs. */
export function collectGitFacts(
  workbenchRoot: string,
  opts?: { withPrs?: boolean; onlyRepo?: string; includeUnregistered?: boolean },
): { at: string; repos: RepoGitFact[] } {
  const canonicalRoot = existsSync(workbenchRoot) ? realpathSync(workbenchRoot) : workbenchRoot;
  const cfg = loadWorkbenchConfig(canonicalRoot);
  const discovered = listWorkbenchRepos(canonicalRoot);
  // Strict scope: when `repos` is empty, only inspect discovered repos if explicitly opted in.
  const repoNames = opts?.includeUnregistered
    ? [...new Set([...cfg.repos, ...discovered])].filter((r) => existsSync(join(canonicalRoot, r, ".git")))
    : cfg.repos.filter((r) => existsSync(join(canonicalRoot, r, ".git")));

  const targets = opts?.onlyRepo ? repoNames.filter((r) => r === opts.onlyRepo) : repoNames;

  const out: RepoGitFact[] = [];
  for (const name of targets) {
    const repoPath = join(canonicalRoot, name);
    const headRef = defaultGitRef(repoPath);
    const defaultBranch = headRef.startsWith("origin/") ? headRef.slice("origin/".length) : headRef;
    const me = runGit(repoPath, ["config", "user.email"]).stdout.trim();
    const dirtyRaw = runGit(repoPath, ["status", "--porcelain"]).stdout.trim();
    const dirtyCount = dirtyRaw ? dirtyRaw.split("\n").length : 0;
    const wts = readGitWorktrees(canonicalRoot, repoPath) ?? [];
    const [mainWt, ...extraWts] = wts;
    const busyBranches = new Set(wts.map((w) => w.branch));
    const keep = keptGitBranches(defaultBranch, cfg.guard);
    const mergedLocal = (readGitRefs(repoPath, "refs/heads", headRef) ?? [])
      .map(({ ref, date }) => ({ branch: ref.slice("refs/heads/".length), date }))
      .filter(({ branch }) => !keep.has(branch))
      .map((branch) => ({ ...branch, inWorktree: busyBranches.has(branch.branch) }));
    const mergedRemote = (readGitRefs(repoPath, "refs/remotes/origin", headRef) ?? [])
      .filter(({ mail }) => me && mail === me)
      .map(({ ref, date, sha }) => ({ branch: ref.slice("refs/remotes/origin/".length), date, sha }))
      .filter(({ branch }) => !keep.has(branch));

    const item: RepoGitFact = {
      repo: name,
      defaultBranch,
      branch: mainWt?.branch ?? null,
      dirtyCount,
      worktrees: extraWts.map(({ path, relPath, branch, prunable }) => ({ path, relPath, branch, prunable })),
      mergedLocal,
      mergedRemote,
      prStatus: "skipped",
    };

    if (opts?.withPrs) {
      const originUrl = runGit(repoPath, ["remote", "get-url", "origin"]).stdout;
      const result = queryOpenPrs(repoPath, originUrl.includes("github.com") ? repoOrigin(repoPath) : null);
      item.prStatus = result.status;
      if (result.status !== "no-remote") item.prs = result.prs;
    }

    out.push(item);
  }

  return { at: new Date().toISOString(), repos: out };
}

/** Print the status summary with worktrees, merged branches, and PRs when available. */
export function printGitFacts(facts: { repos: RepoGitFact[] }): void {
  for (const r of facts.repos) {
    const bits: string[] = [];
    if (r.dirtyCount > 0) bits.push(`dirty ${r.dirtyCount}`);
    if (r.worktrees.length) bits.push(`worktree ${r.worktrees.length}`);
    if (r.mergedLocal.length) bits.push(`merged(local) ${r.mergedLocal.length}`);
    if (r.mergedRemote.length) bits.push(`merged(remote) ${r.mergedRemote.length}`);
    if (r.prStatus === "unknown") bits.push("PRs unknown");
    else if (r.prs?.length) bits.push(`open PR ${r.prs.length}`);
    console.log(
      `${r.repo} [${r.branch ?? "detached"}]  ${bits.join(", ") || "clean (no dirty files, no sweep candidates)"}`,
    );
    for (const w of r.worktrees) {
      console.log(`  wt  ${w.relPath}  (${w.branch ?? "detached"})${w.prunable ? "  [prunable]" : ""}`);
    }
    for (const b of r.mergedLocal) {
      console.log(`  merged local  ${b.branch}  ${b.date}${b.inWorktree ? "  [in worktree]" : ""}`);
    }
    for (const b of r.mergedRemote) {
      console.log(`  merged remote ${b.branch}  ${b.date}`);
    }
    for (const p of r.prs ?? []) {
      console.log(`  PR #${p.number} ${p.headRefName} -> ${p.baseRefName}  ${p.title}`);
    }
  }
}

/** Print the selected repository status as JSON or a human-readable summary. */
export function showGitStatus(
  root: string,
  values: { prs?: boolean; json?: boolean; repo?: string; allDiscovered?: boolean },
) {
  const facts = collectGitFacts(root, {
    withPrs: Boolean(values.prs),
    onlyRepo: values.repo,
    includeUnregistered: Boolean(values.allDiscovered),
  });
  if (values.json) console.log(JSON.stringify(facts, null, 2));
  else printGitFacts(facts);
}
