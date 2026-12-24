import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { checkoutEnvironment, runGit, runProcess, type GitRunResult } from "../../git/git";
import {
  verificationStageCwd,
  type VerificationEnvironment,
  type resolveInstance,
} from "../../workbench/instance";
import { copyVerificationFixtures } from "./verification-fixtures";
import {
  checkoutLocalRevision,
  materializeGitlinks,
  recheckCheckoutGitlinks,
  snapshotCheckoutGitlinks,
  type CheckoutGitlink,
} from "./verification-gitlinks";
import { VerificationLog } from "../../verification-runtime/execution/verification-log";
import type { VerificationRun } from "../execution/verification-run";
import type { VerificationSchedule } from "../execution/verification-scheduling";
import { createTemporaryDirectory } from "./verification-temp";

export interface VerificationCheckout {
  dir: string;
  baseEnv: NodeJS.ProcessEnv;
  checkGit: (cwd: string, args: string[]) => GitRunResult;
  worktreeGitlinks?: CheckoutGitlink[];
}

/** Prepare fixtures and the selected checkout, leaving project preparation to the caller. */
export function prepareVerificationCheckout(
  run: VerificationRun,
  commonEnv: NodeJS.ProcessEnv,
  environment: VerificationEnvironment,
  timeoutMs: number,
  config: ReturnType<typeof resolveInstance> | undefined,
  stages: string[],
): VerificationCheckout {
  const { root, snap, schedule, logDir } = run;
  let dir = snap.dir;
  let baseEnv: NodeJS.ProcessEnv = { ...checkoutEnvironment(), ...commonEnv };
  run.phase = "fixture preparation";
  if (run.fixtureEnv?.length) {
    run.temporary ??= createTemporaryDirectory(snap.dir);
    run.fixtures = copyVerificationFixtures(run.temporary, run.fixtureEnv);
  }
  schedule?.checkpoint();

  /** Check each configured stage's directory projection before executing project commands. */
  function checkStageDirectories() {
    if (config)
      for (const id of stages) {
        const stage = config.stages.get(id)!;
        const action = config.actions.get(stage.value.action)!;
        try {
          verificationStageCwd(root, snap.repo, dir, action.value.cwd, config.repos);
        } catch (error) {
          throw new Error(
            `Repository "${snap.repo}", verification stage "${id}", extensions.actions.${action.id}.cwd: ${(error as Error).message}`,
          );
        }
      }
  }

  /** Run quiet checkout operations under the lease supervisor and retain their failure diagnostics. */
  function prepareGit(argv: string[], cwd: string, env: NodeJS.ProcessEnv, current: VerificationSchedule) {
    const journal = new VerificationLog(logDir!, current.lease);
    try {
      const { code, termination } = journal.run(argv, cwd, env, timeoutMs);
      current.checkpoint();
      const output: Buffer[] = [];
      if (code) journal.read(0, (chunk) => output.push(Buffer.from(chunk)));
      return { code, stdout: "", stderr: Buffer.concat(output).toString().trimEnd() || termination };
    } finally {
      journal.dispose();
    }
  }
  /** Run isolated Git with a constrained environment, journaling failures at the active phase. */
  function isolatedGit(cwd: string, args: string[]) {
    schedule?.checkpoint();
    const argv = ["git", "-c", "core.hooksPath=/dev/null", ...args];
    const env = {
      ...baseEnv,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_ALLOW_PROTOCOL: "file",
      GIT_NO_LAZY_FETCH: "1",
      GIT_NO_REPLACE_OBJECTS: "1",
    };
    // The checkout commands are quiet and only their status and diagnostics
    // are consumed. Keep structured metadata output on the direct Git path.
    const preparesCheckout = args[0] === "init" || args[0] === "fetch" || args[0] === "checkout";
    const result =
      schedule && preparesCheckout
        ? prepareGit(argv, cwd, env, schedule)
        : runProcess(argv, { cwd, timeoutMs, env });
    schedule?.checkpoint();
    if (result.code) run.log(run.phase).note(result.stdout + "\n" + result.stderr);
    return result;
  }
  /** Check the original worktree revision and keep the lease current around Git calls. */
  function worktreeGit(cwd: string, args: string[]) {
    schedule?.checkpoint();
    const result = runGit(cwd, ["--no-replace-objects", ...args]);
    schedule?.checkpoint();
    return result;
  }
  if (environment === "isolated") {
    run.phase = "checkout preparation";
    run.temporary ??= createTemporaryDirectory(snap.dir);
    dir = join(run.temporary, "checkout");
    const home = join(run.temporary, "home");
    mkdirSync(home, { mode: 0o700 });
    baseEnv = {
      PATH: process.env.PATH,
      LANG: process.env.LANG,
      HOME: home,
      TMPDIR: run.temporary,
      GIT_CONFIG_NOSYSTEM: "1",
      ...commonEnv,
    };
    mkdirSync(dir);
    checkoutLocalRevision(snap.dir, dir, snap.head, isolatedGit);
    run.phase = "gitlink preparation";
    materializeGitlinks(snap.dir, dir, snap.head, isolatedGit);
  }
  run.phase = "stage directory preflight";
  checkStageDirectories();
  const checkGit = environment === "isolated" ? isolatedGit : worktreeGit;
  run.phase = "checkout preflight";
  const worktreeGitlinks =
    environment === "worktree" ? snapshotCheckoutGitlinks(dir, snap.head, checkGit) : undefined;
  return { dir, baseEnv, checkGit, worktreeGitlinks };
}

/** Verify fixtures, revision, tracked inputs and gitlinks before publishing any result. */
export function checkVerificationCheckout(
  run: VerificationRun,
  { dir, checkGit }: VerificationCheckout,
  checkoutGitlinks: CheckoutGitlink[],
  environment: VerificationEnvironment,
  phase = "post-execution checks",
) {
  const { schedule, fixtures, snap } = run;
  run.phase = phase;
  schedule?.checkpoint();
  fixtures?.verify();
  const current = checkGit(dir, ["rev-parse", "HEAD"]);
  const changes = checkGit(dir, [
    "status",
    "--porcelain",
    "--untracked-files=no",
    "--ignore-submodules=untracked",
  ]);
  if (current.code || current.stdout.trim() !== snap.head || changes.code || changes.stdout)
    throw new Error("Verification changed the " + environment + " checkout revision or tracked inputs");
  recheckCheckoutGitlinks(dir, checkoutGitlinks, checkGit);
}
