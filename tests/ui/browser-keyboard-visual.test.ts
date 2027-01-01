import { currentVersion } from "../helpers/current-version";
import { expect, test } from "bun:test";
import { unlinkSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "playwright-core";
import { installM3Data, sameFile } from "./browser-changes-cost-fixture";
import { requestAfter } from "./browser-fixture";
import {
  closedPalette,
  exact,
  focused,
  highlightOption,
  jump,
  keyboardBrowser,
  nameCatalog,
  openArchive,
  openPalette,
  palette,
  paletteInput,
  quiet,
  shown,
  shownText,
  taskApi,
  taskPath,
} from "./browser-keyboard-fixture";
import {
  appearances,
  boxes,
  type Evidence,
  ratio,
  settled,
  type Theme,
  tolerance,
} from "./browser-visual-measure";
import { writeFixtureFile } from "./http-fixture";

const withPage = keyboardBrowser();
const refreshName = "刷新变更";
const hint = "1–5 切标签 · / 聚焦搜索 · Esc 关闭";
const kitVersion = currentVersion;

type Box = Awaited<ReturnType<typeof boxes>>[number];
const centerY = (box: Box) => box.y + box.height / 2;
const right = (box: Box) => box.x + box.width;

function assertNonOverlapping(area: Box, child: Box, siblings: Box[]) {
  expect(child.x).toBeGreaterThanOrEqual(area.x - tolerance);
  expect(right(child)).toBeLessThanOrEqual(right(area) + tolerance);
  expect(child.y).toBeGreaterThanOrEqual(area.y - tolerance);
  expect(child.y + child.height).toBeLessThanOrEqual(area.y + area.height + tolerance);
  for (const other of siblings) {
    const x = Math.min(right(child), right(other)) - Math.max(child.x, other.x);
    const y = Math.min(child.y + child.height, other.y + other.height) - Math.max(child.y, other.y);
    expect(Math.min(x, y)).toBeLessThanOrEqual(tolerance);
  }
}

async function assertUnclippedWidth(locator: Locator) {
  const { contentWidth, availableWidth } = await locator.evaluate((node) => ({
    contentWidth: node.scrollWidth,
    availableWidth: node.clientWidth,
  }));
  expect(contentWidth).toBeLessThanOrEqual(availableWidth);
}

/** Measure containment and rows of the rendered controls in their normal browse state. */
async function checkGeometry(page: Page, width: number, evidence: Evidence) {
  await page.evaluate(() => window.scrollTo(0, 0));
  await settled(page);
  const bar = page.getByRole("banner");
  const [banner] = await boxes(bar);
  const selectors = [
    ".wordmark",
    ".breadcrumbs",
    ".instance-links a",
    ".connection",
    ".freshness-status",
    'button[aria-label="重新读取"]',
    ".docs-link",
    ".theme-toggle",
    'button[aria-label="快速跳转"]',
  ];
  const chrome = await Promise.all(
    selectors.map(async (selector) => (await boxes(bar.locator(selector)))[0]),
  );
  for (const [index, box] of chrome.entries()) assertNonOverlapping(banner, box, chrome.slice(index + 1));
  const centers = chrome.map(centerY);
  const spread = Math.max(...centers) - Math.min(...centers);
  if (width === 1440) {
    expect(spread).toBeLessThanOrEqual(2);
    expect(banner.height).toBeLessThanOrEqual(56);
  } else {
    expect(spread).toBeGreaterThan(20);
  }

  const scope = page.locator(".change-scope");
  const [scopeBox] = await boxes(scope);
  const [repo] = await boxes(scope.getByRole("combobox", { name: "仓库", ...exact }));
  const [range] = await boxes(scope.getByRole("button", { name: "完整变更", ...exact }));
  const [refresh] = await boxes(scope.getByRole("button", { name: refreshName, ...exact }));
  assertNonOverlapping(scopeBox, repo, [range, refresh]);
  assertNonOverlapping(scopeBox, range, [refresh]);
  assertNonOverlapping(scopeBox, refresh, []);
  if (width === 1440) {
    expect(Math.abs(centerY(repo) - centerY(refresh))).toBeLessThanOrEqual(2);
    expect(Math.abs(centerY(range) - centerY(refresh))).toBeLessThanOrEqual(2);
    expect(right(refresh) - right(range)).toBeGreaterThan(refresh.width);
    expect(right(scopeBox) - right(refresh)).toBeLessThanOrEqual(12);
  } else {
    expect(Math.abs(centerY(repo) - centerY(refresh))).toBeGreaterThan(15);
  }
  expect(await page.locator(".change-view-header").count()).toBe(0);
  evidence.geometry = {
    banner,
    chrome,
    topBarCenterSpread: spread,
    targetDeviation: banner.height < 48 ? banner.height - 48 : Math.max(0, banner.height - 52),
    scope: { box: scopeBox, repo, range, refresh },
  };
}

async function assertWidth(page: Page, width: number) {
  const actual = await page.evaluate(() => ({
    viewport: innerWidth,
    client: document.documentElement.clientWidth,
    scroll: document.documentElement.scrollWidth,
  }));
  expect(actual.viewport).toBe(width);
  expect(actual.scroll).toBe(actual.client);
  return actual;
}

async function contrast(locator: Locator, evidence: Evidence, label: string) {
  await shown(locator.first());
  const samples = (await appearances(locator)).map(({ foreground, background, font }) => ({
    foreground,
    background,
    font,
    ratio: ratio(foreground, background),
  }));
  expect(samples.length).toBeGreaterThan(0);
  evidence[label] = samples;
  for (const sample of samples) expect(sample.ratio, label).toBeGreaterThanOrEqual(4.5);
  return samples;
}

async function checkPanel(page: Page, width: number, evidence: Evidence) {
  await openPalette(page, "Control+k");
  const panel = palette(page);
  const query = paletteInput(page);
  await settled(page);
  const [dialog] = await boxes(panel);
  expect(dialog.x).toBeGreaterThanOrEqual(0);
  expect(right(dialog)).toBeLessThanOrEqual(width + tolerance);
  expect(dialog.y + dialog.height).toBeLessThanOrEqual(page.viewportSize()!.height + tolerance);
  const hintNode = panel.getByText(hint, exact);
  const hintPaint = await hintNode.evaluate((node) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    const bounds = range.getBoundingClientRect();
    const container = node.getBoundingClientRect();
    return { left: bounds.left, right: bounds.right, min: container.left, max: container.right };
  });
  expect(hintPaint.left).toBeGreaterThanOrEqual(hintPaint.min);
  expect(hintPaint.right).toBeLessThanOrEqual(hintPaint.max);
  const viewport = await assertWidth(page, width);
  evidence.panel = { dialog, hint: hintPaint, viewport };
  const [placeholderBase] = await appearances(query);
  const [control] = await appearances(query.locator("xpath=.."));
  const outlineContrast = ratio(control.outline.color, control.parent);
  expect(placeholderBase.outline.visible).toBe(true);
  expect(control.outline.clipped).toBe(false);
  expect(control.outline.width).toBeGreaterThanOrEqual(1);
  expect(control.outline.style).not.toBe("none");
  expect(outlineContrast).toBeGreaterThanOrEqual(3);
  evidence.searchOutline = {
    color: control.outline.color,
    width: control.outline.width,
    style: control.outline.style,
    clipped: control.outline.clipped,
    inputFocused: placeholderBase.outline.visible,
    contrast: outlineContrast,
  };
  const placeholder = await query.evaluate((input, background) => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const ctx = canvas.getContext("2d")!;
    const style = getComputedStyle(input, "::placeholder");
    ctx.fillStyle = style.color;
    ctx.globalAlpha = Number(style.opacity);
    ctx.fillRect(0, 0, 1, 1);
    const paint = ctx.getImageData(0, 0, 1, 1).data;
    const alpha = paint[3] / 255;
    return background.map(
      (component, index) => paint[index] * alpha + component * (1 - alpha),
    ) as typeof background;
  }, placeholderBase.background);
  const placeholderContrast = ratio(placeholder, placeholderBase.background);
  evidence.placeholder = {
    foreground: placeholder,
    background: placeholderBase.background,
    ratio: placeholderContrast,
  };
  expect(placeholderContrast).toBeGreaterThanOrEqual(4.5);

  const selected = panel.getByRole("option", { selected: true });
  const normal = panel.getByRole("option", { name: "会话", ...exact });
  const [regular] = await contrast(normal.getByText("会话", exact), evidence, "ordinary");
  const [footer] = await contrast(hintNode, evidence, "hint");
  expect(footer.font).toBeLessThanOrEqual(regular.font);
  await contrast(panel.getByText("任务标签", exact), evidence, "group");
  await page.keyboard.press("ArrowDown");
  await shownText(selected, "会话");
  const [highlight] = await contrast(selected.getByText("会话", exact), evidence, "highlight");
  expect(highlight.background).not.toEqual(regular.background);

  const markers = [
    ["INDEX READER", "进行中", "activeTaskState"],
    ["alpha", "当前", "currentInstance"],
    ["OFFLINE FIXTURE", "离线", "offlineInstance"],
  ];
  for (const [input, text, label] of markers) {
    await query.fill(input);
    if (label.endsWith("Instance"))
      await highlightOption(
        page,
        panel.getByRole("group", { name: "工作台" }).getByRole("option").filter({ hasText: text }),
      );
    await contrast(selected.getByText(text, exact), evidence, label);
  }
  await query.fill("INDEX READER");
  await contrast(selected.getByText("browser-task · alpha", exact), evidence, "taskId");
  await contrast(query, evidence, "query");
  await query.fill("nothing will match this fixture");
  await contrast(panel.getByText("没有匹配的结果。", exact), evidence, "empty");
  await page.keyboard.press("Escape");
  await closedPalette(page);
  await openPalette(page);
  await focused(query);
  await page.keyboard.press("Escape");
  await closedPalette(page);
  await focused(jump(page));
}

