import { createHash } from "node:crypto";
import { type BigIntStats, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  isOid,
  type GitRunResult,
  offlineGitInvocation,
  runProcess,
  withGitReadScope,
  withinProcessDeadline,
} from "../../git/git";
import type { TaskRepoRecord } from "../../ledger/types";
import { isPathWithin, relativePathWithin, withBoundRegularFile } from "../../shared/fs-safe";
import { incompleteRead, observePath, observeProgram } from "../../shared/read-observer";
import { observeGitLayout, observeGitTree } from "../projections/projection-witness";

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

/** A fixed Git read diagnostic that can be shown for the affected task attachment. */
export class GitReadUnavailable extends Error {}

function unavailable(message: string): never {
  throw new GitReadUnavailable(message);
}

function isolateEnvironment(env: Invocation["env"]) {
  for (const key of Object.keys(env)) {
    if (
      /^GIT_(?:EXEC_PATH|SSH(?:_COMMAND|_VARIANT)?|ASKPASS|ATTR_SOURCE|DIFF_OPTS|DIFF_PATH_COUNTER|CONFIG_PARAMETERS)$/.test(
        key,
      )
    )
      delete env[key];
  }
  delete env.SSH_ASKPASS;
}

const catalogLimit = 8 * 1024 * 1024;
export const patchLimit = 200 * 1024;

/** Check a pathname as a Git literal relative to the selected checkout. */
export function changePath(path: string): boolean {
  return (
    !!path &&
    !/[\0\uFFFD]/.test(path) &&
    !/^(?:[/\\]|[A-Za-z]:[/\\])/.test(path) &&
    path.split("/").every((part) => part && part !== "." && part !== ".." && part.toLowerCase() !== ".git")
  );
}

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
class GitRead {
  private readonly primary: Set<string>;
  private readonly commonDirs: Set<string>;
  private readonly repositories = new Map<string, Repository>();
  private readonly snapshots = new Map<string, BigIntStats | null>();
  private error: unknown;

  constructor(
    private readonly root: string,
    rows: TaskRepoRecord[],
  ) {
    this.primary = new Set(
      rows.map(({ repo }) => resolve(root, repo)).filter((path) => isPathWithin(root, path)),
    );
    this.commonDirs = new Set([...this.primary].map((dir) => join(dir, ".git")));
  }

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

