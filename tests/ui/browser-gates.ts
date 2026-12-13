import { expect } from "bun:test";
import type { Locator, Page } from "playwright-core";
import type { Overview, Stage, TaskDetail } from "../../ui/src/contracts";
import { gatesTask, longGate, shortGate, unknownGate } from "./browser-gate-fixture";

const titles = ["Grill / Spec", "Review", "Verify", "Ship"];
const stages: Stage["id"][] = ["spec", "review", "verify", "ship"];
const stateLabel: Record<string, string> = {
  pass: "通过",
  fail: "失败",
  insufficient: "证据不足",
  unfrozen: "未冻结",
  in_progress: "进行中",
};
const tolerance = 0.5;
const named = { exact: true };
type Binding = Pick<Stage["attachments"][number], "repo" | "branch" | "head_sha" | "freeze_seq">;

async function visible(locator: Locator) {
  await locator.waitFor({ state: "visible" });
}

async function checkRail(scope: Locator, displayed: Stage[]) {
  const rail = scope.getByRole("list", { name: "四阶段门禁进度", ...named });
  await visible(rail);
  const steps = rail.getByRole("listitem");
  expect(await steps.count()).toBe(4);
  expect(await steps.locator("strong").allInnerTexts()).toEqual(titles);
  for (const [index, stage] of displayed.entries()) {
    const step = steps.nth(index);
    await visible(step.getByText(titles[index], named));
    await visible(step.getByText(stateLabel[stage.state], named));
    expect(await step.getAttribute("data-state")).toBe(stage.state);
  }
  const grid = await rail.evaluate((node) => ({
    columns: getComputedStyle(node)
      .gridTemplateColumns.split(/\s+/)
      .map((size) => parseFloat(size)),
    positions: Array.from(node.children, (step) => {
      const { top, left, width } = step.getBoundingClientRect();
      return { top, left, width };
    }),
  }));
  expect(grid.columns).toHaveLength(4);
  for (const column of grid.columns) expect(column).toBeGreaterThan(0);
  const baseline = grid.positions[0].top;
  for (const [index, step] of grid.positions.entries()) {
    expect(step.top).toBeCloseTo(baseline, 1);
    expect(step.width).toBeGreaterThan(0);
    if (index) expect(step.left).toBeGreaterThan(grid.positions[index - 1].left);
  }
  return grid.columns;
}

function findRow(scope: Locator, selector: string, { repo, branch }: Pick<Binding, "repo" | "branch">) {
  return scope
    .locator(selector)
    .filter({ has: scope.page().locator(".binding").getByText(repo, named) })
    .filter({ has: scope.page().locator(".binding").getByText(branch, named) });
}

async function checkBinding(row: Locator, binding: Binding) {
  await visible(row);
  const identity = row.locator(".binding");
  await visible(identity);
  const expected = [binding.repo, binding.branch, binding.head_sha?.slice(0, 12) ?? "SHA 未知"];
  if (binding.freeze_seq != null) expected.push("冻结 #" + binding.freeze_seq);
  expect(await identity.locator(":scope > span").allInnerTexts()).toEqual(expected);
  for (const text of expected) await visible(identity.getByText(text, named));
}

async function checkBadge(scope: Locator, expected: string) {
  const badge = scope.locator(".state");
  await visible(badge);
  expect(await badge.getAttribute("data-state")).toBe(expected);
  expect(await badge.innerText()).toBe(stateLabel[expected]);
}

async function checkGaps(scope: Locator, gaps: string[]) {
  const items = scope.locator(":scope > .gap-list > li");
  expect(await items.allTextContents()).toEqual(gaps);
  for (const item of await items.all()) await visible(item);
}

async function checkReviewRecord(gate: Locator, detail: TaskDetail) {
  const entry = detail.reviews.find(
    ({ repo, branch }) => repo === shortGate.repo && branch === shortGate.branch,
  );
  expect(entry).toBeDefined();
  const record = findRow(gate, ".plain-list .gate-binding", shortGate);
  await checkBinding(record, entry!);
  expect(await record.locator(".state").count()).toBe(0);
  expect(await record.locator(":scope > p").allInnerTexts()).toEqual([
    "所需角色 quality",
    "已记录角色 quality",
  ]);
  await record.getByText("评审结果", named).click();
  const data = record.locator(".data-block");
  await visible(data);
  expect(JSON.parse(await data.innerText())).toEqual(entry!.result);
}

