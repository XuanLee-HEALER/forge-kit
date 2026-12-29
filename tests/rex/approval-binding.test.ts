import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hostname } from "node:os";
import { pathToFileURL } from "node:url";
import { parentPid, psTable, row, stamp } from "./runtime-fixture";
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
    process: {
      child: { pid: childPid },
      foreground: { pid: codexPid },
      last_exit: null,
      details: { status: "fixture", nested: null },
      sequence: [1, null, 2],
    },
    pwd: { cwd: root },
    input_mode: { mode: "terminal" },
    rex_session_id: "fixture-rex-session",
    origin: "palette",
  };
  const setObservations = (values: Record<string, unknown>, windowId: unknown = "fixture-window") => {
    // Identity repeatedly calls Rex inside bounded real CLI deadlines. Serve the fixed
    // argv/JSON replies directly from the existing shell mock to avoid Bun cold starts.
    const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
    const replies: { args: string[]; value: unknown }[] = [];
    for (const selector of new Set(["fixture-block", String(values.rex_session_id)])) {
      replies.push({
        args: ["-s", selector, "block", "list", "--json"],
        value: { blocks: [{ block_id: "fixture-block", window_id: windowId }] },
      });
      for (const method of ["process", "pwd", "input_mode"]) {
        if (method in values) {
          replies.push({
            args: ["block", "call", "-s", selector, "-b", "fixture-block", method],
            value: values[method],
          });
        }
      }
    }
    f.setMock(`
      if (args.length === 6 && args[1] === "rename" && args[2] === "-s" && args[3] === "fixture-block" &&
          ((args[0] === "block" && args[4] === "fixture-block") || (args[0] === "window" && args[4] === "fixture-window")))
        console.log("{}");
      else process.exit(4);
    `);
    writeFileSync(
      f.mock,
      `#!/bin/sh
case "$#:$*" in
${replies
  .map(
    ({ args, value }) => `  ${quote(`${args.length}:${args.join(" ")}`)})
    printf '%s\\n' ${quote(JSON.stringify(args))} >> "$REX_LOG"
    printf '%s\\n' ${quote(JSON.stringify(value))}
    exit 0;;`,
  )
  .join("\n")}
esac
exec bun "$REX_MOCK_SCRIPT" "$@"
`,
    );
  };
  setObservations(observations);
  // Exercise the fixture executable before the first deadline-bound hook/identity.
  // This checks executable startup and the mock transport without consuming the hook's budget.
  const listing = f.run([f.mock, "-s", "fixture-rex-session", "block", "list", "--json"]);
  expect(listing.code, listing.err).toBe(0);
  expect(JSON.parse(listing.out)).toEqual({
    blocks: [{ block_id: "fixture-block", window_id: "fixture-window" }],
  });
  f.clearCalls();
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
  return { prepare, observations, identity, setObservations };
}

test("native submission transport retains its distinct ID alphabet and bounds", () => {
  const f = rexFixture();
  try {
    setupWorkbench(f);
    const terminal = bindFakeTerminal(f);
    const identify = (rexSession: unknown, window: unknown) => {
      const observations = { ...terminal.observations, rex_session_id: rexSession };
      terminal.setObservations(observations, window);
      return f.call(
        "rex",
        "identity",
        "--block",
        "fixture-block",
        "--observations",
        JSON.stringify(observations),
      );
    };
    const accepted = ["A0", "a_b-c", "a".repeat(200), ":id", "id:tail", "_id", "-id"];
    for (const value of accepted) {
      const result = identify(value, value);
      expect(result.code, result.err).toBe(0);
      expect(JSON.parse(result.out)).toMatchObject({ rex_session_id: value, window_id: value });
    }
    for (const value of ["", "a".repeat(201), "a b", "a\n", "a/b", 42]) {
      expect(identify(value, "fixture-window").code).not.toBe(0);
      expect(identify("fixture-rex-session", value).code).not.toBe(0);
    }
    expect(f.calls().some((args) => args.includes("write"))).toBe(false);
    terminal.setObservations(terminal.observations);
    const result = identify("fixture-rex-session", "fixture-window");
    expect(result.code, result.err).toBe(0);
    expect(JSON.parse(result.out)).toEqual(terminal.identity);
  } finally {
    f.cleanup();
  }
}, 30_000);

