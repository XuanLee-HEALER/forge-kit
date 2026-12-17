import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { runGit } from "../../git/git";
import { pinnedTreeFiles } from "../../ledger/spec/locked-tests";
import { isPathWithin, relativePathWithin, withBoundRegularFile } from "../../shared/fs-safe";
import type { VerificationEnvironment } from "../../workbench/instance-verification";
import {
  selectVerificationProgram,
  verificationFileVersion,
  type FileVersion,
  type VerificationLaunch,
} from "./verification-launch";

export interface VerificationProgramScope {
  root: string;
  repo: string;
  head: string;
  selectedDir: string;
  checkout: string;
  environment: VerificationEnvironment;
  repos: string[];
}

interface Invocation {
  argv: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  inputs: FileVersion[];
  target: "checkout" | "instance";
}

/** Identify all checkouts and workbench directories that cannot supply an implicit host tool. */
export function verificationProgramRoots(scope: VerificationProgramScope): string[] {
  const { root, checkout, selectedDir, repos } = scope;
  const dirs = new Set([root, checkout, selectedDir]);
  for (const repo of repos) {
    const dir = join(root, repo);
    dirs.add(dir);
    if (!existsSync(join(dir, ".git"))) continue;
    const worktrees = runGit(dir, ["worktree", "list", "--porcelain", "-z"], 10_000, true);
    if (worktrees.code) throw new Error("Cannot inspect worktrees for " + repo);
    for (const field of worktrees.stdout.split("\0"))
      if (field.startsWith("worktree ")) dirs.add(field.slice("worktree ".length));
  }
  return [
    ...new Set(
      [...dirs].flatMap((dir) => [resolve(dir), ...(existsSync(dir) ? [realpathSync.native(dir)] : [])]),
    ),
  ];
}

/** Bind an isolated project executable to the commit, rejecting even traversed symlink components. */
function pinnedProgram(
  scope: VerificationProgramScope,
  checkout: string,
  path: string,
  actual: ReturnType<typeof verificationFileVersion>,
) {
  if (!path.startsWith(checkout + "/"))
    throw new Error("Cannot attest verification program through PATH outside the checkout: " + path);
  let cursor = checkout;
  for (const part of path.slice(checkout.length + 1).split("/")) {
    cursor = resolve(cursor, part);
    if (!isPathWithin(checkout, cursor))
      throw new Error("Cannot attest verification program through PATH outside the checkout: " + path);
    if (lstatSync(cursor).isSymbolicLink())
      throw new Error("Cannot attest verification program through a symlink in PATH: " + path);
  }
  const relative = relativePathWithin(checkout, cursor)!;
  const file = pinnedTreeFiles(scope.selectedDir, scope.head, [relative]).get(relative);
  if (actual.target !== cursor || file?.mode !== "100755")
    throw new Error("Verification program is not a locked executable at the selected commit: " + relative);
  const stat = lstatSync(cursor, { bigint: true });
  const hash = withBoundRegularFile(cursor, stat, (fd) => {
    const bytes = readFileSync(fd);
    return createHash(file.oid.length === 64 ? "sha256" : "sha1")
      .update("blob " + bytes.length + "\0")
      .update(bytes)
      .digest("hex");
  });
  if (!(stat.mode & 0o100n) || hash !== file.oid || verificationFileVersion(path).version !== actual.version)
    throw new Error("Verification program differs from the selected commit: " + relative);
  return [relative, file.oid, file.mode];
}

/** Check the selected name, physical target and physical parents for protected roots. */
function isProtectedProgram(roots: string[], path: string, target: string) {
  const protectedPath = (candidate: string) => roots.some((root) => isPathWithin(root, candidate));
  if (protectedPath(path) || protectedPath(target)) return true;
  // System aliases such as /var can hide the lexical prefix when a file link points back out.
  for (let parent = dirname(path); parent !== dirname(parent); parent = dirname(parent)) {
    if (protectedPath(realpathSync.native(parent))) return true;
  }
  return false;
}

/** Attest a configured invocation against its actual cwd, environment, declaration and selected revision. */
export function verificationProgramWitness(
  scope: VerificationProgramScope,
  roots: string[],
  invocation: Invocation,
  absolutePathOnly = false,
) {
  const { argv, cwd, env, inputs } = invocation;
  const program = argv[0];
  const canonicalCwd = realpathSync.native(cwd);
  const checkout = realpathSync.native(scope.checkout);
  const explicitRelative = !isAbsolute(program) && program.includes("/");
  const { path, relativeEntry } = selectVerificationProgram(
    program,
    canonicalCwd,
    env.PATH,
    absolutePathOnly,
  );
  const selected = verificationFileVersion(path);
  if (relativeEntry && scope.environment !== "isolated")
    throw new Error("Verification program selected through a relative PATH entry: " + program);
  const fromCheckout = explicitRelative && invocation.target === "checkout";
  const isolatedProgram = scope.environment === "isolated" && (relativeEntry || fromCheckout);
  const declaredInstanceProgram =
    isAbsolute(program) &&
    isPathWithin(join(scope.root, ".workbench"), program) &&
    inputs.some((input) => resolve(input.path) === resolve(path) && input.target === selected.target);
  if (
    !explicitRelative &&
    !relativeEntry &&
    !declaredInstanceProgram &&
    isProtectedProgram(roots, path, selected.target)
  )
    throw new Error(
      "Verification program resolves inside a checkout or mutable workbench directory: " + program,
    );
  const pin = isolatedProgram ? pinnedProgram(scope, checkout, path, selected) : undefined;
  const launch: VerificationLaunch = {
    program,
    absolutePathOnly,
    cwd: canonicalCwd,
    selected,
    inputs,
  };
  return { launch, key: [program, relativeEntry, pin ?? selected] };
}

/** Compare a fresh witness before handing it to the process that will start the executable. */
export function recheckProgramWitness(expected: VerificationLaunch, current: VerificationLaunch) {
  if (JSON.stringify(expected) !== JSON.stringify(current))
    throw new Error("Verification program or inputs changed during this run: " + expected.program);
  return current;
}
