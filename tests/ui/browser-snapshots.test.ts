import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { writeFixtureFile } from "./http-fixture";
import type { Browser, Page } from "playwright-core";
import type { InstanceCost, SessionList } from "../../ui/src/contracts";
import type { WorkflowData } from "../../ui/src/pipeline/types";
import type { WorkspaceData } from "../../ui/src/telemetry/types";
import { archiveTask, mainSession, primaryTask } from "./browser-content";
import { browserBuild, browserFixture, observeBrowser, taskHref } from "./browser-fixture";
import { seedBrowserFamily, seedFamilyEvidence } from "./browser-family-fixture";
import { gatesTask, seedBrowserGates } from "./browser-gate-fixture";
import { finalDiff, lastChange, seedLongPanels } from "./browser-polish-fixture";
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
  tracedSnapshotApplication,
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
const overview = api + "/workspace";
const taskApiA = taskPath(alpha, primaryTask);
const detailA = taskApiA + "/workflow";
const detailB = taskPath(alpha, taskB) + "/workflow";
const stream = "/api/events";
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
const alert = (page: Page, marker: string) => page.getByRole("alert").filter({ hasText: marker }).first();
const button = (page: Page, name: string) => page.getByRole("button", { name, ...exact });
const show = (page: Page, text: string) => page.getByText(text, exact).first().waitFor({ state: "visible" });
const visible = (page: Page, marker: string) => heading(page, marker).waitFor({ state: "visible" });
const link = (page: Page, href: string) => page.locator(`a[href="${href}"]`).first();
const tab = (page: Page, id: string) => page.locator(`#task-tab-${id}`);
const panel = (page: Page, id: string) => page.locator(`#task-panel-${id}`);

const scopeFlow = (page: Page, path: string) =>
  page.evaluate((path) => {
    history.pushState(null, "", path);
    dispatchEvent(new PopStateEvent("popstate"));
  }, path);
async function selectInstance(page: Page, id: string) {
  await button(page, "快速跳转").click();
  const dialog = page.getByRole("dialog", { name: "快速跳转" });
  await dialog.getByRole("combobox").fill(id);
  const option = dialog.getByRole("group", { name: "工作台" }).getByRole("option", { name: new RegExp(id) });
  await option.click();
}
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

async function exercise(label: string, run: (scenario: Scenario) => Promise<void>, localGit = false) {
  const started = performance.now();
  const fixture = browserFixture(build.dist, { localGit });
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
  const scenarioBrowser = localGit ? await build.launch() : browser;
  const context = await scenarioBrowser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  const proxy = snapshotProxy(fixture.origin);
  const traffic = observeBrowser(page);
  const phases: Record<string, Report> = {};
  try {
    if (label === "B01" || label === "B02") {
      const app = await tracedSnapshotApplication();
      await page.route("**/app.js", (route) => route.fulfill({ body: app, contentType: "text/javascript" }));
    }
    await fixture.start();
    await installSnapshotTrace(page, [
      ...Object.values(mark),
      "更新失败",
      bindingError,
      "The instance is not registered.",
      missingTask,
      "Fixture resource denied",
    ]);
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
      if (localGit) await scenarioBrowser.close();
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

test("B01 native Chrome keeps same-instance snapshots and a single global stream across navigation", async () => {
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

    await button(page, "配置与健康").waitFor();
    await button(page, "归档账本").waitFor();
    await link(page, hrefA).click();
    await visible(page, mark.initialGap);
    expect(await page.locator("dialog").count()).toBe(0);
    expect(
      s.traffic.paths.filter(({ pathname }) => pathname.startsWith(taskApiA + "/") && pathname !== detailA),
    ).toEqual([]);
    const traceBeforeTabs = await traceAt(page);
    const activeSources = (trace: Awaited<ReturnType<typeof traceAt>>) =>
      trace.sources.filter(({ kind, path }) => path === stream && ["create", "open", "close"].includes(kind));
    const instanceClient = traceBeforeTabs.clients.find(
      ({ path, state }) => path === overview && state === "ready",
    )?.id;
    if (instanceClient === undefined) throw new Error("Overview did not publish a ready instance snapshot");
    expect(traceBeforeTabs.clients.find(({ path, state }) => path === detailA && state === "ready")?.id).toBe(
      instanceClient,
    );
    const lifecycleBeforeTabs = traceBeforeTabs.clients.filter(({ kind }) => kind !== "publish");
    await beginFrames(page);
    for (const [id, marker] of [
      ["sessions", mark.session],
      ["changes", "此任务没有仓库挂载。"],
      ["artifacts", "specs/"],
      ["cost", "Token 明细"],
      ["overview", mark.initialGap],
      ["sessions", mark.session],
    ]) {
      await tab(page, id).click();
      await panel(page, id).waitFor({ state: "visible" });
      await show(page, marker);
      expect(await page.getByRole("tabpanel").count()).toBe(1);
    }
    expect(activeSources(await traceAt(page))).toEqual(activeSources(traceBeforeTabs));
    expect((await traceAt(page)).clients.filter(({ kind }) => kind !== "publish")).toEqual(
      traceBeforeTabs.clients.filter(({ kind }) => kind !== "publish"),
    );
    await checkFrames(page, hrefA, { required: [mark.initialGap], noDialog: true }, (frames) => {
      expect(frames.every(({ panels }) => panels.length === 1)).toBe(true);
      record("same-task-tab-transitions")(frames);
    });

    await tab(page, "artifacts").click();
    const drawer = panel(page, "artifacts");
    await drawer
      .getByRole("button", { name: "specs/", exact: true })
      .locator("..")
      .locator(":scope > ul")
      .getByRole("button", { name: "a.txt", exact: true })
      .click();
    await show(page, mark.selected);
    const previewPath = taskApiA + "/artifact?scope=spec&path=guide.md";
    const latePreview = proxy.hold(previewPath);
    await drawer.getByRole("button", { name: "guide.md", exact: true }).click();
    await replyWithin(latePreview.arrived, previewPath);
    const bFirst = proxy.hold(detailB);
    await beginFrames(page);
    await scopeFlow(page, hrefB);
    await replyWithin(bFirst.arrived, detailB);
    await bFirst.release();
    await visible(page, mark.b);
    const bAfterOpen = proxy.hold(detailB);
    advance(fixture, fixture.alpha.path, taskB, mark.bGap);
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

    const overviewReturn = proxy.hold(overview);
    await beginFrames(page);
    await page.getByRole("navigation", { name: "工作台路径" }).locator('a[href="/w/alpha"]').click();
    await replyWithin(overviewReturn.arrived, overview);
    expect(
      (await page.locator(".telemetry-workspace-table").getByText(mark.b, exact).count()) +
        (await page.locator(".telemetry-workspace-table").getByText(mark.bGap, exact).count()),
    ).toBe(1);
    await overviewReturn.release();
    await show(page, mark.bGap);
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
    await page.getByRole("navigation", { name: "工作台路径" }).locator('a[href="/w/alpha"]').click();
    await show(page, mark.initialGap);
    const created = (await traceAt(page)).sources.filter(
      ({ kind, path }) => kind === "create" && path === stream,
    );
    expect(created.map(({ path }) => path)).toEqual([stream]);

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
    expect(requests(s, taskApiA + "/cost")).toBe(1);
    const sameClient = (await traceAt(page)).clients.filter(({ kind }) => kind !== "publish");
    expect(sameClient).toEqual(lifecycleBeforeTabs);
    const taskAndCostReads = (await traceAt(page)).clients.filter(
      ({ path, state }) => (path?.startsWith(api) ?? false) && state === "ready",
    );
    expect([...new Set(taskAndCostReads.map(({ id }) => id))]).toEqual([instanceClient]);
    const taskCost = proxy.hold(taskApiA + "/cost");
    await tab(page, "cost").click();
    const data = await replyWithin(taskCost.arrived, "task cost");
    expect(data?.status).toBe(200);
    expect(JSON.parse(data!.body)).not.toHaveProperty("usage_entries");
    const costPanel = panel(page, "cost");
    await costPanel.getByRole("heading", { name: "Token 明细", ...exact }).waitFor({ state: "visible" });
    await taskCost.release();
    for (const section of ["按角色", "按阶段", "按模型", "返工明细"]) {
      await costPanel.getByRole("heading", { name: section, ...exact }).waitFor({ state: "visible" });
    }
    await costPanel.getByText("完整估价不可用", exact).waitFor({ state: "visible" });
    expect(requests(s, taskApiA + "/cost")).toBe(2);
  });
}, 45_000);

