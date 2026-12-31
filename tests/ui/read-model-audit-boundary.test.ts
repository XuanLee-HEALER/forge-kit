import { expect, test } from "bun:test";
import { appendFileSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { context, event, input } from "../helpers/audit-request-fixture";
import { snapshot } from "../helpers/ledger-snapshot";
import { reviewSession } from "../helpers/review-session";
import { instancePath, taskPath } from "./http-fixture";
import { encodeRecord, message, sessionFixture, taskWithSession, turn } from "./session-fixture";

test("C06 new read models preserve a refresh-eligible archive; legacy cost seals it", async () => {
  const f = sessionFixture();
  try {
    const work = f.workspace("alpha");
    const id = "audit-boundary";
    const session = reviewSession("audit-boundary-main");
    taskWithSession(work.ledger!, id, { session });
    const rollout = f.rollout(session, [
      turn(2, "fixture-turn", "task_started"),
      context(3, "fixture-turn"),
      event(4, "fixture-turn", input(11), undefined, "fixture-start"),
    ]);
    const cli = join(import.meta.dir, "../../src/bin/cli.ts");
    const result = Bun.spawnSync(
      [process.execPath, cli, "ledger", "close", id, "--force-incomplete", "--reason", "Fixture"],
      {
        cwd: work.path,
        env: { ...f.env, FORGE_CODEX_SESSIONS_DIR: f.sessions, FORGE_WORKBENCH_ROOT: work.path },
        timeout: 20000,
      },
    );
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    const directory = join(work.path, ".workbench", "audit", id);
    const summary = () => JSON.parse(readFileSync(join(directory, "summary.json"), "utf8"));
    const generation = () =>
      ["summary.json", "trace.jsonl"].map((name) => {
        const path = join(directory, name);
        return { bytes: readFileSync(path, "utf8"), inode: statSync(path).ino };
      });
    expect(summary()).toMatchObject({ archive_status: "partial", usage: input(11) });
    const original = generation();
    const database = snapshot(work.path);
    appendFileSync(
      rollout,
      encodeRecord(event(6, "fixture-turn", input(13), undefined, "fixture-finish")) +
        encodeRecord(message(7, "assistant", "Fixture final answer")) +
        encodeRecord(turn(8, "fixture-turn", "task_complete")),
    );
    f.registry();
    const server = await f.start();
    const endpoints = [
      "/api/home",
      instancePath("alpha") + "/workspace",
      instancePath("alpha") + "/blueprint",
      instancePath("alpha") + "/archived",
      taskPath("alpha", id) + "/workflow",
    ];
    type Freshness = { stale: boolean; refreshing: boolean; refreshed_at: string | null };
    for (const path of endpoints) {
      const deadline = performance.now() + 10000;
      for (;;) {
        const body = await f.json<{ freshness?: Freshness; instances?: { freshness: Freshness }[] }>(
          server,
          path,
        );
        const freshness = body.freshness ?? body.instances?.[0].freshness;
        if (freshness && !freshness.stale && !freshness.refreshing && freshness.refreshed_at !== null) break;
        if (performance.now() >= deadline) throw new Error("Read model did not converge: " + path);
        await Bun.sleep(25);
      }
      expect(generation()).toEqual(original);
      expect(snapshot(work.path)).toEqual(database);
    }
    const route = taskPath("alpha", id) + "/cost";
    const deadline = performance.now() + 15000;
    for (;;) {
      await f.json(server, route);
      if (summary().archive_status === "complete") break;
      if (performance.now() >= deadline)
        throw new Error("Legacy cost did not seal the refresh-eligible archive");
      await Bun.sleep(25);
    }
    expect(summary()).toMatchObject({ archive_status: "complete", warnings: [], usage: input(24) });
    expect(generation()[1].bytes).toContain("Fixture final answer");
    expect(await f.json(server, route)).toMatchObject({
      rollup: { parent: { audit_status: "complete", usage: input(24) } },
    });
    expect(snapshot(work.path)).toEqual(database);
  } finally {
    await f.close();
  }
}, 40000);