for (const theme of ["light", "dark"] satisfies Theme[]) {
  for (const width of [1440, 375]) {
    test(`K08 real Chrome geometry, focus and contrast at ${width}px in ${theme} theme`, async () => {
      await withPage(
        async (page, fixture) => {
          nameCatalog(fixture);
          if (width === 375) {
            writeFixtureFile(
              join(fixture.alpha.path, ".workbench/kit-lock.json"),
              JSON.stringify({ kit_version: kitVersion, managed_files: {} }),
            );
          }
          await installM3Data(page, fixture.origin);
          await page.goto(fixture.origin + taskPath + "?tab=changes");
          await page.waitForFunction((wanted) => document.documentElement.dataset.theme === wanted, theme);
          const scope = page.locator(".change-scope");
          const repo = scope.getByRole("combobox", { name: "仓库", ...exact });
          const refresh = scope.getByRole("button", { name: refreshName, ...exact });
          await requestAfter(
            page,
            taskApi + "/changes",
            () => repo.selectOption("other"),
            (params) => params.get("repo") === "other",
          );
          await shown(page.getByRole("button", { name: /other-only.txt/ }));
          await page.getByRole("button", { name: new RegExp(sameFile) }).click();
          await shown(page.locator(".diff-code").filter({ hasText: "other range fixture patch" }));
          const navigation = page.getByRole("banner").locator(".instance-links");
          await shown(navigation);
          const evidence: Evidence = {
            chrome: page.context().browser()?.version(),
            theme,
            width,
            viewport: await assertWidth(page, width),
          };
          await checkGeometry(page, width, evidence);
          await checkPanel(page, width, evidence);
          const request = await requestAfter(
            page,
            taskApi + "/changes",
            () => refresh.click(),
            (params) => params.get("repo") === "other",
          );
          expect((await request.response())?.status()).toBe(200);
          expect(await repo.inputValue()).toBe("other");
          await shown(page.locator(".diff-code").filter({ hasText: "other range fixture patch" }));
          await assertWidth(page, width);
          evidence.refresh = {
            path: new URL(request.url()).pathname + new URL(request.url()).search,
            status: 200,
          };
          await navigation.getByRole("link", { name: "成本与返工", ...exact }).click();
          await page.waitForURL(fixture.origin + "/w/alpha/cost");
          await shown(page.getByRole("heading", { name: "成本与返工", ...exact }));
          await page
            .getByRole("navigation", { name: "工作台路径", exact: true })
            .locator('a[href="/w/alpha"]')
            .click();
          await openArchive(page);
          await shownText(page, "Retired reporter contract");
          if (width === 375) {
            const version = page.locator(".telemetry-page-heading p");
            await shown(version);
            expect(await version.innerText()).toContain(kitVersion);
            await assertUnclippedWidth(version);
          }
          await openPalette(page);
          await paletteInput(page).fill("RETIRED REPORTER");
          await contrast(
            palette(page).getByRole("option", { selected: true }).getByText("已关闭", exact),
            evidence,
            "archivedTaskState",
          );
          await page.keyboard.press("Escape");
          await closedPalette(page);
          console.info("Chrome K08", JSON.stringify(evidence));
        },
        { viewport: { width, height: 850 }, colorScheme: theme },
      );
    }, 30_000);
  }
}