test("B02 native Chrome rejects out-of-order and cross-binding snapshots", async () => {
  await exercise("B02", async (s) => {
    const { fixture, page, proxy, record } = s;
    await enter(s, hrefA, mark.a);
    await observedSource(page, "open", stream);
    const aLate = proxy.hold(
      detailA,
      false,
      rewrite<WorkflowData>((data) => {
        data.task.title = mark.invalid;
      }),
    );
    advance(fixture, fixture.alpha.path, primaryTask, mark.a);
    await replyWithin(aLate.arrived, detailA);
    await beginFrames(page);
    await scopeFlow(page, hrefB);
    await visible(page, mark.b);
    await observedSource(page, "open", stream);
    await aLate.release();
    await checkFrames(page, hrefB, { forbidden: [mark.a, mark.invalid] }, record("late-A"));

    const bOlder = proxy.hold(
      detailB,
      false,
      rewrite<WorkflowData>((data) => {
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
      rewrite<WorkflowData>((data) => {
        data.task.task_id = primaryTask;
        data.task.title = mark.invalid;
      }),
    );
    await scopeFlow(page, hrefA);
    await visible(page, mark.a);
    await tab(page, "sessions").click();
    await show(page, mark.session);
    const wrongSession = proxy.hold(
      taskApiA + "/sessions",
      false,
      rewrite<SessionList>((data) => {
        data.task_id = taskB;
        data.sessions[0].session_id = mark.invalid;
      }),
    );
    await beginFrames(page);
    advance(fixture, fixture.alpha.path, primaryTask, mark.a);
    await replyWithin(wrongSession.arrived, taskApiA + "/sessions");
    await wrongSession.release();
    const sessionPane = panel(page, "sessions");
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
        rewrite<WorkspaceData>((data) => {
          data.instance[key] = key === "id" ? bravo : "/fixture-wrong-root";
          data.active_tasks![0].title = mark.invalid;
        }),
      );
    }

    const pendingAlpha = proxy.hold(overview);
    advance(fixture, fixture.alpha.path, primaryTask, mark.a);
    await replyWithin(pendingAlpha.arrived, overview);
    await beginFrames(page);
    await selectInstance(page, bravo);
    await show(page, mark.bravo);
    await pendingAlpha.release();
    expect((await traceAt(page)).aborts.some(({ path }) => path === overview)).toBe(true);
    await checkFrames(page, "/w/bravo", { forbidden: [mark.a, mark.invalid] }, record("switch-instance"));
    const bravoTask = taskHref(bravo);
    await beginFrames(page);
    await link(page, bravoTask).click();
    await visible(page, mark.bravo);
    await observedSource(page, "open", stream);
    await checkFrames(
      page,
      bravoTask,
      { forbidden: [mark.a, mark.next, mark.session, mark.invalid] },
      record("same-task-id-across-instances"),
    );

    await selectInstance(page, alpha);
    await show(page, mark.a);
    const clients = (await traceAt(page)).clients;
    const taskOwners = [
      ...new Set(
        clients
          .filter(
            ({ path, state }) =>
              (path === detailA || path === taskPath(bravo, primaryTask) + "/workflow") && state === "ready",
          )
          .map(({ id }) => id),
      ),
    ];
    const overviewOwner = clients.findLast(({ path, state }) => path === overview && state === "ready")?.id;
    expect(taskOwners.length).toBeGreaterThanOrEqual(2);
    expect(overviewOwner).toBeDefined();
    expect(taskOwners).not.toContain(overviewOwner);
    expect(clients.filter(({ kind }) => kind === "dispose").map(({ id }) => id)).toEqual(
      expect.arrayContaining(taskOwners),
    );
    for (const id of taskOwners) {
      const disposed = clients.findIndex((event) => event.id === id && event.kind === "dispose");
      expect(clients.slice(disposed + 1).some((event) => event.id === id && event.kind === "publish")).toBe(
        false,
      );
    }
    const reconnect = proxy.hold(stream, true);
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
    await alert(page, bindingError).waitFor();
    await checkFrames(
      page,
      costHref,
      { forbidden: [mark.a, mark.bravo, mark.invalid] },
      record("root-change"),
    );
    await scopeFlow(page, "/");
    await link(page, overviewHref).click();
    await show(page, mark.bravo);
    await link(page, hrefA).click();
    await visible(page, mark.bravo);

    await reconnect.release();
    await observedSource(page, "open", stream, 2);
    const pendingRoot = proxy.hold(detailA);
    const rootLedger = fixture.bravo.ledger!;
    advance(fixture, fixture.bravo.path, primaryTask, mark.bravo);
    await replyWithin(pendingRoot.arrived, detailA);
    await beginFrames(page);
    fixture.registry([]);
    const withdrawn = page.getByRole("alert").first();
    await withdrawn.waitFor({ state: "visible" });
    expect(await withdrawn.innerText()).toMatch(
      /工作台或任务已变化|instance.*not found|instance.*unavailable|instance.*not registered/i,
    );
    await pendingRoot.release();
    expect((await traceAt(page)).aborts.some(({ path }) => path === detailA)).toBe(true);
    await settleFrames(page);
    const unregister = (await traceAt(page)).frames.filter((sample) => sample.path === hrefA);
    record("unregister")(unregister);
    const firstLanding = unregister.findIndex(({ texts }) =>
      texts.some(
        (text) =>
          text === bindingError ||
          /instance.*not found|instance.*unavailable|instance.*not registered/i.test(text),
      ),
    );
    expect(firstLanding).toBeGreaterThanOrEqual(0);
    expect(
      unregister.slice(firstLanding).every(({ texts, dialog }) => !texts.includes(mark.bravo) && !dialog),
    ).toBe(true);

    fixture.registry([replacement]);
    await scopeFlow(page, "/");
    await link(page, overviewHref).click();
    await show(page, mark.bravo);
    const freshBinding = proxy.hold(detailA);
    await link(page, hrefA).click();
    expect((await replyWithin(freshBinding.arrived, "re-registered task"))?.status).toBe(200);
    await freshBinding.release();
    await visible(page, mark.bravo);
    await beginFrames(page);
    rootLedger.db.query("DELETE FROM tasks WHERE task_id=?").run(primaryTask);
    rootLedger.db.query("PRAGMA wal_checkpoint(PASSIVE)").get();
    const notFound = proxy.hold(detailA);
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
    const subresources = () =>
      s.traffic.paths.filter(({ pathname }) => pathname.startsWith(taskApiA + "/") && pathname !== detailA);
    await enter(s, hrefA, mark.a);
    await observedSource(page, "open", stream);
    expect(subresources()).toEqual([]);
    const detailBefore = requests(s, detailA);
    advance(fixture, fixture.alpha.path, taskB, mark.b);
    await observedSource(page, "ledger.milestone", stream, 1, taskB);
    await settleFrames(page);
    expect(requests(s, detailA)).toBe(detailBefore);
    expect(subresources()).toEqual([]);

    const fresh = proxy.hold(detailA);
    await beginFrames(page);
    advance(fixture, fixture.alpha.path, primaryTask, mark.real);
    await observedSource(page, "ledger.milestone", stream, 1, primaryTask);
    await replyWithin(fresh.arrived, detailA);
    await visible(page, mark.a);
    expect(subresources()).toEqual([]);
    await fresh.release();
    await visible(page, mark.real);
    await checkFrames(
      page,
      hrefA,
      { required: [mark.a, mark.real], noLoading: true, noDialog: true },
      record("milestone"),
    );
    expect(subresources()).toEqual([]);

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

    const reconnectStream = proxy.hold(stream, true);
    await beginFrames(page);
    proxy.disconnect();
    await observedSource(page, "error", stream);
    await page.locator('[data-connection="reconnecting"]').waitFor({ state: "visible" });
    await visible(page, mark.retry);
    await replyWithin(reconnectStream.arrived, stream);
    // Directly change a projection field without adding an event to the replay buffer.
    ledger.db.query("UPDATE tasks SET title=? WHERE task_id=?").run(mark.reconnect, primaryTask);
    // Reconnect and replay can both request the same detail before either response reaches Chrome.
    const afterReconnect = proxy.holdResponses(detailA);
    await reconnectStream.release();
    await observedSource(page, "open", stream, 2);
    await replyWithin(afterReconnect.arrived, detailA);
    await visible(page, mark.retry);
    afterReconnect.release();
    await visible(page, mark.reconnect);
    await checkFrames(
      page,
      hrefA,
      { required: [mark.retry, mark.reconnect], noLoading: true },
      record("reconnect"),
    );

    expect(subresources()).toEqual([]);

    const noSnapshot = api + "/cost?days=30";
    const firstFailure = proxy.hold(noSnapshot, false, fail);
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
    await checkFrames(page, costHref, { forbidden: [mark.retry, mark.reconnect] }, record("first-failure"));
  });
}, 45_000);

