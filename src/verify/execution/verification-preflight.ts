import { join } from "node:path";
import { pinnedTreeFiles } from "../../git/pinned-tree";
import { localPath, relativePath } from "../../shared/local-files";
import { statSync } from "node:fs";
import { verificationDirectory, type resolveInstance } from "../../workbench/instance";
import { preflightVerificationFixtures } from "../isolation/verification-fixtures";

/** Structured input diagnostics retain the declared relative file names for the CLI projection. */
export class VerificationInputError extends Error {
  constructor(
    message: string,
    readonly relativeInputs: readonly string[],
  ) {
    super(message);
  }
}

/** Check selected inputs against the immutable commit and fixture requirements before acquiring a lease. */
export function preflightVerification(
  root: string,
  snap: { repo: string; dir: string; head: string },
  config: ReturnType<typeof resolveInstance> | undefined,
  stages: string[],
  prepare: string[],
  fixtureEnv: string[] = [],
) {
  const required = new Set<string>();
  const actionIds = new Set(prepare);
  for (const id of stages) {
    const stage = config!.stages.get(id)!.value;
    actionIds.add(stage.action);
    for (const name of stage.required_fixture_env ?? []) required.add(name);
  }

  const projectInputs = new Map<string, string[]>();
  const invalid: string[] = [];
  const relativeInputs = new Set<string>();
  for (const id of actionIds) {
    const action = config!.actions.get(id)!.value;
    for (const name of action.required_fixture_env ?? []) required.add(name);
    if (!action.inputs?.length) continue;
    for (const input of action.inputs) relativeInputs.add(input);
    const directory = (() => {
      try {
        return verificationDirectory(root, snap.repo, action.cwd, config!.repos);
      } catch (error) {
        throw new VerificationInputError(
          `Cannot resolve verification inputs for action "${id}": ${action.inputs!.join(", ")}\n` +
            (error instanceof Error ? error.message : String(error)),
          action.inputs!,
        );
      }
    })();
    for (const input of action.inputs) {
      const label = `action "${id}": ${input}`;
      if (directory.target === "checkout") {
        const path = join(directory.path, relativePath(input));
        const labels = projectInputs.get(path) ?? [];
        labels.push(label);
        projectInputs.set(path, labels);
      } else {
        try {
          const file = statSync(localPath(directory.path, input), { throwIfNoEntry: false });
          if (!file?.isFile() || !(file.mode & 0o444)) invalid.push(label);
        } catch {
          invalid.push(label);
        }
      }
    }
  }
  const entries = (() => {
    try {
      return pinnedTreeFiles(snap.dir, snap.head, [...projectInputs.keys()]);
    } catch (error) {
      throw new VerificationInputError(
        "Cannot inspect verification inputs at selected commit: " +
          [...projectInputs.values()].flat().join("; ") +
          "\n" +
          (error instanceof Error ? error.message : String(error)),
        [...relativeInputs],
      );
    }
  })();
  for (const [path, labels] of projectInputs) {
    const entry = entries.get(path);
    if (!entry || !["100644", "100755"].includes(entry.mode)) invalid.push(...labels);
  }
  if (invalid.length)
    throw new VerificationInputError(
      "Missing verification file at selected commit or unreadable input: " + invalid.join("; "),
      [...relativeInputs],
    );
  preflightVerificationFixtures(fixtureEnv, required);
}
