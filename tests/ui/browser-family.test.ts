import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Browser, Locator, Page, Request } from "playwright-core";
import { archiveTask, childSession, cipherSecret, primaryTask } from "./browser-content";
import {
  archiveChild,
  archiveTitle,
  type FamilyCost,
  failed,
  failureReason,
  familyChildren,
  familyTitle,
  missingParent,
  orphan,
  renamedTitle,
  seedBrowserFamily,
  seedFamilyCosts,
  seedFamilyEvidence,
} from "./browser-family-fixture";
import { browserBuild, browserFixture, observeBrowser, taskHref } from "./browser-fixture";
import { gatesTask, gatesTitle, longGate, shortGate } from "./browser-gate-fixture";
import { closedPalette, openPalette, palette, paletteInput, tab } from "./browser-keyboard-fixture";
import { artifactFile, finalDiff, makeImages, seedLongPanels, wheelDocument } from "./browser-polish-fixture";
import {
  beginFrames,
  checkFrames,
  installSnapshotTrace,
  observedSource,
  settleFrames,
  snapshotProxy,
} from "./browser-snapshot-fixture";
import { appearances, boxes, type Evidence, pageWidth, ratio, scrollToEnd } from "./browser-visual-measure";
import { instancePath, taskPath, writeFixtureFile } from "./http-fixture";

const build = browserBuild();
const output = process.env.FORGE_FAMILY_EVIDENCE_DIR;
const instance = "alpha";
const cockpit = "/w/alpha";
const overviewApi = instancePath(instance) + "/overview";
const parentHref = taskHref(instance, primaryTask);
const href = (id: string) => taskHref(instance, id);
const exact = { exact: true };
const status = (page: Page) => page.getByRole("status", { name: "实时连接", ...exact });
const heading = (at: Page | Locator, name: string | RegExp) => at.getByRole("heading", { name, ...exact });
const link = (at: Page | Locator, path: string) => at.locator(`a[href="${path}"]`);
const panel = (page: Page) => page.getByRole("tabpanel");
const text = (at: Page | Locator, pattern: string | RegExp) =>
  at
    .getByText(pattern, { exact: typeof pattern === "string" })
    .filter({ visible: true })
    .first();
const parentMetrics = [/5\s*个子任务/, /2\s*(?:个)?活动/, /2\s*(?:个)?待吸收/];
const historyKinds = [/评审/, /验证/, /FAT/i];
const noRollup = /总成本|父\s*\+\s*全部子任务/;
let browser: Browser;
let fixture: ReturnType<typeof browserFixture>;
let layoutFixture: ReturnType<typeof browserFixture>;
let cli: FamilyCost["rollup"];
let source: { head: string; dirty: boolean } | undefined;

function revision(args: string[]) {
  const result = Bun.spawnSync(["git", ...args], { cwd: join(import.meta.dir, "../..") });
  if (result.exitCode !== 0) throw new Error("Cannot identify the browser evidence revision");
  return result.stdout.toString().trim();
}

beforeAll(async () => {
  await build.prepare();
  fixture = browserFixture(build.dist, { localGit: true });
  seedBrowserFamily(fixture);
  cli = seedFamilyCosts(fixture);
  seedFamilyEvidence(fixture);
  layoutFixture = browserFixture(build.dist, { localGit: true });
  layoutFixture.alpha
    .ledger!.db.query("UPDATE tasks SET title=? WHERE task_id=?")
    .run(familyTitle, primaryTask);
  seedLongPanels(layoutFixture);
  await Promise.all([fixture.start(), layoutFixture.start()]);
  browser = await build.launch();
  if (output) {
    mkdirSync(output, { recursive: true });
    source = { head: revision(["rev-parse", "HEAD"]), dirty: revision(["status", "--porcelain"]) !== "" };
  }
}, 45_000);

afterAll(async () => {
  try {
    await browser?.close();
    await Promise.all([fixture?.close(), layoutFixture?.close()]);
  } finally {
    build.cleanup();
  }
});

