import { expect } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { stringify } from "yaml";
import type { TaskRepoRecord } from "../../src/ledger/base/types";
import { developerGit } from "../helpers/git-tool";
import { httpFixture, openTask, taskPath, writeFixtureFile } from "./http-fixture";

export type ChangeFile = {
  path: string;
  old_path: string | null;
  status: string;
  added: number | null;
  deleted: number | null;
  binary: boolean;
  locked_test: boolean;
  restricted_path: boolean;
};
export type Changes = {
  available: boolean;
  task_id: string;
  repos: { repo: string; branch: string }[];
  selected: {
    repo: string;
    branch: string;
    base_sha: string;
    head_sha: string;
    mode: string;
    commit: string | null;
    working_available: boolean;
    working_unavailable_reason: string | null;
  } | null;
  commits: { sha: string; title: string }[];
  files: ChangeFile[];
  totals: { files: number; added: number; deleted: number };
  warnings: string[];
};
export type Diff = Omit<ChangeFile, "locked_test" | "restricted_path"> & {
  available: boolean;
  repo: string;
  mode: string;
  base_sha: string;
  head_sha: string;
  commit: string | null;
  truncated: boolean;
  hunks: {
    old_start: number;
    old_count: number;
    new_start: number;
    new_count: number;
    lines: { type: string; old_line: number | null; new_line: number | null; text: string }[];
  }[];
  warnings: string[];
  raw_patch?: string;
};

export const file = (
  path: string,
  status: string,
  added: number | null,
  deleted: number | null,
  options: Partial<ChangeFile> = {},
): ChangeFile => ({
  path,
  status,
  added,
  deleted,
  old_path: null,
  binary: false,
  locked_test: false,
  restricted_path: false,
  ...options,
});

type V = Pick<TaskRepoRecord, "repo" | "branch" | "head_sha" | "base_sha"> & { worktree?: string };
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

/** Share the real loopback service and give its Git subprocesses a disposable observation shim. */
export function changesFixture() {
  const http = httpFixture();
  const a = http.workspace("alpha");
  const b = http.workspace("bravo");
  const ledger = a.ledger!;
  const trace = join(http.root, "git-invocations");
  const hugeOutput = join(http.root, "large-patch-produced");
  const gitPath = developerGit || "/usr/bin/git";
  const bin = join(http.root, "bin");
  const realEnv = { ...http.env, PATH: "/usr/bin:/bin" };
  writeFixtureFile(
    join(bin, "git"),
    [
      "#!/bin/sh",
      `printf '%s\\t' "$GIT_OPTIONAL_LOCKS" "$GIT_NO_LAZY_FETCH" "$GIT_ALLOW_PROTOCOL" "$@" >> ${quote(trace)}`,
      `printf '\\n' >> ${quote(trace)}`,
      'case " $* " in',
      `  *" --patch "*" huge.txt "*) ${quote(gitPath)} "$@" | /usr/bin/tee ${quote(hugeOutput)}; exit $? ;;`,
      "esac",
      `exec ${quote(gitPath)} "$@"`,
      "",
    ].join("\n"),
  );
  const priorPath = process.env.PATH;

  function git(dir: string, args: string[], stdin?: string) {
    const result = Bun.spawnSync([gitPath, "-C", dir, ...args], {
      env: realEnv,
      ...(stdin !== undefined ? { stdin: Buffer.from(stdin) } : {}),
    });
    expect(result.exitCode, `${args.join(" ")}: ${result.stderr.toString()}`).toBe(0);
    return result.stdout.toString().trim();
  }

  function configure(root: string, repos: string[]) {
    writeFixtureFile(
      join(root, ".workbench/workbench.yaml"),
      stringify({ name: "changes", repos, ledger: { enabled: true } }),
    );
  }

  function init(dir: string) {
    mkdirSync(dir, { recursive: true });
    git(dir, ["init", "-b", "feature"]);
    git(dir, ["config", "user.name", "Fixture"]);
    git(dir, ["config", "user.email", "fixture@example.invalid"]);
    git(dir, ["config", "commit.gpgsign", "false"]);
  }

  function commit(dir: string, title: string, paths: string[]) {
    git(dir, ["add", "--", ...paths]);
    git(dir, ["commit", "-m", title]);
    return git(dir, ["rev-parse", "HEAD"]);
  }

  function mount(taskId: string, mounts: V[], ws = a) {
    const target = ws.ledger!;
    openTask(target, taskId);
    for (const version of mounts) {
      target.attachRepo({ task_id: taskId, ...version });
    }
  }

  function start() {
    http.registry();
    process.env.PATH = [bin, priorPath].filter(Boolean).join(":");
    return http.start();
  }

  function request(
    taskId: string,
    endpoint: "changes" | "diff",
    query: Record<string, string> = {},
    instance = "alpha",
  ) {
    const suffix = new URLSearchParams(query).toString();
    return taskPath(instance, taskId) + "/" + endpoint + (suffix ? "?" + suffix : "");
  }

  return {
    a,
    b,
    http,
    ledger,
    trace,
    hugeOutput,
    git,
    configure,
    init,
    commit,
    mount,
    start,
    request,
    calls: () =>
      existsSync(trace)
        ? readFileSync(trace, "utf8")
            .trimEnd()
            .split("\n")
            .filter(Boolean)
            .map((line) => line.split("\t"))
        : [],
    patches: () =>
      existsSync(trace)
        ? readFileSync(trace, "utf8")
            .split("\n")
            .filter((line) => line.split("\t").includes("--patch")).length
        : 0,
    async close() {
      if (priorPath === undefined) delete process.env.PATH;
      else process.env.PATH = priorPath;
      await http.close();
    },
  };
}

