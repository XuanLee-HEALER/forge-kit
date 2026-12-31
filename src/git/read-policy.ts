import { type BigIntStats, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isPathWithin, relativePathWithin, withBoundRegularFile } from "../shared/fs-safe";
import { incompleteRead, observePath, observeProgram } from "../shared/read-observer";
import { offlineGitInvocation, runProcess, withGitReadScope, isolateReadEnvironment } from "./git";
import { catalogLimit, GitReadUnavailable, resolveRelativeGitPath, unavailable } from "./read-inputs";
import { systemInputBinding } from "./read-system-inputs";
import { hashLockedPaths, observeIgnoreInputs } from "./read-worktree-inputs";

/** The checkout binding needs only an attached repository path. */
export type GitAttachment = { repo: string };

/** Request-specific Git tree and layout observation remains owned by the caller. */
export interface GitReadObserver {
  observeGitTree(path: string): void;
  observeGitLayout(path: string): void;
}

const readCommands = new Set([
  "rev-parse",
  "symbolic-ref",
  "worktree",
  "check-ref-format",
  "check-ignore",
  "show-ref",
  "cat-file",
  "ls-files",
  "ls-tree",
  "log",
  "hash-object",
  "diff-tree",
  "merge-base",
  "for-each-ref",
]);
const globalArgs = new Set(["--no-replace-objects", "--literal-pathspecs"]);
type Invocation = ReturnType<typeof offlineGitInvocation>;
type Repository = { common: string; privateDir: string };

function sameStat(before: BigIntStats | null, after: BigIntStats | null) {
  if (!before || !after) return before === after;
  return (
    before.dev === after.dev &&
    before.ino === after.ino &&
    before.size === after.size &&
    before.mtimeNs === after.mtimeNs &&
    before.ctimeNs === after.ctimeNs
  );
}

/** Bound all Git metadata touched by the core checkout and lock checks to the task. */
export class GitRead {
  private readonly primary: Set<string>;
  private readonly commonDirs: Set<string>;
  private readonly repositories = new Map<string, Repository>();
  private readonly snapshots = new Map<string, BigIntStats | null>();
  private readonly systemInputs = new Map<string, ReturnType<typeof systemInputBinding>>();
  private error: unknown;

  constructor(
    private readonly root: string,
    rows: readonly GitAttachment[],
    private readonly observer: GitReadObserver,
  ) {
    this.primary = new Set(
      rows.map(({ repo }) => resolve(root, repo)).filter((path) => isPathWithin(root, path)),
    );
    this.commonDirs = new Set([...this.primary].map((dir) => join(dir, ".git")));
  }