test("T10 resource denial withdraws the selected workspace content and leaves task navigation usable", async () => {
  await exercise("T10-resource-denial", async (s) => {
    const { fixture, page, proxy, record } = s;
    const sessions = taskApiA + "/sessions";
    const forbidden = (reply: { status: number; headers: Headers; body: string }) => {
      reply.status = 403;
      reply.headers.set("X-Forge-Error-Scope", "resource");
      reply.body = JSON.stringify({
        error: { code: "forbidden", message: "Fixture resource denied", retryable: false },
      });
    };

    await enter(s, hrefA, mark.a);
    await observedSource(page, "open", stream);
    const clearDenial = proxy.rewrite(sessions, forbidden);
    const first = proxy.holdResponses(sessions);
    await tab(page, "sessions").click();
    await replyWithin(first.arrived, sessions);
    const sessionPanel = panel(page, "sessions");
    await sessionPanel.locator(".loading-note").waitFor({ state: "visible" });
    await observedSource(
      page,
      "open",
      `/api/events?${new URLSearchParams({ instance: alpha, task: primaryTask })}`,
    );
    await first.release();
    const error = sessionPanel.getByRole("alert").filter({ hasText: "Fixture resource denied" });
    await error.waitFor({ state: "visible" });
    clearDenial();
    expect(await error.getByRole("button", { name: "重试", ...exact }).count()).toBe(0);
    await visible(page, mark.a);
    await tab(page, "overview").click();
    await tab(page, "sessions").click();
    await show(page, mark.session);

    const late = proxy.hold(sessions);
    advance(fixture, fixture.alpha.path, primaryTask, mark.a);
    await replyWithin(late.arrived, sessions);
    const denied = proxy.hold(sessions, false, forbidden);
    await beginFrames(page);
    advance(fixture, fixture.alpha.path, primaryTask, mark.real);
    await replyWithin(denied.arrived, sessions);
    await denied.release();
    await error.waitFor({ state: "visible" });
    expect(await sessionPanel.getByText(mark.session, exact).count()).toBe(0);
    await visible(page, mark.real);
    await late.release();
    await checkFrames(page, hrefA, { required: [mark.a, mark.real] }, (frames) => {
      const removed = frames.findIndex(({ texts }) => texts.includes("Fixture resource denied"));
      expect(removed).toBeGreaterThanOrEqual(0);
      expect(frames.slice(removed).every(({ texts }) => !texts.includes(mark.session))).toBe(true);
      record("denied-cached-sessions")(frames);
    });

    await tab(page, "overview").click();
    await tab(page, "sessions").click();
    await show(page, mark.session);
  });
}, 30_000);

