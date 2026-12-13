import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Browser, Page } from "playwright-core";
import type { InstanceCost, Overview, SessionList, TaskDetail } from "../../ui/src/contracts";
import { mainSession, primaryTask } from "./browser-content";
import { browserBuild, browserFixture, observeBrowser, taskHref } from "./browser-fixture";
import {
  advance,
  beginFrames,
  checkFrames,
  installSnapshotTrace,
  observedSource,
  saveSnapshotTrace,
  settleFrames,
  snapshotProxy,
  traceAt,
} from "./browser-snapshot-fixture";
import { fixtureTime, instancePath, taskPath } from "./http-fixture";
import { seedApproval } from "./sse-fixture";

const build = browserBuild();
let browser: Browser;
beforeAll(async () => {
  await build.prepare();
  browser = await build.launch();
}, 30_000);
afterAll(async () => {
  try {
    await browser?.close();
  } finally {
    build.cleanup();
  }
});

const alpha = "alpha";
const bravo = "bravo";
const taskB = "other-task";
const overviewHref = "/w/alpha";
const costHref = "/w/alpha/cost";
const hrefA = taskHref(alpha);
const hrefB = taskHref(alpha, taskB);
const api = instancePath(alpha);
const overview = api + "/overview";
const detailA = taskPath(alpha, primaryTask);
const detailB = taskPath(alpha, taskB);
const stream = "/api/events?instance=alpha";
const streamA = stream + "&task=" + primaryTask;
const streamB = stream + "&task=" + taskB;
const streamBravo = "/api/events?instance=bravo";
const mark = {
  a: "Fixture Alpha A",
  b: "Fixture Alpha B",
  bGap: "Fixture B after observation gap",
  bravo: "Fixture Bravo A",
  initialGap: "Fixture Overview after observation gap",
  cost30: "Fixture Cost Thirty",
  cost7: "Fixture Cost Seven",
  selected: "Plain file fixture",
  latePreview: "Heading 1",
  session: mainSession,
  invalid: "Fixture Wrong Response",
  old: "Fixture Older Revision",
  next: "Fixture Latest Revision",
  real: "Fixture Real Milestone",
  retry: "Fixture Retried Snapshot",
  reconnect: "Fixture Reconnected Snapshot",
};
const exact = { exact: true };
const heading = (page: Page, name: string) => page.getByRole("heading", { name, ...exact });
const button = (page: Page, name: string) => page.getByRole("button", { name, ...exact });
const show = (page: Page, text: string) => page.getByText(text, exact).first().waitFor({ state: "visible" });
const visible = (page: Page, marker: string) => heading(page, marker).waitFor({ state: "visible" });
const link = (page: Page, href: string) => page.locator(`a[href="${href}"]`).first();
const scopeFlow = (page: Page, path: string) =>
  page.evaluate((path) => {
    history.pushState(null, "", path);
    dispatchEvent(new PopStateEvent("popstate"));
  }, path);
const missingTask = "The task was not found in this instance.";
const bindingError = "工作台或任务已变化，请重新选择后重试。";

type Report = Awaited<ReturnType<typeof traceAt>>["frames"];
type Scenario = {
  fixture: ReturnType<typeof browserFixture>;
  page: Page;
  proxy: ReturnType<typeof snapshotProxy>;
  traffic: ReturnType<typeof observeBrowser>;
  record: (name: string) => (frames: Report) => void;
};

async function exercise(label: string, run: (scenario: Scenario) => Promise<void>) {
  const started = performance.now();
  const fixture = browserFixture(build.dist);
  const stored = fixture.alpha.ledger!;
  const second = fixture.bravo.ledger!;
  for (const [ledger, task, title] of [
    [stored, primaryTask, mark.a],
    [stored, taskB, mark.b],
    [second, primaryTask, mark.bravo],
  ] as const)
    ledger.db.query("UPDATE tasks SET title=? WHERE task_id=?").run(title, task);
  seedApproval(
    stored,
    { kind: "blocker", id: "snapshot-fixture", taskId: primaryTask, status: "OPEN" },
    fixtureTime,
  );
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  const proxy = snapshotProxy(fixture.origin);
  const traffic = observeBrowser(page);
  const phases: Record<string, Report> = {};
  try {
    await fixture.start();
    await installSnapshotTrace(page, [...Object.values(mark), "更新失败", bindingError, missingTask]);
    await run({
      fixture,
      page,
      proxy,
      traffic,
      record: (name) => (frames) => {
        phases[name] = frames;
      },
    });
    expect(traffic.errors).toEqual([]);
    expect([...traffic.methods]).toEqual(["GET"]);
  } finally {
    try {
      if (page.url() !== "about:blank") await saveSnapshotTrace(label, proxy, page, traffic, phases, started);
    } finally {
      await context.close();
      await proxy.close();
      await fixture.close();
    }
  }
}

