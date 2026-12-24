import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { isPathWithin } from "../shared/fs-safe";
import { isOid } from "./git";
import type { GitRead, GitAttachment } from "./read-policy";
import { catalogLimit, changePath, patchLimit, unavailable } from "./read-inputs";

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

/** Fixed local object and worktree comparison operations for one selected attachment. */
export class ChangeGit {
  private store: string | undefined;

  constructor(
    private readonly scope: GitRead,
    private readonly root: string,
    private readonly row: GitAttachment,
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
