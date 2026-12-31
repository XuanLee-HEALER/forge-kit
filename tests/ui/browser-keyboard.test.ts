import { expect, test } from "bun:test";
import type { Locator, Page } from "playwright-core";
import { archiveTask, primaryTask } from "./browser-content";
import { taskHref } from "./browser-fixture";
import {
  activeTitle,
  alphaApi,
  archiveTitle,
  catalogTraffic,
  closedPalette,
  exact,
  focused,
  highlightOption,
  jump,
  keyboardBrowser,
  type KeyboardTraffic,
  locationState,
  nameCatalog,
  neutral,
  noTraffic,
  offlineId,
  openArchive,
  openPalette,
  options,
  palette,
  paletteInput,
  quiet,
  requestSequence,
  shown,
  shownText,
  tab,
  tabs,
  taskApi,
  taskPath,
} from "./browser-keyboard-fixture";

const withPage = keyboardBrowser();
const overview = "/w/alpha";
const cost = overview + "/cost";
const hint = "1–5 切标签 · / 聚焦搜索 · Esc 关闭";
const groups = (page: Page) => palette(page).getByRole("group");
const group = (page: Page, name: string) => palette(page).getByRole("group", { name, ...exact });
const chosen = (page: Page) => palette(page).getByRole("option", { selected: true });

/** Observe preventDefault on the same bubbling key event Chrome delivered to the application. */
async function shortcutConsumed(page: Page, chord: string) {
  const result = page.evaluate(
    () =>
      new Promise<boolean>((resolve) => {
        const observe = (event: KeyboardEvent) => {
          if (event.key.toLowerCase() !== "k") return;
          window.removeEventListener("keydown", observe);
          queueMicrotask(() => resolve(event.defaultPrevented));
        };
        window.addEventListener("keydown", observe);
      }),
  );
  await page.keyboard.press(chord);
  expect(await result).toBe(true);
}

async function chooseBackdrop(page: Page) {
  const bounds = await palette(page).boundingBox();
  expect(bounds).not.toBeNull();
  expect(bounds!.y).toBeGreaterThan(3);
  await page.mouse.click(bounds!.x + bounds!.width / 2, bounds!.y - 3);
}