function rewrite<T>(edit: (value: T) => void) {
  return (reply: { status: number; body: string }) => {
    expect(reply.status).toBe(200);
    const value = JSON.parse(reply.body) as T;
    edit(value);
    reply.body = JSON.stringify(value);
  };
}

async function enter(s: Scenario, href: string, marker: string) {
  await s.page.goto(s.proxy.origin + href);
  await visible(s.page, marker);
}

async function replyWithin<T>(promise: Promise<T>, label: string) {
  const { promise: expiry, reject } = Promise.withResolvers<never>();
  const timeout = setTimeout(() => reject(new Error(`Chrome did not request ${label}`)), 6000);
  try {
    return await Promise.race([promise, expiry]);
  } finally {
    clearTimeout(timeout);
  }
}

const requests = ({ traffic }: Scenario, path: string) =>
  traffic.paths.filter((url) => url.pathname + url.search === path).length;

test("B01 native Chrome keeps same-instance snapshots and task-scoped streams across navigation", async () => {
  await exercise("B01", async (s) => {
    const { fixture, page, proxy, record } = s;
    const delayedOverview = proxy.hold(overview);
    const firstStream = proxy.hold(stream, true);
    await page.goto(proxy.origin + overviewHref);
    await replyWithin(firstStream.arrived, stream);
    await replyWithin(delayedOverview.arrived, overview);
    await delayedOverview.release();
    await show(page, mark.a);
    expect((await traceAt(page)).sources.some(({ kind, path }) => kind === "open" && path === stream)).toBe(
      false,
    );
    expect(await page.getByText("正在连接工作台…", exact).count()).toBe(0);
    await checkFrames(page, overviewHref, {}, record("parallel-startup"));

    const afterOpen = proxy.hold(overview);
    advance(fixture, fixture.alpha.path, primaryTask, mark.initialGap);
    await beginFrames(page);
    await firstStream.release();
    await observedSource(page, "open", stream);
    await replyWithin(afterOpen.arrived, overview);
    await afterOpen.release();
    await show(page, mark.initialGap);
    await checkFrames(page, overviewHref, { required: [mark.a, mark.initialGap] }, record("first-open"));

    expect(await page.locator(".module-stack h2").allTextContents()).toEqual([
      "待办队列",
      "活动任务",
      "归档任务",
    ]);
    await link(page, hrefA).click();
    await visible(page, mark.initialGap);
    await observedSource(page, "close", stream);
    await observedSource(page, "open", streamA);
    expect(await page.locator(".module-stack h2").allTextContents()).toEqual([
      "门禁矩阵",
      "关键里程碑",
      "会话树",
      "变更文件",
    ]);
    expect(await page.locator("dialog").count()).toBe(0);
    expect(requests(s, detailA + "/cost")).toBe(0);
    await show(page, mark.session);

    await button(page, "规格与运行文件").click();
    const drawer = page.getByRole("dialog", { name: "规格与运行文件" });
    await drawer
      .getByRole("button", { name: "specs/", exact: true })
      .locator("..")
      .locator(":scope > ul")
      .getByRole("button", { name: "a.txt", exact: true })
      .click();
    await show(page, mark.selected);
    const previewPath = detailA + "/artifact?scope=spec&path=guide.md";
    const latePreview = proxy.hold(previewPath);
    await drawer.getByRole("button", { name: "guide.md", exact: true }).click();
    await replyWithin(latePreview.arrived, previewPath);
    const bFirst = proxy.hold(detailB);
    const bStream = proxy.hold(streamB, true);
    await beginFrames(page);
    await scopeFlow(page, hrefB);
    await replyWithin(bFirst.arrived, detailB);
    await replyWithin(bStream.arrived, streamB);
    await bFirst.release();
    await visible(page, mark.b);
    const bAfterOpen = proxy.hold(detailB);
    advance(fixture, fixture.alpha.path, taskB, mark.bGap);
    await bStream.release();
    await observedSource(page, "open", streamB);
    await replyWithin(bAfterOpen.arrived, detailB);
    await bAfterOpen.release();
    await visible(page, mark.bGap);
    await latePreview.release();
    await checkFrames(
      page,
      hrefB,
      { forbidden: [mark.initialGap, mark.selected, mark.latePreview, mark.session], noDialog: true },
      record("A-to-B"),
    );
    expect((await traceAt(page)).aborts.some(({ path }) => path === previewPath)).toBe(true);
    await observedSource(page, "close", streamA);

    const overviewReturn = proxy.hold(overview);
    await beginFrames(page);
    await page
      .getByRole("navigation", { name: "工作台页面" })
      .getByRole("link", { name: "总览", ...exact })
      .click();
    await replyWithin(overviewReturn.arrived, overview);
    expect(
      (await page.locator(".task-grid").getByText(mark.b, exact).count()) +
        (await page.locator(".task-grid").getByText(mark.bGap, exact).count()),
    ).toBe(1);
    await overviewReturn.release();
    await show(page, mark.bGap);
    await observedSource(page, "close", streamB);
    await observedSource(page, "open", stream, 2);
    await checkFrames(
      page,
      overviewHref,
      { required: [mark.b, mark.bGap], noDialog: true, noLoading: true },
      record("B-to-overview"),
    );

    const windows = (days: string) => api + "/cost?days=" + days;
    const costMarker = (label: string) =>
      rewrite<InstanceCost>((cost) => {
        cost.by_model = { [label]: null };
      });
    const cost30 = proxy.hold(windows("30"), false, costMarker(mark.cost30));
    await link(page, costHref).click();
    await replyWithin(cost30.arrived, windows("30"));
    await cost30.release();
    await show(page, mark.cost30);
    const cost7 = proxy.hold(windows("7"), false, costMarker(mark.cost7));
    await beginFrames(page);
    await button(page, "7 天").click();
    await replyWithin(cost7.arrived, windows("7"));
    await cost7.release();
    await show(page, mark.cost7);
    await checkFrames(page, costHref, { forbidden: [mark.cost30], days: "7 天" }, record("cost-7"));
    const return30 = proxy.hold(windows("30"), false, costMarker(mark.cost30));
    await beginFrames(page);
    await button(page, "30 天").click();
    await replyWithin(return30.arrived, windows("30"));
    await show(page, mark.cost30);
    await return30.release();
    await checkFrames(
      page,
      costHref,
      { required: [mark.cost30], forbidden: [mark.cost7], noLoading: true, days: "30 天" },
      record("cost-30-return"),
    );
    await page
      .getByRole("navigation", { name: "工作台页面" })
      .getByRole("link", { name: "总览", ...exact })
      .click();
    await show(page, mark.initialGap);
    const created = (await traceAt(page)).sources.filter(({ kind }) => kind === "create");
    expect(created.filter(({ path }) => path === stream)).toHaveLength(2);

    const again = proxy.hold(detailA);
    await beginFrames(page);
    await link(page, hrefA).click();
    await replyWithin(again.arrived, detailA);
    await visible(page, mark.initialGap);
    await again.release();
    await checkFrames(
      page,
      hrefA,
      { required: [mark.initialGap], forbidden: [mark.b, mark.bGap], noDialog: true },
      record("A-return"),
    );
    expect(requests(s, detailA + "/cost")).toBe(0);
    const taskCost = proxy.hold(detailA + "/cost");
    await page.locator(".task-heading button").getByText("成本与返工", exact).click();
    const data = await replyWithin(taskCost.arrived, "task cost");
    expect(data?.status).toBe(200);
    expect(JSON.parse(data!.body)).not.toHaveProperty("usage_entries");
    await taskCost.release();
    const costDrawer = page.getByRole("dialog", { name: "成本与返工" });
    for (const section of ["Token 明细", "按角色", "按阶段", "按模型", "返工明细"]) {
      await costDrawer.getByRole("heading", { name: section, ...exact }).waitFor({ state: "visible" });
    }
    await costDrawer.getByText("完整估价不可用", exact).waitFor({ state: "visible" });
    expect(requests(s, detailA + "/cost")).toBe(1);
  });
}, 45_000);

