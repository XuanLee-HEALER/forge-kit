import { expect } from "bun:test";
import type { Locator, Page } from "playwright-core";
import type { Overview, Stage, TaskDetail } from "../../ui/src/contracts";
import { gatesTask, gatesTitle, longGate, shortGate, unknownGate } from "./browser-gate-fixture";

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
  await checkBindingIdentity(row.locator(".binding"), binding);
}

async function checkBindingIdentity(identity: Locator, binding: Binding) {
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
    const section = summary.locator("..");
    const expanded = stage.state === "fail" || stage.state === "insufficient";
    expect((await section.getAttribute("open")) !== null).toBe(expanded);
    if (!expanded) await summary.click();
    const panel = section.locator(":scope > .gate-content");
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
      await visible(panel.getByText(detail.spec!.drift_detected ? "已发现" : "未发现", named));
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
  await checkGaps(panel, detail.readiness!.missing);
  expect(await panel.locator(":scope > .gate-binding").count()).toBe(3);
  for (const attachment of detail.readiness!.attachments) {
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
  await matrix.getByText("审批", named).click();
  if (detail.approvals.length === 0) await visible(matrix.getByText("没有待处理的审批。", named));
  return panel;
}

function checkFixture(detail: TaskDetail) {
  expect(detail.spec!.freeze_seq).toBeGreaterThan(0);
  const rows = detail.readiness!.attachments;
  expect(rows).toHaveLength(3);
  for (const [wanted, state] of [
    [shortGate, "insufficient"],
    [longGate, "fail"],
  ] as const) {
    const binding = rows.find(({ repo, branch }) => repo === wanted.repo && branch === wanted.branch)!;
    expect(binding.head_sha).toMatch(/^[a-f0-9]{40}$/);
    expect(binding.freeze_seq).toBe(detail.spec!.freeze_seq);
    expect(binding.state).toBe(state);
    expect(binding.result?.missing.length).toBeGreaterThan(0);
  }
  const unavailable = rows.find(
    ({ repo, branch }) => repo === unknownGate.repo && branch === unknownGate.branch,
  )!;
  expect(unavailable.head_sha).toBeNull();
  expect(unavailable.freeze_seq).toBe(detail.spec!.freeze_seq);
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
      "T02" +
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
  const link = page.getByRole("link", { name: gatesTitle, ...named });
  await visible(link);
  const card = page.getByRole("article").filter({ has: link });
  const overview = await page.request.get(new URL("/api/instances/alpha/overview", page.url()).href);
  expect(overview.ok()).toBe(true);
  const overviewValue = (await overview.json()) as Overview;
  const { active_tasks } = overviewValue;
  const task = active_tasks.find(({ task_id }) => task_id === gatesTask)!;
  expect(task.stages.map(({ id }) => id)).toEqual(stages);
  const overviewColumns = await checkRail(card, task.stages);
  await checkTopBar(page, theme, narrow);
  await checkDoctor(page, overviewValue);

  const requested = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/api/instances/alpha/tasks/" + gatesTask,
  );
  await link.click();
  const response = await requested;
  expect(response.ok()).toBe(true);
  const detail = (await response.json()) as TaskDetail;
  expect(detail.stages).toEqual(task.stages);
  checkFixture(detail);
  await checkTopBar(page, theme, narrow);
  const matrix = page
    .locator("section")
    .filter({ has: page.getByRole("heading", { name: "门禁矩阵", ...named }) });
  const gate = await checkMatrix(matrix, detail);
  const ready = await checkReadiness(matrix, detail);
  if (!narrow)
    console.info("Browser T02 " + theme + " 1280x720 " + JSON.stringify({ overviewColumns, titles }));
  await checkLayout(page, gate, "stage", theme, narrow);
  await checkLayout(page, ready, "readiness", theme, narrow);
  await checkTimeline(page, detail);
  await checkTaskRail(page, detail);
  const bar = page.locator(".masthead");
  await bar.getByRole("link", { name: "成本与返工", ...named }).click();
  await page.waitForURL("**/w/alpha/cost");
  await checkTopBar(page, theme, narrow);
  await bar.locator("#instance-select").selectOption("bravo");
  await page.waitForURL("**/w/bravo");
  await bar.getByRole("link", { name: "成本与返工", ...named }).click();
  await page.waitForURL("**/w/bravo/cost");
  await bar.getByRole("link", { name: "总览", ...named }).click();
  await page.waitForURL("**/w/bravo");
  if (!narrow && theme === "light") await checkThemeControls(page);
}

