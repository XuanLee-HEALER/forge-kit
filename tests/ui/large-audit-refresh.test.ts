import { expect, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { context, event, input } from "../helpers/audit-request-fixture";
import { snapshot } from "../helpers/ledger-snapshot";
import { reviewSession } from "../helpers/review-session";
import { kit } from "../helpers/sandbox";
import { instancePath, taskPath } from "./http-fixture";
import { encodeRecord, message, row, sessionFixture, taskWithSession, turn } from "./session-fixture";

const cli = join(kit, "src/bin/cli.ts");
const probe = join(kit, "tests/helpers/refresh-probe-preload.ts");
const MiB = 1024 * 1024;
const warning = "Turn boundaries are incomplete";
const finalAnswer = "The fixture task finished.";
const id = "large-refresh";
type Fixture = ReturnType<typeof sessionFixture>;
type Hook = "SessionStart" | "UserPromptSubmit";
type Observation = {
  event: string;
  kind: string;
  pid: number;
  now?: number;
  child?: number;
  launchId?: string;
  error?: string;
  signal?: string | null;
  status?: number | null;
  argv?: string[];
  detached?: boolean;
  streams?: string[];
  timeout?: number;
  options?: { readonly?: boolean };
  bytes?: Record<string, number>;
};

function observe(f: Fixture) {
  const log = join(f.root, "observations.jsonl");
  const preload = join(f.root, "refresh-preload.ts");
  writeFileSync(preload, "import " + JSON.stringify(probe));
  Object.assign(f.env, { BUN_OPTIONS: "--preload=" + preload, FORGE_FIXTURE_REFRESH_PROBE: f.root });
  let offset = 0;
  const entries = () =>
    existsSync(log)
      ? (readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line)) as Observation[])
      : [];
  const pending = () => {
    const all = entries();
    const exited = new Set(all.filter((entry) => entry.event === "exit").map((entry) => entry.pid));
    return all.filter((entry) => entry.event === "child" && !exited.has(entry.child!));
  };
  return {
    get(event?: string, kind?: string) {
      return entries()
        .slice(offset)
        .filter((entry) => (!event || entry.event === event) && (!kind || entry.kind === kind));
    },
    flag(name: string) {
      writeFileSync(join(f.root, name), "");
    },
    release(name: string) {
      rmSync(join(f.root, name), { force: true });
    },
    clear() {
      expect(pending()).toEqual([]);
      offset = entries().length;
    },
    async drain() {
      // A returned request may have unref'ed a worker which can still touch the archive.
      await until("all detached workers to exit", () => pending().length === 0 || undefined);
    },
    async close() {
      rmSync(join(f.root, "hold-background"), { force: true });
      try {
        await this.drain();
      } finally {
        for (const entry of pending()) {
          try {
            process.kill(entry.child!);
          } catch {
            // The worker may have exited while cleanup was running.
          }
        }
        await f.close();
      }
    },
  };
}

async function until<T>(description: string, read: () => T | undefined) {
  const deadline = performance.now() + 14_000;
  while (performance.now() < deadline) {
    const result = read();
    if (result !== undefined) return result;
    await Bun.sleep(10);
  }
  throw new Error("Timed out observing " + description);
}

