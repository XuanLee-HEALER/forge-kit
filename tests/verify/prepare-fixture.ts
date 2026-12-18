import { expect } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { stringify } from "yaml";
import { kit, sandbox } from "../helpers/sandbox";

type Action = { purpose: "prepare" | "verify" | "parse"; argv: string[]; cwd: string; inputs?: string[] };
type Settings = {
  stages?: string[];
  environment?: "worktree" | "isolated";
  prepare?: string[];
  timeout_ms?: number;
  prepare_timeout_ms?: number;
  repos?: Record<string, { prepare_timeout_ms: number }>;
};
type Stage = { action: string; options?: string[]; failure_parser?: string };
type Result = ReturnType<ReturnType<typeof sandbox>["run"]>;
type Receipt = {
  seq: number;
  sha: string;
  status: string;
  meta: {
    environment: string;
    freeze_seq: number;
    failed_phase?: string;
    reuse_key: string;
    policy_sha256: string;
    stages: { stage: string; exit_code: number }[];
  };
};
type Step = {
  id: string;
  args: string[];
  cwd: string;
  head: string;
  checkout: string;
  home: string;
  tmp: string;
  environment: string;
  noSystem: string;
  offline?: string;
  stage?: string;
  sha: string;
  activeSha: string;
  hostHomeVisible: boolean;
  hostTmpVisible: boolean;
  value: string | null;
};

