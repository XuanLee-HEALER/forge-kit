import {
  recheckProgramWitness,
  verificationProgramRoots,
  verificationProgramWitness,
  type VerificationProgramScope,
} from "../execution/verification-program-witness";
import { observeVerificationInput, type FileVersion } from "../execution/verification-launch";
import type { FailureParser } from "./failure-parser";

type DeclaredParser = Pick<FailureParser, "argv" | "cwd"> & { target: "checkout" | "instance" };
type ObserveInput = (path: string, verify: () => void, checkoutRelative?: string) => void;

/** Bind parser execution separately from its declaration, using only absolute parent PATH entries. */
export function bindFailureParser(
  scope: VerificationProgramScope,
  resolveParser: (observeInput: ObserveInput) => DeclaredParser,
  checkCommand: (argv: string[], cwd: string, executable: string) => void,
  roots = verificationProgramRoots(scope),
) {
  const env = { PATH: process.env.PATH };
  function observe(currentRoots: string[]) {
    const inputs: FileVersion[] = [];
    const parser = resolveParser((path, verify, checkoutRelative) => {
      observeVerificationInput(inputs, path, verify);
      if (scope.isolatedTree && checkoutRelative !== undefined)
        inputs[inputs.length - 1].checkoutRelative = checkoutRelative;
    });
    const witness = verificationProgramWitness(scope, currentRoots, { ...parser, env, inputs }, true);
    checkCommand(parser.argv, parser.cwd, witness.launch.selected.target);
    return { parser, ...witness };
  }
  const expected = observe(roots);
  return {
    ...expected.parser,
    launch: expected.launch,
    resolverPath: env.PATH,
    key: expected.key,
    /** Recover the launch only while the declaration, PATH candidate and file versions still match. */
    recheck(currentRoots = verificationProgramRoots(scope)) {
      const current = observe(currentRoots);
      recheckProgramWitness(expected.launch, current.launch);
      return { ...current.parser, launch: current.launch, resolverPath: env.PATH };
    },
  };
}
