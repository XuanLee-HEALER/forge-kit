import type { Action } from "../workbench/instance-actions";
import { verificationDirectory } from "../workbench/instance-verification";
import {
  observeVerificationInput,
  type FileVersion,
} from "../verification-runtime/execution/verification-launch";
import { verificationActionBindings } from "./verification-action-bindings";
import {
  recheckProgramWitness,
  verificationProgramRoots,
  verificationProgramWitness,
  type VerificationProgramScope,
} from "../verification-runtime/execution/verification-program-witness";

interface Invocation {
  argv: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

/** Lock a prepare or stage program and its declared inputs before receipt lookup or a standalone launch. */
export function bindVerificationAction(
  scope: VerificationProgramScope,
  action: Action,
  invocation: Invocation,
  roots = verificationProgramRoots(scope),
  directory = verificationDirectory(scope.root, scope.repo, action.cwd, scope.repos),
) {
  const { root, head, selectedDir, checkout } = scope;
  const binding = verificationActionBindings(root, head, action, invocation.argv, directory, selectedDir);

  function observe(command: Invocation, currentRoots: string[]) {
    const inputs: FileVersion[] = [];
    binding.check(checkout, (path, verify, checkoutRelative) => {
      observeVerificationInput(inputs, path, verify);
      if (scope.isolatedTree && checkoutRelative !== undefined)
        inputs[inputs.length - 1].checkoutRelative = checkoutRelative;
    });
    return verificationProgramWitness(scope, currentRoots, { ...command, inputs, target: directory.target });
  }
  const expected = observe(invocation, roots);
  return {
    key: expected.key,
    /** Recheck the command using its final invocation instead of trusting preflight resolution. */
    launch(command = invocation, currentRoots = verificationProgramRoots(scope)) {
      if (JSON.stringify(command.argv) !== JSON.stringify(invocation.argv))
        throw new Error("Verification command changed during this run: " + invocation.argv[0]);
      return recheckProgramWitness(expected.launch, observe(command, currentRoots).launch);
    },
  };
}