test("T01-5 a bound native directive needs the original human prompt witness and original displayed SSOT", () => {
  const f = rexFixture();
  const other = rexFixture();
  try {
    setupWorkbench(f);
    setupWorkbench(other);
    const first = "bound-spec";
    openSpec(f, first);
    openSpec(other, first);
    const terminal = bindFakeTerminal(f);
    const before = snapshot(f.work);
    const otherBefore = snapshot(other.work);
    const registry = join(f.env.XDG_DATA_HOME, "forge-kit", "sessions.jsonl");
    const registered = readFileSync(registry, "utf8");
    const status = (id: string) => JSON.parse(f.ok("ledger", "status", "--task", id, "--json"));
    const witnesses = (id: string) =>
      status(id).events.filter((event: { event_type: string }) => event.event_type === "SPEC_CONFIRMED");
    expect(terminal.prepare(first, ["--id", `${first}\nextra`]).code).not.toBe(0);
    expect(terminal.prepare(first, ["--fingerprint", "a".repeat(64)]).code).not.toBe(0);
    const prepared = terminal.prepare(first);
    expect(prepared.code, prepared.err + prepared.out).toBe(0);
    const submission = JSON.parse(prepared.out);
    expect(submission).toMatchObject({ status: "prepared", line: `确认规格 ${first}` });
    const initial = bindingRow(f, submission.token);
    expect(initial).toMatchObject({ state: "prepared", line: submission.line, target: terminal.identity });
    const assertRejected = () => {
      expect(bindingRow(f, submission.token)).toEqual(initial);
      expect(snapshot(f.work)).toEqual(before);
      expect(witnesses(first)).toEqual([]);
      expect(readFileSync(registry, "utf8")).toBe(registered);
    };
    expect(snapshot(f.work)).toEqual(before);
    const duplicate = terminal.prepare(first);
    if (duplicate.code === 0) expect(JSON.parse(duplicate.out).status).not.toBe("prepared");
    else expect(duplicate.code).not.toBe(0);
    assertRejected();
    prompt(f, submission.line, { agent_id: "fixture-child", agent_type: "scanner" });
    assertRejected();
    prompt(f, submission.line, { session_id: "different-session" });
    assertRejected();
    f.env.REX_BLOCK = "different-pane";
    prompt(f, submission.line);
    assertRejected();
    f.env.REX_BLOCK = "fixture-block";
    prompt(f, submission.line + "-wrong");
    assertRejected();
    const ps = join(f.bin, "ps");
    const originalPs = readFileSync(ps, "utf8");
    for (const rows of [
      [row(parentPid, 1, "ttys999", "/fixture/sh")],
      [row(parentPid, 1, "ttys999", "/fixture/codex", parentPid, parentPid, "S", "Sat Dec 26 00:02:00 2026")],
    ]) {
      psTable(f, rows);
      prompt(f, submission.line);
      assertRejected();
    }
    writeFileSync(ps, originalPs);
    const crossRoot = Bun.spawnSync([process.execPath, cli, "ledger-hook"], {
      cwd: other.work,
      env: f.env,
      stdin: Buffer.from(
        JSON.stringify({
          hook_event_name: "UserPromptSubmit",
          session_id: mainSession,
          cwd: other.work,
          prompt: submission.line,
        }),
      ),
    });
    expect(crossRoot.exitCode, crossRoot.stderr.toString()).toBe(0);
    expect(snapshot(other.work)).toEqual(otherBefore);
    assertRejected();
    expect(snapshot(f.work)).toEqual(before);
    prompt(f, submission.line);
    const consumed = bindingRow(f, submission.token);
    expect(consumed).toEqual({ ...initial, state: "completed" });
    expect(status(first).spec.ssot_confirmed).toBe(true);
    expect(
      status(first).events.filter((event: { event_type: string }) => event.event_type === "SPEC_CONFIRMED"),
    ).toEqual([expect.objectContaining({ actor: "human", session_id: mainSession })]);
    const confirmed = snapshot(f.work);
    prompt(f, submission.line);
    expect(snapshot(f.work)).toEqual(confirmed);
    expect(bindingRow(f, submission.token)).toEqual(consumed);
    expect(witnesses(first)).toEqual([expect.objectContaining({ actor: "human", session_id: mainSession })]);
    expect(readFileSync(registry, "utf8")).toBe(registered);
    const second = "changing-spec";
    const ssot = openSpec(f, second);
    const beforeDrift = snapshot(f.work);
    const next = terminal.prepare(second);
    expect(next.code, next.err + next.out).toBe(0);
    const drift = JSON.parse(next.out);
    const driftInitial = bindingRow(f, drift.token);
    expect(driftInitial).toMatchObject({ state: "prepared", line: drift.line, target: terminal.identity });
    expect(witnesses(second)).toEqual([]);
    expect(snapshot(f.work)).toEqual(beforeDrift);
    writeFileSync(
      ssot,
      "Changed requirements after native confirmation.\n\n## Assumptions & Missing Inputs\n- NONE\n",
    );
    prompt(f, drift.line);
    expect(status(second).spec.ssot_confirmed).toBe(false);
    expect(snapshot(f.work)).toEqual(beforeDrift);
    const driftConsumed = bindingRow(f, drift.token);
    expect(driftConsumed).toEqual({ ...driftInitial, state: "completed" });
    prompt(f, drift.line);
    expect(snapshot(f.work)).toEqual(beforeDrift);
    expect(bindingRow(f, drift.token)).toEqual(driftConsumed);
    expect(witnesses(second)).toEqual([]);
    // The existing manual alias remains a valid recovery path after deliberate review of the new bytes.
    prompt(f, `confirm spec ${second}`);
    expect(status(second).spec.ssot_confirmed).toBe(true);
    expect(witnesses(second)).toEqual([expect.objectContaining({ actor: "human", session_id: mainSession })]);
    expect(bindingRow(f, drift.token)).toEqual(driftConsumed);
    const third = "expired-native";
    openSpec(f, third);
    const expiredBefore = snapshot(f.work);
    const expiry = terminal.prepare(third);
    expect(expiry.code, expiry.err + expiry.out).toBe(0);
    const expired = JSON.parse(expiry.out);
    const expiryInitial = bindingRow(f, expired.token);
    expect(expiryInitial).toMatchObject({ state: "prepared", line: expired.line, target: terminal.identity });
    expect(snapshot(f.work)).toEqual(expiredBefore);
    expect(witnesses(third)).toEqual([]);
    const clock = f.privateFile("../fake-clock.ts", "const now=Date.now(); Date.now=()=>now+120_000;");
    const fixturePreload = f.env.BUN_OPTIONS;
    f.env.BUN_OPTIONS += ` --preload=${clock}`;
    prompt(f, expired.line);
    expect(status(third).spec.ssot_confirmed).toBe(false);
    expect(snapshot(f.work)).toEqual(expiredBefore);
    const expiryConsumed = bindingRow(f, expired.token);
    expect(expiryConsumed).toEqual({ ...expiryInitial, state: "completed" });
    f.env.BUN_OPTIONS = fixturePreload;
    prompt(f, expired.line);
    expect(snapshot(f.work)).toEqual(expiredBefore);
    expect(bindingRow(f, expired.token)).toEqual(expiryConsumed);
    expect(witnesses(third)).toEqual([]);
    expect(readFileSync(registry, "utf8")).toBe(registered);
    expect(f.calls().every((args) => !args.includes("write"))).toBe(true);
  } finally {
    f.cleanup();
    other.cleanup();
  }
}, 90_000);