async function checkMatrix(matrix: Locator, detail: TaskDetail) {
  const summaries = matrix.locator(".gate-list > .gate > summary");
  expect(await summaries.count()).toBe(4);
  expect(await summaries.locator("strong").allInnerTexts()).toEqual(titles);
  for (const [index, stage] of detail.stages.entries()) {
    const summary = summaries.nth(index);
    await visible(summary.getByText(titles[index], named));
    await checkBadge(summary, stage.state);
    await visible(summary.getByText(stage.missing.length + " 项缺口", named));
    await summary.click();
    const panel = summary.locator("..").locator(":scope > .gate-content");
    await visible(panel);
    await checkGaps(panel, stage.missing);
    expect(await panel.locator(":scope > .gate-binding").count()).toBe(stage.attachments.length);
    for (const attachment of stage.attachments) {
      const row = findRow(panel, ":scope > .gate-binding", attachment);
      await checkBinding(row, attachment);
      await checkBadge(row, attachment.state);
      await checkGaps(row, attachment.missing);
    }
    if (stage.id === "spec") {
      await visible(panel.getByRole("button", { name: "查看规格文件", ...named }));
      await visible(panel.getByText("FROZEN", named));
    }
    if (stage.id === "review") await checkReviewRecord(panel, detail);
    if (stage.id === "verify" || stage.id === "ship") {
      expect(stage.id === "verify" ? detail.verification : detail.delivery).toEqual([]);
      await visible(panel.getByText("没有回执记录。", named));
    }
  }
  return matrix.locator(".gate-content").filter({ has: matrix.page().getByText("评审结果", named) });
}

async function checkReadiness(matrix: Locator, detail: TaskDetail) {
  const summary = matrix.getByText("就绪详情", named);
  await summary.click();
  const panel = summary.locator("..");
  await checkGaps(panel, detail.readiness.missing);
  expect(await panel.locator(":scope > .gate-binding").count()).toBe(3);
  for (const attachment of detail.readiness.attachments) {
    const row = findRow(panel, ":scope > .gate-binding", attachment);
    await checkBinding(row, attachment);
    await checkBadge(row, attachment.state);
    await checkGaps(row, attachment.result?.missing ?? []);
    if (attachment.reason) {
      const reason = row.getByText(attachment.reason, named);
      await visible(reason);
      const badge = (await row.locator(".state").boundingBox())!;
      expect((await reason.boundingBox())!.y).toBeGreaterThanOrEqual(badge.y + badge.height - tolerance);
    }
    const full = row.getByText("完整就绪记录", named);
    if (attachment.result) {
      await full.click();
      const data = row.locator(".data-block");
      await visible(data);
      expect(JSON.parse(await data.innerText())).toEqual(attachment.result);
    } else {
      expect(await full.count()).toBe(0);
    }
  }
  return panel;
}

function checkFixture(detail: TaskDetail) {
  expect(detail.spec.freeze_seq).toBeGreaterThan(0);
  const rows = detail.readiness.attachments;
  expect(rows).toHaveLength(3);
  for (const [wanted, state] of [
    [shortGate, "insufficient"],
    [longGate, "fail"],
  ] as const) {
    const binding = rows.find(({ repo, branch }) => repo === wanted.repo && branch === wanted.branch)!;
    expect(binding.head_sha).toMatch(/^[a-f0-9]{40}$/);
    expect(binding.freeze_seq).toBe(detail.spec.freeze_seq);
    expect(binding.state).toBe(state);
    expect(binding.result?.missing.length).toBeGreaterThan(0);
  }
  const unavailable = rows.find(
    ({ repo, branch }) => repo === unknownGate.repo && branch === unknownGate.branch,
  )!;
  expect(unavailable.head_sha).toBeNull();
  expect(unavailable.freeze_seq).toBe(detail.spec.freeze_seq);
  expect(unavailable.reason).toMatch(/\S/);
  const reviewed = detail.stages[1].attachments;
  expect(reviewed.find(({ repo }) => repo === shortGate.repo)?.state).toBe("pass");
  const long = reviewed.find(({ repo }) => repo === longGate.repo)!;
  expect(long.state).toBe("fail");
  expect(long.missing.length).toBeGreaterThan(0);
}

