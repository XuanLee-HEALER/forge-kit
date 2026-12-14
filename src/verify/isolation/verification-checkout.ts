import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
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
import { VerificationLog } from "../execution/verification-log";
import type { VerificationRun } from "../execution/verification-run";
import type { VerificationSchedule } from "../execution/verification-scheduling";
import { createTemporaryDirectory } from "./verification-temp";

export interface VerificationCheckout {
  dir: string;
  baseEnv: NodeJS.ProcessEnv;
  checkGit: (cwd: string, args: string[]) => GitRunResult;
  worktreeGitlinks?: CheckoutGitlink[];
}

/** Prepare fixtures, then checkout and dependencies, leaving final execution preflight to the caller. */
export function prepareVerificationCheckout(
  run: VerificationRun,
  commonEnv: NodeJS.ProcessEnv,
  environment: VerificationEnvironment,
  timeoutMs: number,
  offline: boolean,
  config: ReturnType<typeof resolveInstance> | undefined,
  stages: string[],
): VerificationCheckout {
  const { root, snap, schedule, logDir } = run;
  let dir = snap.dir;
  let baseEnv: NodeJS.ProcessEnv = { ...checkoutEnvironment(), ...commonEnv };
  run.phase = "fixture preparation";
  if (run.fixtureEnv?.length) {
    run.temporary = createTemporaryDirectory(snap.dir);
    run.fixtures = copyVerificationFixtures(run.temporary, run.fixtureEnv);
  }
  schedule?.checkpoint();

  /** Check each stage’s directory projection before any dependency installation. */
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
  /** Use the existing worktree Git path while checking lease ownership before and after the call. */
  function worktreeGit(cwd: string, args: string[]) {
    schedule?.checkpoint();
    const result = runGit(cwd, args);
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
  if (environment === "isolated") {
    run.phase = "dependency installation";
    if (["bun.lock", "bun.lockb"].some((lock) => existsSync(join(dir, lock)))) {
      const cache = process.env.BUN_INSTALL_CACHE_DIR;
      const installArgs = [process.execPath, "install", "--frozen-lockfile", "--ignore-scripts"];
      if (cache) installArgs.push("--cache-dir", resolve(cache), "--backend=copyfile");
      if (offline) installArgs.push("--offline");
      const install = run.log(run.phase).run(installArgs, dir, baseEnv, timeoutMs);
      schedule?.checkpoint();
      if (install.code)
        throw new Error("Cannot install locked verification dependencies (exit " + install.code + ")");
      run.finishLog(run.phase, false);
    } else if (
      !existsSync(join(dir, "node_modules")) &&
      ["package-lock.json", "pnpm-lock.yaml", "yarn.lock"].some((lock) => existsSync(join(dir, lock)))
    ) {
      throw new Error(
        "Isolated verification cannot install dependencies without a Bun lockfile; use environment: worktree with existing project dependencies and rerun without --isolated",
      );
    }
  }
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
) {
  const { schedule, fixtures, snap } = run;
  run.phase = "post-execution checks";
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
