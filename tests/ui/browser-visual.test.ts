import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Browser, Locator, Page } from "playwright-core";
import { archiveTask, childSession, mainSession, primaryTask } from "./browser-content";
import { browserBuild, browserFixture, taskHref } from "./browser-fixture";
import { gatesTask, gatesTitle, longGate, seedBrowserGates } from "./browser-gate-fixture";
import { treeButton, treeSpacing } from "./browser-tree-fixture";
import { writeFixtureFile } from "./http-fixture";
import {
  endMarker,
  patchFiles,
  stageLabels,
  stageTitles,
  visualData,
  visualTitle,
  visualTreeChildren,
} from "./browser-visual-fixture";
import {
  appearances,
  boxes,
  type Evidence,
  keyboardOutline,
  pageWidth,
  ratio,
  type RGB,
  scrollToEnd,
  settled,
  textContrast,
  type Theme,
  tolerance,
} from "./browser-visual-measure";

const exact = { exact: true };
const build = browserBuild();
const output = process.env.FORGE_VISUAL_EVIDENCE_DIR;
let browser: Browser;
let fixture: ReturnType<typeof browserFixture>;
let source: { head: string; clean: boolean } | undefined;

beforeAll(async () => {
  await build.prepare();
  fixture = browserFixture(build.dist, { localGit: true });
  seedBrowserGates(fixture.alpha);
  writeFixtureFile(
    join(fixture.alpha.path, ".workbench/specs", primaryTask, "visual-guide.md"),
    "# 观测台读数\n\n```ts\n// " + "sample reading ".repeat(25) + endMarker + "\n```\n",
  );
  await fixture.start();
  browser = await build.launch();
  if (output) {
    const git = (args: string[]) => {
      const result = Bun.spawnSync(["git", ...args], { cwd: join(import.meta.dir, "../..") });
      if (result.exitCode !== 0) throw new Error("Cannot identify visual evidence source commit");
      return result.stdout.toString().trim();
    };
    source = { head: git(["rev-parse", "HEAD"]), clean: git(["status", "--porcelain"]) === "" };
    mkdirSync(join(output, "screenshots"), { recursive: true });
  }
}, 30_000);

afterAll(async () => {
  await browser?.close();
  await fixture?.close();
  build.cleanup();
});

function tag(page: Page, name: string) {
  return page.getByRole("heading", { name, ...exact });
}

async function screenshot(page: Page, theme: Theme, width: number, name: string, evidence: Evidence) {
  await page.mouse.move(width - 1, 0);
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    window.scrollTo(0, 0);
  });
  await settled(page);
  const rendered = await page.locator("body").innerText();
  expect(rendered.includes(fixture.alpha.path) || rendered.includes(fixture.bravo.path)).toBe(false);
  expect(rendered).not.toMatch(/\/(?:Users|home|private|var\/folders|tmp)\//);
  if (!output) return;
  const nameOnDisk = `${name}-${theme}-${width}.png`;
  await page.screenshot({ path: join(output, "screenshots", nameOnDisk), fullPage: true });
  (evidence.screenshots as string[]).push(nameOnDisk);
}

function saturation([r, g, b]: RGB) {
  return Math.max(r, g, b) - Math.min(r, g, b);
}

function isGreen([r, g, b]: RGB) {
  return g > r && g > b;
}

function isRed([r, g, b]: RGB) {
  return r > g && r > b;
}

function palette(theme: Theme, sample: RGB, targets: RGB[]) {
  const delta = Math.min(
    ...targets.map((target) => Math.max(...target.map((v, i) => Math.abs(v - sample[i])))),
  );
  expect(delta).toBeLessThanOrEqual(20);
  if (theme === "dark") expect(saturation(sample)).toBeLessThanOrEqual(27);
}

