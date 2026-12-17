import { isAbsolute } from "node:path";
import { runGit } from "../../git/git";
import { failureParserCommandIssue, failureParserScript } from "../../shared/failure-parser-command";
import { relativePath } from "../../shared/local-files";
import { realpathSync, statSync } from "../../shared/read-observer";
import type { resolveInstance } from "../../workbench/instance";
import { verificationDirectory, verificationStageCwd } from "../../workbench/instance-verification";
import {
  verificationActionBindings,
  type VerificationInputObserver,
} from "../../workbench/verification-action-bindings";

/**
 * Bind parser declaration and inputs to the selected commit and instance bytes.
 * Resolve an execution cwd and verify its inputs without searching the caller's PATH.
 */
export function failureParserPolicy(
  root: string,
  repo: string,
  head: string,
  config: ReturnType<typeof resolveInstance>,
  id: string,
  selectedDir: string,
  digests?: Map<string, string>,
) {
  const action = config.actions.get(id)!.value;
  if (action.purpose !== "parse") throw new Error("Invalid failure parser action: " + id);
  const directory = verificationDirectory(root, repo, action.cwd, config.repos);
  const bound = verificationActionBindings(root, head, action, action.argv, directory, selectedDir, digests);
  const declaredScript = failureParserScript(action.argv);

  /** During execution, validate the actual program and require alias-discovered scripts to be pinned. */
  function checkCommand(argv: string[], cwd: string, executable: string) {
    const issue = failureParserCommandIssue(argv, action.inputs, cwd, executable);
    if (issue) throw new Error("Failure parser " + id + " " + issue);
    const script = failureParserScript(argv, executable);
    if (
      script &&
      script !== declaredScript &&
      (isAbsolute(script) || !action.inputs?.includes(relativePath(script)))
    )
      throw new Error("Failure parser " + id + " must declare its interpreter script in inputs");
  }

  return {
    policy: [id, action, bound.policy],
    checkCommand,
    /** Require the recorded HEAD, cwd and declared files before binding the execution program. */
    execution(executionDir: string, observe?: VerificationInputObserver) {
      const checkout = realpathSync(executionDir);
      const current = runGit(checkout, ["rev-parse", "--verify", "HEAD"], 10_000, true);
      if (current.code || current.stdout.trim() !== head)
        throw new Error("Failure parser execution checkout has a different HEAD");
      const cwd = verificationStageCwd(root, repo, checkout, action.cwd, config.repos);
      if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory() || realpathSync(cwd) !== cwd)
        throw new Error("Failure parser cwd has changed: " + action.cwd);
      return {
        argv: [...action.argv],
        cwd,
        target: directory.target,
        inputs: bound.check(checkout, observe),
      };
    },
  };
}