test("T01-5 an emergency lock acquired after native confirmation prevents ordinary approval", () => {
  const f = rexFixture();
  try {
    setupWorkbench(f);
    const id = "blocked-native";
    openSpec(f, id);
    const terminal = bindFakeTerminal(f);
    const beforePreparation = snapshot(f.work);
    const prepared = terminal.prepare(id);
    expect(prepared.code, prepared.err + prepared.out).toBe(0);
    const { line, token } = JSON.parse(prepared.out);
    const initial = bindingRow(f, token);
    expect(initial).toMatchObject({ state: "prepared", line, target: terminal.identity });
    expect(snapshot(f.work)).toEqual(beforePreparation);
    f.ok("guard", "break-glass", "prepare", "--reason", "Synthetic fixture emergency");
    const bg = JSON.parse(f.ok("guard", "break-glass", "status", "--json")).current.break_glass_id;
    prompt(f, `进入应急模式 ${bg}`);
    expect(JSON.parse(f.ok("guard", "break-glass", "status", "--json")).current.status).toBe("ACTIVE");
    const before = snapshot(f.work);
    prompt(f, line);
    expect(JSON.parse(f.ok("ledger", "status", "--task", id, "--json")).spec.ssot_confirmed).toBe(false);
    expect(snapshot(f.work)).toEqual(before);
    const consumed = bindingRow(f, token);
    expect(consumed).toEqual({ ...initial, state: "completed" });
    prompt(f, line);
    expect(snapshot(f.work)).toEqual(before);
    expect(bindingRow(f, token)).toEqual(consumed);
    const status = JSON.parse(f.ok("ledger", "status", "--task", id, "--json"));
    expect(
      status.events.filter((event: { event_type: string }) => event.event_type === "SPEC_CONFIRMED"),
    ).toEqual([]);
  } finally {
    f.cleanup();
  }
}, 90_000);

