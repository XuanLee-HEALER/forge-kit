import {
  type GitRangeChange,
  gitRangePaths,
  isGitAncestor,
  readGitBlobPrefix,
  readGitBranchHead,
  readGitRangeChanges,
  resolveGitCommit,
} from "../../git/range-changes";
import { canonicalRepoPath } from "../../workbench/config";
import { installedInstance } from "../../workbench/workflow-config";
import { resolveTaskCheckout } from "../checkout";
import type { Ledger } from "../store";
import { reviewRolesForPaths } from "./review-policy";

const thresholds = { handwritten_files: 30, handwritten_lines: 1500 };
const maxSamples = 8;
const maxHeaderBytes = 8192;
const lockNames = new Set([
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "Cargo.lock",
  "go.sum",
  "go.work.sum",
  "Gemfile.lock",
  "Pipfile.lock",
  "poetry.lock",
  "pdm.lock",
  "uv.lock",
  "pylock.toml",
  "composer.lock",
]);
type Exclusion = "dependency_lock" | "generated_path" | "generated_header";
type ExcludedSample = { path: string; reason: Exclusion; old_path?: string; old_reason?: Exclusion };
type PlanOptions = { repo?: string; branch?: string; base?: string; head?: string };
type Stats = {
  total_files: number;
  excluded_files: number;
  excluded_samples: ExcludedSample[];
  excluded_omitted: number;
  handwritten_files: number;
  handwritten_added: number;
  handwritten_deleted: number;
  handwritten_lines: number;
  binary_files: number;
  handwritten_binary_files: number;
};

function emptyStats(): Stats {
  return {
    total_files: 0,
    excluded_files: 0,
    excluded_samples: [],
    excluded_omitted: 0,
    handwritten_files: 0,
    handwritten_added: 0,
    handwritten_deleted: 0,
    handwritten_lines: 0,
    binary_files: 0,
    handwritten_binary_files: 0,
  };
}

