import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Browser, Locator, Page } from "playwright-core";
import { archiveTask, childSession, mainSession, primaryTask } from "./browser-content";
import { browserBuild, browserFixture, taskHref } from "./browser-fixture";
import { gatesTask, gatesTitle, longGate, seedBrowserGates } from "./browser-gate-fixture";
import { treeButton, treeSpacing, treeTarget } from "./browser-tree-fixture";
import { writeFixtureFile } from "./http-fixture";
import {
  endMarker,
  patchFiles,
  stageLabels,
  stageTitles,
  visualArchiveTitle,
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
    "#instance-select",
    ".instance-links a:first-child",
    ".instance-links a:last-child",
    ".instance-meta .state",
    ".instance-meta .mono",
    ".health > summary",
    ".connection",
    ".theme-control",
  ];
  await bar.getByText("Doctor", exact).waitFor();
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
      [10, 11, 14],
      [17, 19, 24],
      [23, 26, 33],
    ]);
    palette(theme, body.background, [[10, 11, 14]]);
  }
  if (current) {
    const active = bar.getByRole("link", { name: current, ...exact });
    expect(await active.getAttribute("aria-current")).toBe("page");
    const [style] = await textContrast(active, evidence, name + "CurrentNav");
    expect(style.bottom <= 2 && ratio(style.background, style.parent) <= 1.35).toBe(true);
  } else {
    expect(await bar.locator("a[aria-current]").count()).toBe(0);
  }
  const link = bar.getByRole("link", { name: current === "总览" ? "成本与返工" : "总览", ...exact });
  const [defaultStyle] = await textContrast(link, evidence, name + "NavDefault");
  await link.hover();
  await settled(page);
  const [hoverStyle] = await textContrast(link, evidence, name + "NavHover");
  expect([hoverStyle.color, hoverStyle.fill]).not.toEqual([defaultStyle.color, defaultStyle.fill]);
  expect(ratio(hoverStyle.background, defaultStyle.background)).toBeLessThan(1.35);
  await page.mouse.move((page.viewportSize()?.width ?? 1) - 1, 0);
  await textContrast(
    bar.locator("#instance-select, .theme-control select, .instance-meta .mono, .health summary > span"),
    evidence,
    name + "Controls",
  );
  const interactive = await appearances(bar.locator("#instance-select, .health summary, .theme-control"));
  evidence[name + "ControlBoundaries"] = interactive.map(({ bottomColor, parent }) =>
    ratio(bottomColor, parent),
  );
  for (const { bottom, bottomColor, parent } of interactive) {
    expect(bottom).toBeGreaterThanOrEqual(1);
    expect(ratio(bottomColor, parent)).toBeGreaterThanOrEqual(3);
  }
  const [content] = await appearances(page.locator(".surface").first());
  evidence[name + "Content"] = content;
  palette(theme, content.background, theme === "light" ? [[255, 255, 255]] : [[17, 19, 24]]);
  const [dot] = await appearances(bar.locator(".connection i"));
  evidence[name + "Connection"] = { ...dot, contrast: ratio(dot.background, dot.parent) };
  expect(ratio(dot.background, dot.parent)).toBeGreaterThanOrEqual(3);
  await pageWidth(page, evidence, name + "Width");
}

async function checkStages(stages: Locator, evidence: Evidence, key: string) {
  expect(await stages.locator("strong").allTextContents()).toEqual(stageTitles);
  const labels = stages.locator(".state, small:not(.muted)");
  expect((await labels.allTextContents()).map((value) => value.trim())).toEqual(stageLabels);
  await textContrast(labels, evidence, key + "States");
}