test("runtime T08: direct concurrent claims permit exactly one approval witness", async () => {
  const f = rexFixture();
  try {
    setupWorkbench(f);
    const id = "direct-concurrent";
    openSpec(f, id);
    const terminal = bindFakeTerminal(f);
    const before = snapshot(f.work);
    const prepared = terminal.prepare(id);
    expect(prepared.code, prepared.err).toBe(0);
    const { line, token } = JSON.parse(prepared.out);
    const initial = bindingRow(f, token);
    expect(initial).toMatchObject({ state: "prepared", line, target: terminal.identity });
    expect(snapshot(f.work)).toEqual(before);
    const registry = join(f.env.XDG_DATA_HOME, "forge-kit", "sessions.jsonl");
    const registered = readFileSync(registry, "utf8");
    const payload = Buffer.from(
      JSON.stringify({
        hook_event_name: "UserPromptSubmit",
        session_id: mainSession,
        cwd: f.work,
        prompt: line,
      }),
    );
    // Both hook processes have the exact direct ancestor represented by bindFakeTerminal's ps double.
    const hooks = Array.from({ length: 2 }, () =>
      Bun.spawn([process.execPath, cli, "ledger-hook"], {
        cwd: f.work,
        env: f.env,
        stdin: payload,
        stdout: "pipe",
        stderr: "pipe",
      }),
    );
    const results = await Promise.all(
      hooks.map(async (hook) => ({
        code: await hook.exited,
        out: await new Response(hook.stdout).text(),
        err: await new Response(hook.stderr).text(),
      })),
    );
    for (const result of results) expect(result.code, result.err).toBe(0);
    expect(
      results.filter((result) => result.out.includes("Native approval could not be verified")),
    ).toHaveLength(1);
    const consumed = bindingRow(f, token);
    expect(consumed).toEqual({ ...initial, state: "completed" });
    const status = JSON.parse(f.ok("ledger", "status", "--task", id, "--json"));
    expect(status.spec.ssot_confirmed).toBe(true);
    expect(
      status.events.filter((event: { event_type: string }) => event.event_type === "SPEC_CONFIRMED"),
    ).toEqual([expect.objectContaining({ actor: "human", session_id: mainSession })]);
    const after = snapshot(f.work);
    expect(after).not.toEqual(before);
    prompt(f, line);
    expect(snapshot(f.work)).toEqual(after);
    expect(bindingRow(f, token)).toEqual(consumed);
    expect(readFileSync(registry, "utf8")).toBe(registered);
    expect(f.calls().some((args) => args.includes("write"))).toBe(false);
  } finally {
    f.cleanup();
  }
}, 60_000);

