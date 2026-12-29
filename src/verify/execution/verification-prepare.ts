import type { resolveInstance } from "../../workbench/instance";
import { prepareCommand } from "./verification-command-plan";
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
  const { schedule, execution } = run;
  for (const id of prepare) {
    schedule?.checkpoint();
    run.checkForbiddenPaths?.();
    const phase = "prepare " + id;
    run.phase = phase;
    const command = prepareCommand(run, config, checkout, id, offline);
    const launch = execution!.preparations.get(id)!.launch(command);
    const { argv, cwd, env } = command;
    const { code, termination } = run.log(phase).run(argv, cwd, env, timeoutMs, launch);
    schedule?.checkpoint();
    if (code || termination) {
      const hint =
        offline && code
          ? " Offline cache may be missing dependencies. Warm the cache or retry without --offline."
          : "";
      throw new Error(
        `Prepare action "${id}" failed (exit ${code})${termination ? ": " + termination : ""}` + hint,
      );
    }
    checkVerificationCheckout(run, checkout, checkoutGitlinks, "isolated", phase + " integrity checks");
    run.checkForbiddenPaths?.();
    run.finishLog(phase, false);
  }
}
