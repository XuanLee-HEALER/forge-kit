import { expect, test } from "bun:test";
import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { context, event, input } from "../helpers/audit-request-fixture";
import { reviewSession } from "../helpers/review-session";
import { kit } from "../helpers/sandbox";
import { taskPath } from "./http-fixture";
import { encodeRecord, row, sessionFixture, taskWithSession, turn } from "./session-fixture";

type Fixture = ReturnType<typeof sessionFixture>;
type Workspace = ReturnType<Fixture["workspace"]>;
type Observation = { event: string; bytes?: Record<string, number> };

const cli = join(kit, "src/bin/cli.ts");
const probe = join(kit, "tests/helpers/refresh-probe-preload.ts");

function command(f: Fixture, work: Workspace, args: string[], env = {}) {
  const result = Bun.spawnSync([process.execPath, cli, ...args], {
    cwd: work.path,
    env: { ...f.env, FORGE_CODEX_SESSIONS_DIR: f.sessions, FORGE_WORKBENCH_ROOT: work.path, ...env },
    stdin: "ignore",
    timeout: 20_000,
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return result.stdout.toString();
}

function observe(f: Fixture) {
  const log = join(f.root, "observations.jsonl");
  const preload = join(f.root, "refresh-preload.ts");
  writeFileSync(preload, "import " + JSON.stringify(probe));
  Object.assign(f.env, { BUN_OPTIONS: "--preload=" + preload, FORGE_FIXTURE_REFRESH_PROBE: f.root });
  return () =>
    existsSync(log)
      ? readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line): Observation => JSON.parse(line))
      : [];
}

async function capture(f: Fixture, work: Workspace, id: string, large = false) {
  const session = reviewSession(id);
  taskWithSession(work.ledger!, id, { session });
  const padding = row(5, "event_msg", { type: "mcp_startup_complete", details: "a".repeat(64 * 1024) });
  const rollout = f.rollout(
    session,
    [
      turn(2, "fixture-turn", "task_started"),
      context(3, "fixture-turn"),
      event(4, "fixture-turn", input(11), undefined, "start"),
      ...(large ? Array(520).fill(padding) : []),
    ],
    { file: `2026/01/01/rollout-${id}-${session}.jsonl` },
  );
  await Bun.sleep(10);
  command(f, work, ["ledger", "close", id, "--force-incomplete", "--reason", "Fixture without repositories"]);
  const directory = join(work.path, ".workbench", "audit", id);
  const summaryPath = join(directory, "summary.json");
  const summary = () => JSON.parse(readFileSync(summaryPath, "utf8"));
  const generation = () =>
    ["summary.json", "trace.jsonl"].map((name) => {
      const file = join(directory, name);
      return { bytes: readFileSync(file, "utf8"), inode: statSync(file).ino };
    });
  expect(summary()).toMatchObject({
    archive_status: "partial",
    warnings: expect.arrayContaining(["Turn boundaries are incomplete"]),
    usage: input(11),
  });
  return {
    before: generation(),
    generation,
    rollout,
    summary,
    finish() {
      appendFileSync(
        rollout,
        encodeRecord(event(6, "fixture-turn", input(13), undefined, "finish")) +
          encodeRecord(turn(7, "fixture-turn", "task_complete")),
      );
    },
  };
}

test("A05 one exhausted background task leaves a fresh budget for the next task", async () => {
  const f = sessionFixture();
  try {
    const work = f.workspace("alpha");
    const first = await capture(f, work, "first");
    const second = await capture(f, work, "second");
    first.finish();
    second.finish();
    const observations = observe(f);
    // Rollout names put the first task first in the inventory. Its first read advances the probe clock by 16 seconds.
    writeFileSync(join(f.root, "expire-background"), "");
    command(
      f,
      work,
      [
        "internal-audit-refresh",
        work.path,
        String(Date.now() + 15_000),
        "--background",
        "--",
        "first",
        "second",
      ],
      { FORGE_FIXTURE_REFRESH_KIND: "background" },
    );
    expect(first.generation()).toEqual(first.before);
    expect(second.summary().archive_status).toBe("complete");
    expect(second.summary()).toMatchObject({ warnings: [], usage: input(24) });
    const bytes = observations().find(({ event }) => event === "exit")?.bytes ?? {};
    expect(bytes[first.rollout]).toBeGreaterThan(0);
    expect(bytes[second.rollout]).toBe(statSync(second.rollout).size);
    expect(observations().filter(({ event }) => event === "launch")).toHaveLength(0);
  } finally {
    await f.close();
  }
}, 30_000);

for (const large of [false, true]) {
  test(`A02 an unrelated rollout update leaves a ${large ? "large" : "small"} archive idle`, async () => {
    const f = sessionFixture();
    try {
      const work = f.workspace("alpha");
      const task = await capture(f, work, "idle-task", large);
      const observations = observe(f);
      const known = statSync(task.rollout);
      const captured = Date.parse(task.summary().captured_at);
      expect(Math.max(known.mtimeMs, known.ctimeMs)).toBeLessThan(captured);
      if (large) expect(known.size).toBeGreaterThan(32 * 1024 * 1024);
      await Bun.sleep(10);
      const unrelated = f.rollout(reviewSession("unrelated"), [turn(2, "other-turn", "task_started")]);
      expect(statSync(unrelated).mtimeMs).toBeGreaterThan(captured);

      if (large) {
        writeFileSync(join(f.root, "fail-start"), "");
        f.registry();
        const server = await f.start();
        expect(await f.json(server, taskPath("alpha", "idle-task") + "/cost")).toMatchObject({
          rollup: { parent: { audit_status: "partial", usage: input(11) } },
        });
      } else {
        expect(JSON.parse(command(f, work, ["ledger", "cost", "idle-task", "--json"]))).toMatchObject({
          rollup: { parent: { audit_status: "partial", usage: input(11) } },
        });
      }

      expect(task.generation()).toEqual(task.before);
      expect(observations().filter(({ event }) => event === "launch")).toHaveLength(0);
      const reads = observations().filter(({ event }) => event === "exit");
      expect(reads.length).toBeGreaterThan(0);
      for (const { bytes } of reads) expect(bytes?.[task.rollout] ?? 0).toBe(0);
    } finally {
      await f.close();
    }
  }, 30_000);
}
