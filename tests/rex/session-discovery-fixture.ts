import { expect } from "bun:test";
import { mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SessionRecord } from "../../src/rex/sessions";
import { cli, rexFixture } from "./fixture";
import { daemonPs, panePid, row, terminal } from "./runtime-fixture";

export const startTime = Date.UTC(2026, 0, 10, 12, 0, 0, 750);
export function birth(age: number) {
  const date = new Date(startTime - age * 1000);
  const [weekday, day, month, year, time] = date.toUTCString().replace(",", "").split(" ");
  return [weekday, month, Number(day), time, year].join(" ");
}
export type Candidate = ReturnType<typeof candidate>;
export function candidate(index: number, age = 600) {
  return {
    block: "pane-" + index,
    selector: "session-" + index,
    window: "window-" + index,
    identity: { pid: panePid + 10 + index, started: birth(age), tty: "ttys" + (100 + index) },
  };
}
export type Reply = { value?: unknown; script?: string };
export type Observation = {
  block: string;
  reply: Reply;
  inspect?: Reply;
  label?: unknown;
  status?: Reply;
  window?: string;
};
type Listing = { selector: string; blocks: Observation[]; reply?: Reply };

export function discoveryFixture() {
  const f = rexFixture();
  f.privateFile(".workbench/workbench.yaml", "name: Fixture Desk\nrepos: []\nledger:\n  enabled: true\n");
  const root = realpathSync(f.work);
  f.env.TZ = "UTC";
  const clock = f.privateFile("../clock", String(startTime));
  f.env.FIXTURE_CLOCK = clock;
  const requestLog = f.privateFile("../requests.jsonl", "");
  f.env.FIXTURE_REQUESTS = requestLog;
  const registry = join(f.env.XDG_DATA_HOME, "forge-kit", "sessions.jsonl");
  const preload = f.privateFile(
    "../clock.ts",
    `
    import { appendFileSync, readFileSync } from "node:fs";
    import * as childProcess from "node:child_process";
    import { spyOn } from "bun:test";
    import * as privateData from ${JSON.stringify(join(import.meta.dir, "../../src/rex/private-data.ts"))};
    const spawn = childProcess.spawnSync;
    const lock = privateData.withPrivateLock;
    let locked = false;
    let lockStarted = null;
    spyOn(privateData, "withPrivateLock").mockImplementation((path, operation) => lock(path, () => {
      locked = true;
      lockStarted = Date.now();
      try { return operation(); } finally { locked = false; }
    }));
    spyOn(childProcess, "spawnSync").mockImplementation((command, args, options) => {
      if (command === "rex" || command === "ps") {
        appendFileSync(process.env.FIXTURE_REQUESTS, JSON.stringify({
          command, args, timeout: options.timeout, started: Date.now(), locked, lockStarted
        }) + "\\n");
      }
      return spawn(command, args, options);
    });
    const OriginalDate = Date;
    const now = () => Number(readFileSync(process.env.FIXTURE_CLOCK!, "utf8"));
    globalThis.Date = class extends OriginalDate {
      constructor(...args) { super(...(args.length ? args : [now()])); }
      static now() { return now(); }
    };
  `,
  );
  const records = (): SessionRecord[] =>
    readFileSync(registry, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));

  function seed(rows: SessionRecord[]) {
    mkdirSync(dirname(registry), { mode: 0o700, recursive: true });
    writeFileSync(registry, rows.map((item) => JSON.stringify(item)).join("\n") + "\n", { mode: 0o600 });
  }
  function record(id: string, target?: Candidate): SessionRecord {
    return {
      name: "fixture-" + id,
      session_id: id,
      started_at: new Date(startTime - 600_000).toISOString(),
      cwd: root,
      workbench_root: root,
      ...(target && { block_id: target.block, process: target.identity }),
    };
  }
  function observe(target: Candidate, cwd = root, options: Partial<Observation> = {}): Listing {
    return {
      selector: target.selector,
      blocks: [
        {
          block: target.block,
          label: "shell",
          reply: { value: terminal(f, target.identity.pid, cwd) },
          ...options,
        },
      ],
    };
  }
  function processes(targets: Candidate[], extra: string[] = []) {
    daemonPs(
      f,
      targets
        .map(({ identity: id }) => row(id.pid, 1, id.tty, "/fixture/codex", id.pid, id.pid, "S", id.started))
        .concat(extra),
    );
  }
  function roster(listings: Listing[], sessions?: Reply, advance = 0) {
    const code = (reply: Reply) =>
      reply.script ?? "console.log(JSON.stringify(" + JSON.stringify(reply.value) + "));";
    const commands: string[] = [];
    const add = (args: string[], reply: Reply) =>
      commands.push(
        "if (args.join(' ') === " +
          JSON.stringify(args.join(" ")) +
          ") {" +
          code(reply) +
          "; process.exit(0); }",
      );
    const value = { sessions: listings.map(({ selector }) => ({ session_id: selector })) };
    add(
      ["session", "list", "--json"],
      sessions ??
        (advance
          ? {
              script:
                "writeFileSync(process.env.FIXTURE_CLOCK!, " +
                JSON.stringify(String(startTime + advance)) +
                ");" +
                code({ value }),
            }
          : { value }),
    );
    for (const { selector, blocks, reply } of listings) {
      const rows = blocks.map(({ block, label, window }) => ({
        block_id: block,
        label,
        window_id: window ?? block.replace("pane-", "window-"),
      }));
      add(["-s", selector, "block", "list", "--json"], reply ?? { value: { blocks: rows } });
      for (const { block, reply, inspect, status } of blocks) {
        add(["block", "call", "-s", selector, "-b", block, "process"], reply);
        add(
          ["block", "call", "-s", selector, "-b", block, "program_status"],
          status ?? { value: { records: [] } },
        );
        add(["-s", block, "block", "list", "--json"], { value: { blocks: rows } });
        if (inspect) add(["block", "inspect", "-s", selector, block, "--json"], inspect);
      }
    }
    f.setMock(`
      import { readFileSync, writeFileSync } from "node:fs";
      const calls = readFileSync(process.env.REX_LOG!, "utf8").trim().split("\\n").map(line => JSON.parse(line));
      const count = calls.filter(call => call.join(" ") === args.join(" ")).length;
      ${commands.join("\n")}
      if (args[1] !== "rename") process.exit(1);
    `);
  }
  async function start(session_id: string, source = "startup", reset = true) {
    if (reset) {
      writeFileSync(clock, String(startTime));
      f.clearCalls();
      writeFileSync(requestLog, "");
    }
    const p = Bun.spawn([process.execPath, "--preload", preload, cli, "ledger-hook"], {
      cwd: f.work,
      env: f.env,
      stdin: Buffer.from(
        JSON.stringify({ hook_event_name: "SessionStart", cwd: f.work, source, session_id }),
      ),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, err, out] = await Promise.all([
      p.exited,
      new Response(p.stderr).text(),
      new Response(p.stdout).text(),
    ]);
    expect(code, err).toBe(0);
    if (source === "compact") {
      expect(JSON.parse(out).hookSpecificOutput.hookEventName).toBe("SessionStart");
    } else expect(out).toBe("");
    const all = records();
    expect(new Set(all.map(({ session_id }) => session_id)).size).toBe(all.length);
    expect(new Set(all.map(({ name }) => name)).size).toBe(all.length);
    expect(statSync(registry).mode & 0o777).toBe(0o600);
    const actual = all.find((row) => row.session_id === session_id);
    expect(actual).toBeDefined();
    expect(actual).toMatchObject({ session_id, cwd: root, workbench_root: root });
    expect(Number.isFinite(Date.parse(actual!.started_at))).toBe(true);
    return actual!;
  }
  function assertTarget(actual: SessionRecord, target?: Candidate, rename = true, window = true) {
    expect(actual.block_id, JSON.stringify(f.calls())).toBe(target?.block);
    expect(actual.process).toEqual(target?.identity);
    expect(Object.keys(actual).sort()).toEqual(
      [
        "name",
        "session_id",
        "started_at",
        "cwd",
        "workbench_root",
        ...(target ? ["block_id", "process"] : []),
      ].sort(),
    );
    expect(f.calls().filter((args) => args.includes("rename"))).toEqual(
      target && rename
        ? [
            ["block", "rename", "-s", target.block, target.block, actual.name],
            ...(window ? [["window", "rename", "-s", target.block, target.window, actual.name]] : []),
          ]
        : [],
    );
  }
  return {
    ...f,
    registry,
    clock,
    requests: (): {
      command: string;
      args: string[];
      timeout: number;
      started: number;
      locked: boolean;
      lockStarted: number | null;
    }[] =>
      readFileSync(requestLog, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    rootDir: root,
    records,
    seed,
    record,
    observe,
    processes,
    roster,
    start,
    assertTarget,
  };
}