type Box = { top: number; right: number; bottom: number; left: number; height: number };

function overlaps(a: Box, b: Box) {
  return (
    Math.min(a.right, b.right) - Math.max(a.left, b.left) > tolerance &&
    Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > tolerance
  );
}

function outside(box: Box, container: Box) {
  return Math.max(
    container.left - box.left,
    box.right - container.right,
    container.top - box.top,
    box.bottom - container.bottom,
    0,
  );
}

/** Measure text fragments and actual flex placement after the opened details have laid out. */
async function measure(row: Locator, branch: string) {
  await visible(row.locator(".binding"));
  await visible(row.locator(".state"));
  return row.evaluate(async (node, branchText) => {
    await document.fonts.ready;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

    const binding = node.querySelector<HTMLElement>(".binding")!;
    const badge = node.querySelector<HTMLElement>(".state")!;
    const header = binding.parentElement!;
    const layout = getComputedStyle(header);
    const root = document.documentElement;
    const elements = Array.from(binding.querySelectorAll<HTMLElement>("span"));
    const glyphs = (element: HTMLElement) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return Array.from(range.getClientRects(), box);
    };
    function box(element: Element | DOMRect): Box {
      const { top, right, bottom, left, height } =
        element instanceof Element ? element.getBoundingClientRect() : element;
      return { top, right, bottom, left, height };
    }
    const overflow = (element: Element) => element.scrollWidth - element.clientWidth;
    const headerBox = box(header);
    const rowBox = box(node);
    const bindingBox = box(binding);
    const badgeBox = box(badge);
    const branchLines = elements.filter(({ textContent }) => textContent === branchText).flatMap(glyphs);
    const bindingText = elements.flatMap(glyphs);
    const below = Array.from(node.querySelectorAll(":scope > .gap-list, :scope > p, :scope > details"), box);
    const neighbors = [node.previousElementSibling, node.nextElementSibling]
      .filter((sibling): sibling is Element => !!sibling?.matches(".gate-binding"))
      .map(box);
    return {
      header: headerBox,
      row: rowBox,
      binding: bindingBox,
      badge: badgeBox,
      badgeText: glyphs(badge),
      branchLines,
      bindingText,
      below,
      neighbors,
      viewportWidth: root.clientWidth,
      overflow: {
        header: overflow(header),
        row: overflow(node),
        binding: overflow(binding),
        badge: overflow(badge),
        page: overflow(root),
      },
      layout: { display: layout.display, wrap: layout.flexWrap, align: layout.alignItems },
      margins: {
        rowGap: parseFloat(layout.rowGap),
        columnGap: parseFloat(layout.columnGap),
        badgeLeft: parseFloat(getComputedStyle(badge).marginLeft),
        rootSize: parseFloat(getComputedStyle(root).fontSize),
      },
      sharedHeader: badge.parentElement === header,
      badgeOffset: badgeBox.top - bindingBox.bottom,
      centerDelta: Math.abs(bindingBox.top + bindingBox.height / 2 - (badgeBox.top + badgeBox.height / 2)),
    };
  }, branch);
}