async function topBar(
  page: Page,
  theme: Theme,
  narrow: boolean,
  current: string | null,
  evidence: Evidence,
  name: string,
) {
  const bar = page.getByRole("banner");
  const selectors = [
    ".wordmark",
    ".breadcrumbs",
    ".connection",
    ".freshness-status",
    ".theme-toggle",
    ".quick-jump-trigger",
  ];
  await bar.getByRole("status", { name: "实时连接", ...exact }).waitFor();
  const controls = Object.fromEntries(
    await Promise.all(
      selectors.map(async (selector) => {
        const node = bar.locator(selector);
        await node.waitFor();
        const [box] = await boxes(node);
        return [selector, box] as const;
      }),
    ),
  );
  const [bounds] = await boxes(bar);
  evidence[name + "Boxes"] = { bar: bounds, controls };
  const values = Object.values(controls);
  for (const [index, box] of values.entries()) {
    expect(box.x).toBeGreaterThanOrEqual(bounds.x);
    expect(box.x + box.width).toBeLessThanOrEqual(bounds.x + bounds.width + tolerance);
    expect(box.y).toBeGreaterThanOrEqual(bounds.y);
    expect(box.y + box.height).toBeLessThanOrEqual(bounds.y + bounds.height + tolerance);
    expect(box.width).toBeGreaterThan(0);
    expect(box.height).toBeGreaterThan(0);
    for (const other of values.slice(index + 1)) {
      const x = Math.min(box.x + box.width, other.x + other.width) - Math.max(box.x, other.x);
      const y = Math.min(box.y + box.height, other.y + other.height) - Math.max(box.y, other.y);
      expect(Math.min(x, y)).toBeLessThanOrEqual(tolerance);
    }
  }
  if (!narrow) {
    expect(bounds.height).toBeGreaterThanOrEqual(47.5);
    expect(bounds.height).toBeLessThanOrEqual(52.5);
    const centers = values.map(({ y, height }) => y + height / 2);
    expect(Math.max(...centers) - Math.min(...centers)).toBeLessThanOrEqual(2);
  }
  const [barStyle] = await appearances(bar);
  const [body] = await appearances(page.locator("body"));
  evidence[name + "Surfaces"] = { bar: barStyle, body };
  expect(barStyle.bottom).toBe(1);
  if (theme === "light") {
    palette(theme, barStyle.background, [
      [250, 250, 250],
      [255, 255, 255],
    ]);
    expect(Math.max(...barStyle.foreground)).toBeLessThan(120);
  } else {
    palette(theme, barStyle.background, [
      [10, 10, 10],
      [17, 17, 17],
      [26, 26, 26],
    ]);
    palette(theme, body.background, [[10, 10, 10]]);
  }
  if (current) {
    const active = bar.locator("a[aria-current=page]");
    expect(await active.innerText()).toBe(current);
    expect(await active.getAttribute("aria-current")).toBe("page");
    const [style] = await textContrast(active, evidence, name + "CurrentNav");
    expect(style.bottom <= 2 && ratio(style.background, style.parent) <= 1.35).toBe(true);
  } else {
    expect(await bar.locator("a[aria-current=page]").count()).toBe(1);
  }
  const link = bar.locator(".wordmark");
  const [defaultStyle] = await textContrast(link, evidence, name + "NavDefault");
  await link.hover();
  await settled(page);
  const [hoverStyle] = await textContrast(link, evidence, name + "NavHover");
  expect([hoverStyle.color, hoverStyle.fill]).not.toEqual([defaultStyle.color, defaultStyle.fill]);
  expect(ratio(hoverStyle.background, defaultStyle.background)).toBeLessThan(1.35);
  await page.mouse.move((page.viewportSize()?.width ?? 1) - 1, 0);
  await textContrast(
    bar.locator(".breadcrumbs a, .theme-toggle, .freshness-status"),
    evidence,
    name + "Controls",
  );
  const interactive = await appearances(bar.locator(".theme-toggle, .quick-jump-trigger"));
  evidence[name + "ControlBoundaries"] = interactive.map(({ bottomColor, parent }) =>
    ratio(bottomColor, parent),
  );
  for (const { bottom, bottomColor, parent } of interactive) {
    expect(bottom).toBeGreaterThanOrEqual(1);
    expect(ratio(bottomColor, parent)).toBeGreaterThanOrEqual(3);
  }
  const [content] = await appearances(
    page.locator(".telemetry-panel, .surface, .pipeline-nav button").first(),
  );
  evidence[name + "Content"] = content;
  palette(theme, content.background, theme === "light" ? [[255, 255, 255]] : [[17, 17, 17]]);
  const [dot] = await appearances(bar.locator(".connection i"));
  evidence[name + "Connection"] = { ...dot, contrast: ratio(dot.background, dot.parent) };
  expect(ratio(dot.background, dot.parent)).toBeGreaterThanOrEqual(3);
  await pageWidth(page, evidence, name + "Width");
}

