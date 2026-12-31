import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Browser, Locator, Page, Request } from "playwright-core";
import { primaryTask } from "./browser-content";
import { commit, installM3Data, sameFile, taskApi } from "./browser-changes-cost-fixture";
import { browserBuild, requestAfter, taskHref } from "./browser-fixture";
import { failureMessage, jumpButton, jumpDialog, jumpScenario, quietJump } from "./browser-jump-fixture";
import { advance, observedSource, settleFrames } from "./browser-snapshot-fixture";

const build = browserBuild();
let chrome: Browser;
beforeAll(async () => {
  await build.prepare();
  chrome = await build.launch();
}, 30_000);
afterAll(async () => {
  try {
    await chrome?.close();
  } finally {
    build.cleanup();
  }
});

const href = taskHref("alpha") + "?tab=changes";
const changes = taskApi + "/changes";
const diff = taskApi + "/diff";
const stream = "/api/events?instance=alpha&task=" + primaryTask;
const exact = { exact: true };
const button = (page: Page | Locator, name: string) => page.getByRole("button", { name, ...exact });
const file = (page: Page, path: string) =>
  page.getByRole("navigation", { name: "变更文件目录" }).getByTitle(path, exact);
const patch = (page: Page, text: string) => page.getByRole("region", { name: "文件补丁" }).getByText(text);
const note = (page: Page) => page.getByText("变更数据待刷新", exact);
const params = (request: Request) => Object.fromEntries(new URL(request.url()).searchParams);
const changeReads = (traffic: { calls: (from?: number) => string[] }, from?: number) =>
  traffic.calls(from).filter((call) => /\/(changes|diff)\?/.test(call));

async function refreshControl(page: Page) {
  const refresh = button(page.locator(".change-scope"), "刷新变更");
  await refresh.waitFor();
  expect(await refresh.isEnabled()).toBe(true);
  expect(await page.locator(".change-view-header").count()).toBe(0);
  return refresh;
}

/** Hold the next ordinary HTTP comparison reply at the public route boundary. */
async function holdList(page: Page, fail = false) {
  const arrive = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route(
    "**" + changes + "?*",
    async (route) => {
      arrive.resolve();
      await release.promise;
      if (fail) {
        await route.fulfill({
          status: 503,
          json: { error: { code: "ledger_busy", message: failureMessage, retryable: true } },
        });
      } else {
        await route.fallback();
      }
    },
    { times: 1 },
  );
  return { arrived: arrive.promise, release: release.resolve };
}

