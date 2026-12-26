import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SessionRecord } from "../../src/rex/sessions";
import { install, portableFixture, requireSuccess } from "../portable/fixture";
import { mainSession, openSpec, prompt, setupWorkbench } from "./approval-fixture";
import { cli, rexFixture, type RexFixture } from "./fixture";
import { psTable, row, stamp } from "./runtime-fixture";

function start(f: RexFixture, session_id: string) {
  const result = Bun.spawnSync([process.execPath, cli, "ledger-hook"], {
    cwd: f.work,
    env: f.env,
    stdin: Buffer.from(
      JSON.stringify({ hook_event_name: "SessionStart", cwd: f.work, source: "startup", session_id }),
    ),
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
}

test("F1 / T06-1, T01-5: default portable install and upgrade permit private registry and exact manual confirmation", () => {
  const f = rexFixture();
  try {
    delete f.env.XDG_DATA_HOME;
    const portable = { ...f, ok: (args: string[], cwd?: string) => requireSuccess(f.run(args, cwd)) };
    const release = portableFixture(portable);
    const args = ["--local", release.archive];
    const prefix = join(f.home, ".local", "share", "forge-kit");
    requireSuccess(install(portable, release, args));
    expect(statSync(prefix).mode & 0o777).toBe(0o700);
    // A validated previous portable install used the default 0755 directory mode.
    chmodSync(prefix, 0o755);
    requireSuccess(install(portable, release, args));
    expect(statSync(prefix).mode & 0o777).toBe(0o700);
    setupWorkbench(f);
    const task = "portable-spec";
    openSpec(f, task);
    f.env.REX_BLOCK = "fixture-block";
    start(f, mainSession);
    const registry = join(prefix, "sessions.jsonl");
    expect(JSON.parse(readFileSync(registry, "utf8").trim())).toMatchObject({ session_id: mainSession });
    expect(statSync(registry).mode & 0o777).toBe(0o600);
    prompt(f, `确认规格 ${task}`);
    expect(JSON.parse(f.ok("ledger", "status", "--task", task, "--json")).spec.ssot_confirmed).toBe(true);
  } finally {
    f.cleanup();
  }
}, 120_000);

test("F8 / T03-1: uninstall preserves a user edit with mixed line endings byte for byte", () => {
  const f = rexFixture();
  try {
    const path = join(f.config, "init.lua");
    const original = "-- user configuration\r\nlocal value = 123";
    writeFileSync(path, original);
    f.install();
    const installed = readFileSync(path, "utf8");
    expect(installed.startsWith(original + "\r\n")).toBe(true);
    const userEdit = "-- user configuration\r\nlocal value = 456";
    writeFileSync(path, userEdit + "\n" + installed.slice(original.length + 2));
    f.ok("rex", "uninstall", "--config-dir", f.config, "--no-reload");
    expect(readFileSync(path)).toEqual(Buffer.from(userEdit));
  } finally {
    f.cleanup();
  }
});

test("F10 / T06-3: incomplete usage and conflicting snapshots stay unknown while identical complete snapshots deduplicate", () => {
  const f = rexFixture();
  try {
    setupWorkbench(f);
    const root = realpathSync(f.work);
    const sessions = ["partial", "same", "conflict", "mixed"];
    const rows = sessions.map((session_id, i) => ({
      name: `fixture-1226-0${i + 1}`,
      session_id,
      cwd: root,
      workbench_root: root,
      started_at: new Date().toISOString(),
    }));
    const path = join(f.env.XDG_DATA_HOME, "forge-kit", "sessions.jsonl");
    mkdirSync(dirname(path), { mode: 0o700 });
    writeFileSync(path, rows.map((row) => JSON.stringify(row)).join("\n") + "\n", { mode: 0o600 });
    function archive(task_id: string, session_id: string, total_tokens: number, incomplete: boolean) {
      const path = f.privateFile(
        `.workbench/audit/${task_id}/summary.json`,
        JSON.stringify({
          task_id,
          archive_status: "partial",
          billing_usage_incomplete: incomplete,
          warnings: [
            incomplete ? "Cumulative usage crosses the task boundary" : "Unrelated archival warning",
          ],
          sessions: [
            {
              session_id,
              usage: { total_tokens, uncached_input_tokens: 2, cached_input_tokens: 1, output_tokens: 4 },
            },
          ],
        }),
      );
      chmodSync(dirname(path), 0o700);
      chmodSync(dirname(dirname(path)), 0o700);
    }
    archive("partial-task", "partial", 7, true);
    archive("same-a", "same", 7, false);
    archive("same-b", "same", 7, false);
    archive("conflict-a", "conflict", 7, false);
    archive("conflict-b", "conflict", 8, false);
    archive("mixed-a", "mixed", 7, true);
    archive("mixed-b", "mixed", 7, false);
    const result = JSON.parse(f.ok("rex", "sessions", "--json"));
    expect(result).toHaveLength(4);
    for (const [id, tokens, tasks] of [
      ["partial", null, ["partial-task"]],
      ["same", 7, ["same-a", "same-b"]],
      ["conflict", null, ["conflict-a", "conflict-b"]],
      ["mixed", null, ["mixed-a", "mixed-b"]],
    ] as const) {
      expect(result.find((row: { session_id: string }) => row.session_id === id)).toMatchObject({
        tokens,
        forge_task: [...tasks],
        audit: [...tasks],
      });
    }
  } finally {
    f.cleanup();
  }
});

test("F11 / T04-1: a targeted specification is navigable before and after freeze", () => {
  const f = rexFixture();
  try {
    setupWorkbench(f);
    const task = "targeted-navigation";
    f.ok("ledger", "open", "--id", task, "--title", "Targeted", "--depth", "targeted", "--endpoint", "local");
    const scope = f.privateFile(
      `.workbench/specs/${task}/scope.md`,
      "Fixture scope.\n\n## Assumptions & Missing Inputs\n- NONE\n",
    );
    function assertScope() {
      const result = JSON.parse(f.ok("rex", "navigation", "--json"));
      expect(
        result.tasks.find((item: { task_id: string }) => item.task_id === task)?.resources,
      ).toContainEqual(expect.objectContaining({ target: realpathSync(scope) }));
    }
    assertScope();
    f.ok("ledger", "freeze", task);
    assertScope();
  } finally {
    f.cleanup();
  }
});

function f12Registry(f: RexFixture) {
  return join(f.env.XDG_DATA_HOME, "forge-kit", "sessions.jsonl");
}

function f12Records(f: RexFixture): SessionRecord[] {
  return readFileSync(f12Registry(f), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

test("F12 / T01-3: a newly registered root chat with unknown process cannot target the prior chat", () => {
  const f = rexFixture();
  try {
    setupWorkbench(f);
    const root = realpathSync(f.work);
    const pid = process.pid;
    const child = pid + 1_000_000;
    const ps = join(f.bin, "ps");
    f.env.PS_LOG = f.privateFile("../ps.log", "");
    const snapshots = () => readFileSync(f.env.PS_LOG, "utf8").split("\n").filter(Boolean).length;
    writeFileSync(
      ps,
      `#!/bin/sh
[ "\${PROCESS_UNAVAILABLE:-}" != 1 ] || exit 1
codex_row='${pid} ${child} ${pid} ${pid} ttys999 S Sat Dec 26 00:01:00 2026 /fixture/codex'
child_row='${child} 1 ${child} ${pid} ttys999 S Sat Dec 26 00:01:00 2026 /bin/sh'
case "$*" in
  "-ww -axo pid=,ppid=,pgid=,tpgid=,tty=,stat=,lstart=,comm=")
    echo snapshot >> "$PS_LOG"
    printf '%s\\n' "$codex_row" "$child_row"; exit 0;;
esac
case "$3" in
  ${pid}) echo "$codex_row";;
  ${child}) echo "$child_row";;
  *) exit 1;;
esac
`,
    );
    chmodSync(ps, 0o755);
    f.env.REX_BLOCK = "fixture-block";
    const observations = {
      process: { child_pid: child, foreground_pid: pid },
      pwd: { cwd: root },
      input_mode: { mode: "terminal" },
      rex_session_id: "fixture-rex-session",
      origin: "palette",
    };
    f.setMock(`
      if (args.includes("list")) console.log(JSON.stringify({blocks:[{block_id:"fixture-block",window_id:"fixture-window"}]}));
      else if (args.includes("rename")) console.log("{}");
      else { const values=${JSON.stringify(observations)}; console.log(JSON.stringify(values[args.at(-1)])); }
    `);
    const locate = () =>
      f.call("rex", "identity", "--block", "fixture-block", "--observations", JSON.stringify(observations));
    const targets = () => JSON.parse(f.ok("rex", "sessions", "--json"));
    start(f, "first-chat");
    expect(snapshots()).toBe(4);
    expect(JSON.parse(locate().out).session_id).toBe("first-chat");
    expect(snapshots()).toBe(5);
    const initialName = targets()[0].name;
    const [initial] = f12Records(f);
    expect(initial).toMatchObject({
      session_id: "first-chat",
      block_id: "fixture-block",
      workbench_root: root,
      process: { pid, started: stamp, tty: "ttys999" },
    });
    f.clearCalls();
    f.env.PROCESS_UNAVAILABLE = "1";
    start(f, "second-chat");
    delete f.env.PROCESS_UNAVAILABLE;
    const [revoked, unbound] = f12Records(f);
    const { process: _, ...retained } = initial;
    expect(revoked).toEqual(retained);
    expect(unbound.session_id).toBe("second-chat");
    expect(unbound).not.toHaveProperty("block_id");
    expect(unbound).not.toHaveProperty("process");
    expect(f.calls()).toContainEqual([
      "block",
      "call",
      "-s",
      "fixture-block",
      "-b",
      "fixture-block",
      "process",
    ]);
    expect(f.calls().filter((args) => args.includes("rename"))).toEqual([]);
    expect(locate().code).not.toBe(0);
    expect(targets()).toHaveLength(2);
    expect(targets().find((row: { session_id: string }) => row.session_id === "first-chat").name).toBe(
      initialName,
    );
    start(f, "second-chat");
    expect(JSON.parse(locate().out).session_id).toBe("second-chat");
    expect(targets()).toHaveLength(2);
  } finally {
    f.cleanup();
  }
}, 90_000);

const f12RejectionCases = [
  "kernel parent differs",
  "registered PID differs",
  "Rex foreground differs",
  "block differs",
  "workbench differs",
  "environment block missing",
  "Rex query fails",
  "Rex foreground missing",
  "Rex foreground conflicting",
  "root identity available",
  "daemon ancestry",
] as const;

for (const scenario of f12RejectionCases) {
  test(`F12: unknown root leaves old process intact when ${scenario}`, () => {
    const f = rexFixture();
    try {
      setupWorkbench(f);
      const root = realpathSync(f.work);
      const pid = process.pid;
      const otherPid = pid + 1_000_000;
      const oldPid = ["kernel parent differs", "registered PID differs"].includes(scenario) ? otherPid : pid;
      const foregroundPid = ["kernel parent differs", "Rex foreground differs"].includes(scenario)
        ? otherPid
        : pid;
      const previous: SessionRecord = {
        session_id: "first-chat",
        name: "fixture-1226-01",
        started_at: "2026-12-26T00:01:00.000Z",
        cwd: root,
        workbench_root: scenario === "workbench differs" ? realpathSync(f.home) : root,
        block_id: scenario === "block differs" ? "other-block" : "fixture-block",
        process: { pid: oldPid, started: stamp, tty: "ttys999" },
      };
      const path = f12Registry(f);
      mkdirSync(dirname(path), { mode: 0o700 });
      writeFileSync(path, JSON.stringify(previous) + "\n", { mode: 0o600 });
      if (scenario !== "environment block missing") f.env.REX_BLOCK = "fixture-block";
      if (scenario === "root identity available") psTable(f, [row(pid, 1, "ttys999", "/fixture/codex")]);
      if (scenario === "daemon ancestry") psTable(f, [row(pid, 1, "??", "/fixture/app-server-daemon/codex")]);
      // The default fixture ps fails, so the kernel parent is known but root identity is unavailable.
      f.setMock(`
        if (args.includes("session") && args.includes("list")) console.log(JSON.stringify({sessions:[]}));
        else if (args.includes("process")) {
          if (${scenario === "Rex query fails"}) process.exit(1);
          console.log(JSON.stringify(${JSON.stringify({
            foreground_pid: scenario === "Rex foreground missing" ? null : foregroundPid,
            child_pid: scenario === "root identity available" ? otherPid : foregroundPid,
            ...(scenario === "Rex foreground conflicting" && { foreground: { pid: otherPid } }),
          })}));
        } else if (args.includes("rename")) console.log("{}");
        else process.exit(1);
      `);
      start(f, "second-chat");
      const [retained, unbound] = f12Records(f);
      expect(retained).toEqual(previous);
      expect(unbound.session_id).toBe("second-chat");
      expect(unbound).not.toHaveProperty("block_id");
      expect(unbound).not.toHaveProperty("process");
      expect(f.calls().filter((args) => args.includes("rename"))).toEqual([]);
    } finally {
      f.cleanup();
    }
  });
}
