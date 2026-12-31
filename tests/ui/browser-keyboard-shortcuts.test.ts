import { expect, test } from "bun:test";
import type { Locator, Page } from "playwright-core";
import { installM3Data, sameFile } from "./browser-changes-cost-fixture";
import { mainSession, primaryTask } from "./browser-content";
import {
  catalogTraffic,
  closedPalette,
  exact,
  focused,
  keyboardBrowser,
  type KeyboardTraffic,
  locationState,
  neutral,
  noTraffic,
  openArchive,
  openPalette,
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
const instanceCost = overview + "/cost";

async function activeView(page: Page, label: string, marker: string) {
  const panel = page.getByRole("tabpanel", { name: label, ...exact });
  await shownText(panel, marker);
  expect(await tab(page, label).getAttribute("aria-selected")).toBe("true");
  expect(await page.getByRole("tabpanel").count()).toBe(1);
}

/** Check one number and its mouse control from the same encoded state and with a fresh cache. */
async function checkTabParity(page: Page, origin: string, traffic: KeyboardTraffic) {
  const encoded = taskPath.replace(primaryTask, "%62" + primaryTask.slice(1));
  for (const [index, [id, label, marker, resource]] of tabs.entries()) {
    const [source, sourceLabel, sourceMarker] = index === 0 ? tabs[1] : tabs[0];
    const from = encoded + "?tab=" + source;
    const to = taskPath + "?tab=" + id;
    const results = [];
    for (const keyboard of [false, true]) {
      await page.goto(origin + from);
      await activeView(page, sourceLabel, sourceMarker);
      await quiet(page, traffic);
      const before = await locationState(page);
      expect(before.path).toBe(from);
      const start = traffic.starts.length;
      if (keyboard) {
        await neutral(page).focus();
        await page.keyboard.press(String(index + 1));
      } else {
        await tab(page, label).click();
      }
      await page.waitForURL(origin + to);
      await activeView(page, label, marker);
      await quiet(page, traffic);
      expect(await locationState(page)).toEqual({ path: to, history: before.history + 1 });
      const result = requestSequence(traffic, start);
      const childReads = result.reads.filter(
        (path) => path.startsWith(taskApi + "/") && path !== taskApi + "/workflow",
      );
      if (resource) {
        expect(childReads.map((value) => value.split("?")[0])).toEqual([taskApi + resource]);
      } else {
        expect(childReads).toEqual([]);
      }
      const scoped = id === "sessions" || id === "changes";
      expect(result.subscriptions).toEqual(scoped ? ["/api/events?instance=alpha&task=" + primaryTask] : []);
      results.push(result);
      await page.goBack();
      await page.waitForURL(origin + from);
      await activeView(page, sourceLabel, sourceMarker);
      await page.goForward();
      await page.waitForURL(origin + to);
      await activeView(page, label, marker);
      await quiet(page, traffic);
    }
    expect(results[1]).toEqual(results[0]);
    console.info("Chrome K05 Tab", JSON.stringify({ from, to, mouse: results[0], keyboard: results[1] }));
  }
}

async function checkSameTabTarget(page: Page, origin: string, traffic: KeyboardTraffic) {
  await page.goto(origin + taskPath);
  await page
    .getByRole("button", { name: /账本事件/ })
    .first()
    .click();
  await page.waitForURL(origin + taskPath + "?tab=artifacts");
  await shown(page.locator(".event-list"));
  await shown(page.getByRole("searchbox", { name: "事件全文搜索", ...exact }));
  const button = page.getByRole("button", { name: "账本事件", ...exact });
  expect(await button.getAttribute("aria-pressed")).toBe("true");
  await quiet(page, traffic);
  const state = await locationState(page);
  const start = traffic.starts.length;
  await tab(page, "文件与事件").click();
  expect(await button.getAttribute("aria-pressed")).toBe("true");
  await neutral(page).focus();
  await page.keyboard.press("4");
  expect(await button.getAttribute("aria-pressed")).toBe("true");
  await shown(page.locator(".event-list"));
  expect(await locationState(page)).toEqual(state);
  await noTraffic(page, traffic, start);
}

async function pressPhysicalCharacter(page: Page, key: string, code: string, keyCode = 0) {
  const session = await page.context().newCDPSession(page);
  try {
    const shared = { key, code, windowsVirtualKeyCode: keyCode };
    await session.send("Input.dispatchKeyEvent", { ...shared, type: "keyDown" });
    await session.send("Input.dispatchKeyEvent", { ...shared, type: "keyUp" });
  } finally {
    await session.detach();
  }
}

/** Synthetic composition events model the DOM signal produced by a native IME in Chrome. */
async function compose(locator: Locator, keys: string[]) {
  await locator.evaluate(async (element, values) => {
    element.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "候補" }));
    element.dispatchEvent(new CompositionEvent("compositionupdate", { bubbles: true, data: "選択" }));
    for (const isComposing of [true, false]) {
      for (const key of values) {
        element.dispatchEvent(
          new KeyboardEvent("keydown", { key, isComposing, cancelable: true, bubbles: true }),
        );
      }
    }
    element.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "入力" }));
    const confirmation = new KeyboardEvent("keydown", { key: "Enter", cancelable: true, bubbles: true });
    element.dispatchEvent(confirmation);
    // Let the browser finish the composition turn before exercising ordinary shortcuts.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }, keys);
}