/** Read the rendered ink and composed backgrounds from the browser. */
async function contrast(locator: Locator, evidence: Evidence, label: string) {
  const samples = await appearances(locator.filter({ visible: true }));
  expect(samples.length, label).toBeGreaterThan(0);
  const ratios = samples.map(({ foreground, background }) => ratio(foreground, background));
  evidence[label] = ratios;
  expect(Math.min(...ratios), label).toBeGreaterThanOrEqual(4.5);
}

async function nested(parent: Locator, child: Locator) {
  await parent.waitFor();
  await child.waitFor();
  expect(await child.count()).toBe(1);
  const [[a], [b]] = await Promise.all([boxes(parent), boxes(child)]);
  expect(b.y).toBeGreaterThan(a.y);
  expect(b.x).toBeGreaterThan(a.x);
}

/** Visit both relation directions and exercise the unchanged archive filters. */
async function relations(page: Page, evidence: Evidence) {
  const active = page.locator("section").filter({ has: heading(page, "活动任务") });
  const archive = page.locator("section").filter({ has: heading(page, "归档任务") });
  const [working, handed, disposed, unmounted, cancelled] = familyChildren;
  const parent = active.locator(".task-card").filter({ has: heading(page, familyTitle) });
  await nested(link(active, parentHref).first(), link(active, href(working.id)).first());
  await nested(link(active, parentHref).first(), link(active, href(handed.id)).first());
  await nested(link(archive, href(archiveTask)).first(), link(archive, href(archiveChild)).first());
  for (const metric of parentMetrics) {
    await text(parent, metric).waitFor();
    await contrast(text(parent, metric), evidence, String(metric));
  }
  for (const [scope, id, selector] of [
    [active, working.id, ".task-card"],
    [active, handed.id, ".task-card"],
    [archive, disposed.id, "tr"],
    [archive, unmounted.id, "tr"],
    [archive, cancelled.id, "tr"],
    [archive, archiveChild, "tr"],
    [active, orphan, ".task-card"],
  ] as const) {
    const row = scope.locator(selector).filter({ has: link(page, href(id)) });
    await row.waitFor();
    expect(await row.count(), id).toBe(1);
  }
  const closedChild = archive.getByRole("row").filter({ has: link(page, href(disposed.id)) });
  await link(closedChild, parentHref).waitFor();
  const orphanCard = active.locator(".task-card").filter({ has: link(page, href(orphan)) });
  await text(orphanCard, new RegExp(missingParent)).waitFor();
  expect(await link(orphanCard, href(missingParent)).count()).toBe(0);

  const search = archive.getByRole("searchbox", { name: "搜索归档任务", ...exact });
  const states = archive.getByRole("combobox", { name: "归档状态", ...exact });
  await states.selectOption("CLOSED");
  expect(await archive.getByText(archiveTitle, exact).count()).toBe(0);
  expect(await link(archive, href(archiveChild)).count()).toBe(1);
  await search.fill("Archive filter needle");
  expect(await archive.locator("tbody tr").count()).toBe(1);
  expect(await link(archive, href(archiveChild)).count()).toBe(1);
  await link(
    archive.getByRole("row").filter({ has: link(page, href(archiveChild)) }),
    href(archiveTask),
  ).waitFor();
  for (const metric of parentMetrics) await text(parent, metric).waitFor();
  await states.selectOption("");
  await search.clear();
  await nested(link(archive, href(archiveTask)).first(), link(archive, href(archiveChild)).first());

  await link(closedChild, parentHref).click();
  await page.waitForURL("**" + parentHref);
  await heading(page, familyTitle).waitFor();
  const family = panel(page)
    .locator("section")
    .filter({ has: heading(page, /子任务/) });
  for (const { id, title, label } of familyChildren) {
    const item = link(family, href(id)).first();
    await item.waitFor();
    const row = item.locator("xpath=ancestor::*[self::li or self::tr][1]");
    const visible = await row.innerText();
    for (const value of [id, title, label]) expect(visible).toContain(value);
    if (id === disposed.id)
      for (const [state, name] of [
        [/已吸收/, "included-repo"],
        [/已丢弃/, "excluded-repo"],
        [/待吸收|待处置/, "pending-repo-one"],
        [/待吸收|待处置/, "pending-repo-two"],
      ] as const) {
        expect(visible).toContain(name);
        expect(visible).toMatch(state);
      }
    if (id === unmounted.id) expect(visible).toMatch(/无仓|无挂载|没有仓库/);
  }
  await link(family, href(working.id)).first().click();
  await page.waitForURL("**" + href(working.id));
  await heading(page, working.title).waitFor();
  const crumb = page.locator(".task-heading");
  const back = crumb.getByRole("link", { name: "工作台总览", ...exact });
  await back.waitFor();
  const parentCrumb = link(crumb, parentHref);
  expect(await parentCrumb.innerText()).toMatch(new RegExp(familyTitle + "|" + primaryTask));
  await contrast(parentCrumb, evidence, "parent breadcrumb");
  await pageWidth(page, evidence, "child narrow width");
  await parentCrumb.click();
  await page.waitForURL("**" + parentHref);
  await back.click();
  await page.waitForURL("**" + cockpit);
}

