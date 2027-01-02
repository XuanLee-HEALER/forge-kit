import { expect } from "bun:test";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parentFixture, parentSession } from "../ledger/parent-fixture";
import { type rexFixture, cli } from "./fixture";
import { panePid, psTable, row, stamp } from "./runtime-fixture";

export const task = "fixture-transfer";
export const source = "source-block";
export const target = "target-block";
export const targetSession = "target-session";
export const targetName = "fixture-target";
export const relayArgs = [
  "--summary",
  "Completed work",
  "--next",
  "Continue work",
  "--completed",
  "first",
  "--completed",
  "second",
  "--remaining",
  "third",
  "--remaining",
  "fourth",
  "--risk",
  "fifth",
  "--risk",
  "sixth",
];

export function transferFixture(f: ReturnType<typeof rexFixture>) {
  const ledger = parentFixture({
    ...f,
    ok: (args: string[], cwd?: string) => {
      const result = f.run(args, cwd);
      expect(result.code, result.err).toBe(0);
      return result.out;
    },
  });
  const root = realpathSync(f.work);
  f.env.FORGE_SESSION_ID = parentSession;
  f.env.REX_BLOCK = source;
  f.env.REX_SESSION = "fixture-terminal";
  f.env.REX_SERVER = "local";
  const registry = join(f.env.XDG_DATA_HOME, "forge-kit", "sessions.jsonl");
  mkdirSync(dirname(registry), { recursive: true, mode: 0o700 });
  const record = {
    name: targetName,
    session_id: targetSession,
    block_id: target,
    workbench_root: root,
    cwd: root,
    started_at: new Date().toISOString(),
    process: { pid: panePid, tty: "ttys998", started: stamp },
  };
  const sourceRecord = {
    ...record,
    name: "fixture-source",
    session_id: parentSession,
    block_id: source,
    process: { pid: process.pid, tty: "ttys997", started: stamp },
  };
  const seed = (records: object[]) =>
    writeFileSync(registry, records.map((item) => JSON.stringify(item)).join("\n") + "\n", { mode: 0o600 });
  seed([sourceRecord, record]);
  const processes = (targetCommand = "/fixture/codex") =>
    psTable(f, [
      row(panePid, 1, "ttys998", targetCommand),
      row(process.pid, 1, "ttys997", "/fixture/codex"),
      row(panePid + 2, 1, "ttys996", "/fixture/codex"),
    ]);
  processes();
  f.env.TRANSFER_ROOT = root;
  f.env.TRANSFER_REGISTRY = registry;
  f.env.TRANSFER_RECORD = JSON.stringify(record);
  f.env.TRANSFER_PID = String(panePid);
  f.env.TRANSFER_SOURCE_PID = String(process.pid);
  writeFileSync(join(f.bin, "codex"), "#!/bin/sh\nexit 99\n", { mode: 0o755 });
  f.env.TRANSFER_MODE = "success";
  f.env.TRANSFER_TASK = task;
  f.env.TRANSFER_WITNESS = join(root, ".workbench/ledger/ledger.sqlite");
  f.env.TRANSFER_WITNESS_LOG = join(f.root, "witnesses.jsonl");
  writeFileSync(f.env.TRANSFER_WITNESS_LOG, "");
  f.env.TRANSFER_CREATED_LOG = join(f.root, "created.jsonl");
  writeFileSync(f.env.TRANSFER_CREATED_LOG, "");
  f.setMock(`
    import { appendFileSync, readFileSync } from "node:fs";
    import { Database } from "bun:sqlite";
    const normalize = input => {
      const args = input.filter(a => a !== "--autostart=false");
      return args[0] === "-s" ? args.slice(2) : args;
    };
    args.splice(0, args.length, ...normalize(args));
    const mode = process.env.TRANSFER_MODE;
    const root = process.env.TRANSFER_ROOT;
    const pid = Number(process.env.TRANSFER_PID);
    const prior = readFileSync(process.env.REX_LOG, "utf8").trim().split("\\n").map(JSON.parse);
    const cleaned = prior.map(normalize);
    const creations = cleaned.filter(a => a[0] === "split" || a[0] === "window" && a[1] === "new");
    const sends = cleaned.filter(a => a[0] === "send");
    const created = readFileSync(process.env.TRANSFER_CREATED_LOG, "utf8").trim().split("\\n").filter(Boolean).map(line => JSON.parse(line));
    const output = value => console.log(JSON.stringify(value));
    const witness = () => {
      const db = new Database(process.env.TRANSFER_WITNESS, { readonly: true });
      const events = db.query("SELECT event_type,seq FROM events WHERE task_id=? ORDER BY seq").all(process.env.TRANSFER_TASK);
      const task = db.query("SELECT status FROM tasks WHERE task_id=?").get(process.env.TRANSFER_TASK);
      db.close();
      appendFileSync(process.env.TRANSFER_WITNESS_LOG, JSON.stringify({ events, task }) + "\\n");
    };
    if (args[0] === "version") console.log("Rex 1.0.1 (API revision 31)");
    else if (mode === "unavailable") process.exit(1);
    else if (args[0] === "whoami") output({ session_id: "fixture-terminal", block_id: "source-block", principal: { kind: "peer", transport: "unix", uid: process.getuid() }, revision: 31 });
    else if (args[0] === "session" && args[1] === "list") output({ sessions: [{ session_id: "fixture-terminal" }] });
    else if (args.includes("list") && args.includes("block")) output({ blocks: [
      { block_id: "source-block", window_id: "source-window" },
      ...(mode === "missing" ? [] : [{ block_id: "target-block", window_id: "target-window" }]),
      ...created
    ] });
    else if (args.includes("inspect")) {
      const block = args.find(a => /^(?:source|target|new)-block/.test(a)) || "source-block";
      if (block === "target-block" && mode === "missing") process.exit(3);
      const window = args.find(a => /^(?:source|target|new)-window/.test(a)) || block.replace("block", "window");
      output({ session_id: "fixture-terminal", window_id: window, focused_block_id: block, block: { block_id: block, window_id: window }, layers: [] });
    } else if (args.includes("process")) {
      const block = args.find(a => /^(?:source|target|new)-block/.test(a)) || "source-block";
      if (block === "target-block" && (mode === "missing" || mode === "drift-after-send" && sends.length)) process.exit(3);
      const p = block === "source-block" ? Number(process.env.TRANSFER_SOURCE_PID) : block.startsWith("new-block") ? pid + 2 : pid;
      output({ child: { pid: p }, foreground: { pid: mode === "drift" && block === "target-block" ? p + 100 : p, cwd: mode === "wrong-cwd" && block.startsWith("new-block") ? process.env.TMPDIR : root },
        ...(mode === "contradictory" && block === "target-block" ? { foreground_pid: p + 10 } : {}),
        last_exit: mode === "exited" && block === "target-block" ? { exit_code: 0 } : null });
    } else if (args.includes("pwd")) output({ cwd: root });
    else if (args[0] === "split" || args[0] === "window" && args[1] === "new") {
      witness();
      if (mode === "create-failed") process.exit(1);
      const block = "new-block-" + creations.length;
      appendFileSync(process.env.TRANSFER_CREATED_LOG, JSON.stringify({ block_id: block, window_id: args[0] === "split" ? "source-window" : "new-window-" + creations.length }) + "\\n");
      if (mode !== "unregistered") {
        const record = JSON.parse(process.env.TRANSFER_RECORD);
        appendFileSync(process.env.TRANSFER_REGISTRY, JSON.stringify({ ...record, name: block,
          session_id: "new-session-" + creations.length, block_id: mode === "mismatch" ? "different-block" : block,
          process: { ...record.process, pid: pid + 2, tty: "ttys996" } }) + "\\n");
      }
      if (mode === "unknown") { Bun.sleepSync(60_000); process.exit(1); }
      if (mode === "caller-exit") {
        const parent = process.ppid;
        const deadline = Date.now() + 6000;
        while (Date.now() < deadline) {
          try { process.kill(parent, 0); } catch { break; }
          Bun.sleepSync(20);
        }
        appendFileSync(process.env.TRANSFER_CREATED_LOG + ".exited", "exited");
        process.exit(1);
      }
      output({ anchor_id: "source-block", block_ids: [block], split_ids: ["fixture-split"], window_id: "new-window-" + creations.length, revision: 31 });
    } else if (args[0] === "send") { witness(); if (mode === "send-failed") process.exit(1); }
    else if (args[0] === "send-key") { if (mode === "enter-failed") process.exit(1); }
    else process.exit(1);
  `);
  const call = (...args: string[]) => f.call(...args);
  const json = (...args: string[]) => {
    const result = call(...args);
    expect(result.out.trim()).not.toBe("");
    return { ...result, receipt: JSON.parse(result.out) };
  };
  const status = () => ledger.status(task);
  const register = (...args: string[]) => json("ledger", "relay", task, ...relayArgs, ...args);
  const consume = (...args: string[]) => json("rex", "relay", task, "--json", ...args);
  const send = (to = targetName, ...args: string[]) =>
    json("rex", "handoff", task, "--to", to, "--json", ...args);
  const normalize = (input: string[]) => {
    const args = input.filter((a) => a !== "--autostart=false");
    return args[0] === "-s" ? args.slice(2) : args;
  };
  const creations = () =>
    f
      .calls()
      .map(normalize)
      .filter((args) => args[0] === "split" || (args[0] === "window" && args[1] === "new"));
  const sends = () =>
    f
      .calls()
      .map(normalize)
      .filter((args) => args[0] === "send" || args[0] === "send-key");
  const witnesses = () =>
    readFileSync(f.env.TRANSFER_WITNESS_LOG, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  const blocks = () =>
    readFileSync(f.env.TRANSFER_CREATED_LOG, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { block_id: string; window_id: string });
  const open = () => ledger.open(parentSession, task);
  const mode = (value: string) => {
    if (value === "shell" || f.env.TRANSFER_MODE === "shell")
      processes(value === "shell" ? "/bin/sh" : "/fixture/codex");
    f.env.TRANSFER_MODE = value;
  };
  async function interruptedRelay() {
    const p = Bun.spawn([process.execPath, cli, "rex", "relay", task, "--json"], {
      cwd: f.work,
      env: f.env,
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      const deadline = Date.now() + 4000;
      while (blocks().length === 0 && Date.now() < deadline) await Bun.sleep(10);
      expect(blocks()).toHaveLength(1);
    } finally {
      p.kill("SIGKILL");
      await p.exited;
    }
    const marker = f.env.TRANSFER_CREATED_LOG + ".exited";
    const deadline = Date.now() + 7000;
    while (!(await Bun.file(marker).exists()) && Date.now() < deadline) await Bun.sleep(20);
    expect(await Bun.file(marker).exists()).toBe(true);
  }
  async function concurrentRelay() {
    const processes = Array.from({ length: 2 }, () =>
      Bun.spawn([process.execPath, cli, "rex", "relay", task, "--json"], {
        cwd: f.work,
        env: f.env,
        stdout: "pipe",
        stderr: "pipe",
      }),
    );
    return Promise.all(
      processes.map(async (p) => {
        const [code, out, err] = await Promise.all([
          p.exited,
          new Response(p.stdout).text(),
          new Response(p.stderr).text(),
        ]);
        return { code, receipt: JSON.parse(out), err };
      }),
    );
  }
  function prepareHandoff(multiple = false) {
    ledger.config.extensions.delivery.endpoint = "pr";
    ledger.configure();
    const app = ledger.repo("app");
    app.git("branch", "feature/transfer", app.base);
    const head = app.commit("feature/transfer", "release-transfer");
    app.git("remote", "set-url", "origin", "https://github.com/fixture/app.git");
    app.git("remote", "set-url", "--push", "origin", app.bare);
    const pr = {
      url: "https://github.com/fixture/app/pull/1",
      state: "OPEN",
      headRefName: "feature/transfer",
      baseRefName: "main",
      headRefOid: head,
      isCrossRepository: false,
      headRepository: { name: "app" },
      headRepositoryOwner: { login: "fixture" },
    };
    const other = multiple ? ledger.repo("other") : undefined;
    let otherPr: typeof pr | undefined;
    if (other) {
      other.git("branch", "feature/transfer", other.base);
      const otherHead = other.commit("feature/transfer", "release-other");
      other.git("remote", "set-url", "origin", "https://github.com/fixture/other.git");
      other.git("remote", "set-url", "--push", "origin", other.bare);
      otherPr = {
        ...pr,
        url: "https://github.com/fixture/other/pull/2",
        headRefOid: otherHead,
        headRepository: { name: "other" },
      };
    }
    writeFileSync(
      join(f.bin, "gh"),
      `#!/usr/bin/env bun
const [group, command] = process.argv.slice(2);
if (group === "pr" && command === "view") console.log(process.argv.some(a => a.endsWith("/other")) ? ${JSON.stringify(JSON.stringify(otherPr ?? pr))} : ${JSON.stringify(JSON.stringify(pr))});
else if (group === "pr" && command === "checks") console.log('[{"name":"fixture-ci","bucket":"pass"}]');
else if (group === "pr" && command === "list") console.log("[]");
else process.exit(2);
`,
      { mode: 0o755 },
    );
    ledger.open(
      parentSession,
      task,
      "pr",
      "--repo",
      "app",
      "--branch",
      "feature/transfer",
      "--base",
      app.base,
      "--head",
      head,
    );
    if (other && otherPr) {
      ledger.ledger(
        parentSession,
        "attach",
        task,
        "--repo",
        "other",
        "--branch",
        "feature/transfer",
        "--base",
        other.base,
        "--head",
        otherPr.headRefOid,
      );
    }
    ledger.completeEvidence(parentSession, task, app, "feature/transfer");
    if (other && otherPr) {
      ledger.recordReviewAndVerify(parentSession, task, other, "feature/transfer");
      ledger.ledger(
        parentSession,
        "pr-sync",
        task,
        "--repo",
        "other",
        "--branch",
        "feature/transfer",
        "--pr",
        "2",
      );
    }
    ledger.ledger(
      parentSession,
      "pr-sync",
      task,
      "--repo",
      "app",
      "--branch",
      "feature/transfer",
      "--pr",
      "1",
    );
    return { app, head, pr, otherPr };
  }
  return {
    ...f,
    ledger,
    registry,
    record,
    sourceRecord,
    seed,
    status,
    register,
    consume,
    send,
    creations,
    sends,
    witnesses,
    blocks,
    open,
    mode,
    concurrentRelay,
    interruptedRelay,
    prepareHandoff,
    json,
  };
}