test("workspace shows the full unknown version and top bar keeps docs clickable at 375px", async () => {
  await withPage(
    async (page, fixture, traffic) => {
      unlinkSync(join(fixture.alpha.path, ".workbench/kit-lock.json"));
      await page.goto(fixture.origin + "/w/alpha");
      await quiet(page, traffic);
      const bar = page.getByRole("banner");
      const version = page.locator(".telemetry-page-heading p");
      const docs = bar.getByRole("link", { name: "文档", ...exact });
      await shown(version);
      await settled(page);
      expect(await version.textContent()).toContain("版本未知");
      await assertUnclippedWidth(version);
      await assertWidth(page, 375);
      expect(await docs.getAttribute("href")).toBe("/docs/");
      await docs.click({ trial: true });
    },
    { viewport: { width: 375, height: 850 } },
  );
}, 30_000);

for (const width of [640, 930]) {
  test(`top bar keeps workbench navigation clickable at ${width}px`, async () => {
    await withPage(
      async (page, fixture, traffic) => {
        await page.goto(fixture.origin + taskPath);
        await quiet(page, traffic);
        const bar = page.getByRole("banner");
        const picker = bar.getByRole("link", { name: "Forge Observatory", ...exact });
        const overview = bar
          .getByRole("navigation", { name: "工作台路径", ...exact })
          .locator('a[href="/w/alpha"]');
        const cost = bar.getByRole("link", { name: "成本与返工", ...exact });
        const docs = bar.getByRole("link", { name: "文档", ...exact });
        const [[banner], [select], links] = await Promise.all([
          boxes(bar),
          boxes(picker),
          boxes(overview.or(cost).or(docs)),
        ]);
        expect(links).toHaveLength(3);
        assertNonOverlapping(banner, select, links);
        await docs.click({ trial: true });
        await overview.click();
        await page.waitForURL(fixture.origin + "/w/alpha");
      },
      { viewport: { width, height: 850 } },
    );
  }, 30_000);
}
