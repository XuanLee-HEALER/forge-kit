import { expect, test } from "bun:test";
import { copyFileSync, rmSync, statSync, truncateSync } from "node:fs";
import { join } from "node:path";
import { parseDocument } from "yaml";
import type { TaskDetail } from "../../ui/src/contracts";
import { isolateHome } from "../helpers/hermetic";
import { httpFixture, writeFixtureFile } from "./http-fixture";
import {
  cacheDetail,
  cacheFixture,
  cacheOverview,
  cacheTask,
  comparable,
  gitProbe,
  sample,
} from "./projection-cache-fixture";
import { projectionFixture } from "./projection-fixture";

isolateHome();

test("H02 reuses multi-repo projections with a full Bun verification executable", async () => {
  const f = httpFixture();
  try {
    const w = cacheFixture(f);
    const program = join(f.root, "fixture-bun");
    copyFileSync(process.execPath, program);
    const bytes = statSync(program).size;
    expect(bytes).toBeGreaterThan(8 * 1024 * 1024);
    const configPath = join(w.root, ".workbench/workbench.yaml");
    const config = parseDocument(f.read(configPath));
    config.setIn(["extensions", "actions", "check", "argv"], [program]);
    writeFixtureFile(configPath, config.toString());

    w.seed("closed-task", "CLOSED");
    w.seed("cancelled-task", "CANCELLED");
    w.seed(cacheTask);
    f.registry();
    const server = f.start();
    const probe = gitProbe();
    try {
      const cases = [
        [cacheOverview(), null],
        [cacheDetail(), "OPEN"],
        [cacheDetail("closed-task"), "CLOSED"],
        [cacheDetail("cancelled-task"), "CANCELLED"],
      ] as const;
      for (const [path, status] of cases) {
        const cold = await sample(f, server, path, probe);
        const detail = "task" in cold.body ? cold.body : cold.body.active_tasks[0];
        expect("task" in cold.body ? cold.body.task.status : null).toBe(status);
        expect(detail.readiness.attachments.map(({ repo }) => repo)).toEqual(["app", "api"]);
        expect(detail.stages.map(({ state }) => state)).toEqual(["pass", "pass", "pass", "insufficient"]);
        const checkedAt = "doctor" in cold.body ? cold.body.doctor.checked_at : undefined;
        if (checkedAt) {
          while (Date.now() <= Date.parse(checkedAt)) await Bun.sleep(1);
        }
        const hot = await sample(f, server, path, probe, checkedAt);
        expect(comparable(hot.body)).toEqual(comparable(cold.body));
        expect(cold.git.length).toBeGreaterThan(0);
        expect(hot.git).toHaveLength(0);
        console.log(
          JSON.stringify({
            case: "H02 bun verification program",
            resource: path,
            program_bytes: bytes,
            cold_ms: cold.ms,
            hot_ms: hot.ms,
            cold_git: cold.git.length,
            hot_git: hot.git.length,
          }),
        );
      }

      truncateSync(program, bytes - 1);
      const changed = await sample<TaskDetail>(f, server, cacheDetail(), probe);
      const control = await sample<TaskDetail>(f, f.start(), cacheDetail(), probe);
      expect(changed.git.length).toBeGreaterThan(0);
      expect(changed.body).toEqual(control.body);
      expect(changed.body.stages.find(({ id }) => id === "verify")?.state).toBe("insufficient");
      expect((await sample(f, server, cacheDetail(), probe)).git).toHaveLength(0);

      copyFileSync(process.execPath, program);
      const restored = await sample<TaskDetail>(f, server, cacheDetail(), probe);
      expect(restored.git.length).toBeGreaterThan(0);
      expect(restored.body.stages.find(({ id }) => id === "verify")?.state).toBe("pass");
      const hot = await sample(f, server, cacheDetail(), probe);
      expect(hot.body).toEqual(restored.body);
      expect(hot.git).toHaveLength(0);
    } finally {
      probe.restore();
    }
  } finally {
    await f.close();
  }
}, 45_000);

test("H03 caches a cleaned-up pushed branch and rechecks its reappearance", async () => {
  const f = httpFixture();
  try {
    const w = projectionFixture(f);
    w.open(cacheTask);
    const freeze = w.freeze(cacheTask);
    w.evidence(cacheTask, freeze);
    w.sync(cacheTask);
    w.cli("close", cacheTask, "--no-archive");
    const { base, branch, dir, head } = w.app;
    w.git(dir, "switch", "--detach", head);
    w.git(dir, "branch", "-D", branch);

    f.registry();
    const server = f.start();
    const probe = gitProbe();
    const path = cacheDetail();
    try {
      const cold = await sample<TaskDetail>(f, server, path, probe);
      const hot = await sample<TaskDetail>(f, server, path, probe);
      expect(cold.body.task.status).toBe("CLOSED");
      expect(cold.body.stages.map(({ state }) => state)).toEqual(["pass", "pass", "pass", "pass"]);
      expect(cold.body.delivery).toEqual([
        expect.objectContaining({
          ...w.bind(freeze),
          stage: "push",
          status: "pass",
        }),
      ]);
      expect(cold.git.length).toBeGreaterThan(0);
      expect(hot.body).toEqual(cold.body);
      expect(hot.git).toHaveLength(0);

      w.git(dir, "branch", branch, base);
      const reappeared = await sample<TaskDetail>(f, server, path, probe);
      const control = await sample<TaskDetail>(f, f.start(), path, probe);
      expect(reappeared.git.length).toBeGreaterThan(0);
      expect(reappeared.body).toEqual(control.body);
      expect(reappeared.body.stages.find(({ id }) => id === "ship")?.state).not.toBe("pass");

      const looseRef = join(dir, ".git", "refs", "heads", branch);
      writeFixtureFile(looseRef, "invalid fixture ref\n");
      const broken = await sample<TaskDetail>(f, server, path, probe);
      const repeatedBroken = await sample<TaskDetail>(f, server, path, probe);
      expect(broken.git.length).toBeGreaterThan(0);
      expect(repeatedBroken.git.length).toBeGreaterThan(0);
      expect(broken.body.stages.find(({ id }) => id === "ship")?.state).not.toBe("pass");
      expect(repeatedBroken.body).toEqual(broken.body);

      rmSync(looseRef);
      const restored = await sample<TaskDetail>(f, server, path, probe);
      expect(restored.git.length).toBeGreaterThan(0);
      expect(restored.body).toEqual(cold.body);
      const restoredHot = await sample<TaskDetail>(f, server, path, probe);
      expect(restoredHot.body).toEqual(restored.body);
      expect(restoredHot.git).toHaveLength(0);
      console.log(
        JSON.stringify({
          case: "H03 cleaned-up push",
          cold_git: cold.git.length,
          hot_git: hot.git.length,
          reappeared_git: reappeared.git.length,
          broken_git: broken.git.length,
          repeated_broken_git: repeatedBroken.git.length,
          restored_git: restored.git.length,
          restored_hot_git: restoredHot.git.length,
        }),
      );
    } finally {
      probe.restore();
    }
  } finally {
    await f.close();
  }
}, 45_000);