/** For a compact table, prove its last column fits or is reachable in its own scrollport. */
async function archiveVisibility(page: Page, evidence: Evidence, label: string) {
  const frame = page.locator(".telemetry-table-frame").last();
  if (await frame.evaluate((node) => node.scrollWidth > node.clientWidth)) {
    await scrollToEnd(frame, evidence, label);
  } else {
    const [bounds] = await boxes(frame);
    const [end] = await boxes(frame.locator("tbody tr").first().locator("td").last());
    expect(end.x + end.width).toBeLessThanOrEqual(bounds.x + bounds.width + tolerance);
    evidence[label] = { bounds, end };
  }
}

async function checkStages(row: Locator, evidence: Evidence, key: string) {
  expect(await row.locator(".telemetry-node > .telemetry-subtle").allTextContents()).toEqual(stageTitles);
  const labels = row.locator(".telemetry-node .telemetry-signal");
  expect(await labels.allTextContents()).toEqual(stageLabels);
  const states = await textContrast(labels, evidence, key + "States");
  expect(isGreen(states[0].foreground)).toBe(true);
  expect(states[1].foreground[0]).toBeGreaterThan(states[1].foreground[1]);
  expect(states[1].foreground[1]).toBeGreaterThan(states[1].foreground[2]);
  expect(isRed(states[2].foreground)).toBe(true);
  expect(states[3].foreground[2]).toBeGreaterThan(states[3].foreground[0]);
  expect(isGreen(states[4].foreground)).toBe(false);
}

async function overview(
  page: Page,
  theme: Theme,
  width: number,
  evidence: Evidence,
  data: Awaited<ReturnType<typeof visualData>>,
) {
  const origin = fixture.origin;
  const narrow = width === 375;
  await page.goto(origin + "/");
  const activeTask = page.getByRole("link", { name: visualTitle, ...exact });
  await activeTask.waitFor();
  await topBar(page, theme, narrow, "工作台", evidence, "home");
  await checkStages(page.getByRole("row").filter({ has: activeTask }), evidence, "home");
  await screenshot(page, theme, width, "home", evidence);
  await page.goto(origin + "/w/alpha");
  await activeTask.waitFor();
  await settled(page);
  await topBar(page, theme, narrow, null, evidence, "overview");
  const [{ font, leading }] = await appearances(page.locator("body"));
  expect(font).toBe(14);
  expect(leading).toBe(21);
  const [surface] = await appearances(page.locator(".telemetry-panel").first());
  expect(surface.radius).toBeLessThanOrEqual(8);
  expect(surface.shadow).toBe("none");
  const badge = page.locator(".telemetry-health .telemetry-signal");
  expect(await badge.innerText()).toBe("unknown");
  expect(isGreen((await textContrast(badge, evidence, "doctorUnknown"))[0].foreground)).toBe(false);
  const config = page.getByRole("button", { name: "配置与健康" });
  await config.click();
  await page.getByRole("heading", { name: "Doctor issues", ...exact }).waitFor();
  await textContrast(page.locator(".telemetry-config-summary"), evidence, "doctorMetadata");
  await config.click();
  await page.locator(".breadcrumbs a").first().focus();
  await page.keyboard.press("Shift+Tab");
  const accent = await keyboardOutline(page.locator(".wordmark"), evidence, "navigationFocus");
  const row = page.getByRole("row").filter({ has: activeTask });
  const [rowStyle] = await appearances(row.locator("td").first());
  expect(rowStyle.shadow).toBe("none");
  expect(await row.evaluate((node) => getComputedStyle(node).fontFamily)).toMatch(/mono/i);
  await row.getByText(gatesTask, exact).waitFor();
  await checkStages(row, evidence, "overview");
  await textContrast(
    row.locator(".telemetry-task-id, .telemetry-subtle, .telemetry-time"),
    evidence,
    "overviewMetadata",
  );
  for (const style of await appearances(row.locator(".telemetry-mono, .telemetry-task-id"))) {
    expect(style.numeric).toContain("tabular-nums");
  }
  await page.getByRole("button", { name: "归档账本" }).click();
  const filter = page.getByRole("searchbox", { name: "搜索归档任务" });
  await filter.waitFor();
  expect((await appearances(filter))[0].radius).toBeLessThanOrEqual(6);
  const archive = page.getByRole("row").filter({ hasText: archiveTask });
  await archive.waitFor();
  const [archiveStatus] = await textContrast(
    archive.locator('.state[data-state="CLOSED"]'),
    evidence,
    "archiveStatus",
  );
  expect(isGreen(archiveStatus.foreground)).toBe(false);
  const archiveId = archive.locator(".telemetry-task-id");
  const [rest] = await textContrast(archiveId, evidence, "archiveId");
  await archive.locator("td").first().hover();
  await settled(page);
  const [hovered] = await textContrast(archiveId, evidence, "archiveHover");
  expect(hovered.background).not.toEqual(rest.background);
  expect(ratio(hovered.background, rest.background)).toBeLessThan(1.3);
  if (narrow) await archiveVisibility(page, evidence, "archiveLocalScroll");
  const attention = page.getByRole("link", { name: "校对视觉验收记录", ...exact });
  await textContrast(page.locator(".telemetry-attention li > span"), evidence, "attention");
  expect((await boxes(attention))[0].height).toBeLessThanOrEqual(60);
  await screenshot(page, theme, width, "overview", evidence);
  data.trees = true;
  await page.reload();
  await taskTreeLayout(page, theme, width, evidence);
  data.trees = false;
  await attention.click();
  await page.waitForURL(origin + taskHref("alpha", gatesTask));
  return accent;
}