test("runtime T02/T04/T05: live CLI identity preserves path and observation structure across real transport", () => {
  const f = rexFixture();
  const other = rexFixture();
  try {
    setupWorkbench(f);
    setupWorkbench(other);
    const root = realpathSync(f.work);
    const { observations, setObservations, prepare } = bindFakeTerminal(f);
    const locate = (value: object) =>
      f.call("rex", "identity", "--block", "fixture-block", "--observations", JSON.stringify(value));
    const identify = (value: object) => {
      const result = locate(value);
      expect(result.code, result.err).toBe(0);
      expect(JSON.parse(result.out)).toMatchObject({
        session_id: mainSession,
        block_id: "fixture-block",
        window_id: "fixture-window",
        rex_session_id: "fixture-rex-session",
        workbench_root: root,
        process: { pid: parentPid, started: stamp, tty: "ttys999" },
      });
      return JSON.parse(result.out);
    };
    const nested = join(root, "with space");
    const percent = join(root, "literal %20");
    mkdirSync(nested);
    mkdirSync(percent);
    const good = [
      [root, root],
      [pathToFileURL(root).href, root],
      [pathToFileURL(root).href.replace("file://", "file://localhost"), root],
      [pathToFileURL(root).href.replace("file://", `file://${hostname()}`), root],
      [pathToFileURL(nested).href, nested],
      [pathToFileURL(percent).href, percent],
      [percent, percent],
      [nested, nested],
    ];
    for (const [cwd, actual] of good) {
      const value = {
        ...observations,
        pwd: { cwd },
        process: { ...observations.process, foreground: { pid: parentPid, cwd: actual } },
      };
      setObservations(value);
      identify(value);
      const navigation = f.run([process.execPath, cli, "rex", "navigation", "--json", "--root-only"], actual);
      expect(navigation.code, navigation.err).toBe(0);
      expect(JSON.parse(navigation.out).workbench_root).toBe(root);
    }
    for (const pwd of [{}, { cwd: root }]) {
      const value = {
        ...observations,
        pwd,
        process: {
          ...observations.process,
          foreground: pwd.cwd ? { pid: parentPid } : { pid: parentPid, cwd: root },
        },
      };
      setObservations(value);
      identify(value);
    }
    const invalid = [
      "file://remote.invalid" + root,
      pathToFileURL(root).href + "?query",
      pathToFileURL(root).href + "#fragment",
      pathToFileURL(root).href + "/%00",
      pathToFileURL(root).href + "/%",
      pathToFileURL(root).href + "/%GG",
      "relative",
      "file://localhost",
      nested,
      join(root, "missing"),
      f.home,
      realpathSync(other.work),
    ];
    for (const cwd of invalid) {
      const value = {
        ...observations,
        pwd: { cwd },
        process: { ...observations.process, foreground: { pid: parentPid, cwd: root } },
      };
      setObservations(value);
      expect(locate(value).code, cwd).not.toBe(0);
    }
    for (const [pwd, foreground] of [
      [{}, { pid: parentPid }],
      [{}, { pid: parentPid, cwd: "relative" }],
      [{}, { pid: parentPid, cwd: join(root, "missing") }],
      [{ cwd: root }, { pid: parentPid, cwd: "bad" }],
      [
        { cwd: root, path: nested },
        { pid: parentPid, cwd: root },
      ],
    ] as const) {
      const value = {
        ...observations,
        pwd,
        process: { ...observations.process, foreground, child: { ...observations.process.child, cwd: root } },
      };
      setObservations(value);
      expect(locate(value).code).not.toBe(0);
    }
    for (const cwd of [undefined, realpathSync(other.work)]) {
      const value = {
        ...observations,
        pwd: cwd ? { cwd } : {},
        process: { ...observations.process, foreground: { pid: parentPid, ...(cwd ? { cwd } : {}) } },
      };
      setObservations(value);
      expect(locate(value).code).not.toBe(0);
    }
    f.install();
    const lua = Bun.which("lua");
    expect(lua).not.toBeNull();
    const collected = f.run([
      lua!,
      join(import.meta.dir, "approval-observations.lua"),
      f.config,
      root,
      String(parentPid),
      String(observations.process.child.pid),
    ]);
    expect(collected.code, collected.err).toBe(0);
    const { argv, cwd } = JSON.parse(collected.out) as { argv: string[]; cwd: string };
    expect(cwd).toBe(root);
    expect(argv.slice(0, 6)).toEqual([
      "forge",
      "rex",
      "identity",
      "--block",
      "fixture-block",
      "--observations",
    ]);
    const omitted = JSON.parse(argv[6]) as Omit<typeof observations, "process"> & {
      process: Omit<typeof observations.process, "last_exit" | "details"> & { details: { status: string } };
    };
    expect(omitted.process).toEqual({
      child: observations.process.child,
      foreground: observations.process.foreground,
      details: { status: "fixture" },
      sequence: [1, null, 2],
    });
    setObservations(observations);
    const first = identify(omitted);
    const replay = f.run([process.execPath, cli, ...argv.slice(1)], cwd);
    expect(replay.code, replay.err).toBe(0);
    expect(JSON.parse(replay.out)).toEqual(first);
    setObservations(omitted);
    expect(identify(observations)).toEqual(first);
    for (const observedProcess of [
      { ...omitted.process, details: { status: "changed" } },
      { ...omitted.process, details: [] },
      { ...omitted.process, sequence: [1, 2, null] },
      { ...omitted.process, sequence: [1, 2] },
      { ...omitted.process, sequence: [1, null, 2, null] },
      { ...omitted.process, details: {} },
    ]) {
      expect(locate({ ...omitted, process: observedProcess }).code).not.toBe(0);
      setObservations({ ...omitted, process: observedProcess });
      expect(f.run([process.execPath, cli, ...argv.slice(1)], cwd).code).not.toBe(0);
      setObservations(omitted);
    }
    expect(identify(omitted)).toEqual(first);
    const id = "null-revalidate";
    openSpec(f, id);
    const before = snapshot(f.work);
    const changed = { ...omitted, process: { ...omitted.process, sequence: [1, 2, null] } };
    setObservations(changed);
    expect(prepare(id, ["--observations", JSON.stringify(omitted)]).code).not.toBe(0);
    expect(snapshot(f.work)).toEqual(before);
    setObservations(omitted);
    const prepared = prepare(id, ["--observations", JSON.stringify(omitted)]);
    expect(prepared.code, prepared.err).toBe(0);
    expect(JSON.parse(prepared.out).status).toBe("prepared");
    expect(snapshot(f.work)).toEqual(before);
    expect(f.calls().some((args) => args.includes("write"))).toBe(false);
  } finally {
    f.cleanup();
    other.cleanup();
  }
}, 60_000);

