import { sha256Hex } from "../shared/hash";
import { existsSync, observePath, realpathSync, resolveProgram, statSync } from "../shared/read-observer";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  localPath,
  readRequired,
  resolveInstance,
  resolveVerificationForRepo,
  verificationDirectory,
  type VerificationEnvironment,
} from "./instance";
import { pinnedTreeFiles } from "../ledger/spec/locked-tests";
import { parseYamlFile } from "./config";
import { interpreterScript } from "../shared/action-program";
import { isPathWithin } from "../shared/fs-safe";
import { relativePath } from "../shared/local-files";
import type { Action } from "./instance-actions";
import { failureParserPolicy } from "../verify/failure-parser/failure-parser-policy";
import { isolatedPrepareProgram } from "./isolated-prepare-program";

export function installedInstance(root: string) {
  if (!existsSync(join(root, ".workbench/kit-lock.json"))) {
    const path = join(root, ".workbench/workbench.yaml");
    if (!existsSync(path) || !parseYamlFile<{ extensions?: unknown }>(path)?.extensions) return undefined;
  }
  return resolveInstance(root);
}

/** Identify the verification policy for one repository, candidate commit and execution environment. */
export function verificationPolicy(
  root: string,
  repo: string,
  head: string,
  config: ReturnType<typeof resolveInstance>,
  environment: VerificationEnvironment,
  checkout = localPath(root, repo),
) {
  return calculateVerificationPolicy(root, repo, head, config, environment, checkout);
}

/**
 * Hash the ordered preparation and stages, environment, inputs, executables and parser policies.
 * Pin project files to the selected commit and hash instance files from disk. Reject missing or
 * out-of-bound inputs and, when requested, populate stage parser bindings.
 */
function calculateVerificationPolicy(
  root: string,
  repo: string,
  head: string,
  config: ReturnType<typeof resolveInstance>,
  environment: VerificationEnvironment,
  checkout: string,
  bindings?: Map<string, ReturnType<typeof failureParserPolicy>>,
) {
  root = realpathSync(root);
  const { environment: configuredEnvironment, prepare, stages } = resolveVerificationForRepo(config, repo);
  const digests = new Map<string, string>();
  const sequence = stages.map((id) => {
    const stage = config.stages.get(id)!;
    const action = config.actions.get(stage.value.action)!.value;
    const directory = verificationDirectory(root, repo, action.cwd, config.repos);
    const argv = [...action.argv, ...stage.value.options];
    const { files, pinned } = actionWitness(root, head, action, argv, directory, checkout, digests);
    const entry = [id, stage.value, action, files, pinned];
    if (stage.value.failure_parser) {
      const parser = failureParserPolicy(root, repo, head, config, stage.value.failure_parser, checkout);
      bindings?.set(id, parser);
      return [...entry, parser.policy];
    }
    return entry;
  });
  const fields: unknown[] = [
    environment,
    configuredEnvironment,
    sequence,
    config.verification.value.timeout_ms,
  ];
  if (environment === "isolated" || prepare.length) {
    const preparation = verificationPreparationWitness(
      root,
      repo,
      head,
      config,
      checkout,
      prepare,
      environment,
      digests,
    ).map(({ witness }) => witness);
    fields.push(["declared-preparation-v1", preparation]);
  }
  return sha256Hex(JSON.stringify(fields));
}

/** Bind the ordered prepare witnesses and any projected PATH programs used by execution. */
export function verificationPreparationWitness(
  root: string,
  repo: string,
  head: string,
  config: ReturnType<typeof resolveInstance>,
  checkout: string,
  prepare: string[],
  environment: VerificationEnvironment,
  digests = new Map<string, string>(),
) {
  root = realpathSync(root);
  return prepare.map((id) => {
    try {
      const action = config.actions.get(id)!.value;
      const directory = verificationDirectory(root, repo, action.cwd, config.repos);
      const program =
        environment === "isolated" && directory.target === "checkout" && !action.argv[0].includes("/")
          ? isolatedPrepareProgram(action.argv[0], directory.path, checkout, head)
          : undefined;
      const { files, pinned } = actionWitness(
        root,
        head,
        action,
        action.argv,
        directory,
        checkout,
        digests,
        program,
      );
      return { witness: [id, action, directory, files, pinned, ...(program ? [program.path] : [])], program };
    } catch (error) {
      throw new Error(`Verification prepare action "${id}": ${(error as Error).message}`);
    }
  });
}

