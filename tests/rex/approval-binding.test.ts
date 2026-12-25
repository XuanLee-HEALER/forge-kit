import { expect, test } from "bun:test";
import { chmodSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { snapshot } from "../helpers/ledger-snapshot";
import { cli, rexFixture, type RexFixture } from "./fixture";
import { mainSession, openSpec, prompt, setupWorkbench } from "./approval-fixture";

function bindFakeTerminal(f: RexFixture) {
  const root = realpathSync(f.work);
  // All process and terminal observations are from test doubles. No host pane is queried.
  const codexPid = process.pid;
  const childPid = codexPid + 1_000_000;
  const ps = join(f.bin, "ps");
  writeFileSync(
    ps,
    `#!/bin/sh
codex_row='${codexPid} ${childPid} ${codexPid} ${codexPid} ttys999 S Sat Dec 26 00:01:00 2026 /fixture/codex'
child_row='${childPid} 1 ${childPid} ${codexPid} ttys999 S Sat Dec 26 00:01:00 2026 /bin/sh'
case "$*" in
  "-ww -axo pid=,ppid=,pgid=,tpgid=,tty=,stat=,lstart=,comm=")
    printf '%s\\n' "$codex_row" "$child_row"; exit 0;;
esac
case "$3" in
  ${codexPid}) echo "$codex_row";;
  ${childPid}) echo "$child_row";;
  *) exit 1;;
esac
`,
  );
  chmodSync(ps, 0o755);
  f.env.REX_BLOCK = "fixture-block";
  const observations = {
    process: { child_pid: childPid, foreground_pid: codexPid },
    pwd: { cwd: root },
    input_mode: { mode: "terminal" },
    rex_session_id: "fixture-rex-session",
    origin: "palette",
  };
  f.setMock(`
    if (args.includes("list")) console.log(JSON.stringify({blocks:[{block_id:"fixture-block",window_id:"fixture-window"}]}));
    else if(args.includes("rename")) console.log("{}");
    else { const values=${JSON.stringify(observations)}; const method=args.at(-1); if (!(method in values)) process.exit(4); console.log(JSON.stringify(values[method])); }
  `);
  const result = Bun.spawnSync([process.execPath, cli, "ledger-hook"], {
    cwd: f.work,
    env: f.env,
    stdin: Buffer.from(
      JSON.stringify({
        hook_event_name: "SessionStart",
        source: "startup",
        cwd: f.work,
        session_id: mainSession,
      }),
    ),
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  const observationArgs = JSON.stringify(observations);
  const identity = JSON.parse(
    f.ok("rex", "identity", "--block", "fixture-block", "--observations", observationArgs),
  );
  expect(identity).toMatchObject({
    session_id: mainSession,
    workbench_root: root,
    block_id: "fixture-block",
  });
  const prepare = (id: string, overrides: string[] = []) => {
    const pending = JSON.parse(f.ok("rex", "pending", "--json", "--session", mainSession));
    const item = pending.pending.find((entry: { id: string }) => entry.id === id);
    expect(item).toBeDefined();
    return f.call(
      "rex",
      "prepare-submit",
      "--identity",
      JSON.stringify(identity),
      "--observations",
      observationArgs,
      "--kind",
      "spec",
      "--id",
      id,
      "--action",
      "approve",
      "--fingerprint",
      item.fingerprint,
      ...overrides,
    );
  };
  return { prepare };
}

test("T01-5 a bound native directive needs the original human prompt witness and original displayed SSOT", () => {
  const f = rexFixture();
  try {
    setupWorkbench(f);
    const first = "bound-spec";
    openSpec(f, first);
    const terminal = bindFakeTerminal(f);
    const before = snapshot(f.work);
    expect(terminal.prepare(first, ["--id", `${first}\nextra`]).code).not.toBe(0);
    expect(terminal.prepare(first, ["--fingerprint", "a".repeat(64)]).code).not.toBe(0);
    const prepared = terminal.prepare(first);
    expect(prepared.code, prepared.err + prepared.out).toBe(0);
    const submission = JSON.parse(prepared.out);
    expect(submission).toMatchObject({ status: "prepared", line: `确认规格 ${first}` });
    expect(snapshot(f.work)).toEqual(before);
    const duplicate = terminal.prepare(first);
    if (duplicate.code === 0) expect(JSON.parse(duplicate.out).status).not.toBe("prepared");
    else expect(duplicate.code).not.toBe(0);
    prompt(f, submission.line, { agent_id: "fixture-child", agent_type: "scanner" });
    prompt(f, submission.line, { session_id: "different-session" });
    f.env.REX_BLOCK = "different-pane";
    prompt(f, submission.line);
    f.env.REX_BLOCK = "fixture-block";
    expect(snapshot(f.work)).toEqual(before);
    prompt(f, submission.line);
    const status = (id: string) => JSON.parse(f.ok("ledger", "status", "--task", id, "--json"));
    expect(status(first).spec.ssot_confirmed).toBe(true);
    expect(
      status(first).events.filter((event: { event_type: string }) => event.event_type === "SPEC_CONFIRMED"),
    ).toEqual([expect.objectContaining({ actor: "human", session_id: mainSession })]);
    const confirmed = snapshot(f.work);
    prompt(f, submission.line);
    expect(snapshot(f.work)).toEqual(confirmed);
    const second = "changing-spec";
    const ssot = openSpec(f, second);
    const beforeDrift = snapshot(f.work);
    const next = terminal.prepare(second);
    expect(next.code, next.err + next.out).toBe(0);
    expect(snapshot(f.work)).toEqual(beforeDrift);
    writeFileSync(
      ssot,
      "Changed requirements after native confirmation.\n\n## Assumptions & Missing Inputs\n- NONE\n",
    );
    prompt(f, JSON.parse(next.out).line);
    expect(status(second).spec.ssot_confirmed).toBe(false);
    expect(snapshot(f.work)).toEqual(beforeDrift);
    // The existing manual alias remains a valid recovery path after deliberate review of the new bytes.
    prompt(f, `confirm spec ${second}`);
    expect(status(second).spec.ssot_confirmed).toBe(true);
    const third = "expired-native";
    openSpec(f, third);
    const expiry = terminal.prepare(third);
    expect(expiry.code, expiry.err + expiry.out).toBe(0);
    const clock = f.privateFile("../fake-clock.ts", "const now=Date.now(); Date.now=()=>now+120_000;");
    f.env.BUN_OPTIONS = `--preload=${clock}`;
    const expiredBefore = snapshot(f.work);
    prompt(f, JSON.parse(expiry.out).line);
    expect(status(third).spec.ssot_confirmed).toBe(false);
    expect(snapshot(f.work)).toEqual(expiredBefore);
    delete f.env.BUN_OPTIONS;
    expect(f.calls().every((args) => !args.includes("write"))).toBe(true);
  } finally {
    f.cleanup();
  }
}, 90_000);

test("T01-5 an emergency lock acquired after native confirmation prevents ordinary approval", () => {
  const f = rexFixture();
  try {
    setupWorkbench(f);
    const id = "blocked-native";
    openSpec(f, id);
    const terminal = bindFakeTerminal(f);
    const prepared = terminal.prepare(id);
    expect(prepared.code, prepared.err + prepared.out).toBe(0);
    f.ok("guard", "break-glass", "prepare", "--reason", "Synthetic fixture emergency");
    const bg = JSON.parse(f.ok("guard", "break-glass", "status", "--json")).current.break_glass_id;
    prompt(f, `进入应急模式 ${bg}`);
    expect(JSON.parse(f.ok("guard", "break-glass", "status", "--json")).current.status).toBe("ACTIVE");
    const before = snapshot(f.work);
    prompt(f, JSON.parse(prepared.out).line);
    expect(JSON.parse(f.ok("ledger", "status", "--task", id, "--json")).spec.ssot_confirmed).toBe(false);
    expect(snapshot(f.work)).toEqual(before);
  } finally {
    f.cleanup();
  }
}, 90_000);
