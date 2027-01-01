import { expect, test } from "bun:test";
import { primaryTask } from "./browser-content";
import { installM3Data, sameFile, taskApi } from "./browser-changes-cost-fixture";
import { browserBuild, browserFixture, observeBrowser, taskHref } from "./browser-fixture";
import {
  advance,
  installSnapshotTrace,
  observedSource,
  saveSnapshotTrace,
  settleFrames,
  snapshotProxy,
} from "./browser-snapshot-fixture";

test("T06 direct Changes entry recovers from a busy task ledger without rereading Git", async () => {
  const build = browserBuild();
  try {
    await build.prepare();
    const browser = await build.launch();
    const fixture = browserFixture(build.dist);
    const proxy = snapshotProxy(fixture.origin);
    try {
      const started = performance.now();
      await fixture.start();
      const page = await browser.newPage();
      page.setDefaultTimeout(6000);
      const traffic = observeBrowser(page);
      const updatedTitle = "Fixture task recovered by SSE";
      const busyMessage = "Fixture task ledger busy";
      const stream = "/api/events";
      const workflowPath = taskApi + "/workflow";
      const listPath = taskApi + "/changes";
      const diffPath = taskApi + "/diff";
      const gitReads = () =>
        [listPath, diffPath].map((path) => traffic.paths.filter((url) => url.pathname === path).length);
      const busy = (reply: { status: number; body: string }) => {
        reply.status = 503;
        reply.body = JSON.stringify({
          error: { code: "ledger_busy", message: busyMessage, retryable: true },
        });
      };
      await installM3Data(page, proxy.origin);
      await installSnapshotTrace(page, [busyMessage, updatedTitle]);
      await page.goto(proxy.origin + taskHref("alpha") + "?tab=changes");
      await observedSource(page, "open", stream);
      const panel = page.getByRole("tabpanel", { name: "变更", exact: true });
      const file = panel.getByRole("navigation", { name: "变更文件目录" }).getByTitle(sameFile);
      await file.waitFor({ state: "visible" });
      expect(gitReads()).toEqual([1, 0]);
      // The workflow now owns the task header. Let the deep link load successfully first,
      // then fail a live workflow refresh while Changes remains visible.
      const stopFailing = proxy.rewrite(workflowPath, busy);
      const failedDetail = page.waitForResponse(
        (reply) => new URL(reply.url()).pathname === workflowPath && reply.status() === 503,
      );
      advance(fixture, fixture.alpha.path, primaryTask, "Fixture task busy during refresh");
      await observedSource(page, "ledger.milestone", stream, 1, primaryTask);
      await failedDetail;
      const failure = page.getByRole("alert").filter({ hasText: busyMessage });
      await failure.getByRole("button", { name: "重试", exact: true }).waitFor({ state: "visible" });
      const before = gitReads();
      expect(before).toEqual([1, 0]);

      stopFailing();
      advance(fixture, fixture.alpha.path, primaryTask, updatedTitle);
      await observedSource(page, "ledger.milestone", stream, 2, primaryTask);
      await page.getByRole("heading", { name: updatedTitle, exact: true }).waitFor({ state: "visible" });
      await failure.waitFor({ state: "hidden" });
      await file.waitFor({ state: "visible" });
      await settleFrames(page);
      const after = gitReads();
      console.info(`T06 task detail recovery Chrome ${browser.version()} Git ${before} → ${after}`);
      try {
        expect(after).toEqual(before);

        await file.click();
        const patch = panel.getByRole("region", { name: "文件补丁" });
        await patch.waitFor({ state: "visible" });
        expect(gitReads()).toEqual([1, 1]);
        const waitForGit = (path: string) =>
          page.waitForResponse((reply) => new URL(reply.url()).pathname === path && reply.status() === 200);
        await Promise.all([
          waitForGit(listPath),
          waitForGit(diffPath),
          panel.getByRole("button", { name: "刷新变更", exact: true }).click(),
        ]);
        await patch.waitFor({ state: "visible" });
        const manual = gitReads();
        console.info(`T06 Changes after file selection and manual refresh Git ${manual}`);
        expect(manual).toEqual([2, 2]);
      } finally {
        await saveSnapshotTrace("T06-changes-recovery", proxy, page, traffic, {}, started);
      }
    } finally {
      await browser.close();
      await proxy.close();
      await fixture.close();
    }
  } finally {
    build.cleanup();
  }
}, 30_000);