/** Inspect active tree layout and archived family evidence in the paginated ledger. */
async function taskTreeLayout(page: Page, theme: Theme, width: number, evidence: Evidence) {
  const active = treeButton(page, visualTitle);
  await active.waitFor();
  const taskLink = (id: string) => page.locator(`a[href="${taskHref("alpha", id)}"]`).last();
  expect(await taskLink(visualTreeChildren.active).count()).toBe(0);
  await active.focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  await keyboardOutline(active, evidence, "treeFocusActive");
  await pageWidth(page, evidence, "treeCollapsedWidth");
  await screenshot(page, theme, width, "task-trees-collapsed", evidence);
  await active.click();
  await settled(page);
  const parent = page.getByRole("link", { name: visualTitle, ...exact });
  const familyRow = page.getByRole("row").filter({ has: parent });
  const pending = familyRow.getByText(/2 待吸收/);
  await textContrast(pending, evidence, "treePending");
  const activeChild = taskLink(visualTreeChildren.active);
  const endedChild = taskLink(visualTreeChildren.ended);
  evidence.treeActiveSpacing = await treeSpacing(parent, activeChild);
  evidence.treeEndedSpacing = await treeSpacing(parent, endedChild);
  const childRow = page.getByRole("row").filter({ has: activeChild });
  await childRow.getByText("历史取证", exact).click();
  await childRow.getByText("查看历史回执", exact).click();
  await textContrast(childRow.locator(".history-line"), evidence, "treeActiveChild");
  await page.getByRole("button", { name: "归档账本" }).click();
  const archiveChild = page.getByRole("row").filter({ has: taskLink(visualTreeChildren.archived) });
  await archiveChild.waitFor();
  await archiveChild.getByRole("link", { name: "父任务 " + archiveTask }).waitFor();
  await archiveChild.locator(".archive-history summary").click();
  await textContrast(
    archiveChild.locator(".telemetry-task-title, .history-line"),
    evidence,
    "treeArchiveChild",
  );
  for (const id of Object.values(visualTreeChildren)) await taskLink(id).click({ trial: true });
  await treeButton(page, visualTitle, true).click({ trial: true });
  if (width === 375) await archiveVisibility(page, evidence, "treeArchiveScroll");
  await pageWidth(page, evidence, "treeExpandedWidth");
  await screenshot(page, theme, width, "task-trees-expanded", evidence);
}

