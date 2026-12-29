import { expect, test } from "bun:test";
import { renameSync } from "node:fs";
import { join } from "node:path";
import { startUiServer } from "../../src/ui/http/server";
import { previewInstance } from "../../src/instance-registry/registry";
import { withAsyncPhaseFixture } from "../helpers/phase-checkpoint";
import { closedReadProbe } from "./closed-gate-fixture";
import { taskPath } from "./http-fixture";

test("PC09 archived checkpoint history stays valid without live repository reads", async () => {
  await withAsyncPhaseFixture(async (f) => {
    const task = f.open("archived-phase");
    task.start("first");
    const head = f.primary.commit("signed.txt");
    task.review();
    expect(task.verify(f.primary, "--mode", "all").code).toBe(0);
    task.checkpoint();
    const signed = task.phaseJson("status");
    expect(signed.targets).toEqual([
      expect.objectContaining({
        effective_base_sha: head,
        chain: [expect.objectContaining({ checkpoint_sha: head, valid: true })],
      }),
    ]);
    expect(f.ledger("readiness", task.id, "--json").ready).toBe(true);
    expect(f.ledger("close", task.id, "--no-archive").task.status).toBe("CLOSED");

    const instance = previewInstance(f.s.work).id;
    const start = () =>
      startUiServer({
        host: "127.0.0.1",
        port: 0,
        staticRoot: f.s.work,
        registryPath: join(f.s.root, "registry.json"),
        previewRoot: f.s.work,
      });
    const detail = async (server: ReturnType<typeof start>) => {
      const response = await fetch(`http://127.0.0.1:${server.port}` + taskPath(instance, task.id));
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.task.status).toBe("CLOSED");
      return body.phase;
    };
    const first = start();
    try {
      expect(await detail(first)).toEqual(signed);
      const moved = join(f.s.root, "moved-repository");
      renameSync(f.primary.dir, moved);
      try {
        const second = start();
        const probe = closedReadProbe(f.s.work, [f.primary.name, f.sibling.name]);
        try {
          for (const [server, label] of [
            [first, "cached"],
            [second, "cold"],
            [second, "hot"],
          ] as const) {
            expect(await detail(server)).toEqual(signed);
            probe.assertClosed(label + " archive detail");
            probe.reset();
          }
        } finally {
          probe.restore();
          await second.stop(true);
        }
      } finally {
        renameSync(moved, f.primary.dir);
      }
    } finally {
      await first.stop(true);
    }
  });
}, 120_000);
