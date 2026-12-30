import { realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { analyzeGitDrift, type GitDriftOptions } from "../git/drift";
import { DriftError, driftGit, validateDriftRevision } from "../git/drift-git";
import { isOid, withGitReadScope } from "../git/git";
import { Ledger } from "../ledger/store";
import { isPathWithin } from "../shared/fs-safe";
import { driftStageImpact } from "../verification-contracts/stage-inputs";
import { localPath, resolveVerificationForRepo, resolveVerificationInstance } from "../workbench/instance";
import { locateRepo } from "../workbench/locate-repo";

export interface GitDriftCliOptions extends Omit<GitDriftOptions, "taskBase"> {
  repo?: string;
  task?: string;
  profile?: string;
  json?: boolean;
  strict?: boolean;
}

/** Validate the registered primary path and resolve the invoking checkout, including linked worktrees. */
function chooseRepository(root: string, repos: string[], selected?: string) {
  const registered = new Set(repos);
  const cwd = realpathSync(process.cwd());
  const invalid = () => {
    throw new DriftError("Cannot select a registered Git drift repository; specify --repo");
  };
  const locate = (path: string) => {
    try {
      return withGitReadScope(
        {
          prepare: (_dir, _args, invocation) => invocation,
          run: (dir, args) => {
            // Avoid recursion through offlineGitInvocation's prepare hook; this scope leaves its argv intact.
            const result = driftGit(dir, args, "locate repository");
            return { code: result.code, stdout: result.text, stderr: "" };
          },
        },
        () => locateRepo(root, path, registered),
      );
    } catch {
      return invalid();
    }
  };
  const current = selected === undefined && cwd !== root ? locate(cwd) : undefined;
  const repo =
    selected ?? current?.repo ?? (cwd === root && registered.size === 1 ? [...registered][0] : undefined);
  if (!repo || !registered.has(repo) || isAbsolute(repo) || repo.split(/[\\/]/).includes(".."))
    return invalid();
  const primary = realpathSync(localPath(root, repo));
  if (!isPathWithin(root, primary) || resolve(root, repo) !== primary) return invalid();
  const primaryLocation = locate(primary);
  if (
    !primaryLocation ||
    primaryLocation.repo !== repo ||
    primaryLocation.checkoutDir !== primary ||
    primaryLocation.repoRoot !== primary
  )
    return invalid();
  if (current && (current.repoRoot !== primary || current.repo !== repo)) return invalid();
  return { repo, dir: current?.checkoutDir ?? primary };
}

/** Read only the specified task attachment, disallowing ambiguous or malformed base values. */
function readTaskBase(root: string, task: string, repo: string) {
  const ledger = new Ledger(root, { readonly: true });
  try {
    if (!ledger.getTask(task)) throw new DriftError("Git drift task does not exist");
    const attachments = ledger.getTaskRepos(task).filter((attachment) => attachment.repo === repo);
    if (!attachments.length) throw new DriftError("Git drift task has no matching repository attachment");
    const bases = new Set(attachments.map((attachment) => attachment.base_sha));
    if (bases.size !== 1 || (attachments.length > 1 && bases.has(null)))
      throw new DriftError("Git drift task baseline is ambiguous");
    const base = [...bases][0];
    if (base !== null && !isOid(base)) throw new DriftError("Git drift task baseline is invalid");
    return base ?? undefined;
  } finally {
    ledger.closeDb();
  }
}

/** Analyze local Git and stage metadata without writing a verification receipt or invoking actions. */
export function gitDriftCli(root: string, options: GitDriftCliOptions) {
  try {
    for (const [role, value] of Object.entries({
      repo: options.repo,
      task: options.task,
      profile: options.profile,
    })) {
      if (value !== undefined && (!value || value.startsWith("-") || /\p{Cc}/u.test(value)))
        throw new DriftError("Invalid Git drift " + role);
    }
    validateDriftRevision(options.ours, "ours");
    validateDriftRevision(options.target, "target");
    if (options.base !== undefined) validateDriftRevision(options.base, "base");
    const canonicalRoot = realpathSync(root);
    const config = resolveVerificationInstance(canonicalRoot);
    const { repo, dir } = chooseRepository(canonicalRoot, config.repos, options.repo);
    const settings = resolveVerificationForRepo(config, repo, options.profile);
    const result = analyzeGitDrift(dir, {
      ...options,
      taskBase:
        options.task === undefined ? undefined : () => readTaskBase(canonicalRoot, options.task!, repo),
    });
    const impact =
      result.verdict === "not_ancestor"
        ? { affected_stages: [], unaffected_stages: [] }
        : driftStageImpact(canonicalRoot, repo, config, settings, [
            ...result.conflict_files,
            ...result.overlap_files,
          ]);
    const output = { ...result, ...impact };
    if (options.json) console.log(JSON.stringify(output));
    else for (const [key, value] of Object.entries(output)) console.log(key + ": " + JSON.stringify(value));
    process.exitCode = options.strict && result.verdict !== "benign_drift" ? 2 : 0;
  } catch (error) {
    if (error instanceof DriftError) throw error;
    throw new DriftError("Git drift failed to read repository, configuration or task metadata");
  }
}
