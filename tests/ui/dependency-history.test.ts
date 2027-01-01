import { expect, test } from "bun:test";
import { realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TaskDetail } from "../../ui/src/contracts";
import { changeSelectionFixture, selectionTask } from "../verify/change-selection-fixture";
import { bootstrap } from "../helpers/sandbox";
import { success, withAsyncLifecycle } from "../helpers/lifecycle-fixture";
import { create, targeted } from "../helpers/verification-waiver";
import { browserBuild, taskHref } from "./browser-fixture";
import { fixtureTime, httpFixture, taskPath } from "./http-fixture";

test("V07 the Observatory renders blocked and conditional stages in the real failure history", async () => {
  const f = changeSelectionFixture();
  const http = httpFixture();
  const build = browserBuild();
  try {
    f.configure([
      { id: "build" },
      { id: "test", dependsOn: ["build"] },
      { id: "docs", globs: ["docs/**"] },
      { id: "independent" },
    ]);
    const r = f.changedRepo();
    f.open([r]);
    f.review(r);
    writeFileSync(f.control, JSON.stringify({ build: { exit: 19 } }));
    expect(f.verify(r).code).toBe(1);
    const receipt = f.evidence().at(-1)!;
    const instance = "dag-history";
    http.registry([
      {
        id: instance,
        name: instance,
        root: realpathSync(f.s.work),
        registered_at: fixtureTime,
        last_seen_at: fixtureTime,
      },
    ]);
    await build.prepare();
    const server = http.start({ staticRoot: realpathSync(join(build.dist, "ui")) });
    const detail = await http.json<TaskDetail>(server, taskPath(instance, selectionTask));
    expect(detail.verification).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ seq: receipt.seq, stage: "build", status: "fail" }),
        expect.objectContaining({
          seq: receipt.seq,
          stage: "test",
          status: "blocked",
          blocked_by: ["build"],
          summary: "dependency_failed",
        }),
        expect.objectContaining({
          seq: receipt.seq,
          stage: "docs",
          status: "skipped",
          summary: "no_matching_changes",
        }),
        expect.objectContaining({ seq: receipt.seq, stage: "independent", status: "pass" }),
      ]),
    );
    expect(detail.stages.find(({ id }) => id === "verify")?.state).toBe("fail");
    const browser = await build.launch();
    try {
      const page = await browser.newPage();
      await page.goto(`http://127.0.0.1:${server.port}${taskHref(instance, selectionTask)}`);
      const gate = page.locator("#workflow-verify");
      const blocked = gate
        .locator(".pipeline-verify-table tbody tr")
        .filter({ hasText: "dependency_failed" });
      await blocked.waitFor({ state: "visible", timeout: 10000 });
      expect((await blocked.innerText()).replace(/\s+/g, " ")).toContain("依赖 build");
      expect(
        await gate
          .locator(".pipeline-selection-table tbody tr")
          .filter({ hasText: "no_matching_changes" })
          .innerText(),
      ).toContain("docs");
    } finally {
      await browser.close();
    }
  } finally {
    await http.close();
    build.cleanup();
    f.s.cleanup();
  }
}, 60_000);

test("V07 the Observatory displays an approved nonzero stage and its independent witness", async () => {
  await withAsyncLifecycle(bootstrap, async (f) => {
    const t = f.open(f.initRepo("service"), "waived-history");
    t.review();
    expect(t.verify().code).toBe(1);
    const waiver = success(create(f, t));
    f.approve(waiver.waiver_id);
    targeted(t);
    expect(t.verify().code).toBe(0);
    const receipt = t.evidence().at(-1)!;
    const http = httpFixture();
    const build = browserBuild();
    try {
      const instance = "waived-history";
      http.registry([
        {
          id: instance,
          name: instance,
          root: realpathSync(f.s.work),
          registered_at: fixtureTime,
          last_seen_at: fixtureTime,
        },
      ]);
      await build.prepare();
      const server = http.start({ staticRoot: realpathSync(join(build.dist, "ui")) });
      const detail = await http.json<TaskDetail>(server, taskPath(instance, t.id));
      expect(detail.verification).toContainEqual(
        expect.objectContaining({
          seq: receipt.seq,
          stage: "baseline",
          status: "waived",
          waiver_id: waiver.waiver_id,
          exit_code: 19,
        }),
      );
      const browser = await build.launch();
      try {
        const page = await browser.newPage();
        await page.goto(`http://127.0.0.1:${server.port}${taskHref(instance, t.id)}`);
        const gate = page.locator("#workflow-verify");
        await gate.waitFor();
        const row = gate.locator(".pipeline-verify-table tbody tr").filter({ hasText: waiver.waiver_id });
        await row.waitFor({ state: "visible" });
        expect(await row.innerText()).toContain("失败已豁免");
        expect(await row.innerText()).toContain("退出码 19");
      } finally {
        await browser.close();
      }
    } finally {
      await http.close();
      build.cleanup();
    }
  });
}, 60_000);