test("K01 opens on every view, preserves the active control, and closes configuration one layer at a time", async () => {
  await withPage(async (page, fixture) => {
    await page.addInitScript(() => {
      const platform = sessionStorage.getItem("keyboard-test-platform") ?? "macOS";
      Object.defineProperty(navigator, "userAgentData", { value: { platform } });
      Object.defineProperty(navigator, "userAgent", {
        value:
          platform === "macOS"
            ? "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)"
            : "Mozilla/5.0 (X11; Linux x86_64)",
      });
    });
    const banner = page.getByRole("banner");
    const archiveSearch = page.getByRole("searchbox", { name: "搜索归档任务", ...exact });
    const summary = page.getByRole("button", { name: "配置与健康", ...exact });
    await page.goto(fixture.origin + overview);
    await openArchive(page);
    await shown(archiveSearch);
    expect(await jump(page).innerText()).toContain("⌘K");
    const [barBox, buttonBox] = await Promise.all([banner.boundingBox(), jump(page).boundingBox()]);
    expect(buttonBox!.x).toBeGreaterThan(barBox!.x + barBox!.width / 2);
    const initial = await locationState(page);
    const closers = [
      () => shortcutConsumed(page, "Meta+k"),
      () => page.keyboard.press("Escape"),
      () => chooseBackdrop(page),
    ];
    for (const [index, close] of closers.entries()) {
      await archiveSearch.fill("retained archive query");
      await archiveSearch.press("Home");
      const selection = () => archiveSearch.evaluate((node: HTMLInputElement) => node.selectionStart);
      const caret = await selection();
      await shortcutConsumed(page, index === 0 ? "Meta+k" : "Control+k");
      await shown(palette(page));
      await focused(paletteInput(page));
      await page.keyboard.type("catalog");
      expect(await paletteInput(page).inputValue()).toBe("catalog");
      await close();
      await closedPalette(page);
      await focused(archiveSearch);
      expect(await archiveSearch.inputValue()).toBe("retained archive query");
      expect(await selection()).toBe(caret);
      expect(await locationState(page)).toEqual(initial);
    }

    await openPalette(page);
    await page.keyboard.type("workbench");
    expect(await paletteInput(page).inputValue()).toBe("workbench");
    await page.keyboard.press("Escape");
    await closedPalette(page);
    await focused(jump(page));
    expect(await locationState(page)).toEqual(initial);

    await summary.click();
    expect(await summary.getAttribute("aria-expanded")).toBe("true");
    await openPalette(page, "Control+k");
    await page.keyboard.press("Escape");
    await closedPalette(page);
    expect(await summary.getAttribute("aria-expanded")).toBe("true");
    await focused(summary);
    await page.keyboard.press("Escape");
    expect(await summary.getAttribute("aria-expanded")).toBe("false");
    await focused(summary);
    expect(await locationState(page)).toEqual(initial);

    for (const path of [cost, ...tabs.map(([id]) => taskPath + "?tab=" + id)]) {
      await page.goto(fixture.origin + path);
      const view = tabs.find(([id]) => path.endsWith("?tab=" + id));
      if (view) await shown(page.getByRole("tabpanel", { name: view[1], ...exact }));
      else await shown(page.getByRole("heading", { name: "成本与返工", ...exact }));
      const state = await locationState(page);
      const origins: [string | undefined, Locator][] = [
        ["Meta+k", neutral(page)],
        ["Control+k", neutral(page)],
        [undefined, jump(page)],
      ];
      for (const [chord, origin] of origins) {
        await origin.focus();
        await openPalette(page, chord);
        await page.keyboard.type("browser");
        expect(await paletteInput(page).inputValue()).toBe("browser");
        await page.keyboard.press("Escape");
        await closedPalette(page);
        await focused(origin);
        expect(await locationState(page)).toEqual(state);
      }
    }

    fixture.registry([]);
    await page.evaluate(() => sessionStorage.setItem("keyboard-test-platform", "Linux"));
    await page.goto(fixture.origin + "/");
    await shownText(page, "暂无登记工作台");
    expect(await jump(page).innerText()).toContain("Ctrl+K");
    const landing = await locationState(page);
    for (const chord of ["Meta+k", "Control+k", undefined]) {
      await neutral(page).focus();
      await openPalette(page, chord);
      await page.keyboard.type("offline");
      expect(await paletteInput(page).inputValue()).toBe("offline");
      await page.keyboard.press("Escape");
      await closedPalette(page);
      await focused(chord ? neutral(page) : jump(page));
      expect(await locationState(page)).toEqual(landing);
    }
  });
}, 45_000);

async function catalog(page: Page, task: boolean, archiveOpen: boolean) {
  await shown(group(page, "任务"));
  await shown(group(page, "工作台"));
  const names = task ? ["任务标签", "页面", "任务", "工作台"] : ["页面", "任务", "工作台"];
  expect(await groups(page).count()).toBe(names.length);
  for (const [index, name] of names.entries()) {
    const label = group(page, name);
    const first = await label.getByRole("option").first().innerText();
    expect(await groups(page).nth(index).getByRole("option").first().innerText()).toBe(first);
  }
  if (task)
    expect(await group(page, "任务标签").getByRole("option").allTextContents()).toEqual(
      tabs.map(([, name]) => name),
    );
  const tasks = await group(page, "任务").getByRole("option").allInnerTexts();
  const active = tasks.findIndex((text) => text.includes(activeTitle));
  const archived = tasks.findIndex((text) => text.includes(archiveTitle));
  expect(active).toBeGreaterThanOrEqual(0);
  if (archiveOpen) expect(archived).toBeGreaterThan(active);
  else expect(archived).toBe(-1);
  expect(tasks[active]).toContain(primaryTask);
  expect(tasks[active]).toContain("进行中");
  if (archiveOpen) {
    expect(tasks[archived]).toContain(archiveTask);
    expect(tasks[archived]).toContain("已关闭");
  }
  const pages = group(page, "页面");
  await shown(pages.getByRole("option", { name: /工作台总览/ }));
  await shown(pages.getByRole("option", { name: /成本与返工/ }));
  await shown(group(page, "工作台").getByRole("option", { name: /alpha.*当前/ }));
  await shown(group(page, "工作台").getByRole("option", { name: /Offline Fixture.*离线/ }));
  await shownText(palette(page), hint);
}