/** Check only the leading comment block, optionally after a shebang. */
function hasGeneratedHeader(prefix: Uint8Array) {
  const text = new TextDecoder().decode(prefix);
  if (text.includes("\0")) return false;
  let offset = text.startsWith("#!") ? text.indexOf("\n") + 1 || text.length : 0;
  const comments: string[] = [];
  while (offset < text.length) {
    const rest = text.slice(offset).trimStart();
    if (!rest) break;
    const endMarker = rest.startsWith("/*") ? "*/" : rest.startsWith("<!--") ? "-->" : null;
    if (endMarker) {
      const end = rest.indexOf(endMarker);
      if (end < 0) break;
      comments.push(rest.slice(0, end));
      offset = text.length - rest.length + end + endMarker.length;
      continue;
    }
    const line = /^(?:\/\/|#|--|;) ?[^\n]*(?:\n|$)/.exec(rest)?.[0];
    if (!line) break;
    comments.push(line);
    offset = text.length - rest.length + line.length;
  }
  const header = comments.join("\n");
  return (
    /\B@generated\b/i.test(header) ||
    (/\bDO NOT EDIT\b/i.test(header) && /\b(?:auto[- ]?generated|generated (?:by|from|with))\b/i.test(header))
  );
}

/** Require a known exclusion on every present side of a change. */
async function exclusions(dir: string, entries: GitRangeChange[]) {
  const blobMarkers = new Map<string, boolean>();
  async function reason(file: NonNullable<GitRangeChange["newFile"]>): Promise<Exclusion | undefined> {
    if (file.mode !== "100644" && file.mode !== "100755") return;
    const parts = file.path.split("/");
    const name = parts.pop()!;
    if (lockNames.has(name)) return "dependency_lock";
    if (
      parts.some((part) => part === "generated" || part === "__generated__") ||
      /\.(?:generated|gen)\..+$/.test(name)
    )
      return "generated_path";
    let generated = blobMarkers.get(file.oid);
    if (generated === undefined) {
      generated = hasGeneratedHeader(await readGitBlobPrefix(dir, file.oid, maxHeaderBytes));
      blobMarkers.set(file.oid, generated);
    }
    if (generated) return "generated_header";
  }

  const result = new Map<GitRangeChange, ExcludedSample>();
  for (const change of entries) {
    const { oldFile, newFile } = change;
    const oldReason = oldFile ? await reason(oldFile) : undefined;
    if (oldFile && !oldReason) continue;
    const newReason = newFile ? await reason(newFile) : undefined;
    if (newFile && !newReason) continue;
    const path = (newFile ?? oldFile)!.path;
    result.set(change, {
      path,
      reason: newReason ?? oldReason!,
      ...(oldFile && newFile && oldFile.path !== newFile.path
        ? { old_path: oldFile.path, old_reason: oldReason }
        : {}),
    });
  }
  return result;
}

function addChange(stats: Stats, change: GitRangeChange, excluded: ExcludedSample | undefined) {
  stats.total_files++;
  const { added, deleted } = change;
  if (added === null) stats.binary_files++;
  if (excluded) {
    stats.excluded_files++;
    if (stats.excluded_samples.length < maxSamples) stats.excluded_samples.push(excluded);
    else stats.excluded_omitted++;
    return;
  }
  stats.handwritten_files++;
  if (added === null || deleted === null) stats.handwritten_binary_files++;
  else {
    stats.handwritten_added += added;
    stats.handwritten_deleted += deleted;
    stats.handwritten_lines += added + deleted;
  }
}

/** Plan independent review from a unique mounted branch and an ordered range of fixed Git objects. */
export async function reviewPlan(ledger: Ledger, taskId: string, options: PlanOptions) {
  const task = ledger.getTask(taskId);
  if (!task) throw new Error("Unknown task: " + taskId);
  if (options.repo === "" || options.branch === "") throw new Error("Expected a nonempty repo or branch");
  const selectedRepo =
    options.repo === undefined ? undefined : canonicalRepoPath(ledger.workbenchRoot, options.repo);
  const candidates = ledger
    .getTaskRepos(taskId)
    .filter(
      ({ repo, branch }) =>
        (selectedRepo === undefined || repo === selectedRepo) &&
        (options.branch === undefined || branch === options.branch),
    );
  if (!candidates.length) throw new Error("No matching attached repo or branch for task " + taskId);
  if (candidates.length > 1) throw new Error("Ambiguous task attachment; select a repo and branch");
  const attachment = candidates[0];
  const { repo, branch, base_sha } = attachment;
  const { dir } = resolveTaskCheckout(ledger.workbenchRoot, attachment);
  const liveHead = readGitBranchHead(dir, branch);
  if (!base_sha) throw new Error("Missing task baseline for " + repo + ":" + branch);
  const baseline = resolveGitCommit(dir, base_sha);
  const base = options.base === undefined ? baseline : resolveGitCommit(dir, options.base);
  const head = options.head === undefined ? liveHead : resolveGitCommit(dir, options.head);
  if (!isGitAncestor(dir, baseline, liveHead))
    throw new Error("Task baseline is not an ancestor of the live branch HEAD");
  if (!isGitAncestor(dir, baseline, base))
    throw new Error("Review base is outside the task baseline ancestry");
  if (base === head) throw new Error("Empty review range: base and head are the same commit");
  if (!isGitAncestor(dir, base, head)) throw new Error("Review base must be an ancestor of head");
  if (!isGitAncestor(dir, head, liveHead)) throw new Error("Review head is outside the live branch ancestry");

  const entries = readGitRangeChanges(dir, base, head);
  if (!entries.length) throw new Error("Empty review range: no Git tree changes");
  const paths = gitRangePaths(entries);
  const settings = installedInstance(ledger.workbenchRoot)?.review?.value;
  const required_roles = [
    ...reviewRolesForPaths(settings, task.verification_depth, repo, paths).keys(),
  ].sort();
  const excluded = await exclusions(dir, entries);
  const totals = emptyStats();
  const groups = new Map<string, Stats>();
  const pathOf = (change: GitRangeChange) => (change.newPath ?? change.oldPath)!;
  entries.sort((a, b) => (pathOf(a) < pathOf(b) ? -1 : pathOf(a) > pathOf(b) ? 1 : 0));
  for (const change of entries) {
    const path = pathOf(change);
    const slash = path.indexOf("/");
    const group = slash < 0 ? "." : path.slice(0, slash);
    const stats = groups.get(group) ?? emptyStats();
    groups.set(group, stats);
    addChange(totals, change, excluded.get(change));
    addChange(stats, change, excluded.get(change));
  }
  const triggered = (Object.keys(thresholds) as (keyof typeof thresholds)[]).filter(
    (key) => totals[key] >= thresholds[key],
  );
  return {
    repo,
    branch,
    base,
    head,
    paths,
    ...totals,
    groups: [...groups.keys()].sort().map((group) => ({ group, ...groups.get(group)! })),
    tier: triggered.length ? "partitioned" : "standard",
    thresholds,
    triggered,
    required_roles,
  };
}

function statLines(stats: Stats) {
  const lines = [
    `Files: ${stats.total_files} total, ${stats.excluded_files} excluded, ${stats.handwritten_files} handwritten`,
    `Handwritten lines: +${stats.handwritten_added} -${stats.handwritten_deleted} (${stats.handwritten_lines} total)`,
    `Binary files (lines unavailable): ${stats.binary_files} total, ${stats.handwritten_binary_files} handwritten`,
  ];
  for (const { path, reason, old_path, old_reason } of stats.excluded_samples)
    lines.push(
      `Excluded: ${old_path ? `${JSON.stringify(old_path)} (${old_reason}) -> ` : ""}${JSON.stringify(path)} (${reason})`,
    );
  if (stats.excluded_omitted) lines.push(`Excluded paths omitted: ${stats.excluded_omitted}`);
  return lines;
}

/** Render the same range, scale, and policy decision as the structured review plan. */
export function formatReviewPlan(plan: Awaited<ReturnType<typeof reviewPlan>>) {
  return [
    `Repo: ${plan.repo}`,
    `Branch: ${plan.branch}`,
    `Base: ${plan.base}`,
    `Head: ${plan.head}`,
    ...statLines(plan),
    `Tier: ${plan.tier}`,
    `Thresholds: ${plan.thresholds.handwritten_files} handwritten files or ${plan.thresholds.handwritten_lines} handwritten lines`,
    `Triggered: ${plan.triggered.join(", ") || "none"}`,
    `Required roles: ${plan.required_roles.join(", ") || "none"}`,
    "Changed paths:",
    ...plan.paths.map((path) => "  " + JSON.stringify(path)),
    "Groups:",
    ...plan.groups.flatMap((group) => [
      "  " + JSON.stringify(group.group),
      ...statLines(group).map((line) => "    " + line),
    ]),
  ].join("\n");
}