async function checkInputGuards(page: Page, traffic: KeyboardTraffic) {
  const search = page.getByRole("searchbox", { name: "事件全文搜索", ...exact });
  const baseline = await locationState(page);
  const start = traffic.starts.length;
  await search.fill("keep:");
  await search.pressSequentially("12/");
  expect(await search.inputValue()).toBe("keep:12/");
  await focused(search);

  await page.locator("main").evaluate((main) => {
    const host = document.createElement("div");
    host.innerHTML =
      '<div id="fixture-editor" contenteditable="true"><span id="fixture-child" tabindex="0">Editable</span></div>' +
      '<textarea id="fixture-textarea"></textarea><select id="fixture-select" size="2"><option>One</option><option>Two</option></select>';
    main.prepend(host);
  });
  const editor = page.locator("#fixture-editor");
  const nested = page.locator("#fixture-child");
  const textarea = page.locator("#fixture-textarea");
  const select = page.locator("#fixture-select");
  await editor.focus();
  await page.keyboard.press("End");
  await page.keyboard.type("12/");
  expect(await editor.innerText()).toContain("12/");
  await focused(editor);
  await nested.focus();
  await focused(nested);
  await nested.evaluate((element) => {
    for (const key of ["3", "/"]) {
      element.dispatchEvent(new KeyboardEvent("keydown", { key, cancelable: true, bubbles: true }));
    }
  });
  await focused(nested);
  await textarea.pressSequentially("12/");
  expect(await textarea.inputValue()).toBe("12/");
  await focused(textarea);
  await select.selectOption("Two");
  await select.focus();
  expect(await select.inputValue()).toBe("Two");
  for (const key of ["2", "/"]) await page.keyboard.press(key);
  expect(await select.inputValue()).toBe("Two");
  await focused(select);

  const wordmark = neutral(page);
  await wordmark.focus();
  for (const modifier of ["Meta", "Control", "Alt"]) {
    for (const key of ["1", "/"]) await page.keyboard.press(modifier + "+" + key);
  }
  await page.keyboard.press("Escape");
  await focused(wordmark);
  await pressPhysicalCharacter(page, "!", "Digit1", 49);
  await pressPhysicalCharacter(page, "?", "Slash", 191);
  await focused(wordmark);
  expect(await locationState(page)).toEqual(baseline);

  await compose(wordmark, ["1", "/", "Enter", "Escape"]);
  await focused(wordmark);
  expect(await locationState(page)).toEqual(baseline);
  await openPalette(page, "Control+k");
  await compose(paletteInput(page), ["1", "ArrowDown", "/", "Enter", "Escape"]);
  await shown(palette(page));
  await page.keyboard.type("12/");
  expect(await paletteInput(page).inputValue()).toBe("12/");
  await page.keyboard.press("Enter");
  await shown(palette(page));
  expect(await locationState(page)).toEqual(baseline);
  await paletteInput(page).clear();
  const selected = palette(page).getByRole("option", { selected: true });
  const old = await selected.innerText();
  await page.keyboard.press("ArrowDown");
  expect(await selected.innerText()).not.toBe(old);
  await page.keyboard.press("Escape");
  await closedPalette(page);
  await focused(wordmark);
  expect(await locationState(page)).toEqual(baseline);
  expect(await search.inputValue()).toBe("keep:12/");
  await catalogTraffic(page, traffic, start);

  // Dispatch a real character with the wrong physical key code after composition has finished.
  await pressPhysicalCharacter(page, "/", "KeyQ", 81);
  await focused(search);
  await wordmark.focus();
  await pressPhysicalCharacter(page, "1", "KeyQ", 81);
  await activeView(page, "门禁与进展", "Spec & Freeze");
}