async function checkLayout(page: Page, panel: Locator, kind: string, theme: string, narrow: boolean) {
  const binding = narrow ? longGate : shortGate;
  const row = findRow(panel, ":scope > .gate-binding", binding);
  const layout = await measure(row, binding.branch);
  const lineCount = new Set(layout.branchLines.map(({ top }) => top)).size;
  const headerItems = [layout.binding, layout.badge];
  const overlap = {
    bindingText: layout.bindingText.some((text) => overlaps(text, layout.badge)),
    adjacentRows: layout.neighbors.some((neighbor) => overlaps(neighbor, layout.badge)),
  };
  const outsidePx = {
    viewport: Math.max(-layout.row.left, layout.row.right - layout.viewportWidth, 0),
    row: outside(layout.header, layout.row),
    header: Math.max(...headerItems.map((item) => outside(item, layout.header))),
    bindingText: Math.max(0, ...layout.bindingText.map((item) => outside(item, layout.binding))),
    badgeText: Math.max(0, ...layout.badgeText.map((item) => outside(item, layout.badge))),
  };
  const report = narrow
    ? {
        branchLines: lineCount,
        badgeOffsetPx: layout.badgeOffset,
        overflowPx: layout.overflow,
        outsidePx,
        overlap,
      }
    : { centerDeltaPx: layout.centerDelta };
  const viewport = page.viewportSize()!;
  console.info(
    "Browser " +
      (narrow ? "T08" : "T07") +
      " " +
      theme +
      " " +
      viewport.width +
      "x" +
      viewport.height +
      " " +
      kind +
      " " +
      JSON.stringify(report),
  );
  expect(layout.sharedHeader).toBe(true);
  expect(layout.layout).toEqual({ display: "flex", wrap: "wrap", align: "center" });
  expect(layout.margins.rowGap).toBeCloseTo(layout.margins.rootSize * 0.45, 2);
  expect(layout.margins.columnGap).toBeCloseTo(layout.margins.rootSize * 0.65, 2);
  expect(layout.margins.badgeLeft).toBe(0);
  for (const { top } of layout.below) expect(top).toBeGreaterThanOrEqual(layout.badge.bottom - tolerance);
  if (!narrow) {
    expect(lineCount).toBe(1);
    expect(layout.binding.right).toBeLessThanOrEqual(layout.badge.left);
    expect(Math.max(layout.binding.top, layout.badge.top)).toBeLessThan(
      Math.min(layout.binding.bottom, layout.badge.bottom),
    );
    expect(layout.centerDelta).toBeLessThanOrEqual(1);
    return;
  }

  expect(lineCount).toBeGreaterThan(1);
  expect(layout.badgeOffset).toBeGreaterThanOrEqual(-tolerance);
  expect(layout.below.length).toBeGreaterThan(0);
  for (const overflow of Object.values(layout.overflow)) expect(overflow).toBeLessThanOrEqual(0);
  for (const outside of Object.values(outsidePx)) expect(outside).toBeLessThanOrEqual(tolerance);
  expect(layout.bindingText.length).toBeGreaterThan(0);
  expect(layout.badgeText.length).toBeGreaterThan(0);
  expect(layout.neighbors.length).toBeGreaterThan(0);
  expect(overlap).toEqual({ bindingText: false, adjacentRows: false });
}

/** Exercise the built overview and task detail with real projection data and measurable layout. */
export async function checkBrowserGates(page: Page, theme: string, narrow: boolean) {
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe(theme);
  const link = page.getByRole("link", { name: gatesTask, ...named });
  await visible(link);
  const card = page.getByRole("article").filter({ has: link });
  const overview = await page.request.get(new URL("/api/instances/alpha/overview", page.url()).href);
  expect(overview.ok()).toBe(true);
  const { active_tasks } = (await overview.json()) as Overview;
  const task = active_tasks.find(({ task_id }) => task_id === gatesTask)!;
  expect(task.stages.map(({ id }) => id)).toEqual(stages);
  const overviewColumns = await checkRail(card, task.stages);

  const requested = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/api/instances/alpha/tasks/" + gatesTask,
  );
  await link.click();
  const response = await requested;
  expect(response.ok()).toBe(true);
  const detail = (await response.json()) as TaskDetail;
  expect(detail.stages).toEqual(task.stages);
  checkFixture(detail);
  const matrix = page
    .locator("section")
    .filter({ has: page.getByRole("heading", { name: "门禁矩阵", ...named }) });
  const detailColumns = await checkRail(matrix, detail.stages);
  const gate = await checkMatrix(matrix, detail);
  const ready = await checkReadiness(matrix, detail);
  if (!narrow)
    console.info(
      "Browser T06 " + theme + " 1280x720 " + JSON.stringify({ overviewColumns, detailColumns, titles }),
    );
  await checkLayout(page, gate, "stage", theme, narrow);
  await checkLayout(page, ready, "readiness", theme, narrow);
}
