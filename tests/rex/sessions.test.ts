import { expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { cli, rexFixture, type RexFixture } from "./fixture";
import { daemonPs, directPs, panePid, parentPid, psTable, row, stamp, terminal } from "./runtime-fixture";

function configure(f: RexFixture) {
  f.privateFile(".workbench/workbench.yaml", "name: Fixture Desk\nrepos: []\nledger:\n  enabled: true\n");
}

function launch(f: RexFixture, fields: Record<string, unknown>) {
  return Bun.spawn([process.execPath, cli, "ledger-hook"], {
    cwd: f.work,
    env: f.env,
    stdin: Buffer.from(
      JSON.stringify({ hook_event_name: "SessionStart", cwd: f.work, source: "startup", ...fields }),
    ),
    stdout: "pipe",
    stderr: "pipe",
  });
}

async function start(f: RexFixture, fields: Record<string, unknown>) {
  const p = launch(f, fields);
  const [code, out, err] = await Promise.all([
    p.exited,
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
  ]);
  expect(code, err).toBe(0);
  return out.trim() ? JSON.parse(out) : null;
}

function registry(f: RexFixture) {
  return join(f.env.XDG_DATA_HOME || join(f.home, ".local", "share"), "forge-kit", "sessions.jsonl");
}

function records(f: RexFixture) {
  return readFileSync(registry(f), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

test("T06-1 concurrent root sessions, repeats, child exclusion, permissions and recovery", async () => {
  const f = rexFixture();
  try {
    configure(f);
    const baseline = await start(f, {});
    const starts = Array.from({ length: 6 }, (_, i) => ({ session_id: `root-${i}` }));
    await Promise.all([...starts, ...starts.slice(0, 3)].map((fields) => start(f, fields)));
    const existing = records(f);
    expect(existing).toHaveLength(6);
    expect(new Set(existing.map((item) => item.name)).size).toBe(6);
    for (const record of existing) expect(record.name).toMatch(/^fixture-desk-\d{4}-\d{2,}$/);
    await start(f, { session_id: "root-0", source: "resume" });
    await start(f, { session_id: "root-1", source: "compact" });
    await start(f, { session_id: "child-id", agent_id: "agent-fixture" });
    await start(f, { session_id: "child-type", agent_type: "reviewer" });
    expect(records(f)).toEqual(existing);
    expect(statSync(dirname(registry(f))).mode & 0o777).toBe(0o700);
    expect(statSync(registry(f)).mode & 0o777).toBe(0o600);
    expect(existsSync(f.env.CODEX_HOME)).toBe(false);
    // A non-writable dedicated directory must preserve already committed data.
    chmodSync(dirname(registry(f)), 0o500);
    expect(await start(f, { session_id: "retry-root" })).toEqual(baseline);
    expect(records(f)).toEqual(existing);
    chmodSync(dirname(registry(f)), 0o700);
    await start(f, { session_id: "retry-root" });
    expect(records(f)).toHaveLength(7);
    expect(records(f).filter((item) => item.session_id === "retry-root")).toHaveLength(1);
    expect(new Set(records(f).map((item) => item.name)).size).toBe(7);
  } finally {
    if (existsSync(dirname(registry(f)))) chmodSync(dirname(registry(f)), 0o700);
    f.cleanup();
  }
}, 30_000);

test("session registration and CLI preserve the original ID alphabet and length", async () => {
  const f = rexFixture();
  try {
    configure(f);
    const accepted = ["A0", "a_b-c", "a".repeat(200)];
    for (const session_id of accepted) await start(f, { session_id });
    const initial = records(f);
    expect(initial.map((row) => row.session_id)).toEqual(accepted);
    const invalid = ["", ":id", "id:tail", "_id", "-id", "a".repeat(201), "a b", "a\n", "a/b", 42];
    for (const session_id of invalid) await start(f, { session_id });
    expect(records(f)).toEqual(initial);
    // Each invalid persisted name or ID preserves the registry diagnostic.
    const badRows = invalid.flatMap((value, index) => [
      { ...initial[0], name: `invalid-id-${index}`, session_id: value },
      { ...initial[0], name: value, session_id: `invalid-name-${index}` },
    ]);
    const original = readFileSync(registry(f), "utf8");
    for (const bad of badRows) {
      const corrupt = original + JSON.stringify(bad) + "\n";
      writeFileSync(registry(f), corrupt);
      const rejected = f.call("rex", "sessions", "--json");
      expect(rejected.code).not.toBe(0);
      expect(rejected.err).toContain("Invalid Rex session registry");
      expect(readFileSync(registry(f), "utf8")).toBe(corrupt);
    }
    writeFileSync(registry(f), original);
    const query = () =>
      JSON.parse(f.ok("rex", "sessions", "--json"))
        .map((row: { session_id: string }) => row.session_id)
        .sort();
    expect(query()).toEqual([...accepted].sort());
    await start(f, { session_id: "recover-id" });
    expect(query()).toEqual([...accepted, "recover-id"].sort());
  } finally {
    f.cleanup();
  }
}, 30_000);

test("T06-1 the XDG default path remains inside the private HOME", async () => {
  const f = rexFixture();
  try {
    configure(f);
    delete f.env.XDG_DATA_HOME;
    await start(f, { session_id: "default-root" });
    expect(records(f)).toHaveLength(1);
    expect(registry(f)).toBe(join(f.home, ".local", "share", "forge-kit", "sessions.jsonl"));
    expect(existsSync(f.env.CODEX_HOME)).toBe(false);
  } finally {
    f.cleanup();
  }
});

test("T06-2 exact block targets and singleton window detection are best effort", async () => {
  const f = rexFixture();
  try {
    configure(f);
    f.env.REX_BLOCK = "target-pane";
    directPs(f);
    const cases = [
      {
        blocks: [
          { block_id: "target-pane", window_id: "target-window" },
          { block_id: "focus-pane", window_id: "other-window" },
        ],
        window: true,
      },
      {
        blocks: [
          { block_id: "target-pane", window_id: "target-window" },
          { block_id: "focus-pane", window_id: "target-window" },
        ],
        window: false,
      },
      { blocks: [{ block_id: "target-pane" }], window: false },
      { blocks: null, window: false },
    ];
    for (const [index, item] of cases.entries()) {
      f.setMock(
        `if (args.at(-1) === "process") console.log(JSON.stringify(${JSON.stringify(terminal(f))})); else if (args.includes("list")) { ${item.blocks ? `console.log(JSON.stringify({blocks: ${JSON.stringify(item.blocks)}}));` : "process.exit(1);"} }`,
      );
      f.clearCalls();
      await start(f, { session_id: `rename-${index}` });
      const renames = f.calls().filter((args) => args.includes("rename"));
      if (item.blocks) {
        expect(renames.filter((args) => args[0] === "block")).toEqual([
          ["block", "rename", "-s", "target-pane", "target-pane", records(f).at(-1).name],
        ]);
      }
      expect(renames.filter((args) => args[0] === "window")).toEqual(
        item.window
          ? [["window", "rename", "-s", "target-pane", "target-window", records(f).at(-1).name]]
          : [],
      );
      expect(renames.every((args) => !args.includes("focus-pane"))).toBe(true);
    }
    const singleton = [{ block_id: "target-pane", window_id: "target-window" }];
    const afterCases = [
      [],
      [{ block_id: "target-pane", window_id: "new-window" }],
      [...singleton, { block_id: "focus-pane", window_id: "target-window" }],
      null,
    ];
    for (const [index, after] of afterCases.entries()) {
      f.setMock(`
        import {readFileSync} from "node:fs";
        const prior=readFileSync(process.env.REX_LOG!,"utf8").trim().split("\\n").map(line=>JSON.parse(line));
        if(args.join(" ")==="block call -s target-pane -b target-pane process") console.log(JSON.stringify(${JSON.stringify(terminal(f))}));
        else if(args.join(" ")==="-s target-pane block list --json") {
          const blocks=prior.some(call=>call[0]==="block"&&call[1]==="rename")?${JSON.stringify(after)}:${JSON.stringify(singleton)};
          console.log(JSON.stringify({blocks}));
        } else if(args[0]==="block"&&args[1]==="rename") process.exit(${after === null ? 1 : 0});
        else process.exit(1);
      `);
      f.clearCalls();
      await start(f, { session_id: `window-drift-${index}` });
      expect(f.calls().filter((args) => args.includes("rename"))).toEqual([
        ["block", "rename", "-s", "target-pane", "target-pane", records(f).at(-1).name],
      ]);
    }
    const prior = records(f).at(-1);
    expect(prior).toMatchObject({
      block_id: "target-pane",
      process: { pid: parentPid, started: stamp, tty: "ttys999" },
    });
    f.setMock(
      `if(args.at(-1)==="process") console.log(JSON.stringify(${JSON.stringify(terminal(f, parentPid + 999))})); else process.exit(1);`,
    );
    f.clearCalls();
    await start(f, { session_id: "mismatch" });
    expect(records(f).at(-1).process).toBeUndefined();
    expect(records(f).at(-1).block_id).toBeUndefined();
    expect(records(f).find((item) => item.session_id === prior.session_id)).toEqual(prior);
    expect(f.calls().some((args) => args.includes("rename"))).toBe(false);
    // A registration with unknown ancestry in a different pane cannot clear a live earlier record.
    f.env.REX_BLOCK = "unverified-pane";
    psTable(f, []);
    f.clearCalls();
    await start(f, { session_id: "unknown-process" });
    expect(records(f).at(-1)).toMatchObject({ session_id: "unknown-process" });
    expect(records(f).at(-1).process).toBeUndefined();
    expect(records(f).at(-1).block_id).toBeUndefined();
    expect(records(f).find((item) => item.session_id === prior.session_id)).toEqual(prior);
    expect(f.calls().some((args) => args.includes("rename"))).toBe(false);
    directPs(f);
    f.env.REX_BLOCK = "target-pane";
    f.setMock(
      `if (args.at(-1) === "process") console.log(JSON.stringify(${JSON.stringify(terminal(f))})); else if (args.includes("list")) { Bun.sleepSync(9000); } else process.exit(1);`,
    );
    f.clearCalls();
    const time = performance.now();
    await start(f, { session_id: "slow-rex" });
    expect(performance.now() - time).toBeLessThan(4000);
    expect(f.calls()).toContainEqual(["-s", "target-pane", "block", "list", "--json"]);
    expect(records(f).some((item) => item.session_id === "slow-rex")).toBe(true);
  } finally {
    f.cleanup();
  }
}, 15_000);

test("T06-3 sessions CLI preserves missing associations and filters independently", async () => {
  const f = rexFixture();
  try {
    configure(f);
    const root = realpathSync(f.work);
    const alpha = join(root, "alpha");
    const beta = join(root, "beta");
    mkdirSync(alpha);
    mkdirSync(beta);
    const rows = [
      {
        name: "fixture-1225-01",
        session_id: "session-alpha",
        cwd: alpha,
        started_at: new Date().toISOString(),
        workbench_root: root,
      },
      {
        name: "fixture-1225-02",
        session_id: "session-beta",
        cwd: beta,
        started_at: new Date(Date.now() - 86_400_000).toISOString(),
        workbench_root: root,
      },
      {
        name: "fixture-1225-03",
        session_id: "session-old",
        cwd: alpha,
        started_at: new Date(Date.now() - 20 * 86_400_000).toISOString(),
        workbench_root: root,
      },
    ];
    mkdirSync(dirname(registry(f)), { mode: 0o700 });
    writeFileSync(registry(f), rows.map((row) => JSON.stringify(row)).join("\n") + "\n", { mode: 0o600 });
    f.env.FORGE_SESSION_ID = "session-alpha";
    f.ok(
      "ledger",
      "open",
      "alpha-task",
      "--title",
      "Alpha fixture",
      "--endpoint",
      "local",
      "--depth",
      "targeted",
    );
    f.privateFile(
      ".workbench/audit/alpha-task/summary.json",
      JSON.stringify({
        task_id: "alpha-task",
        sessions: [
          { session_id: "session-alpha", usage: { total_tokens: 123 } },
          { session_id: "unrelated", usage: { total_tokens: 555 } },
        ],
      }),
    );
    for (const dir of [".workbench/audit", ".workbench/audit/alpha-task"])
      chmodSync(join(f.work, dir), 0o700);
    const query = (...args: string[]) => JSON.parse(f.ok("rex", "sessions", "--json", ...args));
    const result = query();
    expect(result).toHaveLength(3);
    expect(result[0]).toMatchObject({
      name: rows[0].name,
      session_id: "session-alpha",
      dir: alpha,
      forge_task: ["alpha-task"],
      audit: ["alpha-task"],
      tokens: 123,
    });
    expect(result[1]).toMatchObject({
      name: rows[1].name,
      session_id: "session-beta",
      dir: beta,
      forge_task: null,
      audit: null,
      tokens: null,
    });
    expect(query("--days", "3").map((row: { session_id: string }) => row.session_id)).toEqual([
      "session-alpha",
      "session-beta",
    ]);
    expect(query("--dir", "alpha")).toHaveLength(2);
    expect(query("--days", "3", "--dir", "alpha", "--limit", "1", "alpha-task")).toEqual([result[0]]);
    expect(query("--limit", "1")).toEqual([result[0]]);
    expect(query("no-matching-session")).toEqual([]);
    const rendered = f.ok("rex", "sessions");
    for (const header of ["NAME", "STARTED", "DIR", "SESSION", "FORGE_TASK", "AUDIT", "TOKENS"])
      expect(rendered).toContain(header);
    expect(rendered).toContain("alpha-task");
    expect(rendered).toContain("123");
  } finally {
    f.cleanup();
  }
});

test("runtime T06: daemon registry selects one verified pane across sessions, excludes occupied and incorrect targets", async () => {
  const f = rexFixture();
  try {
    configure(f);
    const root = realpathSync(f.work);
    const candidate = panePid + 10;
    const second = panePid + 11;
    const other = panePid + 12;
    const setProcesses = () =>
      daemonPs(f, [
        row(candidate, 1, "ttys111", "/fixture/codex"),
        row(second, 1, "ttys222", "/fixture/codex"),
        row(other, 1, "ttys333", "/fixture/sh"),
      ]);
    setProcesses();
    f.env.REX_BLOCK = "stale-pane";
    const roster = (mode: string) =>
      f.setMock(`
      const a = {block_id:"actual-pane",window_id:"actual-window",label:"shell"};
      const b = {block_id:"stale-pane",window_id:"stale-window",label:"shell"};
      const mode=${JSON.stringify(mode)};
      if (args.join(" ") === "session list --json") console.log(JSON.stringify({sessions:[{session_id:"one"},{session_id:"two"}]}));
      else if (args.join(" ") === "-s one block list --json") console.log(JSON.stringify({blocks:[a]}));
      else if (args.join(" ") === "-s two block list --json") {
        if(mode==="enumeration-failure") process.exit(1);
        console.log(JSON.stringify({blocks:[b]}));
      } else if (args.join(" ") === "-s actual-pane block list --json") console.log(JSON.stringify({blocks:[a]}));
      else if (args.join(" ") === "-s stale-pane block list --json") console.log(JSON.stringify({blocks:[b]}));
      else if (args.join(" ") === "block call -s one -b actual-pane process") {
        if(mode==="observation-failure") process.exit(1);
        console.log(JSON.stringify(${JSON.stringify(terminal(f, candidate))}));
      } else if(args.join(" ") === "block call -s two -b stale-pane process") {
        const pid=mode==="ambiguous"||mode==="outside" ? ${second} : mode==="dead" ? ${second + 999} : ${other};
        const cwd=mode==="outside" ? ${JSON.stringify(f.home)} : ${JSON.stringify(root)};
        console.log(JSON.stringify({child:{pid},foreground:{pid,cwd}}));
      } else if(args.at(-1)==="program_status") console.log(JSON.stringify({records:[]}));
      else if(args[1]==="rename") console.log("{}");
      else process.exit(1);
    `);
    const register = async (id: string, mode: string, expected?: string) => {
      roster(mode);
      f.clearCalls();
      await start(f, { session_id: id });
      const record = records(f).find((item) => item.session_id === id);
      expect(record.block_id).toBe(expected);
      expect(record.process?.pid).toBe(expected ? candidate : undefined);
      const renames = f.calls().filter((args) => args.includes("rename"));
      expect(renames).toEqual(
        expected
          ? [
              ["block", "rename", "-s", expected, expected, record.name],
              ["window", "rename", "-s", expected, "actual-window", record.name],
            ]
          : [],
      );
      return record;
    };
    await register("ambiguous", "ambiguous");
    await register("enum-failure", "enumeration-failure");
    await register("obs-failure", "observation-failure");
    const bound = await register("recovered", "outside", "actual-pane");
    await register("occupied", "dead");
    expect(records(f).find((item) => item.session_id === "recovered")).toEqual(bound);
    // A dead registry identity no longer blocks the replacement process in the same pane.
    psTable(f, [
      row(parentPid, parentPid + 1_000_000, "??", "/fixture/sh"),
      row(parentPid + 1_000_000, 1, "??", "/fixture/app-server-daemon/codex"),
      row(candidate, 1, "ttys111", "/fixture/codex", candidate, candidate, "S", "Sat Dec 26 00:02:00 2026"),
      row(other, 1, "ttys333", "/fixture/sh"),
    ]);
    const replacement = await register("replacement", "normal", "actual-pane");
    expect(replacement.process.started).not.toBe(stamp);
    expect(records(f).find((item) => item.session_id === "recovered")).toEqual(bound);
  } finally {
    f.cleanup();
  }
}, 30_000);

test("runtime T06a: actual parent-chain ps identity stops at daemon ancestry and rejects stale process evidence", () => {
  const f = rexFixture();
  try {
    const diagnostic = f.privateFile(
      "../diagnostic.ts",
      `
      import {rootCodexIdentity,isCodexDaemonAncestry,liveCodex} from ${JSON.stringify(join(import.meta.dir, "../../src/rex/process-identity.ts"))};
      console.log(JSON.stringify({root:rootCodexIdentity(),daemon:isCodexDaemonAncestry(),live:liveCodex(JSON.parse(process.argv[2]))}));
    `,
    );
    const expected = { pid: parentPid, started: stamp, tty: "ttys999" };
    const probe = () => {
      const result = f.run([process.execPath, diagnostic, JSON.stringify(expected)]);
      expect(result.code, result.err).toBe(0);
      return JSON.parse(result.out);
    };
    directPs(f);
    // The published identity contains the exact live target PID, tty and birth stamp.
    expect(probe()).toEqual({ root: expected, daemon: false, live: true });
    for (const tty of ["??", "?", "ttys999"]) {
      daemonPs(f, [], tty);
      expect(probe()).toEqual({ root: null, daemon: true, live: false });
    }
    for (const tty of ["??", "?"]) {
      psTable(f, [
        row(parentPid, panePid + 3, "ttys999", "/fixture/sh"),
        row(panePid + 3, panePid, tty, "/fixture/sh"),
        row(panePid, 1, "ttys998", "/fixture/codex"),
      ]);
      expect(probe()).toEqual({ root: null, daemon: false, live: false });
    }
    for (const rows of [
      [row(parentPid, 1, "??", "/fixture/sh")],
      ["not a Darwin ps row"],
      [],
      [row(parentPid, parentPid, "ttys999", "/fixture/codex")],
    ]) {
      psTable(f, rows);
      const actual = probe();
      expect(actual.root).toBeNull();
      expect(actual.daemon).toBe(false);
    }
    for (const processRow of [
      row(parentPid, 1, "ttys998", "/fixture/codex"),
      row(parentPid, 1, "ttys999", "/fixture/codex", parentPid, parentPid, "S", "Sat Dec 26 00:02:00 2026"),
      row(parentPid, 1, "ttys999", "/fixture/codex", parentPid, parentPid + 1),
      row(parentPid, 1, "ttys999", "/fixture/codex", parentPid, parentPid, "Z"),
    ]) {
      psTable(f, [processRow]);
      expect(probe().live).toBe(false);
    }
  } finally {
    f.cleanup();
  }
});

test("daemon isolation T04: Codex executable and argv boundaries determine parent-chain identity", () => {
  const f = rexFixture();
  try {
    const diagnostic = f.privateFile(
      "../ancestry.ts",
      `
      import {codexAncestry} from ${JSON.stringify(join(import.meta.dir, "../../src/rex/process-identity.ts"))};
      console.log(JSON.stringify(codexAncestry()));
    `,
    );
    const root = { pid: parentPid, started: stamp, tty: "ttys999" };
    const probe = (command: string, args: string[], tty = "ttys999") => {
      psTable(f, [row(parentPid, 1, tty, command)]);
      f.env.REX_FIXTURE_ARGV = JSON.stringify({ [parentPid]: [command, ...args] });
      const result = f.run([process.execPath, diagnostic]);
      expect(result.code).toBe(0);
      expect(result.err).toBe("");
      return JSON.parse(result.out);
    };
    for (const tty of ["ttys999", "??"]) {
      expect(probe("/fixture/app-server-daemon/codex", [], tty)).toEqual({ root: null, daemon: true });
      for (const args of [["app-server"], ["app-server", "--listen", "stdio://"], ["--managed-daemon"]]) {
        expect(probe("/fixture/codex", args, tty)).toEqual({ root: null, daemon: true });
      }
    }
    for (const command of [
      "/fixture/codex",
      "/fixture/with spaces/codex-aarch64-apple-darwin",
      "/fixture/codex-x86_64-apple-darwin",
    ]) {
      expect(probe(command, [])).toEqual({ root, daemon: false });
      for (const text of ["app-server-daemon", "app-server", "--managed-daemon"]) {
        expect(probe(command, ["ordinary prompt", text])).toEqual({ root, daemon: false });
      }
    }
    expect(probe("/fixture/sh", ["app-server-daemon", "app-server", "--managed-daemon"])).toEqual({
      root: null,
      daemon: false,
    });
    expect(probe("/fixture/codex", ["-C", "/tmp/my project", "app-server", "--listen", "stdio://"])).toEqual({
      root: null,
      daemon: true,
    });
    expect(probe("/fixture/codex", ["-C", "/tmp/my", "project app-server --listen stdio://"])).toEqual({
      root,
      daemon: false,
    });
  } finally {
    f.cleanup();
  }
}, 30_000);