function command(f: Fixture, work: string, args: string[], body?: object) {
  const result = Bun.spawnSync([process.execPath, cli, ...args], {
    cwd: work,
    env: { ...f.env, FORGE_CODEX_SESSIONS_DIR: f.sessions, FORGE_WORKBENCH_ROOT: work },
    stdin: body ? Buffer.from(JSON.stringify(body)) : "ignore",
    timeout: 20_000,
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return { text: result.stdout.toString(), error: result.stderr.toString() };
}

function capture(
  f: Fixture,
  instance: string,
  { large = false, handedOff = false }: { large?: boolean; handedOff?: boolean } = {},
) {
  const work = f.workspace(instance);
  const ledger = work.ledger!;
  const session = reviewSession(instance + "-main");
  taskWithSession(ledger, id, { session });
  const files = [
    f.rollout(session, [
      turn(2, "main-turn", "task_started"),
      context(3, "main-turn"),
      event(4, "main-turn", input(11), undefined, "main-start"),
    ]),
  ];
  const workerCount = large ? 24 : 1;
  const padding = row(5, "event_msg", { type: "mcp_startup_complete", details: "a".repeat(64 * 1024) });
  for (let index = 0; index < workerCount; index++) {
    files.push(
      f.rollout(
        reviewSession(instance + "-worker-" + index),
        [
          turn(2, "worker-turn", "task_started"),
          context(3, "worker-turn"),
          event(4, "worker-turn", input(index + 1), undefined, "worker-" + index),
          ...(large ? Array(30).fill(padding) : []),
          turn(6, "worker-turn", "task_complete"),
        ],
        { parent: session, role: "executor" },
      ),
    );
  }
  if (handedOff) {
    ledger.db.query("UPDATE tasks SET status = 'HANDED_OFF' WHERE task_id = ?").run(id);
    command(f, work.path, ["ledger", "archive", id]);
  } else {
    command(f, work.path, [
      "ledger",
      "close",
      id,
      "--force-incomplete",
      "--reason",
      "Fixture without repositories",
    ]);
  }
  const directory = join(work.path, ".workbench", "audit", id);
  const summary = () => JSON.parse(readFileSync(join(directory, "summary.json"), "utf8"));
  const generation = () =>
    ["summary.json", "trace.jsonl"].map((name) => ({
      bytes: readFileSync(join(directory, name), "utf8"),
      inode: statSync(join(directory, name)).ino,
    }));
  expect(summary()).toMatchObject({
    archive_status: "partial",
    warnings: expect.arrayContaining([warning]),
    usage: input(11 + (workerCount * (workerCount + 1)) / 2),
  });
  const before = generation();
  const database = snapshot(work.path);
  const usage = input(24 + (workerCount * (workerCount + 1)) / 2);
  const route = taskPath(instance, id) + "/cost";
  return {
    before,
    database,
    files,
    generation,
    summaryPath: join(directory, "summary.json"),
    route,
    summary,
    usage,
    work,
    finish() {
      appendFileSync(
        files[0]!,
        encodeRecord(event(7, "main-turn", input(13), undefined, "main-finish")) +
          encodeRecord(message(8, "assistant", finalAnswer)) +
          encodeRecord(turn(9, "main-turn", "task_complete")),
      );
    },
    hook(name: Hook, selected = session) {
      return command(f, work.path, ["ledger-hook"], {
        hook_event_name: name,
        cwd: work.path,
        session_id: selected,
        ...(name === "SessionStart" ? { source: "startup" } : { prompt: "Fixture prompt" }),
      });
    },
    sealed() {
      expect(summary()).toMatchObject({ archive_status: "complete", warnings: [], usage });
      expect(generation()[1]!.bytes).toContain(finalAnswer);
      expect(snapshot(work.path)).toEqual(database);
    },
  };
}

function expectSinglePass(files: string[], observation: Observation | undefined) {
  const bytes = observation?.bytes ?? {};
  for (const [index, file] of files.entries())
    expect(bytes[file], "bytes read from associated input " + index).toBe(statSync(file).size);
  for (const [index, [file, count]] of Object.entries(bytes).entries())
    expect(count, "bytes read from observed input " + index).toBeLessThanOrEqual(statSync(file).size);
}

function assertArchiveSize(files: string[]) {
  const bytes = files.reduce((total, file) => total + statSync(file).size, 0);
  expect(bytes).toBeGreaterThan(40 * MiB);
  expect(bytes).toBeLessThan(60 * MiB);
}

const report = (status: string, usage?: ReturnType<typeof input>) => ({
  rollup: { parent: { audit_status: status, ...(usage ? { usage } : {}) } },
});

for (const handedOff of [false, true]) {
  test(`A01 forge ledger cost seals a large ${handedOff ? "HANDED_OFF archive in text" : "CLOSED archive in JSON"}`, async () => {
    const f = sessionFixture();
    try {
      const task = capture(f, "alpha", { large: true, handedOff });
      const evidence = observe(f);
      const cost = (...args: string[]) => command(f, task.work.path, ["ledger", "cost", id, ...args]);
      const stale = cost("--json");
      expect(JSON.parse(stale.text)).toMatchObject(report("partial"));
      expect(task.generation()).toEqual(task.before);
      expect(evidence.get("read")).toEqual([]);
      task.finish();
      assertArchiveSize(task.files);
      evidence.clear();
      const result = cost(...(handedOff ? [] : ["--json"]));
      expect(result.error).toBe("");
      if (handedOff) {
        expect(result.text).toStartWith("Task " + id + "\n");
        expect(result.text).toContain("Cost breakdown\tTask\tTitle\tStatus\tAudit\tTokens\tUSD");
        expect(result.text).toContain(
          `Self\t${id}\t${id}\tHANDED_OFF\tcomplete\t${task.usage.total_tokens}\t`,
        );
      } else {
        expect(JSON.parse(result.text)).toMatchObject({
          ...report("complete", task.usage),
          usage: task.usage,
        });
      }
      task.sealed();
      expectSinglePass(task.files, evidence.get("exit", "foreground")[0]);
      const sealed = task.generation();
      evidence.clear();
      cost("--json");
      expect(task.generation()).toEqual(sealed);
      expect(evidence.get("read")).toEqual([]);
    } finally {
      await f.close();
    }
  }, 30_000);
}

test("A02 cost reads only eligible archives in its selected scope", async () => {
  const f = sessionFixture();
  try {
    const task = capture(f, "alpha");
    const unrelated = capture(f, "beta");
    const evidence = observe(f);
    const cost = (...args: string[]) => command(f, task.work.path, ["ledger", "cost", ...args, "--json"]);
    appendFileSync(task.files[0]!, encodeRecord(row(6, "event_msg", { type: "mcp_startup_complete" })));
    expect(JSON.parse(cost(id).text)).toMatchObject(report("partial"));
    expectSinglePass(task.files, evidence.get("exit", "foreground")[0]);
    expect(task.generation()).toEqual(task.before);
    task.finish();
    unrelated.finish();

    task.work.ledger!.db.query("UPDATE tasks SET status = 'OPEN' WHERE task_id = ?").run(id);
    evidence.clear();
    cost(id);
    expect(evidence.get("read")).toEqual([]);
    expect(task.generation()).toEqual(task.before);

    task.work.ledger!.db.query("UPDATE tasks SET status = 'CLOSED' WHERE task_id = ?").run(id);
    writeFileSync(
      task.summaryPath,
      JSON.stringify({ ...task.summary(), warnings: ["Independent fixture warning"] }),
    );
    const independent = task.generation();
    evidence.clear();
    cost(id);
    expect(evidence.get("read")).toEqual([]);
    expect(task.generation()).toEqual(independent);

    writeFileSync(task.summaryPath, task.before[0]!.bytes);
    expect(JSON.parse(cost().text)).toMatchObject({ usage: task.usage });
    task.sealed();
    expect(unrelated.generation()).toEqual(unrelated.before);
  } finally {
    await f.close();
  }
}, 30_000);

for (const surface of ["SessionStart", "UserPromptSubmit", "HTTP"] as const) {
  test(`A03 ${surface} returns before a large archive's detached refresh and then reads the new archive`, async () => {
    const f = sessionFixture();
    const task = capture(f, "alpha", { large: true });
    const evidence = observe(f);
    try {
      f.registry();
      const server = surface === "HTTP" ? await f.start() : null;
      const read = () => (server ? f.json(server, task.route) : task.hook(surface as Hook));
      const original = await read();
      await evidence.drain();
      expect(task.generation()).toEqual(task.before);
      task.finish();
      assertArchiveSize(task.files);
      evidence.clear();
      evidence.flag("hold-background");
      evidence.flag(surface === "HTTP" ? "timeout-sync" : "expire-hook");
      expect(await read()).toEqual(original);
      expect(task.generation()).toEqual(task.before);
      const worker = await until(
        "the detached worker reaching its read barrier",
        () => evidence.get("read", "background")[0],
      );
      expect(evidence.get("read")).toEqual([worker]);
      expect(evidence.get("metadata", surface === "HTTP" ? "sync" : "hook")).toHaveLength(1);
      expect(task.generation()).toEqual(task.before);
      const child = evidence.get("child");
      expect(child).toHaveLength(1);
      expect(child[0]?.child).toBe(worker.pid);
      const launches = evidence.get("launch");
      expect(launches).toHaveLength(1);
      const launch = launches.find((entry) => entry.launchId === child[0]?.launchId);
      const allowance = Number(launch?.argv?.[4]) - Number(launch?.now);
      expect(launch).toMatchObject({
        argv: [
          process.execPath,
          cli,
          "internal-audit-refresh",
          task.work.path,
          expect.any(String),
          "--background",
          "--",
          id,
        ],
        detached: true,
        streams: ["ignore", "ignore", "ignore"],
      });
      expect(allowance).toBeLessThanOrEqual(15_000);
      expect(allowance).toBeGreaterThanOrEqual(14_950);
      expect(evidence.get("unref")).toMatchObject([
        { pid: launch?.pid, child: worker.pid, launchId: launch?.launchId },
      ]);
      if (surface === "HTTP") {
        expect(evidence.get("sync-launch")[0]?.timeout).toBeGreaterThan(0);
        expect(evidence.get("sync-launch")[0]?.timeout).toBeLessThanOrEqual(250);
        expect(evidence.get("sync-result")).toMatchObject([{ pid: launch?.pid, signal: "SIGTERM" }]);
      } else {
        expect(evidence.get("hook-launch")[0]?.timeout).toBe(450);
        expect(evidence.get("hook-result")).toMatchObject([
          {
            pid: launch?.pid,
            child: evidence.get("metadata", "hook")[0]?.pid,
            error: "ETIMEDOUT",
            signal: "SIGKILL",
          },
        ]);
      }
      evidence.release("hold-background");
      evidence.release(surface === "HTTP" ? "timeout-sync" : "expire-hook");
      expectSinglePass(
        task.files,
        await until("worker exit", () =>
          evidence.get("exit", "background").find((entry) => entry.pid === worker.pid),
        ),
      );
      task.sealed();
      const current = await read();
      if (server) {
        expect(current).toMatchObject(report("complete", task.usage));
        const databases = evidence.get("database", "foreground");
        expect(databases.length).toBeGreaterThan(0);
        expect(databases.every(({ options }) => options?.readonly === true)).toBe(true);
      } else {
        expect(current).toEqual(original);
      }
    } finally {
      await evidence.close();
    }
  }, 30_000);
}

test("A04 short-budget Hook and HTTP hand off to one worker per task and workbench", async () => {
  const f = sessionFixture();
  const first = capture(f, "alpha");
  const second = capture(f, "beta");
  const evidence = observe(f);
  try {
    f.registry();
    const server = await f.start();
    const hookBaseline = first.hook("UserPromptSubmit");
    expect(await f.json(server, first.route)).toMatchObject(report("partial"));
    expect(await f.json(server, second.route)).toMatchObject(report("partial"));
    await evidence.drain();
    expect(first.generation()).toEqual(first.before);
    expect(second.generation()).toEqual(second.before);
    evidence.clear();
    first.finish();
    second.finish();
    evidence.flag("expire-hook-inner");
    evidence.flag("timeout-sync");
    evidence.flag("hold-background");
    expect(first.hook("UserPromptSubmit")).toEqual(hookBaseline);
    const worker = await until("Hook handoff", () => evidence.get("read", "background")[0]);
    expect(await f.json(server, first.route)).toMatchObject(report("partial"));
    expect(evidence.get("sync-result")).toMatchObject([{ signal: "SIGTERM" }]);
    const hookResult = evidence.get("hook-result");
    expect(hookResult).toMatchObject([{ status: 0, signal: null }]);
    expect(evidence.get("hook-launch")).toMatchObject([{ pid: hookResult[0]?.pid, timeout: 450 }]);
    expect(hookResult[0]?.error).toBeUndefined();
    const metadata = evidence.get("metadata", "hook");
    expect(metadata).toHaveLength(1);
    const hookPid = hookResult[0]?.child;
    expect(hookPid).toBe(metadata[0]?.pid);
    expect(evidence.get("exit", "hook")).toMatchObject([{ pid: hookPid, bytes: {} }]);
    expect(evidence.get("metadata", "sync")).toHaveLength(1);
    evidence.flag("expire-ui-before-launch");
    expect(await f.json(server, second.route)).toMatchObject(report("partial"));
    expect(evidence.get("sync-launch")).toHaveLength(1);
    expect(evidence.get("metadata", "sync")).toHaveLength(1);
    evidence.release("expire-ui-before-launch");
    await until("other workbench worker and already-active task rejection", () =>
      evidence.get("read", "background").length >= 2 &&
      evidence.get("exit", "background").some((entry) => Object.keys(entry.bytes ?? {}).length === 0)
        ? true
        : undefined,
    );
    const readers = evidence.get("read", "background");
    expect(readers).toHaveLength(2);
    expect(evidence.get("read")).toEqual(readers);
    const children = evidence.get("child");
    expect(children).toHaveLength(3);
    const childFor = (instance: string, index: number) => {
      const launch = evidence.get("launch").filter((entry) => entry.argv?.[3] === instance)[index];
      expect(launch).toBeDefined();
      const pid = children.find((child) => child.launchId === launch?.launchId)?.child;
      expect(pid).toBeDefined();
      return pid!;
    };
    const duplicate = childFor(first.work.path, 1);
    const secondWorker = childFor(second.work.path, 0);
    expect(childFor(first.work.path, 0)).toBe(worker.pid);
    const hookLaunch = evidence.get("launch", "hook");
    expect(hookLaunch).toMatchObject([
      { pid: hookPid, detached: true, streams: ["ignore", "ignore", "ignore"] },
    ]);
    expect(evidence.get("child", "hook")).toMatchObject([
      { pid: hookPid, child: worker.pid, launchId: hookLaunch[0]?.launchId },
    ]);
    expect(evidence.get("unref")).toMatchObject(
      children.map(({ pid, child, launchId }) => ({ pid, child, launchId })),
    );
    expect(evidence.get("exit", "background").find((entry) => entry.pid === duplicate)?.bytes).toEqual({});
    expect(readers.map((entry) => entry.pid)).toEqual([worker.pid, secondWorker]);
    expect(first.generation()).toEqual(first.before);
    expect(second.generation()).toEqual(second.before);
    evidence.release("hold-background");
    evidence.release("expire-hook-inner");
    evidence.release("timeout-sync");
    const firstExit = await until("first workbench publication", () =>
      evidence.get("exit", "background").find((entry) => entry.pid === worker.pid),
    );
    expectSinglePass(first.files, firstExit);
    expectSinglePass(
      second.files,
      await until("second workbench publication", () =>
        evidence
          .get("exit", "background")
          .find((entry) => entry.pid === secondWorker && Object.keys(entry.bytes ?? {}).length > 0),
      ),
    );
    expect(await f.json(server, first.route)).toMatchObject(report("complete", first.usage));
    expect(await f.json(server, instancePath("beta") + "/cost?days=all")).toMatchObject({
      usage: second.usage,
    });
    first.sealed();
    second.sealed();
  } finally {
    await evidence.close();
  }
}, 30_000);

test("A05 failed startup, exhausted worker and locked publication preserve the archive and permit retry", async () => {
  const f = sessionFixture();
  const task = capture(f, "alpha", { large: true });
  const evidence = observe(f);
  try {
    f.registry();
    const server = await f.start();
    task.finish();
    const get = () => f.json(server, task.route);
    evidence.flag("fail-start");
    expect(await get()).toMatchObject(report("partial"));
    expect(evidence.get("launch")).toHaveLength(1);
    expect(evidence.get("child")).toEqual([]);
    expect(task.generation()).toEqual(task.before);
    evidence.release("fail-start");
    evidence.clear();
    evidence.flag("expire-background");
    expect(await get()).toMatchObject(report("partial"));
    await until("exhausted worker exit", () => evidence.get("exit", "background")[0]);
    expect(evidence.get("launch")).toHaveLength(1);
    expect(task.generation()).toEqual(task.before);
    evidence.release("expire-background");
    evidence.clear();

    // A sparse extension trips the physical byte limit without allocating 256 MiB.
    const file = task.files[0]!;
    const size = statSync(file).size;
    truncateSync(file, 256 * MiB + 1);
    expect(await get()).toMatchObject(report("partial"));
    await until("oversized worker exit", () => evidence.get("exit", "background")[0]);
    expect(evidence.get("read")).toEqual([]);
    expect(evidence.get("launch")).toHaveLength(1);
    expect(task.generation()).toEqual(task.before);
    truncateSync(file, size);
    evidence.clear();

    // A separate process holds the lock throughout the asynchronous HTTP request.
    const holder = Bun.spawn(
      [
        process.execPath,
        "-e",
        `
      import { withLedgerPublicationLock } from ${JSON.stringify(join(kit, "src/ledger/base/publication-lock.ts"))};
      import { existsSync, writeFileSync } from "node:fs";
      withLedgerPublicationLock(process.argv[1], () => {
        writeFileSync(process.argv[2], "");
        const deadline = Date.now() + 12000;
        while (!existsSync(process.argv[3]) && Date.now() < deadline) Bun.sleepSync(10);
      });
    `,
        task.work.dbPath,
        join(f.root, "locked"),
        join(f.root, "unlock"),
      ],
      { stdout: "ignore", stderr: "inherit" },
    );
    try {
      await until("publication lock holder", () => existsSync(join(f.root, "locked")) || undefined);
      expect(await get()).toMatchObject(report("partial"));
      await until("worker exit while publication is locked", () => evidence.get("exit", "background")[0]);
      expect(task.generation()).toEqual(task.before);
    } finally {
      evidence.flag("unlock");
      expect(await holder.exited).toBe(0);
    }
    evidence.clear();
    expect(await get()).toMatchObject(report("partial"));
    await until("successful retry", () => evidence.get("exit", "background")[0]);
    expect(await get()).toMatchObject(report("complete", task.usage));
    task.sealed();
  } finally {
    await evidence.close();
  }
}, 30_000);
