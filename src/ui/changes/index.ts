import { posix } from "node:path";
import { isOid } from "../../git/git";
import { currentTaskCheckout } from "../../ledger/task-checkout/checkout";
import { pushBranchHead } from "../../git/push-refs";
import type { TaskReadAccess, TaskRepoRecord } from "../../ledger/base/types";
import { sha256Hex } from "../../shared/hash";
import { invalidRequest, notFound, UiError } from "../http/http-error";
import { changePath, type ChangeGit, GitReadUnavailable, withChangeGit } from "../http/readonly-git";
import { redactUiText, redactUiValue } from "../../instance-registry/response-redaction";
import { type ChangedFile, commitsFromGit, displayFile, filesFromGit } from "./catalog";
import { buildTaskFileMarks } from "./file-marks";
import { PatchCache } from "./patch-cache";
import { type PatchBody, patchBody } from "./patch";
import { checkedChangePath, withWorkingSnapshot } from "./working";

type Mode = "range" | "commit" | "working";
type Selection = {
  repo: string;
  branch: string;
  base_sha: string | null;
  head_sha: string | null;
  mode: Mode;
  commit: string | null;
  working_available: boolean;
  working_unavailable_reason: string | null;
};
const emptyTotals = { files: 0, added: 0, deleted: 0 };
const patchCache = new PatchCache<PatchBody>();
const cannotBind = "No verified checkout is on the attached branch.";
const shallowHistory = "Commit history is unavailable in the shallow Git repository.";

function describe(error: unknown, fallback: string) {
  return error instanceof GitReadUnavailable ? error.message : fallback;
}

/** Determine the active checkout through the same branch binding used by delivery readiness. */
function workingOptions(root: string, row: TaskRepoRecord) {
  try {
    return withChangeGit(root, row, (git) => {
      const candidate = currentTaskCheckout(root, row);
      return { ...candidate, config: git.workingConfig(candidate.dir) };
    });
  } catch (error) {
    return describe(error, cannotBind);
  }
}

function requireCommit(git: ChangeGit, oid: string | null, length: number) {
  if (
    !oid ||
    oid.length !== length ||
    !isOid(oid) ||
    git.objects({ kind: "commit", oid }).trim() !== "commit"
  )
    throw new GitReadUnavailable("The attached task version is unavailable locally.");
  return oid;
}

/** Refuse symlink diffs which point outside the authoritative committed tree. */
function verifyTreeLink(git: ChangeGit, oid: string, path: string) {
  let current = path;
  const visited = new Set<string>();
  for (;;) {
    const ancestors = [current];
    for (let parent = posix.dirname(current); parent !== "."; parent = posix.dirname(parent))
      ancestors.push(parent);
    const tree = git.objects({ kind: "tree", oid, paths: ancestors });
    const link = tree
      .split("\0")
      .find(
        (record) =>
          record.startsWith("120000 blob ") && ancestors.includes(record.slice(record.indexOf("\t") + 1)),
      );
    if (!link) return;
    const match = /^120000 blob ([a-f0-9]{40}(?:[a-f0-9]{24})?)\t([\s\S]+)$/.exec(link);
    if (!match || visited.has(current) || visited.size >= 16)
      throw notFound("The changed path could not be verified.");
    visited.add(current);
    const target = git.objects({ kind: "blob", oid: match[1] });
    if (/^(?:[/\\]|[a-z]:[/\\])/i.test(target) || target.includes("\0"))
      throw notFound("The changed path could not be verified.");
    current = posix.normalize(posix.join(posix.dirname(match[2]), target, current.slice(match[2].length)));
    if (current === ".") return;
    if (!changePath(current)) throw notFound("The changed path could not be verified.");
  }
}