async function settledTraffic(page: Page, pending: Set<Request>) {
  await status(page).waitFor();
  const deadline = performance.now() + 4500;
  while (pending.size && performance.now() < deadline) await settleFrames(page);
  expect(pending.size).toBe(0);
  await settleFrames(page);
}

/** Measure all request starts, including subscriptions, until a result is selected. */
async function shortcuts(page: Page, traffic: ReturnType<typeof observeBrowser>, evidence: Evidence) {
  const pending = new Set<Request>();
  page.on("request", (request) => {
    if (!new URL(request.url()).pathname.startsWith("/api/events")) pending.add(request);
  });
  page.on("requestfinished", (request) => pending.delete(request));
  page.on("requestfailed", (request) => pending.delete(request));
  for (const key of ["Meta+k", "Control+k"]) {
    if (!page.url().endsWith(cockpit)) {
      await page
        .locator(".task-heading")
        .getByRole("link", { name: "工作台总览", ...exact })
        .click();
      await page.waitForURL("**" + cockpit);
    }
    await heading(page, familyChildren[0].title).waitFor();
    await settledTraffic(page, pending);
    const start = traffic.paths.length;
    await openPalette(page, key);
    await settleFrames(page);
    expect(traffic.paths.slice(start), key + " open").toEqual([]);
    await paletteInput(page).fill(familyChildren[0].id);
    const result = palette(page).getByRole("option").filter({ hasText: familyChildren[0].title });
    const annotation = text(result, new RegExp("子任务\\s*·\\s*父\\s*" + primaryTask));
    await annotation.waitFor();
    await contrast(annotation, evidence, key + " annotation contrast");
    await settleFrames(page);
    expect(traffic.paths.slice(start), key + " search and annotation").toEqual([]);
    evidence[key] = { open: 0, searchAndAnnotation: 0 };
    await result.click();
    await closedPalette(page);
    await page.waitForURL("**" + href(familyChildren[0].id));
    await heading(page, familyChildren[0].title).waitFor();
    expect(
      traffic.paths
        .slice(start)
        .some(({ pathname }) => pathname === taskPath(instance, familyChildren[0].id)),
    ).toBe(true);
  }
}

const count = new Intl.NumberFormat("zh-CN");
const percent = new Intl.NumberFormat("zh-CN", { style: "percent", maximumFractionDigits: 2 });
const currency = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 4,
});
const auditText: Record<string, RegExp> = {
  complete: /完整|complete/i,
  partial: /部分|partial/i,
  live: /进行中|实时|尚未归档|未归档|live/i,
  missing: /缺失|missing/i,
  damaged: /损坏|damaged/i,
};

