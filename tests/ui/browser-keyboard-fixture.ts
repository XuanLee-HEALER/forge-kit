import { afterAll, beforeAll, expect } from "bun:test";
import { symlinkSync } from "node:fs";
import { join } from "node:path";
import type { Browser, BrowserContextOptions, Locator, Page, Request } from "playwright-core";
import { archiveTask, primaryTask } from "./browser-content";
import { browserBuild, browserFixture, taskHref } from "./browser-fixture";
import { settleFrames } from "./browser-snapshot-fixture";

export const exact = { exact: true };
export const taskPath = taskHref("alpha");
export const alphaApi = "/api/instances/alpha";
export const taskApi = alphaApi + "/tasks/" + primaryTask;
export const activeTitle = "Index reader contract";
export const archiveTitle = "Retired reporter contract";
export const offlineId = "offline";
export const tabs = [
  ["overview", "门禁与进展", "Spec & Freeze", null],
  ["sessions", "会话", "会话树", "/sessions"],
  ["changes", "变更", "此任务没有仓库挂载。", "/changes"],
  ["artifacts", "文件与事件", "选择一个文件查看内容。", "/artifacts"],
  ["cost", "成本", "Token 明细", "/cost"],
] as const;

export const shown = (locator: Locator) => locator.waitFor({ state: "visible" });
export const jump = (page: Page) => page.getByRole("button", { name: "快速跳转", ...exact });
export const palette = (page: Page) => page.getByRole("dialog", { name: "快速跳转", ...exact });
export const paletteInput = (page: Page) => palette(page).locator("input");
export const options = (page: Page) => palette(page).getByRole("option");
export const shownText = (page: Page | Locator, text: string) => shown(page.getByText(text, exact).first());
export const tab = (page: Page, label: string) => page.getByRole("tab", { name: label, ...exact });
export const neutral = (page: Page) => page.getByRole("banner").locator(".wordmark");

export async function focused(locator: Locator) {
  expect(await locator.evaluate((node) => node === document.activeElement)).toBe(true);
}

export async function locationState(page: Page) {
  return page.evaluate(() => ({ path: location.pathname + location.search, history: history.length }));
}

/** Exercise the same public opener and focus check from each route. */
export async function openPalette(page: Page, key?: string) {
  if (key) await page.keyboard.press(key);
  else await jump(page).click();
  await shown(palette(page));
  await focused(paletteInput(page));
}

export async function closedPalette(page: Page) {
  await palette(page).waitFor({ state: "hidden" });
}

/** Register a real unavailable workbench without consulting the machine's registry. */
export function registerOffline(fixture: ReturnType<typeof browserFixture>) {
  const alias = join(fixture.alpha.path, "..", "broken-workbench-link");
  symlinkSync(join(fixture.alpha.path, "..", "missing-workbench"), alias);
  fixture.registry([
    ...fixture.entries,
    {
      ...fixture.entries[0],
      id: offlineId,
      name: "Offline Fixture",
      root: join(alias, "workbench"),
    },
  ]);
}

export function nameCatalog(fixture: ReturnType<typeof browserFixture>) {
  const update = fixture.alpha.ledger!.db.query("UPDATE tasks SET title=? WHERE task_id=?");
  update.run(activeTitle, primaryTask);
  update.run(archiveTitle, archiveTask);
  fixture.bravo.ledger!.db.query("UPDATE tasks SET title=? WHERE task_id=?").run(activeTitle, primaryTask);
  registerOffline(fixture);
}

function observeRequests(page: Page) {
  const starts: { method: string; path: string; stream: boolean }[] = [];
  const pending = new Set<Request>();
  const errors: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.origin !== new URL(page.url()).origin || !url.pathname.startsWith("/api/")) return;
    const stream = url.pathname === "/api/events";
    starts.push({ method: request.method(), path: url.pathname + url.search, stream });
    if (!stream) pending.add(request);
  });
  const finish = (request: Request) => {
    pending.delete(request);
  };
  page.on("requestfinished", finish);
  page.on("requestfailed", finish);
  page.on("pageerror", (error) => errors.push(error.name));
  return { starts, pending, errors };
}

export type KeyboardTraffic = ReturnType<typeof observeRequests>;

/** Start the real Chrome build each file uses and isolate fixture/Chrome state per run. */
export function keyboardBrowser() {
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
  return async (
    run: (page: Page, fixture: ReturnType<typeof browserFixture>, traffic: KeyboardTraffic) => Promise<void>,
    options: BrowserContextOptions = {},
  ) => {
    const fixture = browserFixture(build.dist);
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      colorScheme: "light",
      ...options,
    });
    try {
      await fixture.start();
      const page = await context.newPage();
      page.setDefaultTimeout(5000);
      if (options.colorScheme === "dark")
        await page.addInitScript(() => {
          if (location.protocol === "http:" && localStorage.getItem("forge-ui-theme") === null)
            localStorage.setItem("forge-ui-theme", "dark");
        });
      const traffic = observeRequests(page);
      await run(page, fixture, traffic);
      expect(traffic.errors).toEqual([]);
      expect(traffic.starts.every(({ method }) => method === "GET")).toBe(true);
    } finally {
      try {
        await context.close();
      } finally {
        await fixture.close();
      }
    }
  };
}

/** Let the native stream open and all its initial finite reads finish before marking a test phase. */
export async function quiet(page: Page, traffic: KeyboardTraffic) {
  await shown(page.getByRole("status", { name: "实时连接", ...exact }));
  await settleFrames(page);
  const deadline = performance.now() + 5000;
  while (traffic.pending.size > 0 && performance.now() < deadline) await settleFrames(page);
  expect(traffic.pending.size).toBe(0);
  await settleFrames(page);
}

export async function noTraffic(page: Page, traffic: KeyboardTraffic, start: number) {
  await settleFrames(page);
  expect(traffic.starts.slice(start)).toEqual([]);
}

/** Parallel HTTP reads and EventSource handoff may interleave with each other. */
export function requestSequence(traffic: KeyboardTraffic, start: number) {
  const requests = traffic.starts.slice(start);
  const reads = requests.filter(({ stream }) => !stream).map(({ path }) => path);
  const subscriptions = requests.filter(({ stream }) => stream).map(({ path }) => path);
  return { reads, subscriptions };
}

/** Open the explicitly lazy archive ledger before using its currently loaded records. */
export async function openArchive(page: Page) {
  const button = page.getByRole("button", { name: "归档账本", ...exact });
  await shown(button);
  if ((await button.getAttribute("aria-expanded")) === "false") await button.click();
  await shown(page.getByRole("searchbox", { name: "搜索归档任务", ...exact }));
}

/** Opening the global catalog may read home; selection and filtering may not fetch details. */
export async function catalogTraffic(page: Page, traffic: KeyboardTraffic, start: number) {
  await quiet(page, traffic);
  const requests = traffic.starts.slice(start);
  expect(
    requests.every(({ method, path, stream }) => method === "GET" && !stream && path === "/api/home"),
  ).toBe(true);
}

/** Move native keyboard selection to a particular matching candidate without clicking it. */
export async function highlightOption(page: Page, candidate: Locator) {
  await shown(candidate);
  const limit = await options(page).count();
  for (let index = 0; index < limit && (await candidate.getAttribute("aria-selected")) !== "true"; index++)
    await page.keyboard.press("ArrowDown");
  expect(await candidate.getAttribute("aria-selected")).toBe("true");
}