/** A clean instance checkout at B and a linked task worktree at H, both driven by the candidate CLI. */
export function prepareFixture(baselineFiles: Record<string, string> = {}) {
  const s = sandbox();
  try {
    const root = realpathSync(s.root);
    const source = join(realpathSync(s.work), "service");
    const dir = join(root, "candidate");
    const workbench = join(s.work, ".workbench");
    const adapters = join(workbench, "actions");
    const tmp = join(root, "operator-tmp");
    const trace = join(root, "trace.jsonl");
    const id = "prepare-task";
    const cli = [process.execPath, join(kit, "src/bin/cli.ts")];
    for (const path of [source, adapters, tmp]) mkdirSync(path, { recursive: true });
    for (const file of ["models.toml", "ship-policy.yaml"]) {
      copyFileSync(join(kit, "templates", file), join(workbench, file));
    }
    s.env.TMPDIR = tmp;
    s.env.FORGE_WORKBENCH_ROOT = s.work;
    writeFileSync(join(s.home, "operator-home"), "operator home");
    writeFileSync(join(tmp, "operator-tmp"), "operator tmp");

    const git = (cwd: string, ...args: string[]) => s.git(cwd, ...args).trim();
    const initGit = (cwd: string) => {
      git(cwd, "init", "-b", "main");
      git(cwd, "config", "user.name", "Prepare fixture");
      git(cwd, "config", "user.email", "prepare@example.invalid");
    };
    initGit(source);

    const file = (cwd: string, name: string, bytes: string) => {
      const path = join(cwd, name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, bytes);
    };
    const commit = (cwd: string, message: string, ...paths: string[]) => {
      git(cwd, "add", "--", ...paths);
      git(cwd, "commit", "-m", message);
      return git(cwd, "rev-parse", "HEAD");
    };
    file(source, ".gitignore", "node_modules/\n");
    file(source, "tracked.txt", "base\n");
    for (const [name, contents] of Object.entries(baselineFiles)) file(source, name, contents);
    const base = commit(source, "baseline", ".gitignore", "tracked.txt", ...Object.keys(baselineFiles));
    git(source, "worktree", "add", "-b", "feature-prepare", dir);
    file(dir, "tracked.txt", "candidate\n");
    commit(dir, "candidate", "tracked.txt");

    const call = (...args: string[]) => s.run([...cli, ...args]);
    const ledger = (...args: string[]) => JSON.parse(s.ok([...cli, "ledger", ...args]));
    const open = () => {
      const head = git(dir, "rev-parse", "HEAD");
      ledger(
        "open",
        "--id",
        id,
        "--title",
        id,
        "--repo",
        "service",
        "--branch",
        "feature-prepare",
        "--worktree",
        dir,
        "--base",
        base,
        "--head",
        head,
        "--depth",
        "targeted",
        "--endpoint",
        "local",
      );
      s.privateFile(
        ".workbench/specs/" + id + "/scope.md",
        "Exercise the declared verification recipe.\n\n## Assumptions & Missing Inputs\n- NONE\n",
      );
      return { head, freeze: ledger("freeze", id).spec.freeze_seq as number };
    };
    const configure = (
      actions: Record<string, Action>,
      settings: Settings,
      stages: Record<string, Stage> = Object.fromEntries(
        Object.entries(actions)
          .filter(([, a]) => a.purpose === "verify")
          .map(([name]) => [name, { action: name }]),
      ),
    ) => {
      s.privateFile(
        ".workbench/workbench.yaml",
        stringify({
          repos: ["service"],
          extensions: { actions, stages, verification: { stages: Object.keys(stages), ...settings } },
        }),
      );
    };
    const verify = (...options: string[]) =>
      call("verify", "--task", id, "--repo", "service", "--mode", "all", ...options);
    const receipts = (): Receipt[] =>
      ledger("status", "--task", id, "--json")
        .events.filter(
          (event: { event_type: string; payload_json: string }) =>
            event.event_type === "EVIDENCE_CAPTURED" && JSON.parse(event.payload_json).kind === "verify",
        )
        .map((event: { seq: number; sha: string; payload_json: string }) => ({
          ...JSON.parse(event.payload_json),
          seq: event.seq,
          sha: event.sha,
        }));
    const steps = (): Step[] =>
      existsSync(trace)
        ? readFileSync(trace, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line))
        : [];
    const prologue = `
      import {appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync} from "node:fs";
      import {join} from "node:path";
      const env = process.env;
      const checkout = env.FORGE_VERIFY_CHECKOUT;
      const git = (...args) => {
        const result = Bun.spawnSync(["git", "-C", checkout, ...args]);
        if (result.exitCode !== 0) throw Error(result.stderr.toString());
        return result.stdout.toString().trim();
      };
      const artifact = join(checkout, "node_modules/value.txt");
      const record = (id, args, value = null) => appendFileSync(${JSON.stringify(trace)}, JSON.stringify({
        id, args, value, cwd: process.cwd(), head: git("rev-parse", "HEAD"), checkout,
        home: env.HOME, tmp: env.TMPDIR, noSystem: env.GIT_CONFIG_NOSYSTEM,
        hostHomeVisible: existsSync(join(env.HOME, "operator-home")),
        hostTmpVisible: existsSync(join(env.TMPDIR, "operator-tmp")),
        offline: env.FORGE_VERIFY_OFFLINE, stage: env.FORGE_ACTIVE_STAGE,
        sha: env.FORGE_VERIFY_SHA, activeSha: env.FORGE_VERIFY_ACTIVE_SHA, environment: env.FORGE_VERIFY_ENVIRONMENT,
      }) + "\\n");
    `;
    const probe = (
      name: string,
      extra = "",
      value = "null",
      purpose: Action["purpose"] = "prepare",
    ): Action => ({
      purpose,
      cwd: ".",
      argv: [
        process.execPath,
        "-e",
        prologue + `record(${JSON.stringify(name)}, process.argv.slice(1), ${value});\n` + extra,
      ],
    });
    const logs = () => {
      const path = join(workbench, "runs", id, "verify");
      return readdirSync(path)
        .filter((name) => name.endsWith(".log"))
        .map((name) => readFileSync(join(path, name), "utf8"))
        .join("\n");
    };
    const expectCleaned = () => expect(readdirSync(tmp)).toEqual(["operator-tmp"]);
    return {
      s,
      source,
      dir,
      adapters,
      tmp,
      trace,
      id,
      base,
      git,
      initGit,
      file,
      commit,
      call,
      ledger,
      open,
      configure,
      verify,
      receipts,
      steps,
      probe,
      prologue,
      logs,
      expectCleaned,
    };
  } catch (error) {
    s.cleanup();
    throw error;
  }
}

export type PrepareFixture = ReturnType<typeof prepareFixture>;

/** Retain stdout and stderr as assertion context for CLI failures. */
export function verifyPass(result: Result) {
  expect(result.code, result.err + result.out).toBe(0);
  return JSON.parse(result.out);
}

/** Assert the CLI refused the run and returned an actionable diagnostic. */
export function verifyFail(result: Result, diagnostic: RegExp) {
  expect(result.code, result.err + result.out).not.toBe(0);
  expect(result.err + result.out).toMatch(diagnostic);
  return result.err + result.out;
}

/** Add a locally available gitlink whose pinned revision is older than its source's HEAD. */
export function addFixedGitlink(f: PrepareFixture) {
  const library = join(f.s.root, "library");
  mkdirSync(library);
  f.initGit(library);
  f.file(library, "version.txt", "pinned submodule");
  const pinned = f.commit(library, "pin library", "version.txt");
  f.git(f.dir, "-c", "protocol.file.allow=always", "submodule", "add", library, "library");
  f.commit(f.dir, "candidate gitlink", ".gitmodules", "library");
  f.file(library, "version.txt", "later submodule");
  const later = f.commit(library, "advance library", "version.txt");
  expect(later).not.toBe(pinned);
  return pinned;
}