test("K05 numbers follow mouse tab navigation and respect native input, modifiers and composition", async () => {
  await withPage(async (page, fixture, traffic) => {
    await checkTabParity(page, fixture.origin, traffic);
    await checkSameTabTarget(page, fixture.origin, traffic);
    await checkInputGuards(page, traffic);
    await page.goto(fixture.origin + overview);
    await shown(page.getByRole("button", { name: "归档账本", ...exact }));
    await quiet(page, traffic);
    const state = await locationState(page);
    const start = traffic.starts.length;
    await neutral(page).focus();
    for (let key = 1; key <= 5; key++) await page.keyboard.press(String(key));
    await focused(neutral(page));
    await shown(page.getByRole("button", { name: "归档账本", ...exact }));
    expect(await locationState(page)).toEqual(state);
    await noTraffic(page, traffic, start);
  });
}, 75_000);

async function searchFromShortcut(page: Page, traffic: KeyboardTraffic, name: string, query: string) {
  const search = page.getByRole("searchbox", { name, ...exact });
  await shown(search);
  await quiet(page, traffic);
  const origin = neutral(page);
  const state = await locationState(page);
  await search.fill(query);
  await quiet(page, traffic);
  await origin.focus();
  const start = traffic.starts.length;
  await page.keyboard.press("/");
  await focused(search);
  expect(await search.inputValue()).toBe(query);
  expect(await locationState(page)).toEqual(state);
  await noTraffic(page, traffic, start);
}

async function noVisibleSearch(page: Page, traffic: KeyboardTraffic) {
  await quiet(page, traffic);
  const origin = neutral(page);
  await origin.focus();
  const state = await locationState(page);
  const start = traffic.starts.length;
  expect(await page.getByRole("searchbox").count()).toBe(0);
  await page.keyboard.press("/");
  await focused(origin);
  expect(await locationState(page)).toEqual(state);
  await noTraffic(page, traffic, start);
}

test("K06 slash focuses each current search without changing or submitting its query", async () => {
  await withPage(async (page, fixture, traffic) => {
    await installM3Data(page, fixture.origin);
    await page.goto(fixture.origin + overview);
    await openArchive(page);
    await searchFromShortcut(page, traffic, "搜索归档任务", "ARCHIVE");
    await openPalette(page, "Control+k");
    await page.keyboard.type(primaryTask);
    await shown(palette(page).getByRole("option", { selected: true }));
    await page.keyboard.press("Enter");
    await closedPalette(page);
    await page.waitForURL(fixture.origin + taskPath);
    await activeView(page, "门禁与进展", "Spec & Freeze");
    await neutral(page).focus();
    await page.keyboard.press("3");
    await page.waitForURL(fixture.origin + taskPath + "?tab=changes");
    await searchFromShortcut(page, traffic, "搜索文件", sameFile);

    await neutral(page).focus();
    await page.keyboard.press("2");
    await activeView(page, "会话", "会话树");
    await noVisibleSearch(page, traffic);
    await page.locator(".session-card").getByText(mainSession, exact).click();
    await shownText(page, "Main transcript fixture");
    await searchFromShortcut(page, traffic, "搜索转录", "Main transcript");

    await neutral(page).focus();
    await page.keyboard.press("4");
    await activeView(page, "文件与事件", "选择一个文件查看内容。");
    await page.getByRole("button", { name: "账本事件", ...exact }).click();
    await shown(page.locator(".event-list"));
    await searchFromShortcut(page, traffic, "事件全文搜索", "TASK_OPENED");

    await page.goto(fixture.origin + instanceCost);
    await shownText(page, "返工排行");
    await noVisibleSearch(page, traffic);
  });
}, 45_000);