async function checkTimeline(page: Page, detail: TaskDetail) {
  const timeline = page.locator(".timeline-list");
  await page.getByRole("combobox", { name: "里程碑类型", ...named }).selectOption("evidence:review");
  expect(await timeline.locator(":scope > li").count()).toBe(
    detail.milestones.filter((item) => item.kind === "review").length,
  );
  const historical = detail.milestones.find(({ summary }) => summary === "Historical arm accepted fixture")!;
  const row = timeline.locator(":scope > li").filter({ has: page.getByText("#" + historical.seq, named) });
  await visible(row.getByText(historical.summary!, named));
  await visible(row.getByText(historical.sha!.slice(0, 12), named));
  expect(await row.locator("time").innerText()).not.toBe("—");
  await visible(row.getByRole("button", { name: "原始事件", ...named }));
  await checkBadge(page.locator("#gate-review > summary"), "fail");
}

async function checkTaskRail(page: Page, detail: TaskDetail) {
  const header = page.locator(".task-heading");
  const rail = page.locator('nav[aria-label="四阶段门禁进度"]');
  const tabs = ["会话", "变更", "文件与事件", "成本"];
  for (const [index, tab] of tabs.entries()) {
    await page.getByRole("tab", { name: tab, ...named }).click();
    await visible(page.getByRole("tabpanel", { name: tab, ...named }));
    if (tab === "变更" && page.viewportSize()?.width === 375) await checkWidePatch(page);
    await visible(header.getByRole("link", { name: "工作台总览", ...named }));
    await visible(header.getByText(gatesTask, named));
    await visible(header.getByRole("heading", { name: gatesTitle, ...named }));
    await checkBadge(header.locator(".task-heading-title"), detail.readiness!.state);
    for (const attachment of detail.readiness!.attachments) {
      const row = header.locator(".binding").filter({ has: page.getByText(attachment.repo, named) });
      await checkBindingIdentity(row, attachment);
    }
    const buttons = rail.getByRole("button");
    expect(await buttons.locator("strong").allInnerTexts()).toEqual(titles);
    await buttons.nth(index).click();
    await visible(page.getByRole("tabpanel", { name: "门禁与进展", ...named }));
    const summary = page.locator("#gate-" + stages[index] + " > summary");
    await visible(summary);
    expect(
      await summary.evaluate((node) => ({
        focused: document.activeElement === node,
        expanded: node.parentElement instanceof HTMLDetailsElement && node.parentElement.open,
        withinViewport:
          node.getBoundingClientRect().bottom > 0 &&
          node.getBoundingClientRect().top < document.documentElement.clientHeight,
      })),
    ).toEqual({ focused: true, expanded: true, withinViewport: true });
    expect(await page.getByRole("dialog").count()).toBe(0);
    expect(
      await header
        .getByRole("button", { name: /规格与运行文件|账本事件|会话检查|代码差异|成本与返工/ })
        .count(),
    ).toBe(0);
  }
  await header.getByRole("link", { name: "工作台总览", ...named }).click();
  await page.waitForURL("**/w/alpha");
}

async function checkWidePatch(page: Page) {
  const tree = page.getByRole("navigation", { name: "变更文件目录", ...named });
  await tree.locator('[title="file.txt"]').click();
  await page.getByRole("button", { name: "Split", ...named }).click();
  const patch = page.getByRole("region", { name: "文件补丁", ...named });
  const dimensions = await patch.evaluate((node) => {
    node.scrollLeft = node.scrollWidth;
    return {
      pageWidth: document.documentElement.scrollWidth,
      viewportWidth: document.documentElement.clientWidth,
      patchWidth: node.clientWidth,
      patchScrollWidth: node.scrollWidth,
      patchScrollLeft: node.scrollLeft,
    };
  });
  expect(dimensions.pageWidth).toBe(dimensions.viewportWidth);
  expect(dimensions.patchScrollWidth).toBeGreaterThan(dimensions.patchWidth);
  expect(dimensions.patchScrollLeft).toBeGreaterThan(0);
  console.info("Browser T01 wide patch " + JSON.stringify(dimensions));
}