test("B02 native Chrome rejects out-of-order and cross-binding snapshots", async () => {
  await exercise("B02", async (s) => {
    const { fixture, page, proxy, record } = s;
    await enter(s, hrefA, mark.a);
    await observedSource(page, "open", streamA);
    const aLate = proxy.hold(
      detailA,
      false,
      rewrite<TaskDetail>((data) => {
        data.task.title = mark.invalid;
      }),
    );
    advance(fixture, fixture.alpha.path, primaryTask, mark.a);
    await replyWithin(aLate.arrived, detailA);
    await beginFrames(page);
    await scopeFlow(page, hrefB);
    await visible(page, mark.b);
    await observedSource(page, "open", streamB);
    await aLate.release();
    await checkFrames(page, hrefB, { forbidden: [mark.a, mark.invalid] }, record("late-A"));

    const bOlder = proxy.hold(
      detailB,
      false,
      rewrite<TaskDetail>((data) => {
        data.task.title = mark.old;
      }),
    );
    advance(fixture, fixture.alpha.path, taskB, mark.b);
    await replyWithin(bOlder.arrived, detailB);
    await beginFrames(page);
    advance(fixture, fixture.alpha.path, taskB, mark.next);
    await visible(page, mark.next);
    await bOlder.release();
    await checkFrames(
      page,
      hrefB,
      { required: [mark.b, mark.next], forbidden: [mark.old, mark.a, mark.invalid] },
      record("older-B"),
    );
    expect(await heading(page, mark.next).isVisible()).toBe(true);

    const recover = async (
      path: string,
      label: string,
      expected: string,
      trigger: () => void,
      inject: NonNullable<Parameters<typeof proxy.hold>[2]>,
    ) => {
      const restore = proxy.rewrite(path, inject);
      const wrong = proxy.hold(path, false, inject);
      await beginFrames(page);
      trigger();
      await replyWithin(wrong.arrived, path);
      await wrong.release();
      const alert = page.getByRole("alert").filter({ hasText: bindingError }).first();
      await alert.waitFor({ state: "visible" });
      restore();
      expect(await page.getByText(mark.invalid, exact).count()).toBe(0);
      const retry = alert.getByRole("button", { name: "重试", exact: true });
      if (await retry.count()) await retry.click();
      else trigger();
      await show(page, expected);
      await alert.waitFor({ state: "hidden" });
      await checkFrames(
        page,
        new URL(page.url()).pathname,
        { forbidden: [mark.invalid, mark.old] },
        record(label),
      );
    };

    await recover(
      detailB,
      "wrong-task",
      mark.next,
      () => advance(fixture, fixture.alpha.path, taskB, mark.next),
      rewrite<TaskDetail>((data) => {
        data.task.task_id = primaryTask;
        data.task.title = mark.invalid;
      }),
    );
    await scopeFlow(page, hrefA);
    await visible(page, mark.a);
    await observedSource(page, "open", streamA, 2);
    const wrongSession = proxy.hold(
      detailA + "/sessions",
      false,
      rewrite<SessionList>((data) => {
        data.task_id = taskB;
        data.sessions[0].session_id = mark.invalid;
      }),
    );
    await beginFrames(page);
    advance(fixture, fixture.alpha.path, primaryTask, mark.a);
    await replyWithin(wrongSession.arrived, detailA + "/sessions");
    await wrongSession.release();
    const sessionPane = page
      .locator(".module-stack section")
      .filter({ has: heading(page, "会话树") })
      .first();
    const sessionError = sessionPane.getByRole("alert").filter({ hasText: bindingError });
    await sessionError.waitFor({ state: "visible" });
    await sessionError.getByRole("button", { name: "重试" }).click();
    await sessionError.waitFor({ state: "hidden" });
    await visible(page, mark.a);
    await checkFrames(page, hrefA, { forbidden: [mark.invalid, mark.next] }, record("wrong-session"));

    await scopeFlow(page, overviewHref);
    await show(page, mark.a);
    await observedSource(page, "open", stream);
    for (const key of ["id", "root"] as const) {
      await recover(
        overview,
        "wrong-overview-" + key,
        mark.a,
        () => advance(fixture, fixture.alpha.path, primaryTask, mark.a),
        rewrite<Overview>((data) => {
          data.instance[key] = key === "id" ? bravo : "/fixture-wrong-root";
          data.active_tasks[0].title = mark.invalid;
        }),
      );
    }

    const pendingAlpha = proxy.hold(overview);
    advance(fixture, fixture.alpha.path, primaryTask, mark.a);
    await replyWithin(pendingAlpha.arrived, overview);
    await beginFrames(page);
    await page.getByLabel("工作台", exact).selectOption(bravo);
    await show(page, mark.bravo);
    await observedSource(page, "close", stream);
    await observedSource(page, "open", streamBravo);
    await pendingAlpha.release();
    expect((await traceAt(page)).aborts.some(({ path }) => path === overview)).toBe(true);
    await checkFrames(page, "/w/bravo", { forbidden: [mark.a, mark.invalid] }, record("switch-instance"));

    await page.getByLabel("工作台", exact).selectOption(alpha);
    await show(page, mark.a);
    await observedSource(page, "open", stream, 2);
    proxy.hold(stream, true);
    proxy.disconnect();
    await observedSource(page, "error", stream);
    const nextRegistry = fixture.entries.slice();
    const replacement = { ...nextRegistry[0], root: fixture.bravo.path };
    const latestCost = proxy.hold(
      api + "/cost?days=30",
      false,
      rewrite<InstanceCost>((data) => {
        data.by_model = { [mark.invalid]: null };
      }),
    );
    fixture.registry([replacement]);
    await beginFrames(page);
    await link(page, costHref).click();
    await replyWithin(latestCost.arrived, "cost from replacement root before registry reconciliation");
    await latestCost.release();
    await show(page, "此工作台当前不可用");
    await checkFrames(
      page,
      costHref,
      { forbidden: [mark.a, mark.bravo, mark.invalid] },
      record("root-change"),
    );
    await page.getByLabel("工作台", exact).selectOption(alpha);
    await show(page, mark.bravo);
    await link(page, hrefA).click();
    await visible(page, mark.bravo);

    const pendingRoot = proxy.hold(detailA);
    const rootLedger = fixture.bravo.ledger!;
    await observedSource(page, "open", streamA, 3);
    advance(fixture, fixture.bravo.path, primaryTask, mark.bravo);
    await replyWithin(pendingRoot.arrived, detailA);
    await beginFrames(page);
    fixture.registry([]);
    await show(page, "尚未登记工作台");
    await pendingRoot.release();
    expect((await traceAt(page)).aborts.some(({ path }) => path === detailA)).toBe(true);
    await settleFrames(page);
    const unregister = (await traceAt(page)).frames.filter((sample) => sample.path === hrefA);
    record("unregister")(unregister);
    const firstLanding = unregister.findIndex(({ pane }) => pane === "landing");
    expect(firstLanding).toBeGreaterThanOrEqual(0);
    expect(
      unregister.slice(firstLanding).every(({ texts, dialog }) => !texts.includes(mark.bravo) && !dialog),
    ).toBe(true);

    fixture.registry([replacement]);
    await page.waitForFunction(() =>
      Boolean(document.querySelector('#instance-select option[value="alpha"]')),
    );
    await page.getByLabel("工作台", exact).selectOption(alpha);
    await show(page, mark.bravo);
    await link(page, hrefA).click();
    await visible(page, mark.bravo);
    const notFound = proxy.hold(detailA);
    await beginFrames(page);
    rootLedger.db.query("DELETE FROM tasks WHERE task_id=?").run(primaryTask);
    const refresh = async () => {
      await scopeFlow(page, overviewHref);
      await scopeFlow(page, hrefA);
    };
    await refresh();
    const reply = await replyWithin(notFound.arrived, "removed task");
    const { error } = JSON.parse(reply!.body);
    expect({ status: reply!.status, ...error }).toMatchObject({
      status: 404,
      code: "not_found",
      message: missingTask,
      retryable: false,
    });
    await notFound.release();
    const removed = page.getByRole("alert").filter({ hasText: error.message }).first();
    await removed.waitFor({ state: "visible" });
    expect(await removed.getByRole("button", { name: "重试" }).count()).toBe(0);
    expect(await heading(page, mark.bravo).count()).toBe(0);
    await settleFrames(page);
    const frames = (await traceAt(page)).frames.filter((sample) => sample.path === hrefA);
    record("task-removed")(frames);
    const firstError = frames.findIndex(({ texts }) => texts.includes(error.message));
    expect(firstError).toBeGreaterThanOrEqual(0);
    expect(frames.slice(firstError).every(({ texts }) => !texts.includes(mark.bravo))).toBe(true);
  });
}, 60_000);

