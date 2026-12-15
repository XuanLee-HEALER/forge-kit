import { realpathSync } from "node:fs";
import { localPath } from "../../shared/local-files";
import { verificationStageCwd, type resolveInstance } from "../../workbench/instance";
import { verificationPreparationWitness } from "../../workbench/workflow-config";
import { checkVerificationCheckout, type VerificationCheckout } from "../isolation/verification-checkout";
import type { CheckoutGitlink } from "../isolation/verification-gitlinks";
import type { VerificationRun } from "./verification-run";

/** Preflight all inputs before executing the ordered isolated preparation under the verification journal. */
export function executeVerificationPreparation(
  run: VerificationRun,
  config: ReturnType<typeof resolveInstance>,
  prepare: string[],
  checkout: VerificationCheckout,
  checkoutGitlinks: CheckoutGitlink[],
  timeoutMs: number,
  offline: boolean,
) {
  const { root, snap, schedule } = run;
  const { dir, baseEnv } = checkout;
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    FORGE_VERIFY_CHECKOUT: dir,
    FORGE_VERIFY_SHA: snap.head,
    FORGE_VERIFY_ENVIRONMENT: "isolated",
    ...(offline && { FORGE_VERIFY_OFFLINE: "1" }),
  };
  /** Resolve each configured cwd against this checkout and identify it on failure. */
  function directory(id: string) {
    const { cwd } = config.actions.get(id)!.value;
    try {
      return verificationStageCwd(root, snap.repo, dir, cwd, config.repos);
    } catch (error) {
      throw new Error(
        `Repository "${snap.repo}", prepare action "${id}", extensions.actions.${id}.cwd: ${(error as Error).message}`,
      );
    }
  }

  run.phase = "prepare preflight";
  schedule?.checkpoint();
  const directories = prepare.map(directory);
  const inputs = verificationPreparationWitness(root, snap.repo, snap.head, config, dir, prepare, "isolated");
  for (const [index, id] of prepare.entries()) {
    const { program } = inputs[index];
    if (!program) continue;
    const argv = config.actions.get(id)!.value.argv;
    const selected = Bun.which(argv[0], { cwd: directories[index], PATH: env.PATH });
    const expected = program.target === "checkout" ? localPath(dir, program.path) : program.resolved;
    if (!selected || realpathSync(selected) !== realpathSync(expected))
      throw new Error(
        `Verification prepare action "${id}": program differs from the locked PATH: ${argv[0]}`,
      );
  }

  for (const [index, id] of prepare.entries()) {
    schedule?.checkpoint();
    const phase = "prepare " + id;
    run.phase = phase;
    const cwd = directory(id);
    const { argv } = config.actions.get(id)!.value;
    const { program } = inputs[index];
    const executable = program?.target === "checkout" ? localPath(dir, program.path) : program?.path;
    if (program?.target === "host" && realpathSync(program.path) !== program.resolved)
      throw new Error(
        `Verification prepare action "${id}": program differs from the locked PATH: ${argv[0]}`,
      );
    const command = executable ? [executable, ...argv.slice(1)] : argv;
    const { code, termination } = run.log(phase).run(command, cwd, env, timeoutMs);
    schedule?.checkpoint();
    if (code || termination)
      throw new Error(`Prepare action "${id}" failed (exit ${code})${termination ? ": " + termination : ""}`);
    checkVerificationCheckout(run, checkout, checkoutGitlinks, "isolated", phase + " integrity checks");
    run.finishLog(phase, false);
  }
}