  /** Observe and bind the physical input, retaining its first-read identity for verification. */
  track(path: string): BigIntStats | null {
    observePath(path);
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false }) ?? null;
    if (stat && (stat.isSymbolicLink() || realpathSync.native(path) !== path))
      unavailable("A Git input resolves through a symbolic link.");
    if (this.snapshots.has(path) && !sameStat(this.snapshots.get(path) ?? null, stat))
      unavailable("Git inputs changed during the read.");
    this.snapshots.set(path, stat);
    return stat;
  }

  /** Bind the system-only lexical alias, physical target and each relevant directory identity. */
  trackSystem(path: string) {
    try {
      const binding = systemInputBinding(path);
      const prior = this.systemInputs.get(path);
      if (prior && (prior.physical !== binding.physical || prior.version !== binding.version))
        return unavailable("Git system inputs changed during the read.");
      this.systemInputs.set(path, binding);
      const stat = this.track(binding.physical);
      const after = systemInputBinding(path);
      if (after.physical !== binding.physical || after.version !== binding.version)
        return unavailable("Git system inputs changed during the read.");
      return { physical: binding.physical, stat };
    } catch (error) {
      incompleteRead();
      if (error instanceof GitReadUnavailable) throw error;
      return unavailable("A Git system input could not be safely resolved.");
    }
  }

  /** Read a regular file only through its tracked descriptor identity. */
  read(path: string): Buffer | null {
    const stat = this.track(path);
    if (!stat) return null;
    if (!stat.isFile()) return unavailable("A Git input is not a regular file.");
    observePath(path, "bound-content");
    return withBoundRegularFile(path, stat, (fd) => readFileSync(fd));
  }

  /** Bind a checkout to its attachment metadata, validating configuration before dispatch. */
  repo(dir: string): Repository {
    const prior = this.repositories.get(dir);
    if (prior) return prior;
    observePath(dir);
    if (realpathSync.native(dir) !== dir || !lstatSync(dir).isDirectory())
      return unavailable("The attached Git checkout could not be safely resolved.");
    const dotGit = join(dir, ".git");
    const metadata = this.track(dotGit);
    let privateDir: string;
    if (metadata?.isDirectory()) privateDir = dotGit;
    else if (metadata?.isFile()) {
      const line = this.read(dotGit)
        ?.toString("utf8")
        .replace(/\r?\n$/, "");
      if (!line?.startsWith("gitdir: ") || /[\r\n\0]/.test(line))
        return unavailable("The Git checkout pointer is invalid.");
      privateDir = resolve(dir, line.slice(8));
    } else privateDir = dir;
    const owningCommon = [...this.commonDirs].find(
      (common) =>
        privateDir === common ||
        (["worktrees", "modules"].some((name) => isPathWithin(join(common, name), privateDir)) &&
          privateDir !== join(common, "worktrees") &&
          privateDir !== join(common, "modules")),
    );
    if (
      !owningCommon ||
      !lstatSync(privateDir).isDirectory() ||
      realpathSync.native(privateDir) !== privateDir
    )
      return unavailable("The Git metadata is outside the attached repository.");
    const commonLink = this.read(join(privateDir, "commondir"))
      ?.toString("utf8")
      .replace(/\r?\n$/, "");
    const common = commonLink ? resolve(privateDir, commonLink) : privateDir;
    const linked = privateDir !== owningCommon && isPathWithin(join(owningCommon, "worktrees"), privateDir);
    const module = privateDir !== owningCommon && isPathWithin(join(owningCommon, "modules"), privateDir);
    const primary = dirname(owningCommon);
    if (
      (linked &&
        (common !== owningCommon ||
          resolve(
            privateDir,
            this.read(join(privateDir, "gitdir"))
              ?.toString("utf8")
              .replace(/\r?\n$/, "") ?? ".",
          ) !== dotGit)) ||
      (module &&
        (common !== privateDir ||
          (dir !== privateDir && (!isPathWithin(primary, dir) || dir === primary)))) ||
      (!linked &&
        !module &&
        (!this.primary.has(dir) || common !== privateDir || metadata?.isDirectory() !== true))
    )
      return unavailable("The Git checkout does not belong to a verified task attachment.");

    for (const parent of new Set([common, privateDir])) {
      for (const name of ["refs", "logs", "info"]) {
        const path = join(parent, name);
        const stat = this.track(path);
        if (stat && !stat.isDirectory()) return unavailable("Unsafe Git directory.");
        this.observer.observeGitTree(path);
      }
      for (const name of ["packed-refs", "HEAD", "shallow", "index", "config.worktree", ".gitmodules"])
        observePath(join(parent, name));
      this.observer.observeGitLayout(parent);
    }
    for (const name of ["objects", "worktrees"]) {
      const path = join(common, name);
      const stat = this.track(path);
      if (stat && !stat.isDirectory()) return unavailable("Unsafe Git directory.");
      this.observer.observeGitTree(path);
    }
    observePath(join(dir, ".gitattributes"));
    if (module) incompleteRead();
    for (const path of [join(common, "config"), join(privateDir, "config.worktree")]) {
      const config = this.read(path);
      // Parse with Git's config reader without includes, before any regular Git command sees the file.
      if (config) {
        const result = this.inspect(dir, ["config", "--file", path, "--no-includes", "--null", "--list"], {
          maxBuffer: catalogLimit,
        });
        if (result.code) return unavailable("Git configuration could not be verified.");
        for (const entry of result.stdout.split("\0")) {
          if (/^(?:include(?:if)?\.|extensions\.partialclone|remote\..*\.promisor)/i.test(entry)) {
            incompleteRead();
            return unavailable("Git configuration requires unverified includes or objects.");
          }
          if (/^extensions\.refstorage\n(?!files$)/i.test(entry)) incompleteRead();
          if (
            entry.startsWith("core.worktree\n") &&
            dir !== privateDir &&
            resolve(privateDir, entry.slice(14)) !== dir
          )
            return unavailable("Git configuration selects an unverified worktree.");
        }
      }
    }
    for (const path of [
      join(privateDir, "HEAD"),
      join(privateDir, "index"),
      join(common, "packed-refs"),
      join(common, "objects"),
      join(common, "objects", "info"),
      join(common, "objects", "pack"),
      join(common, "refs"),
      join(common, "info"),
      join(common, "shallow"),
      join(dir, ".gitmodules"),
    ])
      this.track(path);
    for (const alternates of ["alternates", "http-alternates"]) {
      if (this.read(join(common, "objects", "info", alternates))?.length) {
        incompleteRead();
        return unavailable("External Git object stores cannot be verified.");
      }
    }
    const head = this.read(join(privateDir, "HEAD"))?.toString("utf8").trim();
    if (head?.startsWith("ref: ")) {
      const ref = head.slice(5);
      const path = resolve(common, ref);
      if (!ref.startsWith("refs/") || !relativePathWithin(join(common, "refs"), path))
        return unavailable("Invalid Git reference.");
      for (let current = path; current !== join(common, "refs"); current = dirname(current))
        this.track(current);
    }
    const found = { common, privateDir };
    this.repositories.set(dir, found);
    return found;
  }

  /** Internal probes always use the same offline invocation and bypass the request dispatcher. */
  inspect(
    dir: string,
    args: string[],
    options: { maxBuffer?: number; env?: Invocation["env"]; config?: string[]; stdin?: Uint8Array } = {},
  ) {
    return withGitReadScope(
      {
        prepare: (_dir, _args, invocation) => invocation,
        run: () => unavailable("Unexpected Git dispatch."),
      },
      () => {
        const { argv, env } = offlineGitInvocation(dir, args);
        isolateReadEnvironment(env);
        Object.assign(env, options.env);
        const repo = this.repositories.get(dir);
        if (repo) env.GIT_DIR = repo.privateDir;
        argv.splice(argv.length - args.length, 0, "--no-optional-locks", ...(options.config ?? []));
        if (!options.maxBuffer) return runProcess(argv, { env, timeoutMs: 3000, stdin: options.stdin });
        let output: string | undefined;
        let exceeded = false;
        const result = runProcess(argv, {
          env,
          timeoutMs: 3000,
          stdin: options.stdin,
          maxBuffer: options.maxBuffer,
          onOutput(stdout) {
            if (stdout.byteLength > options.maxBuffer!) exceeded = true;
            else output = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(stdout);
          },
        });
        if (exceeded) return { code: 1, stdout: "", stderr: "", outputLimitExceeded: true as const };
        return { ...result, stdout: output ?? "" };
      },
    );
  }

  private validateSubmodules(dir: string) {
    const index = this.inspect(dir, ["ls-files", "--stage", "-z"]);
    if (index.code) unavailable("The attached Git index could not be inspected.");
    for (const line of index.stdout.split("\0")) {
      if (!line.startsWith("160000 ")) continue;
      incompleteRead();
      const path = line.slice(line.indexOf("\t") + 1);
      const child = resolveRelativeGitPath(dir, path);
      if (!child) unavailable("An attached Git submodule path could not be verified.");
      if (lstatSync(join(child, ".git"), { throwIfNoEntry: false })) {
        this.repo(child);
        this.validateSubmodules(child);
      }
    }
  }

  /** Restrict each scoped command before execution and record the inputs it may read. */
  prepare(dir: string, args: string[], invocation: Invocation): Invocation {
    try {
      const [command, ...operands] = args.slice(args.findIndex((arg) => !globalArgs.has(arg)));
      if (
        !readCommands.has(command) ||
        (command === "check-ignore" && operands.join(" ") !== "-z --stdin") ||
        (command === "worktree" && operands.join(" ") !== "list --porcelain -z") ||
        (command === "symbolic-ref" && (operands.length !== 2 || operands[0] !== "--quiet")) ||
        (command === "hash-object" && operands[0] !== "--")
      )
        unavailable("The requested Git operation is outside the read policy.");
      // Syntax-only check-ref-format also serves multi-repo workbench roots with no Git checkout.
      // An explicit Git directory prevents discovery of a parent repository if metadata is incomplete.
      if (command !== "check-ref-format" || dir !== this.root || this.primary.has(dir))
        invocation.env.GIT_DIR = this.repo(dir).privateDir;
      else invocation.argv[2] = "/";
      if (command === "ls-files" && operands.includes("--recurse-submodules")) this.validateSubmodules(dir);
      if (command === "rev-parse" || command === "show-ref") {
        const ref = operands.at(-1)?.split("^", 1)[0];
        if (ref?.startsWith("refs/")) {
          const { common } = this.repo(dir);
          const path = resolve(common, ref);
          if (!relativePathWithin(join(common, "refs"), path)) unavailable("Invalid Git reference.");
          for (let current = path; current !== join(common, "refs"); current = dirname(current))
            this.track(current);
        }
      }
      isolateReadEnvironment(invocation.env);
      observeProgram(invocation.argv[0], { PATH: invocation.env.PATH });
      invocation.argv.splice(
        invocation.argv.length - args.length,
        0,
        "--no-optional-locks",
        "-c",
        "core.attributesfile=/dev/null",
      );
      return invocation;
    } catch (error) {
      this.error ??= error;
      throw error;
    }
  }

  /** Apply operation-specific read policy and retain any failure for final verification. */
  run(dir: string, args: string[], invocation: Invocation, timeoutMs: number, stdin?: Uint8Array) {
    try {
      if (args[0] === "hash-object") return hashLockedPaths(this, dir, args.slice(2));
      const command = args.find((arg) => !globalArgs.has(arg));
      if (command === "check-ignore") {
        const excludes = observeIgnoreInputs(this, dir, stdin);
        if (excludes !== undefined)
          invocation.argv.splice(
            invocation.argv.length - args.length,
            0,
            "-c",
            `core.excludesFile=${excludes}`,
          );
      }
      const result = runProcess(invocation.argv, { env: invocation.env, timeoutMs, stdin });
      if (
        result.code &&
        !(command === "check-ignore" && result.code === 1 && !result.stderr) &&
        !["rev-parse", "symbolic-ref", "show-ref", "merge-base"].includes(command ?? "")
      )
        incompleteRead();
      if (result.termination) return unavailable("An attached Git read could not complete.");
      return result;
    } catch (error) {
      this.error ??= error;
      throw error;
    }
  }

  /** Recheck tracked inputs and propagate any earlier policy failure. */
  finish() {
    if (this.error) throw this.error;
    for (const path of this.snapshots.keys()) this.track(path);
    for (const path of this.systemInputs.keys()) this.trackSystem(path);
  }
}
