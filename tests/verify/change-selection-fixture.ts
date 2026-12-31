import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { stringify } from "yaml";
import { appendEventInTx } from "../../src/ledger/base/transactions";
import { Ledger } from "../../src/ledger/ledger";
import { kit, sandbox } from "../helpers/sandbox";

type Stage = {
  id: string;
  globs?: unknown;
  dependsOn?: unknown;
  purpose?: "verify" | "delivery" | "observe";
  argv?: string[];
};
type Binding = { name: string; dir: string; branch: string; base: string; head: string };
type Probe = {
  id: string;
  head: string;
  checkout: string;
  base?: string;
  manifest?: string;
  mode?: number;
  bytes?: string;
  directoryMode?: number;
};
export type SelectionMetadata = {
  mode: string;
  policy_sha256: string;
  reuse_key: string;
  selected_stages: string[];
  skipped_stages: { id: string; reason: string; duration_ms?: number }[];
  stages: { stage: string; exit_code: number }[];
  [key: string]: unknown;
};
export type SelectionReceipt = {
  seq: number;
  repo: string;
  status: string;
  summary: string;
  meta: SelectionMetadata;
};

export const selectionTask = "change-selection";
export const skipped = (id: string) => ({ id, reason: "no_matching_changes" });

/** Drive the candidate's public CLI with independent Git repositories and a disposable ledger. */
export function changeSelectionFixture(repos = ["app"]) {
  const s = sandbox();
  const root = realpathSync(s.root);
  const trace = join(root, "trace.jsonl");
  const readyFlag = join(root, "prepare-fails");
  const control = join(root, "control.json");
  const tmp = join(root, "operator-tmp");
  mkdirSync(tmp);
  const neighbor = join(tmp, "unowned.txt");
  writeFileSync(neighbor, "operator file");
  s.env.TMPDIR = tmp;
  s.env.FORGE_WORKBENCH_ROOT = s.work;
  const step = `
    import {appendFileSync, existsSync, readFileSync, statSync} from "node:fs";
    import {dirname} from "node:path";
    const id = process.argv.at(-1);
    const checkout = process.env.FORGE_VERIFY_CHECKOUT || process.cwd();
    const head = Bun.spawnSync(["git", "-C", checkout, "rev-parse", "HEAD"]).stdout.toString().trim();
    const base = process.env.FORGE_VERIFY_BASE_SHA;
    const manifest = process.env.FORGE_VERIFY_CHANGED_FILES_FILE;
    const available = manifest && existsSync(manifest);
    appendFileSync(${JSON.stringify(trace)}, JSON.stringify({
      id, head, checkout, base, manifest,
      mode: available ? statSync(manifest).mode & 0o777 : undefined,
      directoryMode: available ? statSync(dirname(manifest)).mode & 0o777 : undefined,
      bytes: available ? readFileSync(manifest).toString("base64") : undefined
    }) + "\\n");
    const control = ${JSON.stringify(control)};
    const settings = existsSync(control) && JSON.parse(readFileSync(control, "utf8"));
    const behavior = settings?.[id] ? { id, ...settings[id] } : settings;
    if (id === behavior?.id) {
      if (behavior.sleep) await Bun.sleep(10000);
      if (behavior.exit) process.exit(behavior.exit);
    }
    if (id === "prepare" && existsSync(${JSON.stringify(readyFlag)})) process.exit(17);
    console.log(id);
  `;
  const cli = join(kit, "src/bin/cli.ts");
  // The acceptance run exercises both shipped entry points against the same fixture contracts.
  const entry = process.env.FORGE_DIAGNOSTIC_TEST_ENTRY;
  const cliCommand =
    entry === "source"
      ? [join(kit, "bin/forge")]
      : entry === "bundle"
        ? [process.execPath, join(kit, "dist/cli.js")]
        : [process.execPath, cli];
  const call = (...args: string[]) => s.run([...cliCommand, ...args]);
  const ledger = (...args: string[]) => {
    const result = call("ledger", ...args);
    expect(result.code, result.err + result.out).toBe(0);
    return JSON.parse(result.out);
  };
  const git = (dir: string, ...args: string[]) => s.git(dir, ...args).trim();
  const write = (dir: string, path: string, value: string) => {
    const dest = join(dir, path);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, value);
  };
  const commit = (dir: string, message: string, paths: string[] = []) => {
    if (paths.length) git(dir, "add", "-A", "--", ...paths);
    git(dir, "commit", "--allow-empty", "-m", message);
    return git(dir, "rev-parse", "HEAD");
  };
  const configure = (stages: Stage[], verification = {}, prepareArgv = ["bun", "-e", step, "prepare"]) =>
    s.privateFile(
      ".workbench/workbench.yaml",
      stringify({
        repos,
        extensions: {
          actions: Object.fromEntries([
            ["prepare", { purpose: "prepare", argv: prepareArgv }],
            ...stages.map(({ id, purpose = "verify", argv }) => [
              id,
              { purpose, argv: argv ?? ["bun", "-e", step, id] },
            ]),
          ]),
          stages: Object.fromEntries(
            stages.map(({ id, globs, dependsOn }) => [
              id,
              {
                action: id,
                ...(globs !== undefined && { when_globs: globs }),
                ...(dependsOn !== undefined && { depends_on: dependsOn }),
              },
            ]),
          ),
          verification: { stages: stages.map(({ id }) => id), ...verification },
        },
      }),
    );
  const repo = (
    name: string,
    baseline = { "tracked.txt": "baseline\n" } as Record<string, string>,
    change?: (dir: string, base: string) => string,
  ) => {
    const source = join(s.work, name);
    mkdirSync(source);
    git(source, "init", "-b", "main");
    git(source, "config", "user.name", "Selection fixture");
    git(source, "config", "user.email", "fixture@example.invalid");
    for (const [path, contents] of Object.entries(baseline)) write(source, path, contents);
    const base = commit(source, "baseline " + name, Object.keys(baseline));
    const branch = "feature-" + name;
    const dir = join(root, "checkout-" + name);
    git(source, "worktree", "add", "-b", branch, dir);
    const head = change?.(dir, base) ?? base;
    return { name, dir, branch, base, head, source };
  };
  const bindingArgs = (r: Binding) => [
    "--repo",
    r.name,
    "--branch",
    r.branch,
    "--worktree",
    r.dir,
    "--base",
    r.base,
    "--head",
    r.head,
  ];
  const attach = (r: Binding, id = selectionTask) => ledger("attach", id, ...bindingArgs(r));
  const open = ([first, ...rest]: Binding[], id = selectionTask) => {
    ledger(
      "open",
      "--id",
      id,
      "--title",
      id,
      "--depth",
      "targeted",
      "--endpoint",
      "local",
      ...bindingArgs(first),
    );
    for (const r of rest) attach(r, id);
    s.privateFile(
      ".workbench/specs/" + id + "/scope.md",
      "Exercise stage selection.\n\n## Assumptions & Missing Inputs\n- NONE\n",
    );
    ledger("freeze", id);
  };
  const review = (r: Binding, id = selectionTask) => {
    const report = s.privateFile(".workbench/runs/" + id + "/quality.md", "Reviewed fixture.\n");
    ledger(
      "review-record",
      id,
      "--repo",
      r.name,
      "--branch",
      r.branch,
      "--base",
      r.base,
      "--head",
      r.head,
      "--role",
      "quality",
      "--status",
      "pass",
      "--summary",
      "Reviewed fixture.",
      "--report",
      report,
    );
  };
  const evidence = (id = selectionTask): SelectionReceipt[] =>
    ledger("status", "--task", id, "--json").events.flatMap(
      (event: { event_type: string; payload_json: string; repo: string; seq: number }) => {
        if (event.event_type !== "EVIDENCE_CAPTURED") return [];
        const payload = JSON.parse(event.payload_json);
        return payload.kind === "verify" ? [{ ...payload, seq: event.seq, repo: event.repo }] : [];
      },
    );
  const events = (): Probe[] =>
    existsSync(trace)
      ? readFileSync(trace, "utf8")
          .trimEnd()
          .split("\n")
          .map((line) => JSON.parse(line))
      : [];
  const verify = (r: Binding, ...args: string[]) =>
    call("verify", "--task", selectionTask, "--cwd", r.dir, ...args);
  const readiness = (name: string) => {
    const result = call("ledger", "readiness", selectionTask, "--repo", name, "--json");
    return JSON.parse(result.out);
  };
  const saveLedger = () => {
    const source = join(s.work, ".workbench/ledger/ledger.sqlite");
    const backup = join(root, "saved-ledger.sqlite");
    const db = new Database(source);
    try {
      db.run("VACUUM INTO ?", [backup]);
    } finally {
      db.close();
    }
    // Each public CLI process closes SQLite before the fixture restores the cloned state.
    return () => {
      for (const suffix of ["-wal", "-shm"]) rmSync(source + suffix, { force: true });
      copyFileSync(backup, source);
    };
  };
  const replaceBase = (name: string, base: string) => {
    const db = new Ledger(s.work);
    try {
      db.db.run("UPDATE task_repos SET base_sha = ? WHERE task_id = ? AND repo = ?", [
        base,
        selectionTask,
        name,
      ]);
    } finally {
      db.closeDb();
    }
  };
  const appendReceipt = (binding: Binding, receipt: SelectionReceipt) => {
    const db = new Ledger(s.work);
    try {
      db.db.transaction(() =>
        appendEventInTx(db.db, {
          task_id: selectionTask,
          event_type: "EVIDENCE_CAPTURED",
          actor: "tool",
          repo: binding.name,
          branch: binding.branch,
          sha: binding.head,
          payload: {
            kind: "verify",
            status: receipt.status,
            source: "tool",
            summary: receipt.summary,
            meta: receipt.meta,
          },
        }),
      )();
    } finally {
      db.closeDb();
    }
  };
  const checkPass = (result: ReturnType<typeof call>) => {
    expect(result.code, result.err + result.out).toBe(0);
    return JSON.parse(result.out);
  };
  const changedRepo = () =>
    repo("app", undefined, (dir) => {
      write(dir, "src/one.ts", "one");
      write(dir, "src/two.ts", "two");
      return commit(dir, "candidate", ["src"]);
    });

  mkdirSync(join(s.work, ".workbench"));
  for (const name of ["models.toml", "ship-policy.yaml"]) {
    copyFileSync(join(kit, "templates", name), join(s.work, ".workbench", name));
  }
  configure([]);
  return {
    s,
    cli,
    call,
    ledger,
    git,
    write,
    commit,
    configure,
    repo,
    attach,
    open,
    review,
    evidence,
    events,
    verify,
    readiness,
    saveLedger,
    appendReceipt,
    replaceBase,
    checkPass,
    changedRepo,
    control,
    trace,
    neighbor,
    readyFlag,
  };
}

export function assertManifest(event: Probe, binding: Binding, contents: string) {
  expect(event.head).toBe(binding.head);
  expect(event.base).toBe(binding.base);
  expect(event.manifest).toMatch(/^\//);
  expect(event.mode! & 0o222).toBe(0);
  expect(event.directoryMode! & 0o077).toBe(0);
  expect(event.bytes).toBe(Buffer.from(contents).toString("base64"));
  expect(existsSync(event.manifest!)).toBe(false);
  expect(existsSync(dirname(event.manifest!))).toBe(false);
}