type HookOptions = {
  command?: string;
  started?: string;
  session?: string;
  cwd?: string;
  tty?: string;
  liveState?: string;
  foreground?: boolean;
  targetPresent?: boolean;
  concurrent?: number;
};
function hookFixture(f: RexFixture) {
  // One real wrapper process supplies the actual PPID of every hook invocation. Concurrent hooks share one ps table.
  const wrapper = f.privateFile(
    "../daemon-hook.ts",
    `
    import {writeFileSync} from "node:fs";
    const [line, raw] = process.argv.slice(2);
    const o=JSON.parse(raw);
    const rows=[
      [process.pid,o.command==="/fixture/codex"?1:process.ppid,process.pid,o.command.includes("app-server-daemon")?-1:process.pid,o.command.includes("app-server-daemon")?"??":o.command==="/fixture/codex"?"ttys999":"ttys111","S",${JSON.stringify(stamp)},o.command].join(" "),
    ];
    if (o.targetPresent) rows.push([process.ppid,1,process.ppid,o.foreground?process.ppid:-1,o.tty,o.liveState,o.started,"/fixture/codex"].join(" "));
    writeFileSync(${JSON.stringify(join(f.root, "ps-table"))},rows.join("\\n")+"\\n");
    const payload=JSON.stringify({hook_event_name:"UserPromptSubmit",session_id:o.session,cwd:process.cwd(),prompt:line});
    const hooks=Array.from({length:o.concurrent},()=>Bun.spawn([process.execPath,${JSON.stringify(cli)},"ledger-hook"],{env:process.env,stdin:Buffer.from(payload),stdout:"pipe",stderr:"pipe"}));
    const results=await Promise.all(hooks.map(async hook=>({code:await hook.exited,out:await new Response(hook.stdout).text(),err:await new Response(hook.stderr).text()})));
    console.log(JSON.stringify(results));
  `,
  );
  psTable(f, []);
  return (line: string, overrides: HookOptions = {}) => {
    const options = {
      command: "/fixture/app-server-daemon/codex",
      started: stamp,
      session: mainSession,
      cwd: f.work,
      tty: "ttys999",
      liveState: "S",
      foreground: true,
      targetPresent: true,
      concurrent: 1,
      ...overrides,
    };
    const result = f.run([process.execPath, wrapper, line, JSON.stringify(options)], options.cwd);
    expect(result.code, result.err).toBe(0);
    const hooks = JSON.parse(result.out) as { code: number; out: string; err: string }[];
    expect(hooks).toHaveLength(options.concurrent);
    for (const hook of hooks) expect(hook.code, hook.err).toBe(0);
    return hooks;
  };
}
function bindingRow(f: RexFixture, token: string) {
  const rows = JSON.parse(
    readFileSync(join(f.env.XDG_DATA_HOME, "forge-kit", "approval-bindings.json"), "utf8"),
  );
  const row = rows.find((row: { token: string }) => row.token === token);
  expect(row).toBeDefined();
  return row;
}