async function checkHighlight(page: Page, index: number) {
  await shown(chosen(page));
  expect(await chosen(page).count()).toBe(1);
  expect(await chosen(page).innerText()).toBe(await options(page).nth(index).innerText());
  const inScrollport = await chosen(page).evaluate((node) => {
    const bounds = node.getBoundingClientRect();
    return (
      document
        .elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2)
        ?.closest('[role="option"]') === node
    );
  });
  expect(inScrollport).toBe(true);
}

async function checkCatalogFilters(page: Page, traffic: KeyboardTraffic) {
  const filter = page.getByRole("searchbox", { name: "搜索归档任务", ...exact });
  await filter.fill("reporter");
  await shownText(page, archiveTitle);
  await quiet(page, traffic);
  const start = traffic.starts.length;
  const initial = await locationState(page);
  await openPalette(page);
  await shown(group(page, "任务"));
  await catalogTraffic(page, traffic, start);
  const filterStart = traffic.starts.length;
  for (const [query, name, result] of [
    ["rEpOrTeR", "任务", archiveTitle],
    ["R-aRcHi", "任务", archiveTask],
    ["fLiNe Fi", "工作台", "Offline Fixture"],
    ["本与返", "页面", "成本与返工"],
  ]) {
    await paletteInput(page).fill(query);
    expect(await groups(page).count()).toBe(1);
    expect(await options(page).count()).toBe(1);
    await shown(group(page, name).getByRole("option", { name: new RegExp(result) }));
  }
  await paletteInput(page).clear();
  const limit = await options(page).count();
  for (let index = 0; index < limit; index++) {
    await checkHighlight(page, index);
    if (index + 1 < limit) await page.keyboard.press("ArrowDown");
  }
  for (let index = limit - 2; index >= 0; index--) {
    await page.keyboard.press("ArrowUp");
    await checkHighlight(page, index);
  }

  await paletteInput(page).fill("unmatched-test-candidate");
  await shownText(palette(page), "没有匹配的结果。");
  expect(await options(page).count()).toBe(0);
  await page.keyboard.press("Enter");
  await shown(palette(page));
  expect(await locationState(page)).toEqual(initial);
  await paletteInput(page).fill("rEpOrTeR");
  await checkHighlight(page, 0);
  await page.keyboard.press("Escape");
  await closedPalette(page);
  await noTraffic(page, traffic, filterStart);
  expect(await filter.inputValue()).toBe("reporter");
  expect(await locationState(page)).toEqual(initial);
}

const destinations = [
  {
    from: taskPath,
    to: taskPath + "?tab=sessions",
    query: "会话",
    marker: "会话树",
    kind: "tab",
    mouse: "会话",
  },
  {
    from: overview,
    to: taskPath,
    query: "reader contract",
    marker: activeTitle,
    kind: "link",
    mouse: activeTitle,
  },
  {
    from: overview,
    to: taskHref("alpha", archiveTask),
    query: "reporter contract",
    marker: archiveTitle,
    kind: "link",
    mouse: archiveTitle + " " + archiveTask,
  },
  { from: taskPath, to: overview, query: "工作台总览", marker: "归档账本", kind: "link", mouse: "alpha" },
  { from: overview, to: cost, query: "成本与返工", marker: "成本与返工", kind: "link", mouse: "成本与返工" },
  { from: "/", to: "/w/bravo", query: "bravo", marker: activeTitle, kind: "instance", mouse: "bravo" },
  {
    from: "/",
    to: "/w/" + offlineId,
    query: "offline fixture",
    marker: "The instance root is missing.",
    kind: "instance",
    mouse: offlineId,
  },
] as const;