async function cost(page: Page, evidence: Evidence) {
  await link(page.locator(".task-heading"), parentHref).click();
  await page.waitForURL("**" + parentHref);
  await tab(page, "成本").click();
  await page.waitForURL("**" + parentHref + "?tab=cost");
  await page.reload();
  expect(await tab(page, "成本").getAttribute("aria-selected")).toBe("true");
  await heading(panel(page), noRollup).waitFor();
  const rollup = panel(page)
    .locator("section")
    .filter({ has: heading(page, noRollup) })
    .last();
  const { total } = cli;
  expect(total.usage!.total_tokens).toBeGreaterThan(0);
  expect(total.usage!.total_tokens).toBeLessThan(
    [cli.parent, ...cli.children].reduce((sum, row) => sum + (row.usage?.total_tokens ?? 0), 0),
  );
  const summary = (await rollup.innerText()).replace(/\s+/g, " ");
  expect(summary).toContain(count.format(total.usage!.total_tokens));
  expect(summary).toContain(percent.format(total.usage!.cache_hit_rate));
  expect(summary).toMatch(new RegExp(total.covered_child_count + "\\s*/\\s*" + total.child_count));
  const combinedRework = rollup.getByRole("heading", { name: /合计返工/ }).locator("..");
  const reworkSection = combinedRework.locator("..");
  const amendments = reworkSection.getByText("规格修订", exact).locator("..");
  await amendments.waitFor();
  expect(await amendments.innerText()).toContain(count.format(total.rework.spec_amendments!));
  expect(summary).toMatch(/重叠|共享|overlap|shared/i);
  expect(summary).toMatch(/未知|不完整|不可用/);
  expect(total.estimated_cost_usd).toBeNull();
  const statuses = new Set<string>();
  for (const row of [cli.parent, ...cli.children]) {
    const rendered = rollup.getByRole("row").filter({ has: link(page, href(row.task_id)) });
    await rendered.waitFor();
    expect(await rendered.count()).toBe(1);
    const cells = await rendered.getByRole("cell").allTextContents();
    const rowText = cells.join(" ");
    statuses.add(row.audit_status);
    expect(rowText).toMatch(auditText[row.audit_status]);
    expect(rowText).toContain(row.task_id);
    const child = familyChildren.find(({ id }) => id === row.task_id);
    if (child) expect(cells.some((cell) => cell.trim() === child.label)).toBe(true);
    if (row.task_id === "family-partial")
      for (const repo of ["included-repo", "excluded-repo", "pending-repo-one", "pending-repo-two"])
        expect(rowText).toContain(repo);
    if (row.usage)
      expect(cells.some((cell) => cell.trim() === count.format(row.usage!.total_tokens))).toBe(true);
    else {
      expect(rowText).toMatch(/未知|不完整|不可用|—/);
      expect(cells.some((cell) => cell.trim() === "0")).toBe(false);
    }
    if (row.estimated_cost_usd !== null)
      expect(rowText).toContain(
        row.estimated_cost_usd > 0 && row.estimated_cost_usd < 0.0001
          ? "< $0.0001"
          : currency.format(row.estimated_cost_usd),
      );
    else expect(rowText).not.toMatch(/\$0(?:\.0+)?(?:\s|$)/);
  }
  expect([...statuses].sort()).toEqual(["complete", "damaged", "live", "missing", "partial"]);
  evidence.cost = {
    usage: total.usage,
    coverage: [total.covered_child_count, total.child_count],
    statuses: [...statuses],
    rework: total.rework,
    warnings: cli.warnings,
  };
  await contrast(rollup.getByRole("cell"), evidence, "cost row contrast");
  for (const path of [href(familyChildren[0].id), href("other-task"), taskHref("historic", primaryTask)]) {
    await page.goto(fixture.origin + path + "?tab=cost");
    await text(panel(page), "Token 明细").waitFor();
    expect(await heading(panel(page), noRollup).count(), path).toBe(0);
  }
}