test("runtime T08: verified daemon can consume exact native binding with stale or absent Rex block", () => {
  const f = rexFixture();
  const other = rexFixture();
  try {
    setupWorkbench(f);
    setupWorkbench(other);
    const target = bindFakeTerminal(f);
    for (const [index, block] of ["stale-block", undefined].entries()) {
      const id = `daemon-spec-${index}`;
      openSpec(f, id);
      openSpec(other, id);
      const otherBefore = snapshot(other.work);
      const prepared = target.prepare(id);
      expect(prepared.code, prepared.err).toBe(0);
      const { line, token } = JSON.parse(prepared.out);
      const state = () => bindingRow(f, token).state;
      expect(state()).toBe("prepared");
      const before = snapshot(f.work);
      const registry = join(f.env.XDG_DATA_HOME, "forge-kit", "sessions.jsonl");
      const registered = readFileSync(registry, "utf8");
      if (block) f.env.REX_BLOCK = block;
      else delete f.env.REX_BLOCK;
      const submit = hookFixture(f);
      const fromDaemon = (
        command: string,
        started = stamp,
        session = mainSession,
        cwd = f.work,
        tty = "ttys999",
        liveState = "S",
        foreground = "yes",
      ) => submit(line, { command, started, session, cwd, tty, liveState, foreground: foreground === "yes" });
      fromDaemon("/fixture/sh");
      expect(snapshot(f.work)).toEqual(before);
      submit(line, { targetPresent: false });
      expect(snapshot(f.work)).toEqual(before);
      submit(line + "-wrong");
      expect(snapshot(f.work)).toEqual(before);
      expect(state()).toBe("prepared");
      fromDaemon("/fixture/app-server-daemon/codex", stamp, "wrong-session");
      expect(snapshot(f.work)).toEqual(before);
      fromDaemon("/fixture/app-server-daemon/codex", "Sat Dec 26 00:02:00 2026");
      expect(snapshot(f.work)).toEqual(before);
      fromDaemon("/fixture/app-server-daemon/codex", stamp, mainSession, other.work);
      expect(snapshot(other.work)).toEqual(otherBefore);
      expect(snapshot(f.work)).toEqual(before);
      for (const [tty, liveState, foreground] of [
        ["ttys123", "S", "yes"],
        ["ttys999", "Z", "yes"],
        ["ttys999", "S", "no"],
      ]) {
        fromDaemon(
          "/fixture/app-server-daemon/codex",
          stamp,
          mainSession,
          f.work,
          tty,
          liveState,
          foreground,
        );
        expect(snapshot(f.work)).toEqual(before);
      }
      expect(state()).toBe("prepared");
      f.env.REX_BLOCK = "fixture-block";
      submit(line, { command: "/fixture/sh" });
      expect(snapshot(f.work)).toEqual(before);
      expect(state()).toBe("prepared");
      submit(line, { command: "/fixture/codex" });
      expect(snapshot(f.work)).toEqual(before);
      expect(state()).toBe("prepared");
      if (block) f.env.REX_BLOCK = block;
      else delete f.env.REX_BLOCK;
      fromDaemon("/fixture/app-server-daemon/codex");
      expect(state()).toBe("completed");
      const status = JSON.parse(f.ok("ledger", "status", "--task", id, "--json"));
      expect(status.spec.ssot_confirmed).toBe(true);
      expect(
        status.events.filter((event: { event_type: string }) => event.event_type === "SPEC_CONFIRMED"),
      ).toEqual([expect.objectContaining({ actor: "human", session_id: mainSession })]);
      const after = snapshot(f.work);
      fromDaemon("/fixture/app-server-daemon/codex");
      expect(snapshot(f.work)).toEqual(after);
      expect(readFileSync(registry, "utf8")).toBe(registered);
      f.env.REX_BLOCK = "fixture-block";
      // Recreate the same direct process chain before the next preparation.
      bindFakeTerminal(f);
    }
  } finally {
    f.cleanup();
    other.cleanup();
  }
}, 90_000);