async function visitDestination(
  page: Page,
  origin: string,
  traffic: KeyboardTraffic,
  command: (typeof destinations)[number],
  viaKeyboard: boolean,
) {
  await page.goto(origin + command.from);
  if (command.from === overview) await shown(page.getByRole("button", { name: "归档账本", ...exact }));
  else await shownText(page, command.from === "/" ? "工作台总览" : "Spec & Freeze");
  if (command.to === taskHref("alpha", archiveTask)) await openArchive(page);
  await quiet(page, traffic);
  const state = await locationState(page);
  let start = traffic.starts.length;
  const offlineResponse =
    command.to === "/w/" + offlineId
      ? page.waitForResponse(
          (response) => new URL(response.url()).pathname === `/api/instances/${offlineId}/workspace`,
        )
      : undefined;
  if (viaKeyboard) {
    const form = page.locator("#keyboard-fixture");
    if (command.kind === "tab") {
      await page.locator("main").evaluate((main) => {
        const fixture = document.createElement("form");
        fixture.id = "keyboard-fixture";
        fixture.innerHTML = '<button type="submit">Fixture submit</button>';
        fixture.addEventListener("submit", (event) => {
          event.preventDefault();
          fixture.dataset.submitted = "true";
          fixture.dataset.submitCount = String(Number(fixture.dataset.submitCount ?? "0") + 1);
        });
        main.prepend(fixture);
      });
      await form.getByRole("button", { name: "Fixture submit", ...exact }).focus();
      await openPalette(page, "Control+k");
    } else {
      await openPalette(page);
    }
    await paletteInput(page).fill(command.query);
    await shown(chosen(page));
    if (command.kind === "instance")
      await highlightOption(
        page,
        group(page, "工作台").getByRole("option", { name: new RegExp(command.mouse, "i") }),
      );
    await catalogTraffic(page, traffic, start);
    start = traffic.starts.length;
    await page.keyboard.down("Enter");
    await closedPalette(page);
    await page.keyboard.down("Enter");
    await page.keyboard.up("Enter");
    if (command.kind === "tab") {
      expect(await form.getAttribute("data-submitted")).toBeNull();
      expect(await form.getAttribute("data-submit-count")).toBeNull();
      await focused(form.getByRole("button", { name: "Fixture submit", ...exact }));
      await page.keyboard.press("Enter");
      expect(await form.getAttribute("data-submitted")).toBe("true");
      expect(await form.getAttribute("data-submit-count")).toBe("1");
    }
    await closedPalette(page);
  } else if (command.kind === "tab") {
    await tab(page, command.mouse).click();
  } else if (command.kind === "instance") {
    await page.locator(`main a[href="${command.to}"]`).first().click();
  } else {
    await page.locator(`a[href="${command.to}"]`).first().click();
  }
  await page.waitForURL(origin + command.to);
  const content = page.locator("main");
  if (command.marker === "归档账本") await shown(page.getByRole("button", { name: "归档账本", ...exact }));
  else if (offlineResponse) {
    const response = await offlineResponse;
    expect(response.status()).toBe(503);
    const { error } = await response.json();
    await shownText(content.getByRole("alert"), error.message);
  } else await shownText(content, command.marker);
  if (command.to.includes("/tasks/")) {
    const selected = command.kind === "tab" ? "会话" : "门禁与进展";
    await shown(page.getByRole("tabpanel", { name: selected, ...exact }));
  }
  expect(await locationState(page)).toEqual({ path: command.to, history: state.history + 1 });
  await quiet(page, traffic);
  return requestSequence(traffic, start);
}