  read(path: string): Buffer | null {
    const stat = this.track(path);
    if (!stat) return null;
    if (!stat.isFile()) return unavailable("A Git input is not a regular file.");
    observePath(path, "content");
    return withBoundRegularFile(path, stat, (fd) => readFileSync(fd));
  }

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
      for (const name of ["refs", "logs", "info"]) observeGitTree(join(parent, name));
      for (const name of ["packed-refs", "HEAD", "shallow", "index", "config.worktree", ".gitmodules"])
        observePath(join(parent, name));
      observeGitLayout(parent);
    }
    for (const name of ["objects", "worktrees"]) observeGitTree(join(common, name));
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
    const found = { common, privateDir };
    this.repositories.set(dir, found);
    return found;
  }

  /** Internal probes always use the same offline invocation and bypass the request dispatcher. */
  inspect(
    dir: string,
    args: string[],
    options: { maxBuffer?: number; env?: Invocation["env"]; config?: string[] } = {},
  ) {
    return withGitReadScope(
      {
        prepare: (_dir, _args, invocation) => invocation,
        run: () => unavailable("Unexpected Git dispatch."),
      },
      () => {
        const { argv, env } = offlineGitInvocation(dir, args);
        isolateEnvironment(env);
        Object.assign(env, options.env);
        const repo = this.repositories.get(dir);
        if (repo) env.GIT_DIR = repo.privateDir;
        argv.splice(argv.length - args.length, 0, "--no-optional-locks", ...(options.config ?? []));
        if (!options.maxBuffer) return runProcess(argv, { env, timeoutMs: 3000 });
        let output: string | undefined;
        let exceeded = false;
        const result = runProcess(argv, {
          env,
          timeoutMs: 3000,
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
      const child = resolve(dir, path);
      if (!relativePathWithin(dir, child) || isAbsolute(path))
        unavailable("An attached Git submodule path could not be verified.");
      if (lstatSync(join(child, ".git"), { throwIfNoEntry: false })) {
        this.repo(child);
        this.validateSubmodules(child);
      }
    }
  }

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
      isolateEnvironment(invocation.env);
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

  /** Normalize with Git only when hash semantics can be proved without invoking a clean filter. */
  private hash(dir: string, paths: string[]): GitRunResult {
    const { common, privateDir } = this.repo(dir);
    if (
      Object.keys(process.env).some((key) =>
        /^GIT_(?:CONFIG(?:_COUNT|_PARAMETERS)?|ATTR_SOURCE)$/.test(key),
      ) ||
      ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM"].some(
        (key) => process.env[key] && process.env[key] !== "/dev/null",
      )
    )
      return unavailable("Inherited Git conversion settings cannot be matched safely.");
    this.track(join(common, "info", "attributes"));
    const config = this.inspect(dir, ["config", "--no-includes", "--null", "--list"]);
    if (config.code) return unavailable("Git conversion configuration is unreadable.");
    const configEntries = new Map(
      config.stdout
        .split("\0")
        .filter(Boolean)
        .map((entry) => {
          const split = entry.indexOf("\n");
          return split < 0 ? [entry, "true"] : [entry.slice(0, split), entry.slice(split + 1)];
        }),
    );
    const userConfig = [
      join(homedir(), ".gitconfig"),
      join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "git", "config"),
      "/etc/gitconfig",
      "/usr/local/etc/gitconfig",
      "/opt/homebrew/etc/gitconfig",
    ];
    for (const path of userConfig) {
      if (!this.track(path)) continue;
      observePath(path, "content");
      const read = this.inspect(dir, [
        "config",
        "--file",
        path,
        "--no-includes",
        "--name-only",
        "--get-regexp",
        "^(include(if)?\\.|core\\.(attributesfile|autocrlf|eol|safecrlf|checkroundtripencoding)$|filter\\.)",
      ]);
      if (read.code !== 1 || read.stderr)
        return unavailable("Global Git conversion configuration cannot be matched safely.");
    }
    const systemAttrs = [
      "/etc/gitattributes",
      "/usr/local/etc/gitattributes",
      "/opt/homebrew/etc/gitattributes",
    ];
    for (const path of systemAttrs) {
      if (this.track(path)) return unavailable("System Git attributes cannot be matched safely.");
    }
    const attr = configEntries.get("core.attributesfile");
    if (attr && attr !== "/dev/null") return unavailable("Custom Git attributes cannot be matched safely.");
    if (
      !attr &&
      this.track(join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "git", "attributes"))
    )
      return unavailable("Global Git attributes cannot be matched safely.");
    // Track the index and all worktree attribute inputs before Git evaluates them.
    this.track(join(privateDir, "index"));
    const files = paths.map((path) => {
      const full = resolve(dir, path);
      if (isAbsolute(path) || !relativePathWithin(dir, full))
        return unavailable("A locked test path is unsafe.");
      for (let parent = dirname(full); isPathWithin(dir, parent); parent = dirname(parent)) {
        const attrs = join(parent, ".gitattributes");
        if (this.track(attrs)?.isFile()) observePath(attrs, "content");
        if (parent === dir) break;
      }
      const bytes = this.read(full);
      if (!bytes) return unavailable("A locked test changed during the read.");
      return bytes;
    });
    const attributeNames = ["filter", "text", "crlf", "eol", "ident", "working-tree-encoding"];
    const attrs = this.inspect(dir, ["check-attr", "-z", ...attributeNames, "--", ...paths]);
    const fields = attrs.stdout.split("\0");
    if (attrs.code || fields.length !== 1 + paths.length * attributeNames.length * 3 || fields.at(-1))
      return unavailable("Git attributes are unreadable.");
    const objectFormat = this.inspect(dir, ["rev-parse", "--show-object-format"]).stdout.trim();
    if (!["sha1", "sha256"].includes(objectFormat)) return unavailable("Git object format is unknown.");
    const ids = files.map((bytes, index) => {
      const attributes = attributeNames.map((name, col) => {
        const i = 3 * (index * attributeNames.length + col);
        if (fields[i] !== paths[index] || fields[i + 1] !== name)
          return unavailable("Git attributes are ambiguous.");
        return fields[i + 2];
      });
      const [filter, text, crlf, eol, ident, encoding] = attributes;
      const set = (value: string) => value !== "unspecified" && value !== "unset";
      if (set(filter) || set(encoding) || (set(ident) && bytes.includes("$Id:")))
        return unavailable("An external or unsupported Git normalization applies to a locked test.");
      let normalized = bytes;
      const auto = configEntries.get("core.autocrlf")?.toLowerCase() ?? "false";
      const safeCrlf = configEntries.get("core.safecrlf")?.toLowerCase();
      const binary = text === "unset" || (text === "unspecified" && crlf === "unset");
      if (!binary && safeCrlf && !["false", "no", "off", "0", "warn"].includes(safeCrlf))
        return unavailable("Git safe CRLF settings cannot be matched safely.");
      if (bytes.includes("\r\n")) {
        if (binary) {
          // Binary paths deliberately bypass line-ending conversion.
        } else if (
          text === "set" ||
          (text === "unspecified" && (eol === "lf" || eol === "crlf" || crlf === "set" || crlf === "input"))
        ) {
          normalized = Buffer.from(bytes.toString("latin1").replaceAll("\r\n", "\n"), "latin1");
        } else if (
          text !== "unspecified" ||
          crlf !== "unspecified" ||
          eol !== "unspecified" ||
          !["false", "no", "off", "0"].includes(auto)
        ) {
          return unavailable("Index-dependent Git line ending normalization cannot be verified safely.");
        }
      }
      return createHash(objectFormat)
        .update("blob " + normalized.length + "\0")
        .update(normalized)
        .digest("hex");
    });
    return { code: 0, stdout: ids.join("\n") + "\n", stderr: "" };
  }

  /** Read one pathname without admitting any other configuration into the ignore command. */
  private configuredExcludes(dir: string, path?: string): string | undefined {
    const result = this.inspect(
      dir,
      [
        "config",
        ...(path ? ["--file", path] : []),
        "--no-includes",
        "--null",
        "--path",
        "--get",
        "core.excludesFile",
      ],
      { maxBuffer: catalogLimit },
    );
    if (result.stderr || result.code > 1 || result.termination || result.outputLimitExceeded)
      return unavailable("Git ignore configuration could not be verified.");
    if (result.code === 1) return undefined;
    if (!result.stdout.endsWith("\0")) return unavailable("Git ignore configuration could not be verified.");
    return result.stdout.slice(0, -1);
  }

  /** Only the service user's global configuration can select an excludes file outside the checkout. */
  private globalExcludes(dir: string, home: string, xdgGit: string): string | undefined {
    const override = process.env.GIT_CONFIG_GLOBAL;
    const paths = override === undefined ? [join(home, ".gitconfig"), join(xdgGit, "config")] : [override];
    for (const path of paths) {
      if (path === "/dev/null") continue;
      if (!isAbsolute(path)) return unavailable("Git ignore configuration could not be verified.");
      const file = resolve(path);
      const stat = this.track(file);
      if (!stat) continue;
      if (!stat.isFile()) return unavailable("Git ignore configuration could not be verified.");
      observePath(file, "content");
      const excludes = this.configuredExcludes(dir, file);
      if (excludes !== undefined) return excludes ? resolve(dir, excludes) : "";
    }
  }

  /** Bind ignore rules to the checkout and the request's existing offline Git policy. */
  private observeIgnoreInputs(dir: string, stdin: Uint8Array | undefined) {
    const { common } = this.repo(dir);
    const paths = Buffer.from(stdin ?? [])
      .toString()
      .split("\0");
    const rules = new Set([join(common, "info", "exclude")]);
    if (paths.pop() !== "" || !paths.length) return unavailable("The Git ignore input is invalid.");
    for (const raw of paths) {
      const path = raw.slice(2);
      if (!raw.startsWith("./") || !changePath(path))
        return unavailable("A Git ignore path cannot be verified.");
      for (let parent = dirname(join(dir, path)); ; parent = dirname(parent)) {
        rules.add(join(parent, ".gitignore"));
        if (parent === dir) break;
      }
    }
    const excludes = this.configuredExcludes(dir);
    let globals: string | undefined;
    if (excludes !== undefined) {
      const path = resolve(dir, excludes);
      if (!isPathWithin(dir, path) && !isPathWithin(common, path))
        return unavailable("A Git excludes file is outside the verified checkout.");
      rules.add(path);
    } else {
      const home = process.env.HOME ?? homedir();
      const xdgGit = join(process.env.XDG_CONFIG_HOME ?? join(home, ".config"), "git");
      globals = this.globalExcludes(dir, home, xdgGit);
      if (globals !== "" && globals !== "/dev/null") rules.add(globals ?? join(xdgGit, "ignore"));
    }
    for (const file of rules) {
      const stat = this.track(file);
      if (stat && file === globals && !stat.isFile())
        return unavailable("Git ignore configuration could not be verified.");
      if (stat?.isFile()) observePath(file, "content");
    }
    return globals;
  }

  run(dir: string, args: string[], invocation: Invocation, timeoutMs: number, stdin?: Uint8Array) {
    try {
      if (args[0] === "hash-object") return this.hash(dir, args.slice(2));
      const command = args.find((arg) => !globalArgs.has(arg));
      if (command === "check-ignore") {
        const excludes = this.observeIgnoreInputs(dir, stdin);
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

  finish() {
    if (this.error) throw this.error;
    for (const path of this.snapshots.keys()) this.track(path);
  }
}

/** Run synchronous projection reads with the shared offline Git isolation and a bound checkout policy. */
export function withTaskGit<T>(root: string, rows: TaskRepoRecord[], read: () => T): T {
  const scope = new GitRead(root, rows);
  return withGitReadScope(scope, () => {
    const result = read();
    scope.finish();
    return result;
  });
}

type DiffRead = {
  kind: "numstat" | "name-status" | "patch";
  head: string;
  base: string | null;
  paths?: string[];
};

const diffOptions = [
  "--no-ext-diff",
  "--no-textconv",
  "--ignore-submodules=dirty",
  "--submodule=short",
  "--no-color",
  "--src-prefix=a/",
  "--dst-prefix=b/",
  "--no-indent-heuristic",
  "--diff-algorithm=myers",
  "--find-renames",
  "-l1000",
];

type ObjectRead =
  | { kind: "format" }
  | { kind: "commit"; oid: string }
  | { kind: "blob"; oid: string }
  | { kind: "history"; base: string; head: string }
  | { kind: "parent"; oid: string }
  | { kind: "tree"; oid: string; paths: string[] };

export class ChangeGit {
  private store: string | undefined;

  constructor(
    private readonly scope: GitRead,
    private readonly root: string,
    private readonly row: TaskRepoRecord,
  ) {}

  /** Bind the repository to this attachment alone, even if other tasks share its instance. */
  get directory(): string {
    const dir = resolve(this.root, this.row.repo);
    if ((this.row.repo !== "." && !changePath(this.row.repo)) || !isPathWithin(this.root, dir))
      return unavailable("The repository attachment is invalid.");
    this.scope.repo(dir);
    return dir;
  }

  /** Check object store boundaries before Git reads any object, including packed-object indexes. */
  private objectStore() {
    if (this.store) return this.store;
    const { common } = this.scope.repo(this.directory);
    const root = join(common, "objects");
    for (const directory of [root, join(root, "pack"), join(root, "info")]) {
      if (!this.scope.track(directory)?.isDirectory()) continue;
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        if (entry.isSymbolicLink())
          return unavailable("A Git object store resolves through a symbolic link.");
        if (directory === root && /^[0-9a-f]{2}$/.test(entry.name) && entry.isDirectory()) {
          const loose = join(directory, entry.name);
          this.scope.track(loose);
          if (readdirSync(loose, { withFileTypes: true }).some((file) => !file.isFile()))
            return unavailable("A Git object does not belong to the verified object store.");
        }
        if (entry.name === "commit-graphs" && entry.isDirectory()) {
          const graphs = join(directory, entry.name);
          this.scope.track(graphs);
          if (readdirSync(graphs, { withFileTypes: true }).some((file) => !file.isFile()))
            return unavailable("A Git commit graph could not be verified.");
        }
      }
    }
    this.store = root;
    return root;
  }

  /** A shallow boundary can hide parents and invalidate commit range membership. */
  hasShallowHistory(): boolean {
    const result = this.scope.inspect(this.directory, ["rev-parse", "--is-shallow-repository"]);
    if (result.code || result.termination || !["true\n", "false\n"].includes(result.stdout))
      return unavailable("The attached Git history boundary could not be verified.");
    return result.stdout === "true\n";
  }

  /** Read only the object or exact path requested by one of the fixed comparison operations. */
  objects(options: ObjectRead) {
    const dir = this.directory;
    this.objectStore();
    const oids = "oid" in options ? [options.oid] : "head" in options ? [options.head, options.base] : [];
    if (!oids.every(isOid) || ("paths" in options && !options.paths.every(changePath)))
      return unavailable("The Git object or path could not be verified.");
    let args: string[];
    switch (options.kind) {
      case "format":
        args = ["rev-parse", "--show-object-format"];
        break;
      case "commit":
        args = ["cat-file", "-t", options.oid];
        break;
      case "blob":
        args = ["cat-file", "blob", options.oid];
        break;
      case "history":
        args = [
          "log",
          "-z",
          "--format=%H%x00%s",
          "--encoding=UTF-8",
          "--no-notes",
          "--no-show-signature",
          options.head,
          "--not",
          options.base,
          "--",
        ];
        break;
      case "parent":
        args = ["log", "-1", "--format=%P", "--no-notes", "--no-show-signature", options.oid, "--"];
        break;
      case "tree":
        args = ["ls-tree", "-z", options.oid, "--", ...options.paths];
        break;
    }
    const result = this.scope.inspect(dir, args, {
      maxBuffer: options.kind === "blob" ? 4096 : catalogLimit,
      env: { GIT_GRAFT_FILE: "/dev/null" },
    });
    if (result.code || result.termination || result.outputLimitExceeded)
      return unavailable("The requested Git objects could not be read locally.");
    return result.stdout;
  }

  /** Read source metadata only after resolving the worktree within this attachment's common directory. */
  worktree(dir: string) {
    const source = this.scope.repo(dir);
    const primary = this.scope.repo(this.directory);
    if (source.common !== primary.common)
      return unavailable("The checkout does not belong to the selected repository.");
    return {
      ...source,
      read: (path: string) => this.scope.read(path),
      track: (path: string) => this.scope.track(path),
    };
  }

  /** Admit built-in working-tree conversion settings and reject external filter drivers. */
  workingConfig(dir: string) {
    this.worktree(dir);
    const config = this.scope.inspect(dir, ["config", "--no-includes", "--null", "--list"], {
      maxBuffer: catalogLimit,
    });
    const sharedIndex = this.scope.inspect(dir, ["rev-parse", "--shared-index-path"], {
      maxBuffer: catalogLimit,
    });
    if (config.code || sharedIndex.code || sharedIndex.stdout.trim())
      return unavailable("The working-tree configuration or split index cannot be verified.");
    const supported = new Map<string, string>();
    for (const entry of config.stdout.split("\0").filter(Boolean)) {
      const split = entry.indexOf("\n");
      const key = split < 0 ? entry : entry.slice(0, split);
      const value =
        split < 0
          ? "true"
          : entry
              .slice(split + 1)
              .trim()
              .toLowerCase();
      if (
        (/^filter\..*\.(?:clean|process)$/.test(key) && value) ||
        (key === "core.attributesfile" && value !== "/dev/null")
      )
        return unavailable("The working tree uses an external Git filter or attributes file.");
      if (/^core\.(?:autocrlf|eol|safecrlf|filemode|symlinks|ignorecase)$/.test(key)) {
        if (!/^(?:true|false|yes|no|on|off|[01]|input|lf|crlf|native|warn)$/.test(value))
          return unavailable("A working-tree conversion setting could not be verified.");
        supported.set(key.slice(5), value);
      }
    }
    return [...supported].map(([key, value]) => `\t${key} = ${value}\n`).join("");
  }

  /** Run a bounded comparison on pinned trees, or on a private tracked-file snapshot. */
  diff(options: DiffRead, snapshot?: string) {
    const { kind, head, base, paths = [] } = options;
    if (!isOid(head) || (base !== null && !isOid(base)) || !paths.every(changePath) || paths.length > 2)
      return unavailable("The diff selection could not be verified.");
    const dir = this.directory;
    const { common } = this.scope.repo(dir);
    const objects = this.objectStore();
    this.scope.track(join(common, "info", "attributes"));
    this.scope.track(join(common, "info", "grafts"));
    const args = snapshot ? ["diff"] : ["diff-tree", "--no-commit-id", "-r"];
    args.push(...diffOptions);
    args.push("-O/dev/null");
    if (kind === "patch")
      args.push(
        "--patch",
        "--no-function-context",
        "--unified=2147483647",
        "--output-indicator-new=+",
        "--output-indicator-old=-",
        "--output-indicator-context= ",
      );
    else args.push("--" + kind, "-z");
    if (base) args.push(base);
    else if (!snapshot) args.push("--root");
    args.push(head, "--", ...paths);
    const result = this.scope.inspect(snapshot ?? dir, args, {
      config: [
        "-c",
        "core.attributesfile=/dev/null",
        "-c",
        "core.quotePath=true",
        "-c",
        "submodule.recurse=false",
        ...(!snapshot ? ["--attr-source=" + head] : []),
      ],
      env: { GIT_GRAFT_FILE: "/dev/null", GIT_OBJECT_DIRECTORY: snapshot ? objects : undefined },
      maxBuffer: kind === "patch" ? patchLimit : catalogLimit,
    });
    if (kind === "patch" && result.outputLimitExceeded) return { truncated: true, stdout: "" };
    if (result.code || result.termination || result.outputLimitExceeded)
      return unavailable("The Git comparison could not complete within the read limits.");
    return { truncated: false, stdout: result.stdout };
  }

  /** Include local diff classification inputs in the immutable patch cache's identity. */
  patchInputs(): string {
    const { common, privateDir } = this.scope.repo(this.directory);
    const digest = createHash("sha256");
    for (const path of [
      join(common, "config"),
      join(privateDir, "config.worktree"),
      join(common, "info", "attributes"),
    ]) {
      const stat = this.scope.track(path);
      digest.update(stat ? [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":") : "-");
      digest.update("\0");
    }
    return digest.digest("hex");
  }

  /** Enumerate staged entries without passing filenames to Git or following submodules. */
  tracked(dir: string) {
    this.worktree(dir);
    const result = this.scope.inspect(dir, ["ls-files", "--stage", "-z"], { maxBuffer: catalogLimit });
    if (result.code || result.termination || result.outputLimitExceeded)
      return unavailable("The attached Git index could not be inspected.");
    return result.stdout;
  }

  /** Verify the scope again before returning or putting a result in the shared cache. */
  verify(): void {
    this.scope.finish();
  }
}

/** Limit change queries to one selected attachment and use the existing readiness dispatcher for probes. */
export function withChangeGit<T>(root: string, row: TaskRepoRecord, read: (git: ChangeGit) => T): T {
  const scope = new GitRead(root, [row]);
  return withinProcessDeadline(Date.now() + 8000, () =>
    withGitReadScope(scope, () => {
      const result = read(new ChangeGit(scope, root, row));
      scope.finish();
      return result;
    }),
  );
}
