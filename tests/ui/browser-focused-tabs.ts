import { expect } from "bun:test";
import type { Page } from "playwright-core";
import { primaryTask } from "./browser-content";
import {
  type browserFixture,
  type observeBrowser,
  requestAfter,
  sessionUrl,
  taskHref,
} from "./browser-fixture";

import { advance } from "./browser-snapshot-fixture";

const tabs = [
  ["overview", "门禁与进展"],
  ["sessions", "会话"],
  ["changes", "变更"],
  ["artifacts", "文件与事件"],
  ["cost", "成本"],
] as const;
const exact = { exact: true };
const taskApi = "/api/instances/alpha/tasks/" + primaryTask;
const workflow = taskApi + "/workflow";
const shown = (locator: ReturnType<Page["locator"]>) => locator.waitFor({ state: "visible" });
const tab = (page: Page, name: string) => page.getByRole("tab", { name, ...exact });

async function assertTab(page: Page, id: string, label: string) {
  const selected = tab(page, label);
  const panel = page.getByRole("tabpanel", { name: label, ...exact });
  await shown(panel);
  await page.waitForFunction((wanted) => {
    const value = new URL(location.href).searchParams.get("tab");
    return wanted === "overview"
      ? !["sessions", "changes", "artifacts", "cost"].includes(value ?? "")
      : value === wanted;
  }, id);
  expect(await selected.getAttribute("aria-selected")).toBe("true");
  expect(await page.getByRole("tab", { selected: true }).count()).toBe(1);
  expect(await page.getByRole("tabpanel").count()).toBe(1);
  expect(await selected.getAttribute("aria-controls")).toBe(await panel.getAttribute("id"));
  expect(await panel.getAttribute("aria-labelledby")).toBe(await selected.getAttribute("id"));
  expect(await page.getByRole("tablist").locator('[role="tab"][tabindex="0"]').count()).toBe(1);
}

/** Exercise canonical tabs, invalid query values, and true browser history. */
export async function checkTabHistory(
  page: Page,
  origin: string,
  traffic: ReturnType<typeof observeBrowser>,
) {
  const url = origin + taskHref("alpha");
  for (const [id, label] of tabs) {
    await page.goto(url + "?tab=" + id);
    await assertTab(page, id, label);
    await page.reload();
    await assertTab(page, id, label);
  }
  for (const query of ["", "?tab=", "?tab=unknown"]) {
    await page.goto(url + query);
    await assertTab(page, ...tabs[0]);
  }

  const list = page.getByRole("tablist");
  expect(await list.getByRole("tab").allTextContents()).toEqual(tabs.map(([, label]) => label));
  for (const [id, label] of tabs) {
    await tab(page, label).click();
    await assertTab(page, id, label);
  }
  await tab(page, tabs[0][1]).click();
  await assertTab(page, ...tabs[0]);
  const historyStart = await page.evaluate(() => history.length);
  const requests = traffic.paths.length;
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowLeft");
  expect(
    await tab(page, tabs[1][1]).evaluate((node) => {
      const style = getComputedStyle(node);
      return (
        document.activeElement === node &&
        node.matches(":focus-visible") &&
        ((parseFloat(style.outlineWidth) > 0 && style.outlineStyle !== "none") || style.boxShadow !== "none")
      );
    }),
  ).toBe(true);
  await assertTab(page, ...tabs[0]);
  expect(taskChildren(traffic, requests)).toEqual([]);
  expect(await page.evaluate(() => history.length)).toBe(historyStart);

  await page.keyboard.press("Enter");
  await assertTab(page, ...tabs[1]);
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Space");
  await assertTab(page, ...tabs[2]);
  await tab(page, "成本").click();
  await assertTab(page, ...tabs[4]);
  await tab(page, tabs[0][1]).click();
  await page
    .getByRole("navigation", { name: "工作流五节点" })
    .getByRole("button", { name: /Review/ })
    .click();
  await assertTab(page, ...tabs[0]);
  await page
    .getByRole("button", { name: /账本事件/ })
    .first()
    .click();
  await assertTab(page, ...tabs[3]);

  const historyEnd = await page.evaluate(() => history.length);
  expect(historyEnd).toBe(historyStart + 5);
  for (const index of [0, 4, 2, 1, 0]) {
    await page.goBack();
    await assertTab(page, tabs[index][0], tabs[index][1]);
    expect(await page.evaluate(() => history.length)).toBe(historyEnd);
  }
  for (const index of [1, 2, 4, 0, 3]) {
    await page.goForward();
    await assertTab(page, tabs[index][0], tabs[index][1]);
    expect(await page.evaluate(() => history.length)).toBe(historyEnd);
  }
  console.info(
    "Browser T03 history " + JSON.stringify({ start: historyStart, end: historyEnd, back: 5, forward: 5 }),
  );
}

function taskChildren(traffic: ReturnType<typeof observeBrowser>, from = 0) {
  return traffic.paths
    .slice(from)
    .filter((url) => url.pathname.startsWith(taskApi + "/") && url.pathname !== workflow)
    .map((url) => url.pathname.slice(taskApi.length));
}

async function recordMilestone(page: Page, fixture: ReturnType<typeof browserFixture>, summary: string) {
  const cdp = await page.context().newCDPSession(page);
  const { promise, resolve } = Promise.withResolvers<string>();
  await cdp.send("Network.enable");
  cdp.on("Network.eventSourceMessageReceived", ({ eventName, data }) => {
    if (eventName === "ledger.milestone" && data.includes(primaryTask)) resolve(eventName);
  });
  try {
    await requestAfter(page, workflow, async () => {
      advance(fixture, fixture.alpha.path, primaryTask, summary);
    });
    const received = await Promise.race([promise, Bun.sleep(5000).then(() => "timed out")]);
    expect(received).toBe("ledger.milestone");
    await shown(page.getByRole("heading", { name: summary, ...exact }));
  } finally {
    await cdp.detach();
  }
}