test("B03 native Chrome renders real milestone, failures, retry and reconnection in place", async () => {
  await exercise("B03", async (s) => {
    const { fixture, page, proxy, record } = s;
    const ledger = fixture.alpha.ledger!;
    const changes = detailA + "/changes?mode=range";
    await enter(s, hrefA, mark.a);
    await observedSource(page, "open", streamA);
    await show(page, "此任务没有仓库挂载。");

    const sessionsBefore = requests(s, detailA + "/sessions");
    const changesBefore = requests(s, changes);
    const detailBefore = requests(s, detailA);
    advance(fixture, fixture.alpha.path, taskB, mark.b);
    await observedSource(page, "ledger.milestone", streamA, 1, taskB);
    await settleFrames(page);
    expect(requests(s, detailA)).toBe(detailBefore);
    expect(requests(s, detailA + "/sessions")).toBe(sessionsBefore);

    const fresh = proxy.hold(detailA);
    await beginFrames(page);
    advance(fixture, fixture.alpha.path, primaryTask, mark.real);
    await observedSource(page, "ledger.milestone", streamA, 1, primaryTask);
    await replyWithin(fresh.arrived, detailA);
    await visible(page, mark.a);
    await show(page, "变更数据待刷新");
    expect(requests(s, changes)).toBe(changesBefore);
    expect(s.traffic.paths.filter(({ pathname }) => pathname === detailA + "/diff")).toHaveLength(0);
    await fresh.release();
    await visible(page, mark.real);
    await checkFrames(
      page,
      hrefA,
      { required: [mark.a, mark.real], noLoading: true, noDialog: true },
      record("milestone"),
    );
    await Promise.all([
      page.waitForRequest((request) => {
        const url = new URL(request.url());
        return url.pathname + url.search === changes;
      }),
      button(page, "刷新变更").click(),
    ]);
    expect(requests(s, changes)).toBe(changesBefore + 1);

    const fail = (reply: { status: number; body: string }) => {
      reply.status = 503;
      reply.body = JSON.stringify({
        error: { code: "ledger_busy", message: "Fixture ledger busy", retryable: true },
      });
    };
    const failed = proxy.hold(detailA, false, fail);
    await beginFrames(page);
    advance(fixture, fixture.alpha.path, primaryTask, mark.retry);
    await replyWithin(failed.arrived, detailA);
    await failed.release();
    const failure = page.getByRole("alert").filter({ hasText: "Fixture ledger busy" }).first();
    await failure.waitFor({ state: "visible" });
    expect(await failure.textContent()).toContain("更新失败");
    await visible(page, mark.real);
    const retry = proxy.hold(detailA);
    await failure.getByRole("button", { name: "重试", exact: true }).click();
    await replyWithin(retry.arrived, detailA);
    await visible(page, mark.real);
    await retry.release();
    await visible(page, mark.retry);
    await failure.waitFor({ state: "hidden" });
    await checkFrames(
      page,
      hrefA,
      { required: [mark.real, mark.retry], noLoading: true },
      record("failure-and-retry"),
    );

    const reconnectStream = proxy.hold(streamA, true);
    await beginFrames(page);
    proxy.disconnect();
    await observedSource(page, "error", streamA);
    await page.locator('[data-connection="reconnecting"]').waitFor({ state: "visible" });
    await visible(page, mark.retry);
    await replyWithin(reconnectStream.arrived, streamA);
    // Directly change a projection field without adding an event to the replay buffer.
    ledger.db.query("UPDATE tasks SET title=? WHERE task_id=?").run(mark.reconnect, primaryTask);
    const afterReconnect = proxy.hold(detailA);
    await reconnectStream.release();
    await observedSource(page, "open", streamA, 2);
    await replyWithin(afterReconnect.arrived, detailA);
    await visible(page, mark.retry);
    await afterReconnect.release();
    await visible(page, mark.reconnect);
    await checkFrames(
      page,
      hrefA,
      { required: [mark.retry, mark.reconnect], noLoading: true },
      record("reconnect"),
    );

    const noSnapshot = api + "/cost?days=30";
    const firstFailure = proxy.hold(noSnapshot, false, fail);
    const costStream = proxy.hold(stream, true);
    await beginFrames(page);
    await link(page, costHref).click();
    await replyWithin(firstFailure.arrived, noSnapshot);
    await firstFailure.release();
    const costError = page
      .locator(".cost-page")
      .getByRole("alert")
      .filter({ hasText: "Fixture ledger busy" });
    await costError.waitFor({ state: "visible" });
    expect(await costError.textContent()).not.toContain("更新失败");
    const firstRetry = proxy.hold(noSnapshot);
    await costError.getByRole("button", { name: "重试", exact: true }).click();
    await replyWithin(firstRetry.arrived, noSnapshot);
    await firstRetry.release();
    await visible(page, "Token 明细");
    await replyWithin(costStream.arrived, stream);
    await costStream.release();
    await checkFrames(page, costHref, { forbidden: [mark.retry, mark.reconnect] }, record("first-failure"));
  });
}, 45_000);