test("B04 Doctor status and failure notices remain readable at 375 px", async () => {
  await exercise("doctor-mobile", async (s) => {
    const { fixture, page, proxy } = s;
    await page.setViewportSize({ width: 375, height: 900 });
    const assertReadable = async (selector: string, expected?: string) => {
      const locator = page.locator(selector);
      const text = expected ? locator.filter({ hasText: expected }) : locator;
      await text.waitFor({ state: "visible" });
      await settleFrames(page);
      await text.waitFor({ state: "visible" });
      const measured = await text.evaluate((element) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        const glyphs = range.getBoundingClientRect();
        return {
          text: element.textContent?.trim(),
          font: parseFloat(getComputedStyle(element).fontSize),
          width: glyphs.width,
          height: glyphs.height,
          left: glyphs.left,
          right: glyphs.right,
        };
      });
      expect(measured.text).toBeTruthy();
      expect(measured.font).toBeGreaterThan(0);
      expect(measured.width).toBeGreaterThan(0);
      expect(measured.height).toBeGreaterThan(0);
      expect(measured.left).toBeGreaterThanOrEqual(0);
      expect(measured.right).toBeLessThanOrEqual(375);
    };
    await s.page.goto(proxy.origin + overviewHref);
    await assertReadable(".telemetry-config-summary .telemetry-health .telemetry-signal");
    await observedSource(page, "open", stream);
    const body = JSON.stringify({
      error: { code: "ledger_busy", message: "Fixture ledger busy", retryable: true },
    });
    const failed = proxy.hold(overview, false, (reply) => {
      reply.status = 503;
      reply.body = body;
    });
    advance(fixture, fixture.alpha.path, primaryTask, mark.retry);
    await replyWithin(failed.arrived, overview);
    await failed.release();
    await assertReadable('[role="alert"] > span', "更新失败");
    await page.route("**/api/instances/alpha/workspace", (route) =>
      route.fulfill({ status: 503, contentType: "application/json", body }),
    );
    await page.goto(proxy.origin + overviewHref);
    await assertReadable('[role="alert"] > span', "Fixture ledger busy");
  });
}, 30_000);

test("T05 rejects a superseded archive search and preserves filters across visible refresh", async () => {
  await exercise("T05-archive-race", async ({ fixture, page, proxy, traffic }) => {
    const ledger = fixture.alpha.ledger!;
    for (const [id, title] of [
      ["archive-older", "Fixture older archive"],
      ["archive-latest", "Fixture latest archive"],
    ]) {
      ledger.openTask({ task_id: id, title, endpoint: "local", depth: "targeted" });
      ledger.cancelTask({ task_id: id, reason: "Fixture terminal task" });
    }
    await page.goto(proxy.origin + overviewHref);
    const disclosure = button(page, "归档账本");
    await disclosure.waitFor();
    await observedSource(page, "open", stream);
    const archiveCalls = () => traffic.paths.filter((url) => url.pathname === api + "/archived");
    expect(archiveCalls()).toEqual([]);
    const firstArchive = proxy.hold(api + "/archived?limit=20&cursor=0", false, (reply) => {
      reply.status = 503;
      reply.body = JSON.stringify({
        error: { code: "ledger_busy", message: "Fixture archive busy", retryable: true },
      });
    });
    await disclosure.click();
    await replyWithin(firstArchive.arrived, "initial archive failure");
    await firstArchive.release();
    const archiveError = alert(page, "Fixture archive busy");
    await archiveError.waitFor();
    await archiveError.getByRole("button", { name: "重试", ...exact }).click();
    const query = page.getByRole("searchbox", { name: "搜索归档任务", exact: true });
    const status = page.getByRole("combobox", { name: "归档状态", exact: true });
    await show(page, "Fixture latest archive");
    const old = proxy.hold(api + "/archived?limit=20&cursor=0&q=older");
    await query.fill("older");
    const oldReply = await replyWithin(old.arrived, "old archive query");
    expect(
      JSON.parse(oldReply!.body).archived_tasks.map((task: { task_id: string }) => task.task_id),
    ).toEqual(["archive-older"]);
    await query.fill("latest");
    await status.selectOption("CANCELLED");
    await show(page, "Fixture latest archive");
    await page.locator(".telemetry-pagination").getByText("1–1 / 1", exact).waitFor();
    await old.release();
    await settleFrames(page);
    expect(await page.getByText("Fixture older archive", exact).count()).toBe(0);
    expect(await query.inputValue()).toBe("latest");
    expect(await status.inputValue()).toBe("CANCELLED");
    expect(archiveCalls().at(-1)?.searchParams.get("cursor")).toBe("0");
    const latestRefresh = proxy.hold(api + "/archived?limit=20&cursor=0&q=latest&status=CANCELLED");
    advance(fixture, fixture.alpha.path, primaryTask, primaryTask);
    await replyWithin(latestRefresh.arrived, "archive refresh");
    await latestRefresh.release();
    await show(page, "Fixture latest archive");
    expect(await query.inputValue()).toBe("latest");
    expect(await status.inputValue()).toBe("CANCELLED");
    const blueprint = button(page, "配置与健康");
    await blueprint.click();
    const start = archiveCalls().length;
    fixture.registry(fixture.entries.filter((entry) => entry.id === alpha));
    await observedSource(page, "registry.updated", stream);
    await show(page, "Fixture latest archive");
    expect(await query.inputValue()).toBe("latest");
    expect(await status.inputValue()).toBe("CANCELLED");
    expect(await blueprint.getAttribute("aria-expanded")).toBe("true");
    expect(archiveCalls().length).toBeGreaterThan(start);
    await disclosure.click();
    const afterClose = archiveCalls().length;
    const workspaceRefresh = proxy.hold(overview);
    advance(fixture, fixture.alpha.path, primaryTask, "Fixture folded archive refresh");
    await replyWithin(workspaceRefresh.arrived, "workspace refresh");
    await workspaceRefresh.release();
    await show(page, "Fixture folded archive refresh");
    expect(archiveCalls()).toHaveLength(afterClose);
  });
}, 30_000);