for (const mode of ["deadline", "fingerprint", "break-glass", "concurrent"] as const) {
  test(`runtime T08: daemon ${mode} preserves single-use and approval witness constraints`, () => {
    const f = rexFixture();
    try {
      setupWorkbench(f);
      const id = `daemon-${mode}`;
      const ssot = openSpec(f, id);
      const target = bindFakeTerminal(f);
      const prepared = target.prepare(id);
      expect(prepared.code, prepared.err).toBe(0);
      const { line, token } = JSON.parse(prepared.out);
      const initial = bindingRow(f, token);
      expect(initial).toMatchObject({ state: "prepared", line, target: target.identity });
      const fixturePreload = f.env.BUN_OPTIONS;
      if (mode === "deadline") {
        const clock = f.privateFile("../daemon-clock.ts", "const now=Date.now(); Date.now=()=>now+120_000;");
        f.env.BUN_OPTIONS += ` --preload=${clock}`;
      }
      if (mode === "fingerprint") {
        writeFileSync(ssot, "Changed after preparation.\n\n## Assumptions & Missing Inputs\n- NONE\n");
      }
      if (mode === "break-glass") {
        f.ok("guard", "break-glass", "prepare", "--reason", "Isolated synthetic emergency");
        const bg = JSON.parse(f.ok("guard", "break-glass", "status", "--json")).current.break_glass_id;
        prompt(f, `进入应急模式 ${bg}`);
        expect(JSON.parse(f.ok("guard", "break-glass", "status", "--json")).current.status).toBe("ACTIVE");
      }
      const before = snapshot(f.work);
      const submit = hookFixture(f);
      delete f.env.REX_BLOCK;
      const results = submit(line, { concurrent: mode === "concurrent" ? 2 : 1 });
      f.env.BUN_OPTIONS = fixturePreload;
      const status = JSON.parse(f.ok("ledger", "status", "--task", id, "--json"));
      const witnesses = status.events.filter(
        (event: { event_type: string }) => event.event_type === "SPEC_CONFIRMED",
      );
      if (mode === "concurrent") {
        expect(status.spec.ssot_confirmed).toBe(true);
        expect(witnesses).toEqual([expect.objectContaining({ actor: "human", session_id: mainSession })]);
        expect(
          results.filter((result) => result.out.includes("Native approval could not be verified")),
        ).toHaveLength(1);
      } else {
        expect(status.spec.ssot_confirmed).toBe(false);
        expect(witnesses).toEqual([]);
        expect(snapshot(f.work)).toEqual(before);
      }
      const consumed = bindingRow(f, token);
      expect(consumed).toEqual({
        ...initial,
        state: "completed",
      });
      const after = snapshot(f.work);
      submit(line);
      expect(snapshot(f.work)).toEqual(after);
      expect(bindingRow(f, token)).toEqual(consumed);
      if (mode === "fingerprint") {
        // Explicit human recovery alias remains available after inspecting the changed commitment.
        prompt(f, `confirm spec ${id}`);
        expect(JSON.parse(f.ok("ledger", "status", "--task", id, "--json")).spec.ssot_confirmed).toBe(true);
      }
      expect(f.calls().some((args) => args.includes("write"))).toBe(false);
    } finally {
      f.cleanup();
    }
  }, 60_000);
}
