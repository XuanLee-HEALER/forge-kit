import { expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { startUiServer } from "../../src/ui/http/server";
import { previewInstance } from "../../src/instance-registry/registry";
import { withAsyncPhaseFixture } from "../helpers/phase-checkpoint";
import { browserBuild, taskHref } from "./browser-fixture";
import { taskPath } from "./http-fixture";

test("PC09 Observatory updates real phase history and clears it on ordinary task navigation", async () => {
  await withAsyncPhaseFixture(async (f) => {
    const task = f.open("fixture-task");
    const plain = f.open("ordinary-task", [f.sibling]);
    const build = browserBuild();
    try {
      await build.prepare();
      const instance = previewInstance(f.s.work).id;
      const server = startUiServer({
        host: "127.0.0.1",
        port: 0,
        staticRoot: realpathSync(join(build.dist, "ui")),
        registryPath: join(f.s.root, "registry.json"),
        previewRoot: f.s.work,
      });
      let browser: Awaited<ReturnType<typeof build.launch>> | undefined;
      try {
        browser = await build.launch();
        const page = await browser.newPage();
        page.setDefaultTimeout(15_000);
        const origin = "http://127.0.0.1:" + server.port;
        const detail = async (id = task.id) => {
          const response = await fetch(origin + taskPath(instance, id));
          expect(response.status).toBe(200);
          return response.json();
        };
        const currentPhase = async () => {
          const expected = task.phaseJson("status");
          // The compatibility endpoint materializes independently from the workflow projection.
          for (let attempt = 0; attempt < 100; attempt++) {
            const observed = (await detail()).phase;
            if (Bun.deepEquals(observed, expected)) return observed;
            await Bun.sleep(100);
          }
          const observed = (await detail()).phase;
          expect(observed).toEqual(expected);
          return observed;
        };
        const phase = page.getByRole("region", { name: "Phases & Checkpoints", exact: true });
        const show = async (pattern: RegExp) => {
          await phase
            .locator(".pipeline-line")
            .filter({ hasText: pattern })
            .first()
            .waitFor({ state: "visible" });
        };

        expect(await detail()).not.toHaveProperty("phase");
        expect(await detail(plain.id)).not.toHaveProperty("phase");
        const response = await page.goto(origin + taskHref(instance, task.id));
        expect(response?.status()).toBe(200);
        await phase.getByText("无阶段记录或历史未知", { exact: true }).waitFor();
        expect(await phase.getByRole("heading", { name: "Checkpoints", exact: true }).count()).toBe(0);

        task.start("first");
        await show(/first.*ACTIVE/);
        expect(await currentPhase()).toEqual(task.phaseJson("status"));

        const head = f.primary.commit("first.txt");
        task.review();
        expect(task.verify(f.primary, "--stage", "test").code).toBe(0);
        task.checkpoint();
        await show(/first.*CHECKPOINTED/);
        expect(await currentPhase()).toEqual(task.phaseJson("status"));
        await phase.getByText(head, { exact: true }).first().waitFor();
        await phase.getByText("有效签收", { exact: false }).first().waitFor();

        task.phaseJson(
          "pivot",
          "--reason",
          "New direction",
          "--to",
          "second",
          "--title",
          "Second phase",
          "--invalidate-checkpoints",
        );
        await show(/second.*ACTIVE/);
        const current = await currentPhase();
        expect(current).toEqual(task.phaseJson("status"));
        expect(current.targets).toContainEqual(
          expect.objectContaining({
            effective_base_sha: f.primary.base,
            chain: [expect.objectContaining({ checkpoint_sha: head, valid: false })],
          }),
        );
        await phase.getByText("签收已失效", { exact: false }).first().waitFor();
        await phase.getByText("New direction", { exact: false }).first().waitFor();
        await phase.getByText("PIVOTED", { exact: true }).waitFor();

        // Retain the running app when switching tasks, exercising client state reuse.
        const navigate = (id: string) =>
          page.evaluate(
            (href) => {
              history.pushState(null, "", href);
              dispatchEvent(new PopStateEvent("popstate"));
            },
            taskHref(instance, id),
          );
        await navigate(plain.id);
        await page.getByRole("heading", { name: plain.id, exact: true }).waitFor();
        await phase.getByText("无阶段记录或历史未知", { exact: true }).waitFor();
        expect(await phase.getByText("New direction", { exact: false }).count()).toBe(0);
        expect(await phase.getByText(head, { exact: true }).count()).toBe(0);
        expect(await detail(plain.id)).not.toHaveProperty("phase");
        await navigate(task.id);
        await show(/second.*ACTIVE/);
        expect(await phase.getByText("签收已失效", { exact: false }).count()).toBeGreaterThan(0);
      } finally {
        await browser?.close();
        await server.stop(true);
      }
    } finally {
      build.cleanup();
    }
  });
}, 120_000);