test("K07 Chrome preserves comparison and patch through panel, notices and reconnection until refresh", async () => {
  await jumpScenario(chrome, build.dist, "K07 selected", async (scenario) => {
    const { page, proxy, fixture, traffic } = scenario;
    const data = await installM3Data(page, proxy.origin);
    await page.goto(proxy.origin + href);
    const refresh = await refreshControl(page);
    await file(page, sameFile).waitFor();
    await observedSource(page, "open", stream);
    const repo = page.getByRole("combobox", { name: "仓库", ...exact });
    const single = page.getByRole("combobox", { name: "单提交", ...exact });
    const checkScope = async (
      action: () => Promise<unknown>,
      expected: Record<string, string>,
      example: string,
    ) => {
      const before = traffic.entries.length;
      const request = await requestAfter(page, changes, action);
      expect(params(request)).toEqual(expected);
      await file(page, example).waitFor();
      expect(new URL(page.url()).pathname + new URL(page.url()).search).toBe(href);
      expect(changeReads(traffic, before)).toEqual([
        "GET " + new URL(request.url()).pathname + new URL(request.url()).search,
      ]);
    };
    await checkScope(() => repo.selectOption("other"), { mode: "range", repo: "other" }, "other-only.txt");
    await checkScope(
      () => single.selectOption(commit),
      { mode: "commit", repo: "other", commit },
      "commit-only.txt",
    );
    await checkScope(
      () => button(page, "完整变更").click(),
      { mode: "range", repo: "other" },
      "other-only.txt",
    );
    await checkScope(
      () => button(page, "工作区").click(),
      { mode: "working", repo: "other" },
      "work-first.txt",
    );

    const search = page.getByRole("searchbox", { name: "搜索文件", ...exact });
    await search.fill(sameFile);
    expect(await file(page, "work-first.txt").count()).toBe(0);
    expect(params(await requestAfter(page, diff, () => file(page, sameFile).click()))).toEqual({
      mode: "working",
      repo: "other",
      path: sameFile,
    });
    await patch(page, "working first patch").waitFor();
    const selected = async (generation: string) => {
      await patch(page, `working ${generation} patch`).waitFor();
      expect(await repo.inputValue()).toBe("other");
      expect(await search.inputValue()).toBe(sameFile);
      expect(await button(page, "工作区").getAttribute("aria-pressed")).toBe("true");
      expect(await file(page, sameFile).getAttribute("aria-pressed")).toBe("true");
      expect(new URL(page.url()).pathname + new URL(page.url()).search).toBe(href);
    };

    const beforeNotices = traffic.entries.length;
    advance(fixture, fixture.alpha.path, primaryTask, "Fixture Git milestone");
    await observedSource(page, "ledger.milestone", "/api/events", 1, primaryTask);
    await note(page).waitFor();
    await selected("first");
    const verifyPanel = () =>
      quietJump(scenario, async () => {
        await jumpButton(page).click();
        await jumpDialog(page).locator("input").fill(primaryTask);
        await page.keyboard.press("ArrowDown");
        await page.keyboard.press("Escape");
        await jumpDialog(page).waitFor({ state: "hidden" });
      });
    await verifyPanel();

    const snapshot = page.waitForResponse(
      (response) => new URL(response.url()).pathname === taskApi + "/workflow",
    );
    proxy.disconnect();
    await observedSource(page, "error", "/api/events");
    await observedSource(page, "open", "/api/events", 2);
    const response = await snapshot;
    expect(response.status()).toBe(200);
    expect(await response.finished()).toBeNull();
    await verifyPanel();
    await note(page).waitFor();
    await selected("first");
    expect(changeReads(traffic, beforeNotices)).toEqual([]);
    traffic.phase("milestone and reconnect", beforeNotices);

    const failingRefresh = await holdList(page, true);
    const beforeFailure = traffic.entries.length;
    await refresh.click();
    await failingRefresh.arrived;
    await note(page).waitFor({ state: "hidden" });
    expect(changeReads(traffic, beforeFailure)).toEqual([`GET ${changes}?mode=working&repo=other`]);
    failingRefresh.release();
    const failure = page.getByRole("alert").filter({ hasText: failureMessage });
    await failure.waitFor();
    expect(await failure.textContent()).toContain("更新失败");
    expect(await button(failure, "重试").isEnabled()).toBe(true);
    await selected("first");
    traffic.phase("failed manual refresh", beforeFailure);

    data.generation = "recovered";
    const recovered = await holdList(page);
    const beforeRecovery = traffic.entries.length;
    await refresh.click();
    await recovered.arrived;
    expect(changeReads(traffic, beforeRecovery)).toEqual([`GET ${changes}?mode=working&repo=other`]);
    const listResponse = page.waitForResponse((reply) => new URL(reply.url()).pathname === changes);
    recovered.release();
    expect((await listResponse).status()).toBe(200);
    await selected("recovered");
    await failure.waitFor({ state: "hidden" });
    traffic.phase("successful manual refresh", beforeRecovery);
    expect(changeReads(traffic, beforeRecovery)).toEqual([
      `GET ${changes}?mode=working&repo=other`,
      `GET ${diff}?mode=working&repo=other&path=${sameFile}`,
    ]);
  });
}, 35_000);

test("K07 Chrome refresh remains available during a pending initial comparison and after failure", async () => {
  await jumpScenario(chrome, build.dist, "K07 initially pending", async ({ page, proxy, traffic }) => {
    await installM3Data(page, proxy.origin);
    const initial = await holdList(page);
    await page.goto(proxy.origin + href);
    await initial.arrived;
    const refresh = await refreshControl(page);
    expect(await page.getByRole("combobox", { name: "仓库", ...exact }).count()).toBe(0);
    const failing = await holdList(page, true);
    const before = traffic.entries.length;
    const request = await requestAfter(page, changes, () => refresh.click());
    expect(params(request)).toEqual({ mode: "range" });
    await failing.arrived;
    failing.release();
    const failure = page.getByRole("alert").filter({ hasText: failureMessage });
    await failure.waitFor();
    expect(await failure.textContent()).not.toContain("更新失败");
    await refreshControl(page);
    const recovered = await requestAfter(page, changes, () => refresh.click());
    expect((await recovered.response())?.status()).toBe(200);
    await file(page, sameFile).waitFor();
    initial.release();
    await settleFrames(page);
    expect(changeReads(traffic, before)).toEqual([`GET ${changes}?mode=range`, `GET ${changes}?mode=range`]);
  });
}, 25_000);

test("K07 Chrome refresh remains available for the service's real no-repository response", async () => {
  await jumpScenario(chrome, build.dist, "K07 empty scope", async ({ page, proxy, traffic }) => {
    await page.goto(proxy.origin + href);
    const empty = page.getByText("此任务没有仓库挂载。", exact);
    await empty.waitFor();
    const refresh = await refreshControl(page);
    const before = traffic.entries.length;
    expect(await page.getByRole("combobox", { name: "仓库", ...exact }).count()).toBe(0);
    const request = await requestAfter(page, changes, () => refresh.click());
    expect(params(request)).toEqual({ mode: "range" });
    expect((await request.response())?.status()).toBe(200);
    await empty.waitFor();
    await settleFrames(page);
    expect(changeReads(traffic, before)).toEqual([`GET ${changes}?mode=range`]);
  });
}, 25_000);
