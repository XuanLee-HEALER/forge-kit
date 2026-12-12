import { createHash } from "node:crypto";
import { type BigIntStats, lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { type GitRunResult, offlineGitInvocation, runProcess, withGitReadScope } from "../git/git";
import type { TaskRepoRecord } from "../ledger/types";
import { isPathWithin, relativePathWithin, withBoundRegularFile } from "../shared/fs-safe";

const readCommands = new Set([
  "rev-parse",
  "symbolic-ref",
  "worktree",
  "check-ref-format",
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

  private track(path: string): BigIntStats | null {
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false }) ?? null;
    if (stat && (stat.isSymbolicLink() || realpathSync.native(path) !== path))
      unavailable("A Git input resolves through a symbolic link.");
    if (this.snapshots.has(path) && !sameStat(this.snapshots.get(path) ?? null, stat))
      unavailable("Git inputs changed during the read.");
    this.snapshots.set(path, stat);
    return stat;
  }

  private read(path: string): Buffer | null {
    const stat = this.track(path);
    if (!stat) return null;
    if (!stat.isFile()) return unavailable("A Git input is not a regular file.");
    return withBoundRegularFile(path, stat, (fd) => readFileSync(fd));
  }

  private repo(dir: string): Repository {
    const prior = this.repositories.get(dir);
    if (prior) return prior;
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

    for (const path of [join(common, "config"), join(privateDir, "config.worktree")]) {
      const config = this.read(path);
      // Parse with Git's config reader without includes, before any regular Git command sees the file.
      if (config) {
        const result = this.inspect(dir, ["config", "--file", path, "--no-includes", "--null", "--list"]);
        if (result.code) return unavailable("Git configuration could not be verified.");
        for (const entry of result.stdout.split("\0")) {
          if (/^(?:include(?:if)?\.|extensions\.partialclone|remote\..*\.promisor)/i.test(entry))
            return unavailable("Git configuration requires unverified includes or objects.");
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
    for (const alternates of ["alternates", "http-alternates"])
      if (this.read(join(common, "objects", "info", alternates))?.length)
        return unavailable("External Git object stores cannot be verified.");
    const found = { common, privateDir };
    this.repositories.set(dir, found);
    return found;
  }

  /** Internal probes always use the same offline invocation and bypass the request dispatcher. */
  private inspect(dir: string, args: string[]) {
    return withGitReadScope(
      {
        prepare: (_dir, _args, invocation) => invocation,
        run: () => unavailable("Unexpected Git dispatch."),
      },
      () => {
        const { argv, env } = offlineGitInvocation(dir, args);
        isolateEnvironment(env);
        return runProcess(argv, { env, timeoutMs: 3000 });
      },
    );
  }

  private validateSubmodules(dir: string) {
    const index = this.inspect(dir, ["ls-files", "--stage", "-z"]);
    if (index.code) unavailable("The attached Git index could not be inspected.");
    for (const line of index.stdout.split("\0")) {
      if (!line.startsWith("160000 ")) continue;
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
        (command === "worktree" && operands.join(" ") !== "list --porcelain -z") ||
        (command === "symbolic-ref" && (operands.length !== 2 || operands[0] !== "--quiet")) ||
        (command === "hash-object" && operands[0] !== "--")
      )
        unavailable("The requested Git operation is outside the read policy.");
      // Syntax-only check-ref-format also serves multi-repo workbench roots with no Git checkout.
      if (command !== "check-ref-format" || dir !== this.root || this.primary.has(dir)) this.repo(dir);
      else invocation.argv[2] = "/";
      if (command === "ls-files" && operands.includes("--recurse-submodules")) this.validateSubmodules(dir);
      if (command === "rev-parse" && operands[0] === "--verify") {
        const ref = operands.at(-1)?.split("^", 1)[0];
        if (ref?.startsWith("refs/")) {
          const { common } = this.repo(dir);
          const path = resolve(common, ref);
          if (!relativePathWithin(join(common, "refs"), path)) unavailable("Invalid Git reference.");
          this.track(path);
        }
      }
      isolateEnvironment(invocation.env);
      invocation.argv.splice(invocation.argv.length - args.length, 0, "-c", "core.attributesfile=/dev/null");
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
        this.track(join(parent, ".gitattributes"));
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

  run(dir: string, args: string[], invocation: Invocation, timeoutMs: number) {
    try {
      if (args[0] === "hash-object") return this.hash(dir, args.slice(2));
      const result = runProcess(invocation.argv, { env: invocation.env, timeoutMs });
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