test("T08 independently reconnects the mounted task stream and rereads its visible sessions", async () => {
  await exercise("T08-task-reconnect", async ({ page, proxy, traffic }) => {
    const scoped = `/api/events?${new URLSearchParams({ instance: alpha, task: primaryTask })}`;
    const sessions = taskApiA + "/sessions";
    await page.goto(proxy.origin + hrefA + "?tab=sessions");
    await show(page, mainSession);
    await observedSource(page, "open", stream);
    await observedSource(page, "open", scoped);
    await page.locator(".session-card").getByText(mainSession, exact).click();
    await show(page, "Main transcript fixture");
    const transcript = `${sessions}/${mainSession}/transcript`;
    const reconnect = proxy.hold(scoped, true);
    proxy.disconnect(scoped);
    await observedSource(page, "error", scoped);
    await replyWithin(reconnect.arrived, scoped);
    const from = traffic.paths.length;
    const heldSessions = proxy.hold(sessions);
    const refreshedTranscript = page.waitForResponse(
      (response) => new URL(response.url()).pathname === transcript && response.status() === 200,
    );
    const sessionRecovery = (async () => {
      await reconnect.release();
      await observedSource(page, "open", scoped, 2);
      await replyWithin(heldSessions.arrived, sessions);
      await heldSessions.release();
      await show(page, "Main transcript fixture");
    })();
    await Promise.all([sessionRecovery, refreshedTranscript]);
    expect(traffic.paths.slice(from).some((url) => url.pathname === transcript)).toBe(true);
    expect(
      (await traceAt(page)).sources.filter((event) => event.path === stream && event.kind === "open"),
    ).toHaveLength(1);
    expect(
      traffic.paths
        .slice(from)
        .filter(
          (url) => url.pathname.startsWith(taskApiA + "/") && ![sessions, transcript].includes(url.pathname),
        ),
    ).toEqual([]);
  });
}, 30_000);

test("T08 rebind clears the prior binding's focused event", async () => {
  await exercise("T08-rebound-focus", async ({ fixture, page, proxy, traffic }) => {
    const rebindTask = "fixture-rebind";
    fixture.alpha.ledger!.openTask({
      task_id: rebindTask,
      title: mark.a,
      endpoint: "local",
      depth: "targeted",
    });
    fixture.bravo.ledger!.openTask({
      task_id: rebindTask,
      title: mark.bravo,
      endpoint: "local",
      depth: "targeted",
    });
    writeFixtureFile(
      join(fixture.alpha.path, ".workbench/specs", rebindTask, "scope.md"),
      "Fixture scope.\n\n## Assumptions & Missing Inputs\n- NONE\n",
    );
    const freeze = fixture.alpha.ledger!.freezeSpec({ task_id: rebindTask, locked_test_globs: [] }).spec
      .freeze_seq!;
    await page.goto(proxy.origin + taskHref(alpha, rebindTask));
    await visible(page, mark.a);
    await observedSource(page, "open", stream);
    await button(page, `#${freeze}`).click();
    const events = taskPath(alpha, rebindTask) + "/events";
    await page.locator(".event-list").waitFor();
    expect(
      traffic.paths.some((url) => url.pathname === events && url.searchParams.get("limit") === "1"),
    ).toBe(true);
    const sameBinding = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.pathname === events && url.searchParams.get("limit") === "1" && response.status() === 200;
    });
    fixture.registry(fixture.entries.filter((entry) => entry.id === alpha));
    await sameBinding;
    await page.locator(".event-list").waitFor();
    await page.locator(".event-list details[open]").getByText(`#${freeze}`, exact).waitFor();
    fixture.registry([{ ...fixture.entries[0]!, root: fixture.bravo.path }]);
    await alert(page, bindingError).waitFor();
    const from = traffic.paths.length;
    await alert(page, bindingError).getByRole("button", { name: "重试" }).click();
    await visible(page, mark.bravo);
    await settleFrames(page);
    expect(
      traffic.paths
        .slice(from)
        .filter((url) => url.pathname === events && url.searchParams.get("limit") === "1"),
    ).toEqual([]);
    expect(await page.getByText(mark.a, exact).count()).toBe(0);
  });
}, 30_000);

/** Hold the real root response so a same-binding refresh must visibly remove the old tree. */
async function revalidateBinding(
  s: Scenario,
  path: string,
  entries: Scenario["fixture"]["entries"],
  count: number,
  removed: () => Promise<void>,
) {
  const { fixture, page, proxy } = s;
  const next = proxy.holdResponses(path);
  fixture.registry(entries);
  try {
    await observedSource(page, "registry.updated", stream, count);
    await replyWithin(next.arrived, path);
    await removed();
  } finally {
    next.release();
  }
}

