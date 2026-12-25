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
        `if (args.includes("list")) { ${item.blocks ? `console.log(JSON.stringify({blocks: ${JSON.stringify(item.blocks)}}));` : "process.exit(1);"} }`,
      );
      f.clearCalls();
      await start(f, { session_id: `rename-${index}` });
      const renames = f.calls().filter((args) => args.includes("rename"));
      if (item.blocks) {
        expect(renames.filter((args) => args[0] === "block")).toEqual([
          ["block", "rename", "-s", "target-pane", "target-pane", records(f).at(-1).name],
        ]);
      }
      expect(renames.filter((args) => args[0] === "window")).toHaveLength(item.window ? 1 : 0);
      expect(renames.every((args) => !args.includes("focus-pane"))).toBe(true);
    }
    f.setMock('if (args.includes("list")) { Bun.sleepSync(9000); } else process.exit(1);');
    const time = performance.now();
    await start(f, { session_id: "slow-rex" });
    expect(performance.now() - time).toBeLessThan(4000);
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