/** Verify history in both cockpit collections, the detail strip, and the actual attachment rows. */
async function evidenceChecks(page: Page, evidence: Evidence) {
  await page.goto(fixture.origin + cockpit);
  const card = (id: string) => page.locator(".task-card").filter({ has: link(page, href(id)) });
  const historical = card(gatesTask);
  const never = card(primaryTask);
  const failure = card(failed);
  await text(never, /从未取证/).waitFor();
  await text(historical, /待复核|部分仓|待补/).waitFor();
  const current = await historical.innerText();
  expect(current).toMatch(/最新提交待复核/);
  for (const kind of historyKinds) expect(current).toMatch(kind);
  expect(current).toMatch(/\d+\s*次/);
  await text(failure, /尚未通过/).waitFor();
  const archived = page.getByRole("row").filter({ has: link(page, href(archiveTask)) });
  await text(archived, /当前未核验/).waitFor();
  for (const [sample, label] of [
    [text(historical, /待复核/), "historical"],
    [text(never, /从未取证/), "never"],
    [text(failure, /尚未通过/), "failure only"],
    [text(archived, /当前未核验/), "archived unconfirmed"],
  ] as const)
    await contrast(sample, evidence, label);

  await link(historical, href(gatesTask)).first().click();
  await heading(page, gatesTitle).waitFor();
  const headingScope = page.locator(".task-heading");
  for (const kind of historyKinds) await text(headingScope, kind).waitFor();
  expect(await headingScope.innerText()).toMatch(/\d+\s*次/);
  expect(await headingScope.locator("time").count()).toBeGreaterThan(0);
  const gates = headingScope.getByRole("navigation", { name: "四阶段门禁进度" });
  expect(await gates.getByRole("button").count()).toBe(4);
  expect(await gates.innerText()).toMatch(/受阻|缺口|未/);
  const rows = page.locator(".gate-binding");
  const olderCommit = rows
    .filter({ hasText: shortGate.repo })
    .filter({ hasText: /最新提交待复核/ })
    .first();
  await olderCommit.waitFor();
  const olderRound = rows
    .filter({ hasText: longGate.repo })
    .filter({ hasText: /本轮待复核/ })
    .first();
  await olderRound.waitFor();
  expect(await olderRound.innerText()).toMatch(/\d+\s*次/);
  expect(await olderCommit.locator("time").count()).toBeGreaterThan(0);
  expect(
    await panel(page)
      .getByRole("button", { name: /吸收|丢弃/ })
      .count(),
  ).toBe(0);
  evidence.evidence = {
    overview: current,
    strip: await headingScope.innerText(),
    commit: await olderCommit.innerText(),
    round: await olderRound.innerText(),
  };
  await page.goto(fixture.origin + cockpit);
  await failure.locator("summary").filter({ hasText: "查看历史回执" }).click();
  evidence.failureReceipt = await failure.locator("details").filter({ hasText: "查看历史回执" }).innerText();
  await text(failure, new RegExp(failureReason)).waitFor();
}

/** Exercise actual Git patch, long transcript and raster previews on the packaged page. */
async function layout(page: Page, evidence: Evidence) {
  await page.goto(layoutFixture.origin + parentHref);
  await heading(page, familyTitle).waitFor();
  const [bar] = await boxes(page.getByRole("banner"));
  expect(bar.height).toBeGreaterThanOrEqual(48);
  expect(bar.height).toBeLessThanOrEqual(52);
  const headerControls = await boxes(
    page.locator(".masthead .header-controls > *, .masthead .wordmark").filter({ visible: true }),
  );
  for (const control of headerControls) {
    expect(control.y).toBeGreaterThanOrEqual(bar.y);
    expect(control.y + control.height).toBeLessThanOrEqual(bar.y + bar.height);
  }
  evidence.topBar = { height: bar.height, controls: headerControls.length };
  expect(await page.getByRole("tab").count()).toBe(5);
  await pageWidth(page, evidence, "parent narrow width");
  await tab(page, "会话").click();
  await page.locator(".session-card").filter({ hasText: childSession }).first().click();
  const badge = text(panel(page), "推理 ×2");
  await badge.waitFor();
  expect(await badge.locator("..").getAttribute("title")).toMatch(/2\s*条.*加密/);
  expect(await panel(page).innerText()).not.toContain(cipherSecret);
  await contrast(badge, evidence, "merged reasoning badge");
  await wheelDocument(page, page.locator(".session-detail"));

  await tab(page, "变更").click();
  await panel(page)
    .getByRole("button", { name: "fixtures", ...exact })
    .click();
  await panel(page)
    .getByRole("button", { name: /last-fixture\.txt/ })
    .click();
  const patch = panel(page).getByRole("region", { name: "文件补丁", ...exact });
  await text(patch, new RegExp(finalDiff)).waitFor();
  await scrollToEnd(patch, evidence, "horizontal patch scrolling");
  await wheelDocument(page, page.locator(".change-detail"));
  await pageWidth(page, evidence, "diff width");

  const [image] = await makeImages(page);
  writeFixtureFile(
    artifactFile(layoutFixture, instance, primaryTask, image.name),
    new Uint8Array(image.bytes),
  );
  await tab(page, "文件与事件").click();
  const tree = panel(page).getByRole("navigation", { name: "任务文件" });
  if (!(await tree.isVisible())) await panel(page).getByRole("button", { name: "规格与运行文件" }).click();
  await tree.getByRole("button", { name: image.name, ...exact }).click();
  const img = panel(page).getByRole("img");
  await img.waitFor();
  evidence.image = await img.evaluate(async (node) => {
    const bitmap = node as HTMLImageElement;
    await bitmap.decode();
    return {
      width: bitmap.naturalWidth,
      height: bitmap.naturalHeight,
      validatedRaster: bitmap.src.startsWith("data:image/png;base64,"),
    };
  });
  expect(evidence.image).toEqual({ width: image.width, height: image.height, validatedRaster: true });
}