test("T08 restores independent Markdown positions and focus only for the current file and binding", async () => {
  await exercise("T08-restore-markdown", async (s) => {
    const { fixture, page, proxy } = s;
    const files = ["wide-a.md", "wide-b.md"] as const;
    for (const instance of [fixture.alpha, fixture.bravo]) {
      for (const file of files) {
        const content = [
          "# Fixture " + file,
          "```txt\n" + "wide-code-".repeat(160) + "\n```",
          "| Left | Right |\n| --- | --- |\n| " + "wide-cell-".repeat(160) + " | Fixture end |",
        ].join("\n\n");
        writeFixtureFile(join(instance.path, ".workbench/specs", primaryTask, file), content);
      }
    }
    await page.goto(proxy.origin + hrefA + "?tab=artifacts");
    await observedSource(page, "open", stream);
    const drawer = panel(page, "artifacts");
    const tree = drawer.getByRole("navigation", { name: "任务文件" });
    const preview = drawer.locator(".file-preview");
    const code = preview.getByRole("region", { name: "代码块", ...exact });
    const table = preview.getByRole("region", { name: "Markdown 表格", ...exact });
    const regions = [code, table];
    async function selectFile(file: string) {
      const root = tree.getByRole("button", { name: "specs/", ...exact });
      if ((await root.getAttribute("aria-expanded")) !== "true") await root.click();
      await tree.getByRole("button", { name: file, ...exact }).click();
      await preview.getByRole("heading", { name: "Fixture " + file, ...exact }).waitFor();
      await code.waitFor();
      await table.waitFor();
    }
    const positions = () => Promise.all(regions.map((region) => region.evaluate((node) => node.scrollLeft)));
    const focus = () =>
      Promise.all(regions.map((region) => region.evaluate((node) => document.activeElement === node)));

    await selectFile(files[0]);
    for (const [index, region] of regions.entries()) {
      await region.focus();
      await region.evaluate(
        (node, x) => {
          node.scrollLeft = x;
        },
        240 + index * 170,
      );
    }
    const original = await positions();
    expect(original).toEqual([240, 410]);
    expect(await focus()).toEqual([false, true]);
    await settleFrames(page);

    for (const [index, focused] of [table, code].entries()) {
      await focused.focus();
      await settleFrames(page);
      await revalidateBinding(
        s,
        detailA,
        index === 0 ? fixture.entries.filter((entry) => entry.id === alpha) : fixture.entries,
        index + 1,
        () => code.waitFor({ state: "detached" }),
      );
      await code.waitFor();
      await table.waitFor();
      await settleFrames(page);
      expect(await positions()).toEqual(original);
      expect(await focus()).toEqual(index === 0 ? [false, true] : [true, false]);
      expect(await preview.getByRole("heading", { name: "Fixture " + files[0], ...exact }).count()).toBe(1);
    }

    await selectFile(files[1]);
    expect(await positions()).toEqual([0, 0]);
    expect(await focus()).toEqual([false, false]);
    await selectFile(files[0]);
    expect(await positions()).toEqual([0, 0]);
    expect(await focus()).toEqual([false, false]);

    await table.focus();
    await table.evaluate((node) => {
      node.scrollLeft = 410;
    });
    expect(await positions()).toEqual([0, 410]);
    expect(await focus()).toEqual([false, true]);
    await settleFrames(page);
    fixture.registry([{ ...fixture.entries[0]!, root: fixture.bravo.path }]);
    await alert(page, bindingError).waitFor();
    await alert(page, bindingError).getByRole("button", { name: "重试" }).click();
    await visible(page, mark.bravo);
    await selectFile(files[0]);
    await settleFrames(page);
    expect(await positions()).toEqual([0, 0]);
    expect(await focus()).toEqual([false, false]);
  });
}, 30_000);

test("T08 restores narrow home tables only for continuously registered bindings", async () => {
  await exercise("T08-restore-home-tables", async (s) => {
    const { fixture, page, proxy } = s;
    const [a, b] = fixture.entries;
    await page.setViewportSize({ width: 375, height: 800 });
    await page.goto(proxy.origin + "/");
    await observedSource(page, "open", stream);
    const active = page.locator(".telemetry-table-frame").filter({
      has: page.locator(".telemetry-home-table").getByRole("link", { name: mark.a, ...exact }),
    });
    const other = page.locator(".telemetry-table-frame").filter({
      has: page.locator(".telemetry-home-table").getByRole("link", { name: mark.bravo, ...exact }),
    });
    const replacement = other.filter({ has: page.locator(`a[href="${hrefA}"]`) });
    const scrollActive = () =>
      active.evaluate((node) => {
        node.scrollLeft = node.scrollWidth - node.clientWidth;
        return node.scrollLeft;
      });
    const position = (table: typeof active) => table.evaluate((node) => node.scrollLeft);
    await active.waitFor();
    await other.waitFor();
    const original = await scrollActive();
    expect(original).toBeGreaterThan(0);
    await settleFrames(page);

    for (const [index, entries] of [[a!], fixture.entries].entries()) {
      await revalidateBinding(s, "/api/home", entries, index + 1, () =>
        active.waitFor({ state: "detached" }),
      );
      await active.waitFor();
      if (index === 0) await other.waitFor({ state: "detached" });
      else await other.waitFor();
      await settleFrames(page);
      expect(await position(active)).toBe(original);
      expect(new URL(page.url()).pathname).toBe("/");
    }

    await revalidateBinding(s, "/api/home", [b!], 3, () => active.waitFor({ state: "detached" }));
    await other.waitFor();
    expect(await active.count()).toBe(0);
    await revalidateBinding(s, "/api/home", fixture.entries, 4, () => other.waitFor({ state: "detached" }));
    await active.waitFor();
    await settleFrames(page);
    expect(await position(active)).toBe(0);

    expect(await scrollActive()).toBeGreaterThan(0);
    await settleFrames(page);
    await revalidateBinding(s, "/api/home", [{ ...a!, root: fixture.bravo.path }], 5, () =>
      active.waitFor({ state: "detached" }),
    );
    await replacement.waitFor();
    await settleFrames(page);
    expect(await active.count()).toBe(0);
    expect(await position(replacement)).toBe(0);
  });
}, 30_000);