async function overview(
  page: Page,
  theme: Theme,
  width: number,
  evidence: Evidence,
  data: Awaited<ReturnType<typeof visualData>>,
) {
  const origin = fixture.origin;
  await page.goto(origin + "/w/alpha");
  const activeTask = page.getByRole("link", { name: visualTitle, ...exact });
  await activeTask.waitFor();
  await settled(page);
  const narrow = width === 375;
  await topBar(page, theme, narrow, "总览", evidence, "overview");
  const [{ font, leading }] = await appearances(page.locator("body"));
  expect(font).toBe(14);
  expect(leading).toBe(21);
  const [surface] = await appearances(page.locator(".surface").first());
  expect(surface.radius).toBe(8);
  expect(surface.shadow).toBe("none");
  await textContrast(tag(page, "工作台总览"), evidence, "overviewTitle");
  const health = page.locator(".health > summary");
  await health.click();
  const details = page.locator(".health-details");
  await details.getByText("/fixtures/workbenches/alpha", exact).waitFor();
  await details.getByText("没有可用的检查结果。", exact).waitFor();
  const [popover] = await appearances(details);
  evidence.doctorSurface = popover;
  palette(
    theme,
    popover.background,
    theme === "light"
      ? [[255, 255, 255]]
      : [
          [17, 19, 24],
          [23, 26, 33],
        ],
  );
  const badge = health.locator(".state");
  expect(await badge.getAttribute("data-state")).toBe("unknown");
  expect((await badge.innerText()).trim()).toBe("未知");
  const [unknown] = await textContrast(badge, evidence, "doctorUnknown");
  expect(isGreen(unknown.foreground)).toBe(false);
  await textContrast(details.locator(".instance-path, time"), evidence, "doctorMetadata");
  await health.click();
  await page.locator("#instance-select").focus();
  await page.keyboard.press("Shift+Tab");
  const accent = await keyboardOutline(page.locator(".wordmark"), evidence, "navigationFocus");

  const card = page.locator(".task-card").filter({ has: activeTask });
  await card.getByText(gatesTask, exact).waitFor();
  expect(await card.locator(".task-card-heading > svg").count()).toBe(0);
  await checkStages(card.locator(".stage-rail .step"), evidence, "overview");
  const footer = card.locator("footer");
  expect(await footer.textContent()).toMatch(/\d+ 项缺口.*终点.*验证深度.*最后活动/);
  const meta = footer.locator(".task-card-meta > span");
  expect(await meta.count()).toBe(4);
  const metaBoxes = await boxes(meta);
  evidence.overviewMetaBoxes = metaBoxes;
  expect(
    Math.max(...metaBoxes.map(({ y }) => y)) - Math.min(...metaBoxes.map(({ y }) => y)),
  ).toBeLessThanOrEqual(2);
  const measurements = await textContrast(meta, evidence, "overviewMetadata");
  for (const style of measurements) expect(style.font).toBeWithin(12, 13.01);
  for (const style of await appearances(footer.locator("time, code, .gap-count"))) {
    expect(style.numeric).toContain("tabular-nums");
  }
  const filter = page.getByRole("searchbox", { name: "搜索归档任务" });
  const [heading] = await boxes(tag(page, "归档任务"));
  const [input] = await boxes(filter);
  if (!narrow)
    expect(Math.abs(heading.y + heading.height / 2 - input.y - input.height / 2)).toBeLessThanOrEqual(4);
  expect((await appearances(page.locator(".search").first()))[0].radius).toBe(6);
  const archive = page.locator(".data-table tbody tr").filter({ hasText: archiveTask });
  await archive.waitFor();
  expect((await boxes(archive))[0].height).toBeLessThanOrEqual(58);
  const [archiveStatus] = await textContrast(archive.locator(".state"), evidence, "archiveStatus");
  expect(archiveStatus.radius).toBe(6);
  expect(isGreen(archiveStatus.foreground)).toBe(false);
  const archiveId = archive.locator(".mono");
  const [rest] = await textContrast(archiveId, evidence, "archiveId");
  await archive.locator("td").first().hover();
  await settled(page);
  const [hovered] = await textContrast(archiveId, evidence, "archiveHover");
  expect(hovered.background).not.toEqual(rest.background);
  expect(ratio(hovered.background, rest.background)).toBeLessThan(1.3);
  if (narrow) await scrollToEnd(page.locator(".table-scroll").last(), evidence, "archiveLocalScroll");
  const attention = page.getByRole("link", { name: /校对视觉验收记录/ });
  await textContrast(attention.locator(".attention-kind, .attention-id"), evidence, "attention");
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

/** Inspect both disclosures at the acceptance viewport and record laid-out geometry. */
async function taskTreeLayout(page: Page, theme: Theme, width: number, evidence: Evidence) {
  const active = treeButton(page, visualTitle);
  const archive = treeButton(page, visualArchiveTitle);
  await active.waitFor();
  await archive.waitFor();
  const targets = await Promise.all([treeTarget(active), treeTarget(archive)]);
  for (const [button, target, label] of [
    [active, targets[0], "Active"],
    [archive, targets[1], "Archive"],
  ] as const) {
    expect(await target.isVisible()).toBe(false);
    await textContrast(button.locator(".task-child-counts"), evidence, "treeText" + label);
    await button.focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    await keyboardOutline(button, evidence, "treeFocus" + label);
    await button.click({ trial: true });
  }
  const [pending] = await textContrast(active.getByText("2 待吸收", exact), evidence, "treePending");
  const [r, g, b] = pending.foreground;
  expect(r).toBeGreaterThan(g);
  expect(g).toBeGreaterThan(b);
  await pageWidth(page, evidence, "treeCollapsedWidth");
  await screenshot(page, theme, width, "task-trees-collapsed", evidence);
  await active.click();
  await archive.click();
  await settled(page);
  const taskLink = (id: string) => page.locator(`a[href="${taskHref("alpha", id)}"]`).first();
  const parent = page
    .locator(".task-card")
    .filter({ has: page.getByRole("link", { name: visualTitle, ...exact }) });
  const activeChild = targets[0].locator(".task-card:not(.ended-child-task)");
  const endedChild = targets[0].locator(".ended-child-task");
  const archiveChild = targets[1].locator("tr.nested-task");
  evidence.treeActiveSpacing = await treeSpacing(parent, activeChild);
  evidence.treeEndedSpacing = await treeSpacing(parent, endedChild);
  await activeChild.getByText("查看历史回执", exact).click();
  await endedChild.locator(".archive-history summary").click();
  await archiveChild.locator(".archive-history summary").click();
  evidence.treeArchiveSpacing = await treeSpacing(
    taskLink(archiveTask),
    archiveChild.locator(".archive-task-link"),
  );
  await textContrast(activeChild.locator("h3 a, .task-card-meta span"), evidence, "treeActiveChild");
  await textContrast(endedChild.locator("h3 a, .task-id, .history-line, footer"), evidence, "treeEndedChild");
  await textContrast(archiveChild.locator(".archive-task-link, .history-line"), evidence, "treeArchiveChild");
  for (const id of Object.values(visualTreeChildren)) await taskLink(id).click({ trial: true });
  for (const title of [visualTitle, visualArchiveTitle])
    await treeButton(page, title, true).click({ trial: true });
  if (width === 375)
    await scrollToEnd(page.getByRole("region", { name: "归档任务表格" }), evidence, "treeArchiveScroll");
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
  const [selection] = await textContrast(selected, evidence, "tab" + label);
  const [tabList] = await appearances(page.getByRole("tablist"));
  const [peer] = await appearances(page.getByRole("tab", { selected: false }).first());
  expect(tabList.bottom).toBe(1);
  expect(selection.bottom).toBe(2);
  expect(selection.bottomColor).toEqual(accent);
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
  const matrix = tag(page, "门禁矩阵");
  await matrix.waitFor();
  await settled(page);
  await topBar(page, theme, width === 375, null, evidence, "task");
  const header = page.locator(".task-heading");
  const [crumb, id, heading, readiness, binding, rail] = await Promise.all(
    [
      header.getByRole("link", { name: "工作台总览", ...exact }),
      header.getByText(gatesTask, exact),
      title,
      header.locator(".task-heading-title .state"),
      header.getByLabel("当前仓库版本"),
      header.getByRole("navigation", { name: "四阶段门禁进度" }),
    ].map(async (item) => (await boxes(item))[0]),
  );
  evidence.taskHeaderOrder = { crumb, id, heading, readiness, binding, rail };
  expect(crumb.y).toBeLessThan(id.y);
  expect(id.y).toBeLessThan(heading.y);
  expect(readiness.y + readiness.height).toBeLessThanOrEqual(binding.y + tolerance);
  expect(heading.y).toBeLessThan(binding.y);
  expect(binding.y).toBeLessThan(rail.y);
  await headingScale(title, 1.25, 1.4);
  await headingScale(matrix, 0.95, 1);
  await textContrast(title, evidence, "taskTitle");
  await textContrast(
    header.locator(".back-link, .task-heading-title code, .task-heading-title .state"),
    evidence,
    "taskMetadata",
  );
  const sha = header.locator(".binding [title]").first();
  expect(await sha.getAttribute("title")).toMatch(/^[a-f0-9]{40}$/);
  expect((await appearances(sha))[0].numeric).toContain("tabular-nums");
  expect(await header.getByText(longGate.branch, exact).innerText()).toBe(longGate.branch);
  if (width === 375)
    await scrollToEnd(header.getByLabel("当前仓库版本"), evidence, "bindingLocalScroll", "SHA 未知");
  await checkStages(header.locator(".task-stage"), evidence, "task");
  const matrixSummaries = page.locator(".gate-list > .gate > summary");
  expect(await matrixSummaries.locator("strong").allTextContents()).toEqual(stageTitles);
  expect((await matrixSummaries.locator(".state").allTextContents()).map((v) => v.trim())).toEqual(
    stageLabels,
  );
  const states = await textContrast(matrixSummaries.locator(".state"), evidence, "matrixStates");
  expect(isGreen(states[0].foreground)).toBe(true);
  expect(isRed(states[1].foreground)).toBe(true);
  const [r, g, b] = states[2].foreground;
  expect(r).toBeGreaterThan(g);
  expect(g).toBeGreaterThan(b);
  expect(isGreen(states[3].foreground)).toBe(false);
  for (const state of states) expect(saturation(state.background)).toBeLessThanOrEqual(75);
  await textContrast(matrixSummaries.locator(".muted"), evidence, "matrixMetadata");
  const bindings = await textContrast(
    page.locator(".gate-binding .binding"),
    evidence,
    "gateSecondarySurface",
  );
  for (const { background } of bindings) {
    palette(theme, background, theme === "light" ? [[244, 244, 245]] : [[23, 26, 33]]);
  }
  const panel = await checkTab(page, "门禁与进展", accent, evidence, false);
  expect(await panel.isVisible()).toBe(true);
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
  await header.getByRole("link", { name: "工作台总览", ...exact }).click();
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
  for (const width of [1440, 375]) {
    test(`V01–V06 Chrome visual acceptance ${theme} ${width}`, async () => {
      const viewport = { width, height: width === 1440 ? 1000 : 900 };
      const page = await browser.newPage({
        viewport,
        colorScheme: theme,
        locale: "zh-CN",
        timezoneId: "UTC",
      });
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
        await page
          .getByRole("banner")
          .getByRole("link", { name: "总览", ...exact })
          .click();
        await page.reload();
        const longTask = page.getByRole("link", { name: gatesTitle, ...exact });
        await longTask.waitFor();
        const longCard = page.locator(".task-card").filter({ has: longTask });
        await longCard.getByRole("link", { name: "查看任务 " + gatesTitle, ...exact }).waitFor();
        await pageWidth(page, evidence, "overviewLongTitleWidth");
        if (width === 375) {
          await page.setViewportSize({ ...viewport, width: 601 });
          await settled(page);
          const [titleBox] = await boxes(longTask);
          const [actionBox] = await boxes(
            longCard.getByRole("link", { name: "查看任务 " + gatesTitle, ...exact }),
          );
          evidence.transition601 = { title: titleBox, action: actionBox };
          expect(titleBox.width).toBeGreaterThanOrEqual(120);
          expect(actionBox.width).toBeGreaterThanOrEqual(24);
          await pageWidth(page, evidence, "overviewTransitionWidth");
          await page.setViewportSize(viewport);
        }
        expect(await page.locator(".attention-panel").count()).toBe(0);
        const doctor = page.locator(".health > summary");
        expect(await doctor.locator(".state").getAttribute("data-state")).toBe("unavailable");
        await doctor.getByText("不可用", exact).waitFor();
        const [unavailable] = await textContrast(doctor.locator(".state"), evidence, "doctorUnavailable");
        expect(isGreen(unavailable.foreground)).toBe(false);
        await doctor.click();
        await page.getByText("没有可用的检查结果。", exact).waitFor();
        await doctor.click();
        await page.locator("#instance-select").selectOption("bravo");
        await page.waitForURL("**/w/bravo");
        await tag(page, "活动任务").waitFor();
        const themeSelect = page.getByRole("combobox", { name: "显示主题" });
        await themeSelect.selectOption(theme === "light" ? "dark" : "light");
        await page.waitForFunction(
          (current) => document.documentElement.dataset.theme === current,
          theme === "light" ? "dark" : "light",
        );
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