async function checkTopBar(page: Page, theme: string, narrow: boolean) {
  const bar = page.locator(".masthead");
  const controls = [
    bar.getByRole("link", { name: "Forge Observatory", ...named }),
    bar.locator("#instance-select"),
    bar.getByRole("link", { name: "总览", ...named }),
    bar.getByRole("link", { name: "成本与返工", ...named }),
    bar.getByText("在线", named),
    bar.getByText(/^Kit (?:[0-9]|版本未知)/),
    bar.locator(".health > summary"),
    bar.locator(".connection"),
    bar.getByRole("combobox", { name: "显示主题", ...named }),
  ];
  for (const control of controls) await visible(control);
  const connection = controls[7];
  expect((await connection.getAttribute("aria-label")) ?? (await connection.textContent())).toMatch(/连接/);
  const sizes = await Promise.all(controls.map((loc) => loc.boundingBox()));
  const { height } = (await bar.boundingBox())!;
  const viewport = await page.evaluate(() => ({
    client: document.documentElement.clientWidth,
    scroll: document.documentElement.scrollWidth,
  }));
  expect(viewport.scroll).toBe(viewport.client);
  for (const box of sizes) {
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(viewport.client + tolerance);
    expect(box!.y + box!.height).toBeLessThanOrEqual(height + tolerance);
  }
  if (!narrow) {
    expect(height).toBeGreaterThanOrEqual(48 - tolerance);
    expect(height).toBeLessThanOrEqual(52 + tolerance);
    const centers = sizes.map((box) => box!.y + box!.height / 2);
    expect(Math.max(...centers) - Math.min(...centers)).toBeLessThanOrEqual(2);
  }
  console.info("Browser T01 topbar " + JSON.stringify({ theme, viewport, height, controls: sizes }));
}

async function checkDoctor(page: Page, { instance, doctor }: Overview) {
  const health = page.locator(".masthead .health");
  const toggle = health.locator("summary");
  await visible(toggle.getByText("Doctor", named));
  await toggle.click();
  const details = health.locator(".health-details");
  await visible(details.getByText(instance.root, named));
  await visible(details.getByText(doctor.scope, named));
  const time = await page.evaluate(
    (value) =>
      new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "short" }).format(new Date(value)),
    doctor.checked_at,
  );
  expect(await details.locator("time").innerText()).toBe(time);
  if (doctor.issues.length === 0) {
    expect(await details.innerText()).toMatch(/无问题|没有(?:发现)?问题|未发现问题/);
  } else {
    for (const issue of doctor.issues) {
      const item = details.getByRole("listitem").filter({ hasText: issue.message }).first();
      await visible(item.getByText(issue.check, named));
    }
  }
  await toggle.click();
}

async function checkThemeControls(page: Page) {
  const theme = page.getByRole("combobox", { name: "显示主题", ...named });
  const assert = (wanted: string) =>
    page.waitForFunction((value) => document.documentElement.dataset.theme === value, wanted);
  await theme.selectOption("dark");
  await assert("dark");
  await page.reload();
  await assert("dark");
  expect(await theme.inputValue()).toBe("dark");
  await theme.selectOption("light");
  await assert("light");
  await theme.selectOption("system");
  await page.emulateMedia({ colorScheme: "dark" });
  await assert("dark");
  await page.emulateMedia({ colorScheme: "light" });
  await assert("light");
}