async function checkTab(page: Page, label: string, accent: RGB, evidence: Evidence, activate = true) {
  const selected = page.getByRole("tab", { name: label, ...exact });
  if (activate) await selected.click();
  const panel = page.getByRole("tabpanel", { name: label, ...exact });
  await panel.waitFor();
  expect(await page.getByRole("tabpanel").count()).toBe(1);
  expect(await page.getByRole("tab").count()).toBe(5);
  expect(await page.getByRole("tab", { selected: true }).count()).toBe(1);
  expect(await selected.getAttribute("aria-selected")).toBe("true");
  expect(await panel.getAttribute("id")).toBe(await selected.getAttribute("aria-controls"));
  await page.mouse.move((page.viewportSize()?.width ?? 1) - 1, 0);
  await settled(page);
  const [selection] = await textContrast(selected, evidence, "tab" + label);
  expect(ratio(accent, selection.background)).toBeGreaterThanOrEqual(3);
  const [tabList] = await appearances(page.getByRole("tablist"));
  const [peer] = await appearances(page.getByRole("tab", { selected: false }).first());
  expect(tabList.bottom).toBe(1);
  expect(selection.bottom).toBe(2);
  expect(selection.bottomColor).toEqual(selection.foreground);
  expect(selection.weight).toBeGreaterThan(peer.weight);
  expect(ratio(selection.bottomColor, selection.background)).toBeGreaterThanOrEqual(3);
  return panel;
}

async function headingScale(locator: Locator, minRem: number, maxRem: number) {
  const root = await locator
    .page()
    .locator("html")
    .evaluate((element) => parseFloat(getComputedStyle(element).fontSize));
  const [style] = await appearances(locator);
  expect(style.font).toBeGreaterThanOrEqual(minRem * root - tolerance);
  expect(style.font).toBeLessThanOrEqual(maxRem * root + tolerance);
}

async function task(page: Page, theme: Theme, width: number, accent: RGB, evidence: Evidence) {
  const title = tag(page, visualTitle);
  const matrix = page.getByRole("navigation", { name: "工作流五节点" });
  await matrix.waitFor();
  await settled(page);
  await topBar(page, theme, width === 375, visualTitle, evidence, "task");
  const header = page.locator(".pipeline-header");
  const id = header.getByText(gatesTask, exact);
  const binding = header.locator(".pipeline-bindings");
  const [idBox, heading, bindingBox, rail] = await Promise.all(
    [id, title, binding, matrix].map(async (item) => (await boxes(item))[0]),
  );
  expect(idBox.y).toBeLessThan(heading.y);
  expect(heading.y).toBeLessThan(bindingBox.y);
  expect(bindingBox.y).toBeLessThan(rail.y);
  await textContrast(title, evidence, "taskTitle");
  await textContrast(header.locator(".muted, .state, .pipeline-fact dt"), evidence, "taskMetadata");
  const sha = binding
    .locator("code")
    .filter({ hasText: /^[a-f0-9]{40}$/ })
    .first();
  expect((await appearances(sha))[0].numeric).toContain("tabular-nums");
  expect(await binding.getByText(longGate.branch, exact).first().innerText()).toBe(longGate.branch);
  await textContrast(binding, evidence, "gateSecondarySurface");
  await headingScale(title, 1.25, 1.6);
  const sections = page.locator(".pipeline-section");
  expect(await sections.locator("h2").allTextContents()).toEqual([
    "Spec & Freeze",
    "Phases & Checkpoints",
    "Review",
    "Verify",
    "Ship & Gaps",
  ]);
  const states = await textContrast(sections.locator(".state"), evidence, "matrixStates");
  expect(states.some((state) => isGreen(state.foreground))).toBe(true);
  expect(states.some((state) => isRed(state.foreground))).toBe(true);
  const panel = await checkTab(page, "门禁与进展", accent, evidence, false);
  await page.getByRole("tab", { name: "门禁与进展", ...exact }).focus();
  await page.keyboard.press("ArrowRight");
  expect(
    await keyboardOutline(page.getByRole("tab", { name: "会话", ...exact }), evidence, "tabsFocus"),
  ).toEqual(accent);
  expect(await panel.isVisible()).toBe(true);
  await screenshot(page, theme, width, "task-gates", evidence);
  const scrolled = await page.evaluate(() => {
    window.scrollTo(0, document.documentElement.scrollHeight);
    return { offset: window.scrollY, barTop: document.querySelector("header")!.getBoundingClientRect().top };
  });
  evidence.taskScroll = scrolled;
  expect(scrolled.offset).toBeGreaterThan(0);
  expect(scrolled.barTop).toBeCloseTo(-scrolled.offset, 0);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.getByRole("banner").locator(".breadcrumbs a").nth(1).click();
  await page.waitForURL(fixture.origin + "/w/alpha");
}