/** Bind candidate paths to Git objects and instance paths to their actual bytes. */
function actionWitness(
  root: string,
  head: string,
  action: Action,
  argv: string[],
  directory: ReturnType<typeof verificationDirectory>,
  checkout: string,
  digests: Map<string, string>,
  projectedProgram?: ReturnType<typeof isolatedPrepareProgram>,
) {
  const script = interpreterScript(argv);
  const prepare = action.purpose === "prepare";
  if (prepare) {
    for (const path of [argv[0], script]) {
      if (path && !isAbsolute(path)) relativePath(path);
    }
  }
  const paths = new Set<string>();
  const externalPrograms = new Set<string>();
  const pinned: [string, string, string?][] = [];
  if (directory.target === "instance") {
    for (const input of action.inputs ?? []) paths.add(localPath(directory.path, input));
  } else {
    const executable =
      action.argv[0].includes("/") && !isAbsolute(action.argv[0]) ? action.argv[0] : undefined;
    const files = new Set(action.inputs ?? []);
    if (executable) files.add(executable);
    if (script && !isAbsolute(script)) files.add(script);
    const entries = pinnedTreeFiles(
      checkout,
      head,
      [...files].map((file) => join(directory.path, file)),
    );
    for (const file of files) {
      const path = join(directory.path, file);
      const entry = entries.get(path);
      if (!entry || !["100644", "100755"].includes(entry.mode))
        throw new Error("Missing verification file at selected commit: " + path);
      if (file === executable && entry.mode !== "100755")
        throw new Error("Verification program is not executable at selected commit: " + path);
      pinned.push(prepare ? [path, entry.oid, entry.mode] : [path, entry.oid]);
    }
  }
  if (projectedProgram?.target === "checkout")
    pinned.push([projectedProgram.path, projectedProgram.oid, projectedProgram.mode]);
  // Keep mutable arguments (including output paths) bound as argv values only.
  let executablePath: string | undefined;
  for (const [i, arg] of [argv[0], script].entries()) {
    if (!arg) continue;
    let path: string | null = null;
    if (isAbsolute(arg)) path = arg;
    else if (directory.target === "instance") path = resolve(directory.path, arg);
    if (i === 0 && !arg.includes("/")) {
      if (projectedProgram?.target === "checkout") continue;
      const cwd = directory.target === "instance" ? directory.path : join(checkout, directory.path);
      if (projectedProgram) path = projectedProgram.resolved;
      else {
        const executable = resolveProgram(arg, { cwd, PATH: process.env.PATH });
        path = executable && realpathSync(executable);
      }
    }
    if (prepare && i === 0 && (path || !arg.includes("/"))) {
      const mode = path && statSync(path, { throwIfNoEntry: false });
      if (!mode || !mode.isFile() || !(mode.mode & 0o111))
        throw new Error("Verification program is not executable: " + arg);
    }
    if (!path) continue;
    if (!isPathWithin(root, path)) externalPrograms.add(path);
    if (i === 0 && !paths.has(path)) executablePath = path;
    if (i === 1 && executablePath === path) executablePath = undefined;
    paths.add(path);
  }
  const files = [...paths].sort().map((path) => {
    const target = realpathSync(path);
    if (!externalPrograms.has(path) && !isPathWithin(root, target))
      throw new Error("Verification input points outside the workbench: " + relative(root, path));
    // Program-only inputs use a file version witness. Scripts and declared inputs still require content.
    const kind = path === executablePath ? "executable" : "content";
    let digest = digests.get(target);
    if (digest) observePath(target, kind);
    else {
      digest = sha256Hex(readRequired(target, kind));
      digests.set(target, digest);
    }
    return [relative(root, path), digest];
  });
  return { files, pinned };
}

/** Rebind the stage failure parser only while the recorded verification policy still matches. */
export function lockedFailureParser(
  root: string,
  repo: string,
  head: string,
  config: ReturnType<typeof resolveInstance>,
  environment: VerificationEnvironment,
  stageId: string,
  selectedDir: string,
  executionDir: string,
  expectedPolicySha256: string,
) {
  if (!config.stages.get(stageId)?.value.failure_parser) return undefined;
  const bindings = new Map<string, ReturnType<typeof failureParserPolicy>>();
  if (
    calculateVerificationPolicy(root, repo, head, config, environment, selectedDir, bindings) !==
    expectedPolicySha256
  )
    throw new Error("Configured failure parser policy changed");
  const parser = bindings.get(stageId);
  if (!parser) throw new Error("Failure parser is outside the selected verification stages: " + stageId);
  return parser.execution(executionDir);
}
