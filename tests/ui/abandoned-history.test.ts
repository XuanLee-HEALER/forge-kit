import { expect, test } from "bun:test";
import type { Overview, TaskDetail } from "../../ui/src/contracts";
import { browserBuild, browserFixture } from "./browser-fixture";
import { httpFixture, instancePath, openTask, taskPath } from "./http-fixture";

const taskId = "abandoned-task";
const reason = "Superseded fixture";

test("A3 Observatory serves abandoned history separately from active and delivered tasks", async () => {
  const f = httpFixture();
  try {
    const workspace = f.workspace("alpha");
    const ledger = workspace.ledger!;
    openTask(ledger, "active-task");
    ledger.openTask({
      task_id: "closed-task",
      title: "Closed task",
      endpoint: "investigation",
      depth: "targeted",
    });
    ledger.closeTask({ task_id: "closed-task", archive: false });
    openTask(ledger, "cancelled-task");
    ledger.cancelTask({ task_id: "cancelled-task", reason });
    openTask(ledger, "handed-off-task");
    ledger.db.run("UPDATE tasks SET status='HANDED_OFF' WHERE task_id='handed-off-task'");
    openTask(ledger, taskId);
    ledger.abandonTask({ task_id: taskId, reason });
    f.registry();
    const server = f.start();
    const overview = await f.json<Overview>(server, instancePath("alpha") + "/overview");
    expect(overview.active_tasks.map(({ task_id }) => task_id)).toContain("active-task");
    expect(overview.active_tasks.map(({ task_id }) => task_id)).not.toContain(taskId);
    expect(overview.archived_tasks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ task_id: taskId, status: "ABANDONED" }),
        expect.objectContaining({ task_id: "closed-task", status: "CLOSED" }),
        expect.objectContaining({ task_id: "cancelled-task", status: "CANCELLED" }),
      ]),
    );
    expect(overview.active_tasks).toContainEqual(
      expect.objectContaining({ task_id: "handed-off-task", status: "HANDED_OFF" }),
    );
    const route = taskPath("alpha", taskId);
    const detail = await f.json<TaskDetail>(server, route);
    expect(detail.task.status).toBe("ABANDONED");
    expect(detail.closure).toBeFalsy();
    const history = await f.json<{ events: Array<{ event_type: string; payload: unknown }> }>(
      server,
      route + "/events",
    );
    expect(history.events).toHaveLength(2);
    expect(history.events).toContainEqual(
      expect.objectContaining({ event_type: "TASK_ABANDONED", payload: { reason } }),
    );
    expect((await f.json<TaskDetail>(server, taskPath("alpha", "closed-task"))).task.status).toBe("CLOSED");
  } finally {
    await f.close();
  }
});

test("A3 real browser distinguishes abandoned and closed in archive list and task detail", async () => {
  const build = browserBuild();
  try {
    await build.prepare();
    const browser = await build.launch();
    try {
      const f = browserFixture(build.dist);
      try {
        const ledger = f.alpha.ledger!;
        openTask(ledger, taskId, "Abandoned fixture");
        ledger.abandonTask({ task_id: taskId, reason });
        ledger.openTask({
          task_id: "closed-control",
          title: "Closed fixture",
          endpoint: "investigation",
          depth: "targeted",
        });
        ledger.closeTask({ task_id: "closed-control", archive: false });
        await f.start();
        const page = await browser.newPage();
        await page.goto(f.origin + "/w/alpha");
        const section = (name: string) =>
          page
            .locator("section")
            .filter({ has: page.getByRole("heading", { name: new RegExp("^" + name) }) });
        const active = section("活动任务");
        const archive = page
          .locator("section")
          .filter({ has: page.getByRole("button", { name: /归档账本/ }) });
        await archive.getByRole("button", { name: /归档账本/ }).click();
        const abandoned = archive.getByRole("link", { name: /Abandoned fixture/ });
        await abandoned.waitFor();
        expect(await active.getByText("Abandoned fixture", { exact: true }).count()).toBe(0);
        const abandonedRow = archive
          .locator("tr")
          .filter({ has: page.getByRole("link", { name: /Abandoned fixture/ }) });
        expect(await abandonedRow.locator('[data-state="ABANDONED"]').innerText()).toBe("已废弃");
        const closedRow = archive
          .locator("tr")
          .filter({ has: page.getByRole("link", { name: /Closed fixture/ }) });
        expect(await closedRow.locator('[data-state="CLOSED"]').innerText()).toBe("已关闭");
        await abandoned.click();
        await page.getByRole("heading", { name: "Abandoned fixture", exact: true }).waitFor();
        expect(await page.locator('.task-heading [data-state="ABANDONED"]').innerText()).toBe("已废弃");
        await page.getByRole("tab", { name: "文件与事件" }).click();
        await page.getByRole("button", { name: "账本事件" }).click();
        await page.getByText("TASK_ABANDONED", { exact: true }).waitFor();
      } finally {
        await f.close();
      }
    } finally {
      await browser.close();
    }
  } finally {
    build.cleanup();
  }
}, 60_000);
