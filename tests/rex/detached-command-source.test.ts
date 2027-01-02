import { expect, test } from "bun:test";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parentSession } from "../ledger/parent-fixture";
import { rexFixture } from "./fixture";
import { source, targetName, task, transferFixture } from "./relay-handoff-fixture";
import { panePid, parentPid, psTable, row, stamp } from "./runtime-fixture";

const codexPid = panePid + 100;
const serverPid = panePid + 101;
const sourceTty = "ttys997";

function detachedFixture() {
  const f = transferFixture(rexFixture());
  const root = realpathSync(f.work);
  const sourceRecord = {
    ...f.sourceRecord,
    automation_only: true,
    process: { pid: codexPid, tty: sourceTty, started: stamp },
  };
  const shell = row(parentPid, codexPid, "??", "/fixture/sh", parentPid, -1);
  const codex = row(codexPid, serverPid, sourceTty, "/fixture/codex");
  const server = row(serverPid, 1, "??", "/fixture/rex", serverPid, -1);
  const processes = (rows = [shell, codex, server], callerTty = "??", omitCaller = false) => {
    psTable(f, [
      ...rows,
      row(panePid, 1, "ttys998", "/fixture/codex"),
      row(panePid + 2, 1, "ttys996", "/fixture/codex"),
    ]);
    if (omitCaller) return;
    // The real test subprocess PID is only known to the child ps substitute.
    // Model it as the no-TTY Bun caller beneath the synthetic shell parent.
    const path = join(f.bin, "ps");
    const mock = readFileSync(path, "utf8");
    const current = row(0, parentPid, callerTty, "/fixture/bun", parentPid, -1).slice(2);
    writeFileSync(
      path,
      mock.replace(
        'case "$*" in',
        `if [ "$*" = "-ww -axo pid=,ppid=,pgid=,tpgid=,tty=,stat=,lstart=,comm=" ]; then
  printf '%s %s\\n' "$PPID" '${current}'
elif [ "$1 $2" = "-ww -p" ] && [ "$3" = "$PPID" ]; then
  printf '%s %s\\n' "$PPID" '${current}'
  exit 0
fi
case "$*" in`,
      ),
    );
  };
  processes();
  f.seed([sourceRecord, f.record]);
  f.env.TRANSFER_SOURCE_PID = String(codexPid);
  f.env.REX_FIXTURE_ARGV = JSON.stringify({ [codexPid]: ["/fixture/codex", "--no-daemon"] });
  // Model the inherited environment of an actual Codex ! command.
  f.env.CODEX_THREAD_ID = parentSession;
  delete f.env.FORGE_SESSION_ID;
  delete f.env.REX_SESSION;
  const observation = { child: { pid: codexPid }, foreground: { pid: codexPid, cwd: root }, last_exit: null };
  const observe = (value: unknown = observation) => {
    f.env.DETACHED_OBSERVATION = JSON.stringify(value);
  };
  const script = readFileSync(f.script, "utf8");
  const marker = "output({ child: { pid: p }, foreground:";
  const modeMarker = 'else if (args.includes("pwd"))';
  expect(script.split(marker)).toHaveLength(2);
  expect(script.split(modeMarker)).toHaveLength(2);
  writeFileSync(
    f.script,
    script
      .replace(
        modeMarker,
        `else if (args.includes("input_mode")) output({ mode: "terminal" });\n    ${modeMarker}`,
      )
      .replace(
        marker,
        `if (block === "source-block") { output(JSON.parse(process.env.DETACHED_OBSERVATION)); process.exit(0); }\n      ${marker}`,
      ),
  );
  observe();
  return { ...f, root, sourceRecord, processes, shell, codex, server, observation, observe };
}