test("K02 directory grouping, mouse-equivalent execution and network boundaries", async () => {
  await withPage(async (page, fixture, traffic) => {
    nameCatalog(fixture);
    for (const path of [overview, cost, taskPath]) {
      const start = traffic.starts.length;
      await page.goto(fixture.origin + path);
      await shown(page.getByRole("banner"));
      if (path === overview) await openArchive(page);
      await quiet(page, traffic);
      const before = traffic.starts.length;
      const stable = requestSequence(traffic, start);
      expect(stable.reads).toContain(path === taskPath ? taskApi + "/workflow" : alphaApi + "/workspace");
      expect(stable.reads).not.toContain(alphaApi + "/overview");
      expect(stable.subscriptions).toEqual(["/api/events"]);
      await openPalette(page);
      await catalog(page, path === taskPath, path === overview);
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Escape");
      await closedPalette(page);
      await catalogTraffic(page, traffic, before);
      console.info(
        "Chrome K02 stable and palette",
        JSON.stringify({ path, stable, palette: traffic.starts.slice(before) }),
      );
    }

    await page.goto(fixture.origin + overview);
    await openArchive(page);
    await quiet(page, traffic);
    await checkCatalogFilters(page, traffic);
    for (const command of destinations) {
      const mouse = await visitDestination(page, fixture.origin, traffic, command, false);
      const keyboard = await visitDestination(page, fixture.origin, traffic, command, true);
      expect(keyboard).toEqual(mouse);
      console.info("Chrome K02 execute", JSON.stringify({ url: command.to, mouse, keyboard }));
    }
    // A second workbench still contains this ID and title after the active binding loses its task.
    await page.goto(fixture.origin + overview);
    await shownText(page, activeTitle);
    await quiet(page, traffic);
    await openPalette(page);
    await paletteInput(page).fill(primaryTask);
    await shown(chosen(page));
    fixture.alpha.ledger!.db.query("DELETE FROM tasks WHERE task_id=?").run(primaryTask);
    const start = traffic.starts.length;
    await page.keyboard.press("Enter");
    await closedPalette(page);
    await page.waitForURL(fixture.origin + taskPath);
    await shownText(
      page.getByRole("alert").filter({ hasText: "The task was not found" }),
      "The task was not found in this instance.",
    );
    expect(traffic.starts.slice(start).some(({ path }) => path === taskApi + "/workflow")).toBe(true);
    expect(traffic.starts.slice(start).some(({ path }) => path.includes("/bravo/"))).toBe(false);
    await page.getByRole("navigation", { name: "工作台路径" }).locator(`a[href="${overview}"]`).click();
    await page.waitForURL(fixture.origin + overview);
  });
}, 75_000);

test("IME selection protects a valid palette choice and ordinary Enter recovers after composition", async () => {
  await withPage(async (page, fixture, traffic) => {
    nameCatalog(fixture);
    await page.goto(fixture.origin + taskPath);
    await shownText(page, "Spec & Freeze");
    await quiet(page, traffic);
    await neutral(page).focus();
    await openPalette(page, "Control+k");
    await paletteInput(page).fill("会话");
    await shown(chosen(page));
    expect(await chosen(page).innerText()).toContain("会话");
    const choice = await chosen(page).innerText();
    await quiet(page, traffic);
    const initial = await locationState(page);
    const start = traffic.starts.length;
    for (const scenario of ["composing", "ended", "Process", "Unidentified"]) {
      await paletteInput(page).evaluate(async (element, signal) => {
        if (signal === "ended") {
          element.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
          element.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
        }
        element.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: signal === "Process" || signal === "Unidentified" ? signal : "Enter",
            code: "Enter",
            isComposing: signal === "composing",
            bubbles: true,
            cancelable: true,
          }),
        );
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }, scenario);
      await shown(palette(page));
      await focused(paletteInput(page));
      expect(await chosen(page).innerText()).toBe(choice);
      expect(await locationState(page)).toEqual(initial);
      await noTraffic(page, traffic, start);
    }
    await page.keyboard.press("Escape");
    await closedPalette(page);
    await focused(neutral(page));
    await openPalette(page, "Control+k");
    await paletteInput(page).fill("会话");
    expect(await chosen(page).innerText()).toBe(choice);
    await paletteInput(page).evaluate(async (element) => {
      element.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      element.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    await page.keyboard.press("Enter");
    await closedPalette(page);
    await focused(neutral(page));
    await page.waitForURL(fixture.origin + taskPath + "?tab=sessions");
    await shownText(page, "会话树");
    expect(await locationState(page)).toEqual({
      path: taskPath + "?tab=sessions",
      history: initial.history + 1,
    });
    await quiet(page, traffic);
    expect(requestSequence(traffic, start).reads.filter((path) => path.endsWith("/sessions"))).toHaveLength(
      1,
    );
  });
}, 30_000);