export type Fixture = ReturnType<typeof changesFixture>;
export type Server = ReturnType<Fixture["start"]>;

/** Construct fixed first/second-parent and unrelated roots without inheriting a host repository. */
export function gitGraph(f: Fixture) {
  const dir = f.a.path;
  const app = join(dir, "app");
  f.configure(dir, [".", "app"]);
  f.init(dir);
  const touch = (path: string, body: string | Uint8Array) => writeFixtureFile(join(dir, path), body);
  touch("shared.txt", "keep\nbefore\nlast\n");
  touch("stable.txt", "stable\n");
  touch("deleted.txt", "delete me\n");
  touch("auth/renamed.txt", "renamed from a restricted path\n");
  touch("plain.txt", "renamed into a restricted path\n");
  touch("type.txt", "regular file\n");
  const base = f.commit(dir, "Base", [
    "shared.txt",
    "stable.txt",
    "deleted.txt",
    "auth/renamed.txt",
    "plain.txt",
    "type.txt",
  ]);
  touch("shared.txt", "keep\nafter\nlast\n");
  const first = f.commit(dir, "First", ["shared.txt"]);
  const firstTree = f.git(dir, ["rev-parse", first + "^{tree}"]);
  rmSync(join(dir, "deleted.txt"));
  renameSync(join(dir, "auth/renamed.txt"), join(dir, "moved.txt"));
  mkdirSync(join(dir, "migration"));
  renameSync(join(dir, "plain.txt"), join(dir, "migration/renamed.txt"));
  rmSync(join(dir, "type.txt"));
  symlinkSync("shared.txt", join(dir, "type.txt"));
  touch("added.txt", "one\ntwo\n");
  touch("binary.dat", Uint8Array.of(0, 19, 66, 73, 78, 65, 82, 89));
  const second = f.commit(dir, "Second", [
    "added.txt",
    "auth/renamed.txt",
    "binary.dat",
    "deleted.txt",
    "migration/renamed.txt",
    "moved.txt",
    "plain.txt",
    "type.txt",
  ]);
  const blob = f.git(dir, ["hash-object", "-w", "--stdin"], "side root\n");
  const sideTree = f.git(dir, ["mktree"], `100644 blob ${blob}\tside.txt\n`);
  const root = f.git(dir, ["commit-tree", sideTree, "-m", "Independent root"]);
  const outside = f.git(dir, ["commit-tree", firstTree, "-p", base, "-m", "Outside"]);
  touch("merged.txt", "from merge\n");
  const mergeTreeSource = f.commit(dir, "Merge tree source", ["merged.txt"]);
  const mergeTree = f.git(dir, ["rev-parse", mergeTreeSource + "^{tree}"]);
  const head = f.git(dir, ["commit-tree", mergeTree, "-p", second, "-p", root, "-m", "Merge"]);
  f.git(dir, ["update-ref", "refs/heads/feature", head]);
  f.init(app);
  writeFixtureFile(join(app, "shared.txt"), "second repo before\n");
  writeFixtureFile(join(app, ".gitattributes"), "*.txt diff=probe filter=probe\n");
  const appBase = f.commit(app, "App Base", [".gitattributes", "shared.txt"]);
  writeFixtureFile(join(app, "shared.txt"), "second repo after\n");
  const appHead = f.commit(app, "App Head", ["shared.txt"]);

  return {
    dir,
    app,
    base,
    head,
    first,
    second,
    root,
    outside,
    main: { repo: ".", branch: "feature", base_sha: base, head_sha: head, worktree: dir },
    other: { repo: "app", branch: "feature", base_sha: appBase, head_sha: appHead, worktree: app },
  };
}

/** Hash protected regular files, recording names, symlink targets and permissions as well as bytes. */
export function fingerprints(...roots: string[]) {
  const state = new Map<string, string>();
  function visit(path: string) {
    // SQLite updates volatile shared read marks even when DB and WAL contents are untouched.
    if (path.endsWith("/ledger.sqlite-shm")) return;
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) state.set(path, "missing");
    else if (stat.isDirectory()) {
      state.set(path, "dir:" + stat.mode);
      for (const child of readdirSync(path).sort()) visit(join(path, child));
    } else if (stat.isSymbolicLink()) state.set(path, "link:" + readlinkSync(path));
    else if (stat.isFile())
      state.set(path, stat.mode + ":" + createHash("sha256").update(readFileSync(path)).digest("hex"));
  }
  for (const path of roots) visit(path);
  return state;
}

/** Install local probes for Git subprocesses that a read-only request must never launch. */
export function gitProbes(f: Fixture, dir: string) {
  const probeDir = join(f.http.root, "probes");
  const touched = join(f.http.root, "probes-called");
  const executable = (name: string, path = join(probeDir, name)) => {
    writeFixtureFile(path, `#!/bin/sh\nprintf '%s\\n' ${quote(name)} >> ${quote(touched)}\nexit 79\n`);
    chmodSync(path, 0o755);
    return path;
  };
  executable("post-index-change");
  executable("git-remote-probe", join(f.http.root, "bin", "git-remote-probe"));
  f.git(dir, ["config", "core.hooksPath", probeDir]);
  f.git(dir, ["config", "core.fsmonitor", executable("fsmonitor")]);
  f.git(dir, ["config", "diff.external", executable("external-diff")]);
  f.git(dir, ["config", "diff.probe.textconv", executable("textconv")]);
  f.git(dir, ["config", "filter.probe.clean", executable("clean")]);
  f.git(dir, ["config", "filter.probe.required", "true"]);
  f.git(dir, ["config", "remote.origin.url", "probe::fixture"]);
  return touched;
}