test("T08 restores narrow telemetry and cost table positions on same-binding revalidation", async () => {
  await exercise("T08-restore-tables", async (s) => {
    const { fixture, page, proxy } = s;
    await page.setViewportSize({ width: 375, height: 800 });
    await page.goto(proxy.origin + overviewHref);
    await observedSource(page, "open", stream);
    const active = page.locator(".telemetry-table-frame").filter({
      has: page.locator(".telemetry-workspace-table"),
    });
    await active.waitFor();
    await button(page, "归档账本").click();
    const archived = page.locator(".telemetry-table-frame").filter({
      has: page.getByRole("columnheader", { name: "历史取证", ...exact }),
    });
    await archived.waitFor();
    const original = await active.evaluate((node) => {
      node.scrollLeft = 70;
      return node.scrollLeft;
    });
    expect(original).toBeGreaterThan(0);
    await settleFrames(page);
    await revalidateBinding(
      s,
      overview,
      fixture.entries.filter((entry) => entry.id === alpha),
      1,
      () => active.waitFor({ state: "detached" }),
    );
    await active.waitFor();
    await archived.waitFor();
    await settleFrames(page);
    expect(await active.evaluate((node) => node.scrollLeft)).toBe(original);

    // The historical fixture may not contain cost buckets. Supply a legal synthetic bucket
    // on the real cost endpoint to exercise its scrolling table independently of archive age.
    proxy.rewrite(
      api + "/cost?days=all",
      rewrite<InstanceCost>((report) => {
        report.by_model = { "Fixture cost model": null };
      }),
    );
    await link(page, costHref).click();
    await button(page, "全部").click();
    const model = page.getByRole("region", { name: "按模型", ...exact });
    await model.waitFor();
    await model.focus();
    const offset = await model.evaluate((node) => {
      node.scrollLeft = 160;
      return node.scrollLeft;
    });
    expect(offset).toBeGreaterThan(0);
    expect(await model.evaluate((node) => document.activeElement === node)).toBe(true);
    await settleFrames(page);
    await revalidateBinding(s, overview, fixture.entries, 2, () => model.waitFor({ state: "detached" }));
    await model.waitFor();
    await settleFrames(page);
    expect(await model.evaluate((node) => node.scrollLeft)).toBe(offset);
    expect(await model.evaluate((node) => document.activeElement === node)).toBe(true);
    expect(await button(page, "全部").getAttribute("aria-pressed")).toBe("true");
  });
}, 30_000);

test("T08 restores native archive and nested workflow details only on their verified binding", async () => {
  await exercise(
    "T08-restore-details",
    async (s) => {
      const { fixture, page, proxy } = s;
      seedBrowserFamily(fixture);
      seedFamilyEvidence(fixture);
      seedBrowserGates(fixture.bravo);
      for (const instance of [fixture.alpha, fixture.bravo]) {
        const ledger = instance.ledger!;
        ledger.openTask({
          task_id: "fixture-child",
          title: "Fixture child",
          endpoint: "local",
          depth: "targeted",
        });
        ledger.db.query("UPDATE tasks SET parent_task_id=? WHERE task_id=?").run(gatesTask, "fixture-child");
      }
      // Keep the full archive tall enough to exceed the root-only viewport during revalidation.
      for (let i = 0; i < 12; i++) {
        const id = `fixture-scroll-archive-${i}`;
        fixture.alpha.ledger!.openTask({
          task_id: id,
          title: `Fixture scroll archive ${i}`,
          endpoint: "local",
          depth: "targeted",
        });
        fixture.alpha.ledger!.cancelTask({ task_id: id, reason: "Fixture terminal task" });
      }
      await page.goto(proxy.origin + overviewHref);
      await observedSource(page, "open", stream);
      await button(page, "归档账本").click();
      const archived = page
        .getByRole("row")
        .filter({ has: page.locator(`a.telemetry-task-title[href="${taskHref(alpha, archiveTask)}"]`) });
      const archiveHistory = archived.locator(".archive-history");
      await archiveHistory.locator(":scope > summary").click();
      await archiveHistory.locator(".history-receipt").first().waitFor();
      const archivePath = api + "/archived?limit=20&cursor=0";
      const originalPosition = await page.evaluate(() => {
        window.scrollTo(0, document.documentElement.scrollHeight);
        return window.scrollY;
      });
      expect(originalPosition).toBeGreaterThan(0);
      const archiveDelay = proxy.holdResponses(archivePath);
      try {
        await revalidateBinding(
          s,
          overview,
          fixture.entries.filter((entry) => entry.id === alpha),
          1,
          () => archiveHistory.waitFor({ state: "detached" }),
        );
        await replyWithin(archiveDelay.arrived, archivePath);
        await page.getByRole("searchbox", { name: "搜索归档任务" }).waitFor();
        await settleFrames(page);
        expect(
          await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight),
        ).toBeLessThan(originalPosition);
        expect(await page.evaluate(() => window.scrollY)).toBeLessThan(originalPosition);
      } finally {
        archiveDelay.release();
      }
      await archiveHistory.locator(".history-receipt").first().waitFor();
      expect(await archiveHistory.getAttribute("open")).not.toBeNull();
      await page.waitForFunction((y) => window.scrollY === y, originalPosition);

      const cancelledDelay = proxy.holdResponses(archivePath);
      try {
        await revalidateBinding(s, overview, fixture.entries, 2, () =>
          archiveHistory.waitFor({ state: "detached" }),
        );
        await replyWithin(cancelledDelay.arrived, archivePath);
        await page.getByRole("searchbox", { name: "搜索归档任务" }).waitFor();
        await settleFrames(page);
        expect(
          await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight),
        ).toBeLessThan(originalPosition);
        // Actual keyboard input cancels pending scroll restoration while the archive is still loading.
        await page.keyboard.press("Home");
        await page.waitForFunction(() => window.scrollY === 0);
      } finally {
        cancelledDelay.release();
      }
      await archiveHistory.locator(".history-receipt").first().waitFor();
      await settleFrames(page);
      expect(await page.evaluate(() => window.scrollY)).toBe(0);
      expect(await archiveHistory.getAttribute("open")).not.toBeNull();

      await link(page, taskHref(alpha, gatesTask)).click();
      const relations = page.locator(".pipeline-relations details");
      const readiness = page
        .locator(".pipeline-readiness-detail")
        .filter({ has: page.getByText("就绪详情", exact) });
      const record = readiness.locator("details").first();
      const otherRecord = readiness.locator("details").nth(1);
      await relations.locator(":scope > summary").click();
      await relations.getByText("Fixture child", { exact: false }).waitFor();
      await readiness.locator(":scope > summary").click();
      await record.locator(":scope > summary").click();
      await record.locator(".pipeline-json").waitFor();
      expect(await otherRecord.getAttribute("open")).toBeNull();
      const originalRecord = await record.locator(".pipeline-json").textContent();
      const workflow = taskPath(alpha, gatesTask) + "/workflow";
      await revalidateBinding(
        s,
        workflow,
        fixture.entries.filter((entry) => entry.id === alpha),
        3,
        () => readiness.waitFor({ state: "detached" }),
      );
      await relations.getByText("Fixture child", { exact: false }).waitFor();
      await record.locator(".pipeline-json").waitFor();
      expect(await record.locator(".pipeline-json").textContent()).toBe(originalRecord);
      for (const details of [relations, readiness, record])
        expect(await details.getAttribute("open")).not.toBeNull();
      expect(await otherRecord.getAttribute("open")).toBeNull();

      fixture.registry([{ ...fixture.entries[0]!, root: fixture.bravo.path }]);
      await alert(page, bindingError).waitFor();
      await alert(page, bindingError).getByRole("button", { name: "重试" }).click();
      await readiness.waitFor();
      for (const details of [relations, readiness, record, otherRecord])
        expect(await details.getAttribute("open")).toBeNull();
    },
    true,
  );
}, 30_000);