async function columns(left: Locator, right: Locator, narrow: boolean, evidence: Evidence, label: string) {
  const [a] = await boxes(left);
  const [b] = await boxes(right);
  evidence[label] = [a, b];
  if (narrow) expect(b.y).toBeGreaterThanOrEqual(a.y + a.height - tolerance);
  else expect(b.x).toBeGreaterThanOrEqual(a.x + a.width - tolerance);
}

async function sessions(page: Page, narrow: boolean, accent: RGB, evidence: Evidence) {
  const panel = await checkTab(page, "会话", accent, evidence);
  const card = (id: string) => panel.locator(".session-card").filter({ has: page.getByText(id, exact) });
  const main = card(mainSession);
  await main.click();
  await panel.getByText("Main transcript fixture", exact).waitFor();
  const child = card(childSession);
  await child.click();
  await panel.getByText("Child question fixture", exact).waitFor();
  expect(await child.getAttribute("aria-pressed")).toBe("true");
  expect(await main.getAttribute("aria-pressed")).toBe("false");
  expect(await panel.getByText("Main transcript fixture", exact).count()).toBe(0);
  expect(await panel.locator(".transcript-session-select code").innerText()).toBe(childSession);
  const [selected] = await textContrast(child.locator(".session-id"), evidence, "sessionSelected");
  const [cardStyle] = await appearances(child);
  expect(cardStyle.left).toBeGreaterThanOrEqual(1);
  expect(cardStyle.leftColor).toEqual(accent);
  expect(ratio(cardStyle.leftColor, selected.background)).toBeGreaterThanOrEqual(3);
  expect(ratio(cardStyle.background, cardStyle.parent)).toBeLessThan(1.35);
  expect(cardStyle.background).not.toEqual(cardStyle.parent);
  await columns(
    panel.locator(".session-sidebar"),
    panel.locator(".session-detail"),
    narrow,
    evidence,
    "sessionColumns",
  );
  await pageWidth(page, evidence, "sessionWidth");
}

async function diffView(panel: Locator, view: "unified" | "split", evidence: Evidence) {
  const table = panel.locator(`.diff-lines[data-view="${view}"]`);
  await table.waitFor();
  const line = (kind: string) =>
    table.locator(view === "split" ? `.diff-code[data-line="${kind}"]` : `[data-line="${kind}"] .diff-code`);
  const added = line("add").first();
  const removed = line("delete").first();
  expect(await added.innerText()).toMatch(/^\+\s+return readCurrentScale\(\);/);
  expect(await removed.innerText()).toMatch(/^[−-]\s+return readLegacyScale\(\);/);
  expect(await line("context").first().innerText()).toContain("export function readScale()");
  const add = await textContrast(added, evidence, view + "AddedLine");
  const del = await textContrast(removed, evidence, view + "RemovedLine");
  const [plus] = await textContrast(added.locator(".diff-sign"), evidence, view + "PlusSign");
  const [minus] = await textContrast(removed.locator(".diff-sign"), evidence, view + "MinusSign");
  expect(isGreen(plus.foreground)).toBe(true);
  expect(isRed(minus.foreground)).toBe(true);
  expect(isGreen(add[0].background)).toBe(true);
  expect(isRed(del[0].background)).toBe(true);
  expect(saturation(add[0].background)).toBeLessThanOrEqual(75);
  expect(saturation(del[0].background)).toBeLessThanOrEqual(75);
  const numbers = table.locator(".diff-number").filter({ hasText: /^\d+$/ });
  const styles = await textContrast(numbers, evidence, view + "LineNumbers");
  expect(await numbers.allTextContents()).toContain("8");
  for (const style of styles) expect(style.numeric).toContain("tabular-nums");
}

