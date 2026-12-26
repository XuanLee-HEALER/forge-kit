import { expect, test } from "bun:test";
import { realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TaskDetail } from "../../ui/src/contracts";
import { changeSelectionFixture, selectionTask } from "../verify/change-selection-fixture";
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
      const gate = page.locator("#gate-verify");
      const blocked = gate.locator("tbody tr").filter({ hasText: "dependency_failed" });
      await blocked.waitFor({ state: "visible", timeout: 10000 });
      expect(await blocked.innerText()).toContain("依赖 build");
      expect(await gate.locator("tbody tr").filter({ hasText: "no_matching_changes" }).innerText()).toContain(
        "docs",
      );
    } finally {
      await browser.close();
    }
  } finally {
    await http.close();
    build.cleanup();
    f.s.cleanup();
  }
}, 60_000);