/** Re-verify the displayed path inside the current scope before using it in argv or a cache key. */
function authorizeFile(
  git: ChangeGit,
  files: ChangedFile[],
  displayPath: string,
  revision: { base: string | null; head: string },
  checkout: string,
) {
  const matching = files.filter((file) => redactUiText(file.path) === displayPath);
  if (matching.length !== 1) throw notFound("The file is outside the selected change set or is ambiguous.");
  const file = matching[0];
  try {
    for (const path of new Set([file.path, file.old_path ?? file.path])) {
      checkedChangePath(checkout, path);
      if (revision.base) verifyTreeLink(git, revision.base, path);
      verifyTreeLink(git, revision.head, path);
    }
  } catch {
    throw notFound("The changed path could not be verified.");
  }
  return file;
}

function selectedFile(selection: Selection, file: ChangedFile | null) {
  return {
    repo: selection.repo,
    mode: selection.mode,
    base_sha: selection.base_sha,
    head_sha: selection.head_sha,
    commit: selection.commit,
    path: file?.path ?? null,
    old_path: file?.old_path ?? null,
    status: file?.status ?? null,
    binary: file?.binary ?? false,
    added: file?.added ?? null,
    deleted: file?.deleted ?? null,
  };
}

/** Provide the fixed, read-only Git catalog or one authorized patch for the current ledger task. */
export function gitChanges(ledger: TaskReadAccess, taskId: string, params: URLSearchParams, diff: boolean) {
  const task = ledger.getTask(taskId);
  if (!task) throw notFound();
  const mode = params.get("mode") ?? "range";
  const commit = params.get("commit");
  const requestedRepo = params.get("repo");
  const path = params.get("path");
  if (
    (mode !== "range" && mode !== "commit" && mode !== "working") ||
    (mode === "commit" ? !commit || !isOid(commit) : commit !== null) ||
    (diff ? !path || !changePath(path) : path !== null) ||
    (requestedRepo !== null && requestedRepo !== "." && !changePath(requestedRepo))
  )
    throw invalidRequest();

  const rows = ledger.getTaskRepos(taskId);
  const matches = rows.filter((row) => row.repo === requestedRepo);
  if ((requestedRepo !== null && matches.length !== 1) || (diff && rows.length === 0))
    throw notFound("The repository is not attached to the task.");
  const row = requestedRepo === null ? rows[0] : matches[0];
  const repos = rows.map(({ repo, branch }) => ({ repo, branch }));
  const task_id = taskId;
  if (!row)
    return redactUiValue({
      available: true,
      task_id,
      repos,
      selected: null,
      commits: [],
      files: [],
      totals: emptyTotals,
      warnings: [],
    });

  const root = ledger.workbenchRoot;
  const working = !diff || mode === "working" ? workingOptions(root, row) : cannotBind;
  const selected: Selection = {
    repo: row.repo,
    branch: row.branch,
    base_sha: null,
    head_sha: null,
    mode,
    commit,
    working_available: typeof working !== "string",
    working_unavailable_reason: typeof working === "string" ? working : null,
  };
  const warnings: string[] = [];
  const response = (available: boolean, commits: ReturnType<typeof commitsFromGit>, files: ChangedFile[]) => {
    const totals = files.reduce(
      (sum, file) => ({
        files: sum.files + 1,
        added: sum.added + (file.added ?? 0),
        deleted: sum.deleted + (file.deleted ?? 0),
      }),
      emptyTotals,
    );
    const marks = available ? buildTaskFileMarks(ledger, taskId, row.repo, warnings) : null;
    const display = redactUiValue({ available, task_id, repos, selected, totals, warnings }) as object;
    return { ...display, commits, files: marks ? files.map((file) => displayFile(file, marks)) : [] };
  };

  try {
    const result = withChangeGit(root, row, (git) => {
      const oidFormat = git.objects({ kind: "format" }).trim();
      if (oidFormat !== "sha1" && oidFormat !== "sha256")
        throw new GitReadUnavailable("The attached Git object format could not be verified.");
      const length = oidFormat === "sha256" ? 64 : 40;
      if (commit && commit.length !== length) throw invalidRequest();
      const active = task.status === "OPEN" || task.status === "HANDED_OFF";
      // Reuse readiness's exact branch lookup, including when the branch is not checked out.
      const attachedHead = row.head_sha ?? (active ? pushBranchHead(git.directory, row.branch) : null);
      const base = requireCommit(git, row.base_sha, length);
      const head = requireCommit(git, attachedHead, length);
      selected.base_sha = base;
      selected.head_sha = head;

      let commits: ReturnType<typeof commitsFromGit> = [];
      if (mode === "commit" || !diff) {
        if (git.hasShallowHistory()) {
          if (mode === "commit") throw new GitReadUnavailable(shallowHistory);
          warnings.push(shallowHistory);
        } else commits = commitsFromGit(git.objects({ kind: "history", base, head }), length);
      }
      const revision: { head: string; base: string | null } = { head, base };
      let checkout = git.directory;
      if (mode === "commit") {
        if (!commit || !commits.some(({ sha }) => sha === commit))
          throw invalidRequest("Choose a commit in the selected task range.");
        const parents = git.objects({ kind: "parent", oid: commit }).trim();
        revision.head = commit;
        revision.base = parents ? requireCommit(git, parents.split(" ")[0], length) : null;
      } else if (mode === "working") {
        if (typeof working === "string") throw new GitReadUnavailable(working);
        const current = currentTaskCheckout(root, row);
        if (current.head !== working.head || current.dir !== working.dir)
          throw new GitReadUnavailable("The attached checkout changed while starting the comparison.");
        checkout = current.dir;
        selected.head_sha = revision.head = current.head;
        revision.base = null;
      }

      const compare = (snapshot?: string) => {
        const stats = git.diff({ kind: "numstat", ...revision }, snapshot);
        const names = git.diff({ kind: "name-status", ...revision }, snapshot);
        const files = filesFromGit(stats.stdout, names.stdout);
        if (!diff || !path) return { commits, files };
        const file = authorizeFile(git, files, path, revision, checkout);
        const cacheKey =
          snapshot || file.binary
            ? undefined
            : sha256Hex(
                JSON.stringify([git.directory, base, head, mode, commit, file.path, git.patchInputs()]),
              );
        const cached = cacheKey ? patchCache.get(cacheKey) : undefined;
        let body: PatchBody = { hunks: [], truncated: false };
        if (cached) body = cached;
        else if (!file.binary) {
          const paths = file.old_path ? [file.old_path, file.path] : [file.path];
          const patch = git.diff({ kind: "patch", ...revision, paths }, snapshot);
          body = patch.truncated ? { hunks: [], truncated: true } : patchBody(patch.stdout, file);
        }
        return { file, body, cacheKey: !cached ? cacheKey : undefined };
      };
      if (mode !== "working" || typeof working === "string") return compare();
      const config = git.workingConfig(checkout);
      if (config !== working.config)
        throw new GitReadUnavailable("The working-tree settings changed while starting the comparison.");
      return withWorkingSnapshot(git, checkout, revision.head, config, compare);
    });
    if ("file" in result && result.file && result.body) {
      if (result.cacheKey) patchCache.set(result.cacheKey, result.body);
      if (result.body.truncated)
        warnings.push("The patch exceeds the 200 KiB or 5,000 line display limit. Its text is omitted.");
      const display = redactUiValue({
        available: true,
        ...selectedFile(selected, result.file),
        warnings,
      }) as object;
      return { ...display, ...result.body };
    }
    return response(true, result.commits ?? [], result.files ?? []);
  } catch (error) {
    if (error instanceof UiError) throw error;
    warnings.push(
      describe(error, "The attached Git repository or task versions could not be verified locally."),
    );
    if (mode === "working") {
      selected.working_available = false;
      selected.working_unavailable_reason = warnings[0];
    }
    if (diff)
      return redactUiValue({
        available: false,
        ...selectedFile(selected, null),
        hunks: [],
        truncated: false,
        warnings,
      });
    return response(false, [], []);
  }
}
