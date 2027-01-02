import { expect, test } from "bun:test";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parentSession } from "../ledger/parent-fixture";
import { cli, rexFixture } from "./fixture";
import { source, task, transferFixture } from "./relay-handoff-fixture";
import { panePid, parentPid, psTable, row } from "./runtime-fixture";

const serverPid = panePid + 100;
const sourceTty = "ttys997";

function directFixture() {
  const f = transferFixture(rexFixture());
  const root = realpathSync(f.work);
  const direct = row(parentPid, serverPid, sourceTty, "/fixture/codex");
  const server = row(serverPid, 1, "??", "/fixture/rex", serverPid, -1);
  const other = [
    row(panePid, 1, "ttys998", "/fixture/codex"),
    row(panePid + 2, 1, "ttys996", "/fixture/codex"),
  ];
  const processes = (rows = [direct, server]) => psTable(f, [...rows, ...other]);
  processes();
  f.env.REX_FIXTURE_ARGV = JSON.stringify({ [parentPid]: ["/fixture/codex", "--no-daemon"] });
  const mock = readFileSync(f.script, "utf8");
  const identity = 'else if (args[0] === "whoami") output(';
  expect(mock.split(identity)).toHaveLength(2);
  const observation = "output({ child: { pid: p }, foreground:";
  expect(mock.split(observation)).toHaveLength(2);
  writeFileSync(
    f.script,
    mock
      .replace(
        identity,
        `else if (args[0] === "whoami" && process.env.SOURCE_WHOAMI) output(JSON.parse(process.env.SOURCE_WHOAMI));
      ${identity}`,
      )
      .replace(
        observation,
        `if (block === "source-block" && process.env.SOURCE_OBSERVATION) {
        output(JSON.parse(process.env.SOURCE_OBSERVATION)); process.exit(0);
      }
      ${observation}`,
      ),
  );
  const observed = { child: { pid: parentPid }, foreground: { pid: parentPid, cwd: root }, last_exit: null };
  const observe = (reply: unknown = observed) => {
    f.env.SOURCE_OBSERVATION = JSON.stringify(reply);
  };
  observe();
  const start = () => {
    f.seed([f.record]);
    const result = Bun.spawnSync([process.execPath, cli, "ledger-hook"], {
      cwd: f.work,
      env: f.env,
      stdin: Buffer.from(
        JSON.stringify({
          hook_event_name: "SessionStart",
          source: "startup",
          cwd: f.work,
          session_id: parentSession,
        }),
      ),
      timeout: 15_000,
    });
    expect(result.exitCode).toBe(0);
    const rows = readFileSync(f.registry, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(rows).toHaveLength(2);
    const registered = rows.find((record) => record.session_id === parentSession);
    expect(registered).toMatchObject({ session_id: parentSession, cwd: root, workbench_root: root });
    return registered;
  };
  return { ...f, start, processes, direct, server, observed, observe };
}

test("direct Rex Codex registers from SessionStart and consumes relay and handoff witnesses", () => {
  const f = directFixture();
  try {
    const registered = f.start();
    expect(registered.block_id).toBe(source);
    expect(registered.process).toEqual(f.sourceRecord.process);
    f.open();
    const relay = f.register("--spawn", "--json");
    expect(relay.code).toBe(0);
    expect(relay.receipt.spawn.status).toBe("spawned");
    expect(f.creations()).toHaveLength(1);
    expect(f.consume().receipt.status).toBe("skipped");
  } finally {
    f.cleanup();
  }
  const handoff = directFixture();
  try {
    expect(handoff.start().process).toEqual(handoff.sourceRecord.process);
    handoff.prepareHandoff();
    const sent = handoff.json("ledger", "handoff", task, "--notify-session", handoff.record.name, "--json");
    expect(sent.code).toBe(0);
    expect(sent.receipt.notification.status).toBe("dispatched");
    expect(handoff.sends()).toHaveLength(2);
    const before = handoff.status();
    handoff.clearCalls();
    handoff.observe({ ...handoff.observed, foreground_pid: panePid });
    expect(handoff.send().receipt.status).toBe("failed");
    expect(handoff.sends()).toEqual([]);
    expect(handoff.status().events).toEqual(before.events);
  } finally {
    handoff.cleanup();
  }
}, 90_000);

test("direct Rex source rejects ambiguous, cross-terminal and invalid process evidence", () => {
  const f = directFixture();
  try {
    f.open();
    f.register();
    const before = f.status();
    const reject = () => {
      const registered = f.start();
      expect(registered.block_id).toBeUndefined();
      expect(registered.process).toBeUndefined();
      // A prior registration cannot authorize an invalid live process chain either.
      f.seed([f.sourceRecord, f.record]);
      const result = f.consume();
      expect(result.code).not.toBe(0);
      expect(result.receipt.status).toBe("failed");
      expect(f.creations()).toEqual([]);
      expect(f.sends()).toEqual([]);
      expect(f.status().events).toEqual(before.events);
    };
    for (const rows of [
      [row(parentPid, serverPid, "??", "/fixture/sh"), row(serverPid, 1, sourceTty, "/fixture/codex")],
      [row(parentPid, serverPid, sourceTty, "/fixture/codex", parentPid, parentPid + 3), f.server],
      [f.direct, row(serverPid, 1, "ttys123", "/fixture/rex")],
      [f.direct, row(serverPid, parentPid, "??", "/fixture/rex")],
      [
        row(parentPid, serverPid + 1, sourceTty, "/fixture/codex", serverPid + 1),
        row(serverPid + 1, serverPid, sourceTty, "/fixture/codex"),
        f.server,
      ],
      [f.direct],
    ]) {
      f.processes(rows);
      reject();
    }
    f.processes();
    f.env.REX_FIXTURE_ARGV = JSON.stringify({ [parentPid]: null });
    reject();
    f.env.REX_FIXTURE_ARGV = JSON.stringify({ [parentPid]: ["/fixture/codex", "--no-daemon"] });
    for (const reply of [
      { ...f.observed, foreground: { ...f.observed.foreground, pid: panePid } },
      { ...f.observed, child: { pid: serverPid } },
      { ...f.observed, foreground_pid: panePid },
      { ...f.observed, foreground: { ...f.observed.foreground, cwd: f.root } },
      { ...f.observed, last_exit: { exit_code: 0 } },
    ]) {
      // f.root is the fixture container, outside its workbench.
      f.observe(reply);
      reject();
    }
    f.observe();
    const whoami = {
      session_id: "fixture-terminal",
      block_id: source,
      principal: { kind: "peer", transport: "unix", uid: process.getuid?.() },
    };
    for (const identity of [
      { ...whoami, block_id: "different-block" },
      { ...whoami, principal: { ...whoami.principal, transport: "tcp" } },
      { ...whoami, principal: { ...whoami.principal, uid: (process.getuid?.() ?? 0) + 1 } },
    ]) {
      f.env.SOURCE_WHOAMI = JSON.stringify(identity);
      reject();
    }
    delete f.env.SOURCE_WHOAMI;
    f.env.REX_SESSION = "different-terminal";
    reject();
    f.env.REX_SESSION = "fixture-terminal";
    expect(f.start().process).toEqual(f.sourceRecord.process);
    expect(f.consume().receipt.status).toBe("spawned");
  } finally {
    f.cleanup();
  }
}, 90_000);

test("direct terminal registration leaves native approval ancestry strict", () => {
  const f = directFixture();
  try {
    const diagnostic = f.privateFile(
      "../strict-ancestry.ts",
      `
      import {codexAncestry} from ${JSON.stringify(join(import.meta.dir, "../../src/rex/process-identity.ts"))};
      console.log(JSON.stringify(codexAncestry()));
    `,
    );
    expect(f.start().process).toEqual(f.sourceRecord.process);
    const result = f.run([process.execPath, diagnostic]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toEqual({ root: null, daemon: false });
  } finally {
    f.cleanup();
  }
}, 30_000);