async function changes(page: Page, theme: Theme, width: number, accent: RGB, evidence: Evidence) {
  const panel = await checkTab(page, "变更", accent, evidence);
  const file = (index: number) => panel.getByTitle(patchFiles[index], exact);
  const preview = panel.getByRole("region", { name: "代码差异内容", ...exact });
  const patch = panel.getByRole("region", { name: "文件补丁", ...exact });
  const split = panel.getByRole("button", { name: "Split", ...exact });
  await panel.getByRole("button", { name: "src", ...exact }).click();
  await file(0).click();
  expect(await file(0).getAttribute("aria-pressed")).toBe("true");
  await diffView(panel, "unified", evidence);
  await columns(
    panel.locator(".change-sidebar"),
    panel.locator(".change-detail"),
    width === 375,
    evidence,
    "diffColumns",
  );
  await screenshot(page, theme, width, "task-diff", evidence);
  await split.click();
  await diffView(panel, "split", evidence);
  await split.focus();
  await page.keyboard.press("Tab");
  await settled(page);
  evidence.diffFocusGeometry = await patch.evaluate((node) => {
    const bounds = node.getBoundingClientRect();
    return {
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      viewportHeight: innerHeight,
    };
  });
  await keyboardOutline(patch, evidence, "diffFocus");
  await file(1).click();
  expect(await file(1).getAttribute("aria-pressed")).toBe("true");
  expect(await file(0).getAttribute("aria-pressed")).toBe("false");
  await preview.getByText(patchFiles[1], exact).waitFor();
  await patch.getByText(new RegExp(endMarker)).waitFor();
  await scrollToEnd(patch, evidence, "patchLocalScroll", endMarker);
  await pageWidth(page, evidence, "changesWidth");
  await sessions(page, width === 375, accent, evidence);
  const restored = await checkTab(page, "变更", accent, evidence);
  expect(await restored.getByText("Child question fixture", exact).count()).toBe(0);
  await restored.getByRole("button", { name: "src", ...exact, expanded: false }).click();
  await restored.getByTitle(patchFiles[1], exact).click();
  await restored.getByText(patchFiles[1], exact).waitFor();
  await restored.getByText(new RegExp(endMarker)).waitFor();
}

async function wideMarkdown(page: Page, narrow: boolean, accent: RGB, evidence: Evidence) {
  const panel = await checkTab(page, "文件与事件", accent, evidence);
  await panel.getByTitle("visual-guide.md", exact).click();
  const code = panel.locator(".markdown-view pre");
  await code.waitFor();
  await textContrast(code.locator("code"), evidence, "codeSecondarySurface");
  await columns(
    panel.locator(".file-columns nav"),
    panel.locator(".file-preview"),
    narrow,
    evidence,
    "fileColumns",
  );
  if (narrow) await scrollToEnd(code, evidence, "codeLocalScroll", endMarker);
  await pageWidth(page, evidence, "filesWidth");
}

async function cost(scope: Locator, evidence: Evidence, label: string, expected: string[]) {
  const metric = scope.locator(".cost-metric > strong");
  await metric.first().waitFor();
  expect(await metric.allInnerTexts()).toEqual(expected);
  const rows = await textContrast(metric, evidence, label + "Metrics");
  for (const row of rows) {
    expect(row.align).toBe("right");
    expect(row.numeric).toContain("tabular-nums");
  }
  await textContrast(
    scope.locator(".cost-metric > span, .cost-metric small"),
    evidence,
    label + "MetricLabels",
  );
  const totals = scope.getByRole("table", { name: "按角色", ...exact }).locator("tbody tr > td:nth-child(2)");
  const alignment = await totals.evaluateAll((cells) =>
    cells.map((cell) => {
      const range = document.createRange();
      range.selectNodeContents(cell);
      const glyphs = range.getBoundingClientRect();
      return {
        text: cell.textContent,
        glyphRight: glyphs.right,
        glyphWidth: glyphs.width,
        cellRight: cell.getBoundingClientRect().right,
      };
    }),
  );
  expect(alignment.length).toBeGreaterThan(1);
  expect(alignment[0].glyphWidth).toBeGreaterThan(alignment[1].glyphWidth);
  expect(Math.abs(alignment[0].glyphRight - alignment[1].glyphRight)).toBeLessThanOrEqual(tolerance);
  evidence[label + "Align"] = alignment;
  const cells = await textContrast(scope.locator(".cost-table tbody td"), evidence, label + "Table");
  for (const cell of cells) {
    expect(cell.align).toBe("right");
    expect(cell.numeric).toContain("tabular-nums");
  }
  const progress = await boxes(scope.locator("progress"));
  expect(progress.length).toBeGreaterThan(0);
  expect(Math.max(...progress.map((bar) => bar.height))).toBeLessThanOrEqual(6);
}