for (const theme of ["light", "dark"] as const) {
  for (const width of [1440, 375]) {
    test(`B01–B04 real Chrome family acceptance ${theme} ${width}`, async () => {
      const viewport = { width, height: width === 1440 ? 1000 : 900 };
      const page = await browser.newPage({
        viewport,
        colorScheme: theme,
        locale: "zh-CN",
        timezoneId: "UTC",
      });
      page.setDefaultTimeout(4500);
      const traffic = observeBrowser(page);
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("console", (entry) => {
        if (entry.type() === "error") errors.push(entry.text());
      });
      const evidence: Evidence = {
        ...source,
        browser: "Google Chrome " + browser.version(),
        viewport,
        theme,
        assertions: [],
        result: "fail",
      };
      const assertions = evidence.assertions as string[];
      try {
        const phases = [
          [
            "B01 active and archive nesting, filters, dispositions, breadcrumbs",
            async () => {
              await page.goto(fixture.origin + cockpit);
              await page.waitForFunction((value) => document.documentElement.dataset.theme === value, theme);
              await relations(page, evidence);
            },
          ],
          [
            "B02 Meta and Control shortcuts, annotation, zero pre-selection traffic",
            async () => {
              await page.goto(fixture.origin + cockpit);
              await shortcuts(page, traffic, evidence);
            },
          ],
          [
            "B03 CLI rollup, row audit states, cover and warnings",
            async () => {
              await page.goto(fixture.origin + href(familyChildren[0].id));
              await heading(page, familyChildren[0].title).waitFor();
              await cost(page, evidence);
            },
          ],
          ["B03 real gates and historical evidence", () => evidenceChecks(page, evidence)],
          [
            "B04 one-row masthead, five tabs, contrast, page scroll, wide diff, merged reasoning, raster",
            () => layout(page, evidence),
          ],
        ] as const;
        const failures: string[] = [];
        for (const [label, run] of phases) {
          try {
            await run();
            assertions.push(label);
          } catch (error) {
            failures.push(label + "\n" + String(error));
          }
        }
        expect(failures).toEqual([]);
        expect(traffic.errors).toEqual([]);
        expect(errors).toEqual([]);
        expect([...traffic.methods]).toEqual(["GET"]);
        evidence.result = "pass";
      } catch (error) {
        evidence.failure = String(error).replaceAll(fixture.origin, "<fixture>");
        throw error;
      } finally {
        evidence.requests = traffic.paths.map(({ pathname, search }) => pathname + search);
        evidence.requestCount = traffic.paths.length;
        evidence.responses = traffic.responses;
        evidence.consoleErrors = errors;
        evidence.pageErrors = traffic.errors;
        if (output)
          await Bun.write(
            join(output, `family-${theme}-${width}.json`),
            JSON.stringify(evidence, null, 2) + "\n",
          );
        await page.close();
      }
    }, 60_000);
  }
}