/** Block the initial stream at the origin so task detail reads can be counted separately. */
export async function holdTabStream(page: Page) {
  const gate = Promise.withResolvers<void>();
  const health = Promise.withResolvers<void>();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Network.enable");
  cdp.on("Network.eventSourceMessageReceived", ({ eventName, data }) => {
    if (eventName === "instance.health" && data.includes('"instance_id":"alpha"')) health.resolve();
  });
  await page.route(
    (url) => url.pathname === "/api/events" && url.search === "",
    async (route) => {
      await gate.promise;
      await route.continue();
    },
    { times: 1 },
  );
  return {
    async open() {
      gate.resolve();
      try {
        await shown(page.locator('.connection[data-connection="connected"]'));
        const initialized = await Promise.race([
          health.promise.then(() => true),
          Bun.sleep(5000).then(() => false),
        ]);
        expect(initialized).toBe(true);
      } finally {
        await cdp.detach();
      }
    },
    dispose: gate.resolve,
  };
}

/** Count request starts, including canceled requests, across foreground and hidden workspaces. */
export async function checkTabRequestBoundaries(
  page: Page,
  fixture: ReturnType<typeof browserFixture>,
  traffic: ReturnType<typeof observeBrowser>,
  stream: Awaited<ReturnType<typeof holdTabStream>>,
) {
  await shown(page.getByRole("heading", { name: "Spec & Freeze", ...exact }));
  expect(traffic.paths.filter((url) => url.pathname === workflow)).toHaveLength(1);
  expect(traffic.paths.some((url) => url.pathname === "/api/events")).toBe(true);
  expect(
    [
      ...new Set(
        traffic.paths
          .filter((url) => url.pathname.startsWith("/api/"))
          .map((url) => url.pathname + url.search),
      ),
    ].sort(),
  ).toEqual(["/api/events", workflow].sort());
  expect(taskChildren(traffic)).toEqual([]);
  await stream.open();
  await recordMilestone(page, fixture, "Default route milestone fixture");
  expect(taskChildren(traffic)).toEqual([]);

  const unknownStart = traffic.paths.length;
  const releaseUnknown = await holdTabStream(page);
  try {
    await page.goto(fixture.origin + taskHref("alpha") + "?tab=unrecognized");
    await assertTab(page, ...tabs[0]);
    await shown(page.getByRole("heading", { name: "Spec & Freeze", ...exact }));
    expect(traffic.paths.slice(unknownStart).filter((url) => url.pathname === workflow)).toHaveLength(1);
    expect(taskChildren(traffic, unknownStart)).toEqual([]);
  } finally {
    await releaseUnknown.open();
  }

  const sessionsStart = traffic.paths.length;
  await requestAfter(page, taskApi + "/sessions", () => tab(page, "会话").click());
  await shown(page.getByRole("heading", { name: "会话树", ...exact }));
  expect(taskChildren(traffic, sessionsStart)).toEqual(["/sessions"]);
  const session = sessionUrl("browser-main");
  await requestAfter(page, session, () =>
    page.locator(".session-card").getByText("browser-main", exact).click(),
  );
  await shown(page.getByText("Main transcript fixture", exact));
  expect(taskChildren(traffic, sessionsStart)).toEqual(["/sessions", session.slice(taskApi.length)]);

  const hideSessions = traffic.paths.length;
  await tab(page, tabs[0][1]).click();
  await shown(page.locator('.connection[data-connection="connected"]'));
  await recordMilestone(page, fixture, "Hidden workspaces milestone fixture");
  expect(taskChildren(traffic, hideSessions)).toEqual([]);
  expect(await page.locator(".session-inspector").count()).toBe(0);

  const changesStart = traffic.paths.length;
  await requestAfter(page, taskApi + "/changes", () => tab(page, "变更").click());
  await assertTab(page, ...tabs[2]);
  await shown(page.getByText("此任务没有仓库挂载。", exact));
  expect(taskChildren(traffic, changesStart)).toEqual(["/changes"]);

  const artifactsStart = traffic.paths.length;
  await requestAfter(page, taskApi + "/artifacts", () => tab(page, "文件与事件").click());
  await shown(page.getByText("选择一个文件查看内容。", exact));
  expect(taskChildren(traffic, artifactsStart)).toEqual(["/artifacts"]);
  await requestAfter(page, taskApi + "/artifact", () =>
    page
      .getByRole("navigation", { name: "任务文件", ...exact })
      .locator('[title="guide.md"]')
      .click(),
  );
  await shown(page.getByRole("heading", { name: "Heading 1", ...exact }));
  await requestAfter(page, taskApi + "/events", () =>
    page.getByRole("button", { name: "账本事件", ...exact }).click(),
  );
  await shown(page.locator(".event-list"));
  expect(taskChildren(traffic, artifactsStart)).toEqual(["/artifacts", "/artifact", "/events"]);

  const costStart = traffic.paths.length;
  await requestAfter(page, taskApi + "/cost", () => tab(page, "成本").click());
  await shown(page.locator(".cost-sections"));
  expect(taskChildren(traffic, costStart)).toEqual(["/cost"]);

  const back = traffic.paths.length;
  await tab(page, tabs[0][1]).click();
  await page
    .getByRole("navigation", { name: "工作流五节点" })
    .getByRole("button", { name: /Verify/ })
    .click();
  await assertTab(page, ...tabs[0]);
  await recordMilestone(page, fixture, "Cost left milestone fixture");
  expect(taskChildren(traffic, back)).toEqual([]);
}