for (const theme of ["light", "dark"] as const) {
  for (const width of [1440, 1024, 375]) {
    test(`V01–V06 Chrome visual acceptance ${theme} ${width}`, async () => {
      const viewport = { width, height: width === 1024 ? 768 : 900 };
      const page = await browser.newPage({
        viewport,
        colorScheme: theme,
        locale: "zh-CN",
        timezoneId: "UTC",
      });
      const browserErrors: string[] = [];
      page.on("pageerror", (error) => browserErrors.push(error.name));
      page.on("console", (message) => {
        if (message.type() === "error") browserErrors.push("console");
      });
      await page.addInitScript((value) => {
        if (value === "dark" && location.protocol === "http:" && !localStorage.getItem("forge-ui-theme"))
          localStorage.setItem("forge-ui-theme", value);
      }, theme);
      page.setDefaultTimeout(4500);
      const evidence: Evidence = {
        ...source,
        browser: "Chrome " + browser.version(),
        theme,
        viewport,
        screenshots: [],
      };
      try {
        const data = await visualData(page, fixture.origin);
        const accent = await overview(page, theme, width, evidence, data);
        await task(page, theme, width, accent, evidence);
        await page.goto(fixture.origin + taskHref("alpha"));
        await changes(page, theme, width, accent, evidence);
        await wideMarkdown(page, width === 375, accent, evidence);
        const taskCost = await checkTab(page, "成本", accent, evidence);
        await cost(taskCost, evidence, "taskCost", ["1,000", "25%", "$0.0123", "1 / 1"]);
        await pageWidth(page, evidence, "taskCostWidth");
        await page
          .getByRole("banner")
          .getByRole("link", { name: "成本与返工", ...exact })
          .click();
        const instanceCost = page.locator(".cost-page");
        await cost(instanceCost, evidence, "instanceCost", ["2,000", "50%", "$0.0456", "2 / 3"]);
        await headingScale(tag(page, "成本与返工"), 1.25, 1.4);
        await topBar(page, theme, width === 375, "成本与返工", evidence, "cost");
        if (width === 375)
          await scrollToEnd(instanceCost.locator(".table-scroll").first(), evidence, "costLocalScroll");
        await screenshot(page, theme, width, "instance-cost", evidence);
        await instanceCost.getByRole("button", { name: "90 天", ...exact }).click();
        await instanceCost.getByText("完整估价不可用", exact).waitFor();
        expect(await instanceCost.locator(".cost-metric > strong").allInnerTexts()).toEqual([
          "2,000",
          "50%",
          "—",
          "3 / 5",
        ]);
        data.attention = false;
        data.doctor = "unavailable";
        data.longTitle = true;
        await page.goto(fixture.origin + "/w/alpha");
        const longTask = page.getByRole("link", { name: gatesTitle, ...exact });
        await longTask.waitFor();
        await pageWidth(page, evidence, "overviewLongTitleWidth");
        if (width === 375) {
          await page.setViewportSize({ ...viewport, width: 601 });
          await settled(page);
          const [titleBox] = await boxes(longTask);
          evidence.transition601 = { title: titleBox };
          expect(titleBox.width).toBeGreaterThanOrEqual(120);
          await pageWidth(page, evidence, "overviewTransitionWidth");
          await page.setViewportSize(viewport);
        }
        expect(await page.locator(".telemetry-attention").count()).toBe(0);
        const doctor = page.locator(".telemetry-health .telemetry-signal");
        expect(await doctor.innerText()).toBe("unavailable");
        const [unavailable] = await textContrast(doctor, evidence, "doctorUnavailable");
        expect(isGreen(unavailable.foreground)).toBe(false);
        await page.getByRole("button", { name: "配置与健康" }).click();
        await page.getByRole("heading", { name: "Doctor issues", ...exact }).waitFor();
        await page.goto(fixture.origin + "/w/bravo");
        await page.locator(".telemetry-section-heading h2").waitFor();
        const themeSelect = page.getByRole("button", { name: "显示主题" });
        await themeSelect.click();
        await page.waitForFunction(
          (current) => document.documentElement.dataset.theme === current,
          theme === "light" ? "dark" : "light",
        );
        await page.reload();
        await page.waitForFunction(
          (current) => document.documentElement.dataset.theme === current,
          theme === "light" ? "dark" : "light",
        );
        evidence.browserErrors = browserErrors;
        expect(browserErrors).toEqual([]);
        evidence.result = "pass";
      } finally {
        if (output)
          await Bun.write(
            join(output, `visual-${theme}-${width}.json`),
            JSON.stringify(evidence, null, 2) + "\n",
          );
        await page.unrouteAll({ behavior: "wait" });
        await page.close();
      }
    }, 30_000);
  }
}