/** Probe all collapse policies, including projected states not produced by current ledger fixtures. */
export async function checkGateInitialStates(page: Page, origin: string, taskId: string) {
  const unfrozen = page.locator("#gate-spec");
  await checkBadge(unfrozen.locator(":scope > summary"), "unfrozen");
  expect(await unfrozen.evaluate((node) => (node as HTMLDetailsElement).open)).toBe(false);
  await unfrozen.locator(":scope > summary").click();
  await visible(unfrozen.locator(".gate-content"));

  const path = "/api/instances/alpha/tasks/" + taskId;
  const configured = [
    ["spec", "pass"],
    ["review", "in_progress"],
    ["verify", "fail"],
    ["ship", "insufficient"],
  ] as const;
  await page.route(
    (url) => url.pathname === path,
    async (route) => {
      const response = await route.fetch();
      const detail = (await response.json()) as TaskDetail;
      for (const [index, [, status]] of configured.entries()) {
        detail.stages[index].state = status;
        detail.stages[index].missing = status === "pass" ? [] : [status + " gate fixture"];
      }
      await route.fulfill({ response, json: detail });
    },
  );
  await page.goto(origin + "/w/alpha/tasks/" + taskId);
  for (const [stage, status] of configured) {
    const gate = page.locator("#gate-" + stage);
    const summary = gate.locator("summary").first();
    await checkBadge(summary, status);
    const startOpen = status === "fail" || status === "insufficient";
    expect(await gate.evaluate((node) => (node as HTMLDetailsElement).open)).toBe(startOpen);
    await summary.click();
    expect(await gate.evaluate((node) => (node as HTMLDetailsElement).open)).toBe(!startOpen);
  }
  const passed = page.locator("#gate-spec");
  expect(await passed.evaluate((node) => (node as HTMLDetailsElement).open)).toBe(true);
  await passed.locator(":scope > summary").click();
  await page.getByRole("tab", { name: "会话", ...named }).click();
  await page
    .locator('nav[aria-label="四阶段门禁进度"]')
    .getByRole("button", { name: /Grill \/ Spec/ })
    .click();
  await visible(passed.locator(".gate-content"));
  expect(await passed.locator(":scope > summary").evaluate((node) => node === document.activeElement)).toBe(
    true,
  );
}

export async function checkDoctorUnavailableStates(page: Page, origin: string, root: string) {
  let online: boolean | null = true;
  let unavailableReason: string | null = null;
  let empty = false;
  const doctor = {
    status: "healthy",
    scope: "Fixture checks",
    checked_at: "2026-01-02T00:00:00Z",
    issues: [],
  } satisfies Overview["doctor"];
  let doctorState: Overview["doctor"]["status"] = "healthy";
  await page.route(
    (url) => url.pathname === "/api/instances",
    async (route) => {
      const response = await route.fetch();
      const registered = (await response.json()) as { instances: Overview["instance"][] };
      const instances = empty
        ? []
        : registered.instances.map((entry) =>
            entry.id === "alpha" ? { ...entry, online, unavailable_reason: unavailableReason } : entry,
          );
      await route.fulfill({ response, json: { instances } });
    },
  );
  await page.route(
    (url) => url.pathname === "/api/instances/alpha/overview",
    async (route) => {
      const response = await route.fetch();
      const overview = (await response.json()) as Overview;
      await route.fulfill({ response, json: { ...overview, doctor: { ...doctor, status: doctorState } } });
    },
  );
  const bar = page.locator(".masthead");
  const health = bar.locator(".health");
  await page.goto(origin + "/w/alpha");
  await visible(health.locator('.state[data-state="healthy"]'));
  await health.locator("summary").click();
  await visible(health.getByText(root, named));
  await visible(health.getByText("Fixture checks", named));
  await visible(health.getByText("没有发现问题。", named));
  expect(await health.locator("time").getAttribute("datetime")).toBe(doctor.checked_at);
  expect(await page.locator(".instance-warning").count()).toBe(0);

  online = null;
  doctorState = "unknown";
  await page.reload();
  await visible(bar.getByText("状态未知", named));
  await visible(health.locator('.state[data-state="unknown"]'));
  await health.locator("summary").click();
  await visible(health.getByText("没有可用的检查结果。", named));
  expect(await bar.locator('.state[data-state="healthy"]').count()).toBe(0);

  online = true;
  unavailableReason = "Fixture registry warning";
  doctorState = "unavailable";
  await page.reload();
  await visible(page.locator(".instance-warning").getByText(unavailableReason, named));
  await visible(health.locator('.state[data-state="unavailable"]'));
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(page.viewportSize()!.width);

  online = false;
  unavailableReason = null;
  await page.reload();
  await visible(bar.getByText("离线", named));
  await visible(page.getByText("此工作台离线。", named));
  const picker = bar.locator("#instance-select");
  await picker.selectOption("bravo");
  await page.waitForURL("**/w/bravo");
  expect(await page.getByText("此工作台离线。", named).count()).toBe(0);

  empty = true;
  await page.reload();
  await visible(page.getByText("尚未登记工作台", named));
  await visible(picker);
}
