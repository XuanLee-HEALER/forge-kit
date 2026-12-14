import { sha256Hex } from "../../shared/hash";
import { constants } from "node:fs";
import { accessSync, incompleteRead, realpathSync, statSync } from "../../shared/read-observer";
import { isAbsolute, join } from "node:path";
import { offlineGitInvocation } from "../../git/git";
import {
  localPath,
  readRequired,
  verificationDirectory,
  type resolveInstance,
} from "../../workbench/instance";
import { relativePath } from "../../shared/local-files";
import {
  failureParserCommandIssue,
  failureParserProgram,
  failureParserScript,
} from "../../shared/failure-parser-command";

function gitBytes(dir: string, args: string[]) {
  const { argv, env } = offlineGitInvocation(dir, args);
  try {
    const result = Bun.spawnSync(argv, {
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10_000,
    });
    if (!result.success) throw new Error("Cannot inspect failure parser files at the selected commit");
    return result.stdout;
  } catch (error) {
    incompleteRead();
    throw error;
  }
}

/**
 * Bind a configured parse action to host files and repository blobs at the selected commit.
 * Return hashable policy data and an execution resolver that checks those pins again.
 * Invalid parser setup, missing inputs or incompatible executable modes throw.
 */
export function failureParserPolicy(
  root: string,
  repo: string,
  head: string,
  config: ReturnType<typeof resolveInstance>,
  id: string,
  selectedDir: string,
) {
  const action = config.actions.get(id)!.value;
  if (action.purpose !== "parse") throw new Error("Invalid failure parser action: " + id);
  const directory = verificationDirectory(root, repo, action.cwd, config.repos);
  const [program] = action.argv;
  const projectRelative = (path: string) => directory.target === "checkout" && !isAbsolute(path);
  const projectProgram = program.includes("/") && projectRelative(program);
  const executable = projectProgram
    ? undefined
    : failureParserProgram(program, directory.target === "instance" ? directory.path : root);
  if (!projectProgram && !executable) throw new Error("Failure parser program is not executable: " + program);
  const programTarget = executable ? realpathSync(executable) : undefined;
  const script = failureParserScript(action.argv, programTarget);
  function checkCommand(argv: string[], cwd?: string, executable?: string) {
    const issue = failureParserCommandIssue(argv, action.inputs, cwd, executable);
    if (issue) throw new Error("Failure parser " + id + " " + issue);
  }
  checkCommand(action.argv, directory.target === "instance" ? directory.path : undefined, programTarget);

  const projectFiles = new Map<string, boolean>();
  const hostFiles = new Map<string, boolean>();
  let programOnlyPath: string | undefined;
  function lock(path: string, executable = false) {
    if (projectRelative(path)) {
      const file = join(directory.path, relativePath(path));
      projectFiles.set(file, executable || projectFiles.get(file) === true);
    } else {
      const file = isAbsolute(path) ? realpathSync(path) : localPath(directory.path, path);
      hostFiles.set(file, executable || hostFiles.get(file) === true);
      if (executable) programOnlyPath = file;
      else if (file === programOnlyPath) programOnlyPath = undefined;
      return file;
    }
  }
  lock(programTarget ?? program, true);
  const hostScript = script && lock(script);
  for (const input of action.inputs ?? []) lock(input);

  function hostDigest(path: string) {
    // Program-only inputs use a file version witness. Scripts and declared inputs still require content.
    return sha256Hex(readRequired(path, path === programOnlyPath ? "executable" : "content"));
  }

  const tree = new Map<string, { mode: string; oid: string }>();
  if (projectFiles.size) {
    const rows = gitBytes(selectedDir, ["ls-tree", "-z", "--full-tree", head, "--", ...projectFiles.keys()])
      .toString()
      .split("\0");
    for (const row of rows) {
      if (!row) continue;
      const tab = row.indexOf("\t");
      const [mode, type, oid] = row.slice(0, tab).split(" ");
      if (type === "blob") tree.set(row.slice(tab + 1), { mode, oid });
    }
  }
  const checkoutBindings = [...projectFiles.keys()].sort().map((path) => {
    const file = tree.get(path);
    if (!file || !["100644", "100755"].includes(file.mode))
      throw new Error("Missing regular failure parser file at selected commit: " + path);
    if (projectFiles.get(path) && file.mode !== "100755")
      throw new Error("Failure parser program is not executable at selected commit: " + path);
    return {
      path,
      mode: file.mode,
      digest: sha256Hex(gitBytes(selectedDir, ["cat-file", "blob", file.oid])),
    };
  });
  const hostBindings = [...hostFiles.keys()].sort().map((path) => {
    if (hostFiles.get(path)) accessSync(path, constants.X_OK);
    return { path, digest: hostDigest(path) };
  });
  return {
    policy: [id, action, executable ?? null, hostBindings, checkoutBindings],
    /**
     * Resolve argv and cwd after checking checkout HEAD, file contents, modes and executable paths.
     * Throw if the current checkout or host no longer matches the parser policy.
     */
    execution(executionDir: string) {
      executionDir = realpathSync(executionDir);
      if (gitBytes(executionDir, ["rev-parse", "--verify", "HEAD"]).toString().trim() !== head)
        throw new Error("Failure parser execution checkout has a different HEAD");
      const cwd = directory.target === "instance" ? directory.path : localPath(executionDir, directory.path);
      if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory() || realpathSync(cwd) !== cwd)
        throw new Error("Failure parser cwd has changed: " + action.cwd);
      for (const { path, digest, mode } of checkoutBindings) {
        const file = localPath(executionDir, path);
        const actualMode = statSync(file).mode & 0o100 ? "100755" : "100644";
        if (actualMode !== mode || sha256Hex(readRequired(file)) !== digest)
          throw new Error("Failure parser checkout file has changed: " + path);
      }
      for (const { path, digest } of hostBindings) {
        if (realpathSync(path) !== path || hostDigest(path) !== digest)
          throw new Error("Failure parser instance file has changed: " + path);
        if (hostFiles.get(path)) accessSync(path, constants.X_OK);
      }
      const argv = [...action.argv];
      argv[0] = executable ?? localPath(cwd, program);
      if (executable && realpathSync(executable) !== programTarget)
        throw new Error("Failure parser executable path has changed: " + executable);
      accessSync(argv[0], constants.X_OK);
      if (script && hostScript) argv[argv.indexOf(script, 1)] = hostScript;
      checkCommand(argv, cwd, programTarget ?? argv[0]);
      return { argv, cwd };
    },
  };
}
