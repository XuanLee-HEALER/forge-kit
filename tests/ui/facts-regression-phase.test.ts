import { expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import type { workflow } from "../../src/ui/projections/workflow";
import { withAsyncPhaseFixture } from "../helpers/phase-checkpoint";
import { fixtureTime, httpFixture, instancePath, taskPath, writeFixtureFile } from "./http-fixture";

type Workflow = ReturnType<typeof workflow> & { freshness: { stale: boolean; refreshing: boolean } };

async function fresh(f: ReturnType<typeof httpFixture>, server: ReturnType<typeof f.start>, id: string) {
  const deadline = performance.now() + 12_000;
  do {
    const result = await f.json<Workflow>(server, taskPath("facts", id) + "/workflow");
    if (!result.freshness.stale && !result.freshness.refreshing) return result;
    await Bun.sleep(25);
  } while (performance.now() < deadline);
  throw new Error("Workflow did not converge");
}

function register(f: ReturnType<typeof httpFixture>, root: string) {
  f.registry([
    {
      id: "facts",
      name: "facts",
      root: realpathSync(root),
      registered_at: fixtureTime,
      last_seen_at: fixtureTime,
    },
  ]);
  return f.start();
}

test("A05 a phase checkout rejected by readonly Git policy degrades only its attachment", async () => {
  await withAsyncPhaseFixture(async (f) => {
    const t = f.open("phase-rejection", [f.primary, f.sibling]);
    t.start("p1");
    const http = httpFixture();
    const include = join(f.primary.dir, "fixture-git-config");
    writeFixtureFile(include, "[core]\n  bare = false\n");
    f.primary.git("config", "include.path", include);
    try {
      const server = register(http, f.s.work);
      const result = await fresh(http, server, t.id);
      expect(result.readiness?.attachments).toContainEqual(
        expect.objectContaining({ repo: f.primary.name, result: null }),
      );
      expect(result.readiness?.attachments).toContainEqual(
        expect.objectContaining({ repo: f.sibling.name, result: expect.objectContaining({ ready: false }) }),
      );
      const workspace = await http.json<{ active_tasks: { task_id: string }[] }>(
        server,
        instancePath("facts") + "/workspace",
      );
      expect(workspace.active_tasks.map(({ task_id }) => task_id)).toContain(t.id);
      expect(result.phase?.current).toMatchObject({ phase_id: "p1" });
      f.primary.git("config", "--unset", "include.path");
      const recovered = await fresh(http, register(http, f.s.work), t.id);
      expect(recovered.readiness?.attachments).toContainEqual(
        expect.objectContaining({ repo: f.primary.name, result: expect.objectContaining({ ready: false }) }),
      );
      expect(recovered.readiness?.attachments?.find(({ repo }) => repo === f.sibling.name)).toEqual(
        result.readiness?.attachments?.find(({ repo }) => repo === f.sibling.name),
      );
    } finally {
      await http.close();
    }
  });
}, 60_000);