test("T08 restores the long patch position and focused browsing context on the same binding", async () => {
  await exercise(
    "T08-restore-patch",
    async (s) => {
      const { fixture, page, proxy } = s;
      seedLongPanels(fixture);
      seedLongPanels({ ...fixture, alpha: fixture.bravo });
      await page.goto(proxy.origin + hrefA + "?tab=changes");
      await observedSource(page, "open", stream);
      const search = page.getByRole("searchbox", { name: "搜索文件", ...exact });
      const tree = page.getByRole("navigation", { name: "变更文件目录", ...exact });
      await tree.getByText("fixtures", exact).click();
      await search.fill(lastChange);
      const file = tree.getByRole("button", { name: new RegExp(lastChange) });
      await file.click();
      await button(page, "Split").click();
      const patch = page.getByRole("region", { name: "文件补丁", ...exact });
      await patch.getByText(finalDiff).waitFor();
      await patch.focus();
      const position = await patch.evaluate((node) => {
        node.scrollLeft = 320;
        window.scrollTo(0, 1000);
        return { x: node.scrollLeft, y: window.scrollY };
      });
      expect(position.x).toBeGreaterThan(0);
      expect(position.y).toBeGreaterThan(0);
      await settleFrames(page);
      await revalidateBinding(
        s,
        detailA,
        fixture.entries.filter((entry) => entry.id === alpha),
        1,
        () => patch.waitFor({ state: "detached" }),
      );
      await patch.getByText(finalDiff).waitFor();
      await settleFrames(page);
      expect(
        await patch.evaluate((node) => ({
          x: node.scrollLeft,
          y: window.scrollY,
          focused: document.activeElement === node,
        })),
      ).toEqual({ ...position, focused: true });
      expect(await search.inputValue()).toBe(lastChange);
      expect(await button(page, "Split").getAttribute("aria-pressed")).toBe("true");
      expect(new URL(page.url()).searchParams.get("tab")).toBe("changes");

      fixture.registry([{ ...fixture.entries[0]!, root: fixture.bravo.path }]);
      await alert(page, bindingError).waitFor();
      await alert(page, bindingError).getByRole("button", { name: "重试" }).click();
      await visible(page, mark.bravo);
      await settleFrames(page);
      await search.waitFor();
      expect(await search.inputValue()).toBe("");
      expect(await patch.count()).toBe(0);
      expect(await page.evaluate(() => window.scrollY)).toBe(0);
      await tree.getByText("fixtures", exact).click();
      await search.fill(lastChange);
      await file.click();
      await patch.getByText(finalDiff).waitFor();
      expect(await button(page, "Unified").getAttribute("aria-pressed")).toBe("true");
      expect(await patch.evaluate((node) => node.scrollLeft)).toBe(0);
    },
    true,
  );
}, 30_000);

test("T08 restores task attachment scroll position and focus after revalidation", async () => {
  await exercise(
    "T08-restore-attachments",
    async (s) => {
      const { fixture, page, proxy } = s;
      seedBrowserGates(fixture.alpha);
      await page.setViewportSize({ width: 375, height: 800 });
      const workflow = taskPath(alpha, gatesTask) + "/workflow";
      const href = taskHref(alpha, gatesTask);
      await page.goto(proxy.origin + href + "?tab=artifacts");
      await observedSource(page, "open", stream);
      const attachments = page.getByRole("region", { name: "当前仓库版本", ...exact });
      await attachments.waitFor();
      await attachments.focus();
      const offset = await attachments.evaluate((node) => {
        node.scrollLeft = 200;
        return node.scrollLeft;
      });
      expect(offset).toBeGreaterThan(0);
      expect(await attachments.evaluate((node) => document.activeElement === node)).toBe(true);
      await settleFrames(page);
      await revalidateBinding(
        s,
        workflow,
        fixture.entries.filter((entry) => entry.id === alpha),
        1,
        () => attachments.waitFor({ state: "detached" }),
      );
      await attachments.waitFor();
      await settleFrames(page);
      expect(await attachments.evaluate((node) => node.scrollLeft)).toBe(offset);
      expect(await attachments.evaluate((node) => document.activeElement === node)).toBe(true);
      expect(new URL(page.url()).searchParams.get("tab")).toBe("artifacts");
    },
    true,
  );
}, 30_000);