test("B05 native Chrome keeps the relationship snapshot through a delayed SSE refresh and transient failure", async () => {
  const local = browserFixture(build.dist, { localGit: true });
  const proxy = snapshotProxy(local.origin);
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(5000);
  const traffic = observeBrowser(page);
  const consoleErrors: string[] = [];
  page.on("console", (entry) => {
    if (entry.type() === "error") consoleErrors.push(entry.text());
  });
  const evidence: Evidence = {
    ...source,
    browser: "Google Chrome " + browser.version(),
    path: cockpit,
    result: "fail",
  };
  try {
    seedBrowserFamily(local);
    await local.start();
    await installSnapshotTrace(page, [familyTitle, renamedTitle]);
    await page.goto(proxy.origin + cockpit);
    await heading(page, familyTitle).waitFor();
    await observedSource(page, "open", "/api/events?instance=alpha");
    const original = page.locator(".task-card").filter({ has: heading(page, familyTitle) });
    await text(original, /5\s*个子任务/).waitFor();

    const refresh = proxy.hold(overviewApi, false, (reply) => {
      reply.status = 503;
      reply.body = JSON.stringify({
        error: { code: "ledger_busy", message: "Family fixture read busy", retryable: true },
      });
    });
    await beginFrames(page);
    const ledger = local.alpha.ledger!;
    ledger.db.query("UPDATE tasks SET title=? WHERE task_id=?").run(renamedTitle, primaryTask);
    ledger.openTask({
      task_id: "family-new",
      parent_task_id: primaryTask,
      title: "New child while overview is cached",
      endpoint: "local",
      depth: "targeted",
    });
    ledger.db.query("PRAGMA wal_checkpoint(PASSIVE)").get();
    await Promise.race([
      refresh.arrived,
      Bun.sleep(5500).then(() => {
        throw new Error("SSE did not refresh overview");
      }),
    ]);
    await heading(page, familyTitle).waitFor();
    expect(await link(original, parentHref).first().isVisible()).toBe(true);
    expect(await heading(page, renamedTitle).count()).toBe(0);
    await refresh.release();

    const problem = page.getByRole("alert").filter({ hasText: "Family fixture read busy" }).first();
    await problem.waitFor();
    await heading(page, familyTitle).waitFor();
    await problem.getByRole("button", { name: "重试", ...exact }).click();
    const latest = page.locator(".task-card").filter({ has: heading(page, renamedTitle) });
    await text(latest, /6\s*个子任务/).waitFor();
    await heading(page, "New child while overview is cached").waitFor();
    await checkFrames(page, cockpit, { required: [familyTitle, renamedTitle], noLoading: true }, (frames) => {
      evidence.frames = frames;
    });
    expect(
      traffic.paths.filter(({ pathname }) =>
        /\/tasks\/[^/]+\/(?:changes|diff|cost|sessions|artifacts)$/.test(pathname),
      ),
    ).toEqual([]);
    expect(traffic.errors).toEqual([]);
    expect(consoleErrors.every((error) => error.includes("503"))).toBe(true);
    expect(consoleErrors).toHaveLength(1);
    evidence.result = "pass";
  } catch (error) {
    evidence.failure = String(error).replaceAll(proxy.origin, "<fixture>");
    throw error;
  } finally {
    evidence.requests = traffic.paths.map(({ pathname, search }) => pathname + search);
    evidence.requestCount = traffic.paths.length;
    evidence.responses = traffic.responses;
    evidence.consoleErrors = consoleErrors;
    evidence.pageErrors = traffic.errors;
    if (output)
      await Bun.write(join(output, "family-refresh.json"), JSON.stringify(evidence, null, 2) + "\n");
    await page.close();
    await proxy.close();
    await local.close();
  }
}, 30_000);