test("detached Codex command consumes relay with its own registered thread and verified foreground ancestor", () => {
  const f = detachedFixture();
  try {
    f.open();
    const result = f.register("--spawn", "--json");
    expect(result.code, result.out).toBe(0);
    expect(result.receipt.spawn.status).toBe("spawned");
    expect(f.creations()).toHaveLength(1);
    expect(f.consume().receipt.status).toBe("skipped");
    expect(f.creations()).toHaveLength(1);
    const observations = JSON.stringify({
      process: f.observation,
      pwd: { cwd: f.root },
      input_mode: { mode: "terminal" },
      rex_session_id: "fixture-terminal",
      origin: "palette",
    });
    const identity = f.call("rex", "identity", "--block", source, "--observations", observations);
    expect(identity.code).not.toBe(0);
    expect(identity.err).toContain("No unique live root Codex session");
    expect(f.sends()).toEqual([]);
  } finally {
    f.cleanup();
  }
}, 90_000);

test("detached Codex command rejects missing or contradictory source evidence before relay or handoff", () => {
  const relay = detachedFixture();
  const handoff = detachedFixture();
  try {
    relay.open();
    relay.register();
    handoff.prepareHandoff();
    const combined = handoff.json("ledger", "handoff", task, "--notify-session", targetName, "--json");
    expect(combined.code, combined.out).toBe(0);
    expect(combined.receipt.notification.status).toBe("dispatched");
    expect(handoff.sends()).toHaveLength(2);
    handoff.clearCalls();
    for (const [f, invoke, actions] of [
      [relay, () => relay.consume(), () => relay.creations()],
      [handoff, () => handoff.send(), () => handoff.sends()],
    ] as const) {
      const before = f.status();
      const reject = () => {
        const result = invoke();
        expect(result.code).not.toBe(0);
        expect(result.receipt.status).toBe("failed");
        expect(actions()).toEqual([]);
        expect(f.status().events).toEqual(before.events);
      };
      f.env.CODEX_THREAD_ID = "wrong-thread";
      reject();
      delete f.env.CODEX_THREAD_ID;
      reject();
      f.env.CODEX_THREAD_ID = parentSession;
      for (const record of [
        { ...f.sourceRecord, workbench_root: f.work + "/outside" },
        { ...f.sourceRecord, block_id: "different-block" },
        { ...f.sourceRecord, process: { ...f.sourceRecord.process, started: "Sat Dec 26 00:00:00 2026" } },
      ]) {
        f.seed([record, f.record]);
        reject();
      }
      f.seed([
        f.sourceRecord,
        { ...f.sourceRecord, name: "other-source", session_id: "other-thread" },
        f.record,
      ]);
      reject();
      f.seed([f.sourceRecord, f.record]);
      for (const observation of [
        { ...f.observation, foreground: { pid: panePid, cwd: f.root } },
        { ...f.observation, foreground: { pid: codexPid, cwd: f.home } },
        { ...f.observation, last_exit: { exit_code: 0 } },
        { ...f.observation, foreground: null },
      ]) {
        f.observe(observation);
        reject();
      }
      f.observe();
      f.processes([f.shell, f.codex, f.server], "ttys123");
      reject();
      for (const rows of [
        [row(parentPid, codexPid, "ttys123", "/fixture/sh"), f.codex, f.server],
        [f.shell, f.codex, row(serverPid, 1, "ttys123", "/fixture/rex")],
        [f.shell, row(codexPid, serverPid, sourceTty, "/fixture/codex", codexPid, panePid), f.server],
        [f.shell, f.server],
        [row(parentPid, serverPid, "??", "/fixture/sh", parentPid, -1), f.codex, f.server],
      ]) {
        f.processes(rows);
        reject();
      }
      f.processes(undefined, "??", true);
      reject();
      f.processes();
      f.env.REX_FIXTURE_ARGV = JSON.stringify({ [codexPid]: null });
      reject();
      f.env.REX_FIXTURE_ARGV = JSON.stringify({ [codexPid]: ["/fixture/codex", "app-server"] });
      reject();
      f.env.REX_FIXTURE_ARGV = JSON.stringify({ [codexPid]: ["/fixture/codex", "--no-daemon"] });
    }
    const result = handoff.send(targetName);
    expect(result.code, result.out).toBe(0);
    expect(result.receipt.status).toBe("dispatched");
    expect(handoff.sends()).toHaveLength(2);
    expect(relay.consume().receipt.status).toBe("spawned");
    expect(relay.creations()).toHaveLength(1);
  } finally {
    relay.cleanup();
    handoff.cleanup();
  }
}, 90_000);
