import { afterAll, beforeAll, expect, test } from "bun:test";
import { appendFileSync, existsSync, renameSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import type { Browser, Locator, Page, Request } from "playwright-core";
import { join } from "node:path";
import { archiveTask, childSession, primaryTask } from "./browser-content";
import { browserBuild, browserFixture, observeBrowser, requestAfter, taskHref } from "./browser-fixture";
import {
  binaryFile,
  branchReason,
  commit,
  costHref,
  deferredResponse,
  installM3Data,
  instanceApi,
  largeFile,
  literalFile,
  lockedFile,
  marker,
  missingPrice,
  sameFile,
  taskApi,
} from "./browser-changes-cost-fixture";
import { settleFrames, snapshotProxy } from "./browser-snapshot-fixture";
import { writeFixtureFile } from "./http-fixture";
import { encodeRecord, turn } from "./session-fixture";

const build = browserBuild();
let browser: Browser;
let registryScript: string;
beforeAll(async () => {
  const [, registry] = await Promise.all([
    build.prepare(),
    Bun.build({
      entrypoints: [join(import.meta.dir, "browser-changes-cost-registry.tsx")],
      tsconfig: join(import.meta.dir, "../../ui/tsconfig.json"),
      target: "browser",
    }),
  ]);
  expect(registry.success).toBe(true);
  registryScript = await registry.outputs[0].text();
  browser = await build.launch();
  console.info(`M3 browser Chrome ${browser.version()}`);
}, 30_000);
afterAll(async () => {
  try {
    await browser?.close();
  } finally {
    build.cleanup();
  }
});

const exact = { exact: true };
const button = (at: Locator | Page, name: string) => at.getByRole("button", { name, ...exact });
const title = (at: Locator | Page, name: string) => at.getByRole("heading", { name, ...exact });
const tree = (at: Locator | Page) => at.getByRole("navigation", { name: "变更文件目录" });
const leaf = (at: Locator | Page, path: string) => tree(at).getByTitle(path, exact);
const show = (at: Locator) => at.waitFor({ state: "visible" });
const patch = (at: Locator) => at.getByRole("region", { name: "文件补丁" });
const count = (traffic: ReturnType<typeof observeBrowser>, path: string) =>
  traffic.paths.filter((url) => url.pathname === path).length;
const diffCount = (traffic: ReturnType<typeof observeBrowser>) => count(traffic, `${taskApi}/diff`);
const listCount = (traffic: ReturnType<typeof observeBrowser>) => count(traffic, `${taskApi}/changes`);

async function withPage(
  theme: "light" | "dark",
  scenario: string,
  check: (scope: {
    page: Page;
    fixture: ReturnType<typeof browserFixture>;
    proxy: ReturnType<typeof snapshotProxy>;
    traffic: ReturnType<typeof observeBrowser>;
    data: Awaited<ReturnType<typeof installM3Data>>;
  }) => Promise<void>,
) {
  const fixture = browserFixture(build.dist);
  const proxy = snapshotProxy(fixture.origin);
  const context = await browser.newContext({ viewport: { width: 1360, height: 820 }, colorScheme: theme });
  await context.addInitScript((value) => {
    if (location.protocol === "http:") localStorage.setItem("forge-ui-theme", value);
  }, theme);
  try {
    await fixture.start();
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    await page.addInitScript(() => {
      const frames: {
        topic: string;
        data: Record<string, unknown>;
        source: number;
        path: string;
        at: number;
      }[] = [];
      Object.assign(globalThis, { m3TestFrames: frames });
      let connection = 0;
      globalThis.EventSource = class extends EventSource {
        constructor(url: string | URL, options?: EventSourceInit) {
          super(url, options);
          const source = ++connection;
          const address = new URL(url, location.href);
          const record = (topic: string, data: Record<string, unknown> = {}) =>
            frames.push({
              topic,
              data,
              source,
              path: address.pathname + address.search,
              at: performance.now(),
            });
          record("create");
          this.addEventListener("open", () => record("open"));
          this.addEventListener("error", () => record("error"));
          const close = this.close.bind(this);
          this.close = () => {
            record("close");
            close();
          };
          for (const topic of [
            "ledger.milestone",
            "instance.health",
            "session.activity",
            "snapshot.required",
          ]) {
            this.addEventListener(topic, (event) => {
              const { instance_id, task_id, session_id, seq, available, reason } = JSON.parse(
                (event as MessageEvent).data,
              );
              record(topic, { instance_id, task_id, session_id, seq, available, reason });
            });
          }
        }
      };
      customElements.define(
        "x-m3-fixture",
        class extends HTMLElement {
          connectedCallback() {
            Reflect.set(globalThis, "m3ElementRan", true);
          }
        },
      );
    });
    const traffic = observeBrowser(page);
    const data = await installM3Data(page, proxy.origin);
    await check({ page, fixture: { ...fixture, origin: proxy.origin }, proxy, traffic, data });
    expect(traffic.errors).toEqual([]);
    expect([...traffic.methods]).toEqual(["GET"]);
    console.info(
      `M3 ${scenario} ${theme} ${JSON.stringify({
        changes: listCount(traffic),
        diff: diffCount(traffic),
        taskCost: count(traffic, `${taskApi}/cost`),
        archiveCost: count(traffic, `${instanceApi}/tasks/${archiveTask}/cost`),
        instanceCost: count(traffic, `${instanceApi}/cost`),
        responses: traffic.responses
          .filter(({ path }) => /\/(?:changes|diff|cost|events)$/.test(path))
          .map(({ path, status }) => `${path.split("/").at(-1)}/${status}`),
      })}`,
    );
  } finally {
    await context.close();
    await proxy.close();
    await fixture.close();
  }
}

async function activate(page: Page, name: string) {
  await page.getByRole("tab", { name, ...exact }).click();
  const panel = page.getByRole("tabpanel", { name, ...exact });
  await show(panel);
  return panel;
}

async function selectFile(panel: Locator, path: string) {
  await leaf(panel, path).click();
  expect(await leaf(panel, path).getAttribute("aria-pressed")).toBe("true");
}

async function literalAndInert(page: Page, at: Locator, text: string) {
  expect(await at.textContent()).toContain(text);
  expect(await page.locator("x-m3-fixture").count()).toBe(0);
  expect(await page.evaluate(() => Reflect.get(globalThis, "m3ElementRan"))).toBeUndefined();
}

async function computedDiffStyle(at: Locator) {
  return at.evaluate((root) => {
    const insert = root.querySelector('[data-line="add"]')!;
    const remove = root.querySelector('[data-line="delete"]')!;
    const code = root.querySelector(".diff-code")!;
    return {
      add: getComputedStyle(insert).backgroundColor,
      delete: getComputedStyle(remove).backgroundColor,
      font: getComputedStyle(code).fontFamily,
      whiteSpace: getComputedStyle(code).whiteSpace,
    };
  });
}

for (const theme of ["light", "dark"] as const) {
  test(`M3 B01 built directory, lazy diff, line alignment and inert text in ${theme} Chrome`, async () => {
    await withPage(theme, "B01", async ({ page, fixture, traffic }) => {
      await page.goto(`${fixture.origin}/w/alpha`);
      await page
        .locator(".telemetry-workspace-table")
        .getByRole("link", { name: primaryTask, ...exact })
        .click();
      await page.waitForURL(`${fixture.origin}${taskHref("alpha")}`);
      await page.waitForFunction((wanted) => document.documentElement.dataset.theme === wanted, theme);
      await show(title(page, primaryTask));
      expect([listCount(traffic), diffCount(traffic)]).toEqual([0, 0]);
      const changePanel = await activate(page, "变更");
      const summaryTree = tree(page);
      await show(button(summaryTree, "./"));
      expect(await button(summaryTree, "./").getAttribute("aria-expanded")).toBe("true");
      expect(await page.getByRole("combobox", { name: "仓库" }).inputValue()).toBe(".");
      expect(await page.locator(".change-branch").textContent()).toBe("feature/root");
      expect(await page.locator(".change-totals").textContent()).toContain("5 个文件+8−4");
      expect(await summaryTree.locator(".file-tree .file-tree > li > button").first().textContent()).toBe(
        "z-suite",
      );
      await button(summaryTree, "z-suite").click();
      expect(await leaf(page, lockedFile).locator('[title="重命名"]').textContent()).toBe("R");
      expect(await leaf(page, lockedFile).locator('[title="锁定测试"]').textContent()).toBe("锁测");
      expect(await leaf(page, largeFile).locator('[title="快轨禁区"]').textContent()).toBe("禁区");
      expect(await leaf(page, lockedFile).locator(".change-counts").textContent()).toBe("+2−1");
      await literalAndInert(page, leaf(page, literalFile), literalFile);
      expect([listCount(traffic), diffCount(traffic), count(traffic, `${taskApi}/cost`)]).toEqual([1, 0, 0]);
      expect(await page.getByRole("dialog").count()).toBe(0);

      const request = await requestAfter(page, `${taskApi}/diff`, () => leaf(page, sameFile).click());
      expect(Object.fromEntries(new URL(request.url()).searchParams)).toEqual({
        repo: ".",
        mode: "range",
        path: sameFile,
      });
      expect((await request.response())?.status()).toBe(200);
      const dialog = changePanel;
      const unified = patch(dialog).locator('[data-view="unified"]');
      await show(unified);
      expect(await button(dialog, "Unified").getAttribute("aria-pressed")).toBe("true");
      expect(await unified.locator("tbody tr td.diff-number").allTextContents()).toEqual([
        "7",
        "10",
        "8",
        "",
        "",
        "11",
        "",
        "12",
      ]);
      expect(await unified.locator(".diff-hunk").textContent()).toBe("@@ -7,2 +10,3 @@");
      await literalAndInert(page, unified, `. range ${marker} patch`);
      await literalAndInert(page, dialog.getByRole("combobox", { name: "单提交" }), `${marker} commit`);
      expect(await leaf(dialog, sameFile).getAttribute("aria-pressed")).toBe("true");

      const unifiedStyle = await computedDiffStyle(unified);
      expect(unifiedStyle.font.toLowerCase()).toContain("mono");
      expect(unifiedStyle.whiteSpace).toBe("pre");
      expect(unifiedStyle.add).not.toBe(unifiedStyle.delete);
      expect([unifiedStyle.add, unifiedStyle.delete]).not.toContain("rgba(0, 0, 0, 0)");
      await button(dialog, "Split").click();
      const split = patch(dialog).locator('[data-view="split"]');
      await show(split);
      expect(await split.locator("tbody tr").nth(2).locator("td").allTextContents()).toEqual([
        "8",
        "−  old line",
        "11",
        `+. range ${marker} patch`,
      ]);
      expect(await split.locator("tbody tr").nth(3).locator("td").allTextContents()).toEqual([
        "",
        "",
        "12",
        "+  extra line",
      ]);
      expect(await computedDiffStyle(split)).toEqual(unifiedStyle);
      expect([listCount(traffic), diffCount(traffic)]).toEqual([1, 1]);

      const filter = dialog.getByRole("group", { name: "变更文件筛选" });
      await button(filter, "锁定测试").click();
      await show(leaf(dialog, lockedFile));
      expect(await leaf(dialog, sameFile).count()).toBe(0);
      await dialog.getByRole("searchbox", { name: "搜索文件" }).fill("old-test.ts");
      await show(leaf(dialog, lockedFile));
      await dialog.getByRole("searchbox", { name: "搜索文件" }).fill("does-not-exist");
      await show(dialog.getByText("没有符合筛选条件的文件。", exact));
      await dialog.getByRole("searchbox", { name: "搜索文件" }).clear();
      await button(filter, "二进制").click();
      await selectFile(dialog, binaryFile);
      await show(dialog.getByText("二进制文件，没有文本差异。", exact));
      expect(await patch(dialog).count()).toBe(0);
      await button(filter, "快轨禁区").click();
      await selectFile(dialog, largeFile);
      await show(dialog.getByText("补丁超过显示上限，正文已省略。", exact));
      await show(dialog.getByText("Fixture patch limit reached.", exact));
      expect(await patch(dialog).count()).toBe(0);
      await activate(page, "门禁与进展");
      expect([listCount(traffic), diffCount(traffic), count(traffic, `${taskApi}/cost`)]).toEqual([1, 3, 0]);
      console.info(`M3 diff colors ${theme} ${JSON.stringify(unifiedStyle)}`);
    });
  }, 25_000);
}

async function emptySelection(panel: Locator) {
  await show(panel.getByText("选择一个文件查看代码差异。", exact));
  expect(await leaf(panel, sameFile).getAttribute("aria-pressed")).toBe("false");
  expect(await patch(panel).count()).toBe(0);
  expect(await tree(panel).locator('[aria-pressed="true"]').count()).toBe(0);
}

/** Wait until Chrome has consumed the finalized request or reported that it aborted. */
async function observeSuperseded(request: Request) {
  const response = await request.response();
  if (response) {
    expect(response.status()).toBe(200);
    await response.finished();
    return `HTTP ${response.status()}`;
  }
  const failure = request.failure()?.errorText;
  expect(failure).toMatch(/aborted/i);
  return failure;
}

async function waitFrame(page: Page, topic: string, match: Record<string, unknown>) {
  try {
    await page.waitForFunction(
      ({ expectedTopic, fields }) => {
        const frames = Reflect.get(globalThis, "m3TestFrames") as {
          topic: string;
          data: Record<string, unknown>;
        }[];
        const last = frames.findLast(({ topic }) => topic === expectedTopic);
        return last && Object.entries(fields).every(([key, value]) => last.data[key] === value);
      },
      { expectedTopic: topic, fields: { instance_id: "alpha", ...match } },
    );
  } catch (error) {
    const received = await page.evaluate(() => Reflect.get(globalThis, "m3TestFrames"));
    throw new Error(`Expected SSE ${topic} ${JSON.stringify(match)}. Received ${JSON.stringify(received)}`, {
      cause: error,
    });
  }
}

test("T06 M3 B02 built comparison scopes, superseded responses, real SSE and manual recovery", async () => {
  await withPage("light", "B02", async ({ page, fixture, proxy, traffic, data }) => {
    data.working = false;
    await page.goto(fixture.origin + taskHref("alpha"));
    await show(title(page, primaryTask));
    expect([listCount(traffic), diffCount(traffic)]).toEqual([0, 0]);
    const dialog = await activate(page, "变更");
    await show(leaf(dialog, sameFile));
    await emptySelection(dialog);
    expect([listCount(traffic), diffCount(traffic)]).toEqual([1, 0]);
    const repo = dialog.getByRole("combobox", { name: "仓库" });
    const working = button(dialog, "工作区");
    const refresh = button(dialog, "刷新变更");
    expect(await working.isDisabled()).toBe(true);
    await show(dialog.getByText(branchReason, exact));
    await selectFile(dialog, sameFile);
    await show(patch(dialog));
    let reads = diffCount(traffic);

    const getPatch = async (text: string) => {
      await selectFile(dialog, sameFile);
      await show(patch(dialog).getByText(text));
      expect(diffCount(traffic)).toBe(++reads);
    };
    const switchScope = async (action: () => Promise<unknown>, expected: Record<string, string>) => {
      const request = await requestAfter(page, `${taskApi}/changes`, action);
      expect(Object.fromEntries(new URL(request.url()).searchParams)).toEqual(expected);
      expect((await request.response())?.status()).toBe(200);
      await emptySelection(dialog);
      expect(diffCount(traffic)).toBe(reads);
    };

    await switchScope(() => repo.selectOption("other"), { mode: "range", repo: "other" });
    await show(leaf(dialog, "other-only.txt"));
    await getPatch("other range fixture patch");
    await switchScope(() => dialog.getByRole("combobox", { name: "单提交" }).selectOption(commit), {
      mode: "commit",
      repo: "other",
      commit,
    });
    await show(leaf(dialog, "commit-only.txt"));
    await getPatch("other commit fixture patch");
    await switchScope(() => button(dialog, "完整变更").click(), { mode: "range", repo: "other" });
    await show(leaf(dialog, "other-only.txt"));
    await getPatch("other range fixture patch");
    data.working = true;
    const refreshDirectory = page.waitForRequest((request) => {
      const url = new URL(request.url());
      return url.pathname === `${taskApi}/changes` && url.searchParams.get("mode") === "range";
    });
    const refreshedRange = await requestAfter(page, `${taskApi}/diff`, () => refresh.click());
    expect((await (await refreshDirectory).response())?.status()).toBe(200);
    expect((await refreshedRange.response())?.status()).toBe(200);
    expect(diffCount(traffic)).toBe(++reads);
    expect(await working.isEnabled()).toBe(true);
    await switchScope(() => working.click(), { mode: "working", repo: "other" });
    await show(leaf(dialog, "work-first.txt"));
    await getPatch("working first patch");

    const oldDiff = deferredResponse();
    data.delayedDiff = oldDiff;
    await page.evaluate(() => {
      const present = () => {
        const text = document.querySelector('[role="region"][aria-label="文件补丁"]')?.textContent ?? "";
        const repo = document.querySelector<HTMLSelectElement>('select[aria-label="仓库"]')?.value;
        return text.includes("obsolete patch text") || (repo === "." && text.includes("working first patch"));
      };
      const seen: boolean[] = [];
      Reflect.set(window, "stalePatchSamples", seen);
      new MutationObserver(() => seen.push(present())).observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true,
      });
      const sample = () => {
        seen.push(present());
        requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });
    const obsoleteDiffRequest = await requestAfter(page, `${taskApi}/diff`, () =>
      selectFile(dialog, "work-first.txt"),
    );
    await oldDiff.arrival.promise;
    try {
      expect(diffCount(traffic)).toBe(++reads);
      await switchScope(() => repo.selectOption("."), { mode: "range", repo: "." });
      await getPatch(`. range ${marker} patch`);
    } finally {
      oldDiff.release.resolve();
      await oldDiff.done.promise;
    }
    const obsoleteDiffStatus = await observeSuperseded(obsoleteDiffRequest);
    await show(patch(dialog).getByText(`. range ${marker} patch`));
    expect(await dialog.getByText("obsolete patch text", exact).count()).toBe(0);
    await settleFrames(page);
    expect(await page.evaluate(() => Reflect.get(window, "stalePatchSamples"))).not.toContain(true);

    const oldList = deferredResponse();
    data.delayedList = oldList;
    const obsoleteListRequest = await requestAfter(page, `${taskApi}/changes`, () => working.click());
    await oldList.arrival.promise;
    try {
      await switchScope(() => refresh.click(), { mode: "working", repo: "." });
      await show(leaf(dialog, "work-first.txt"));
    } finally {
      oldList.release.resolve();
      await oldList.done.promise;
    }
    const obsoleteListStatus = await observeSuperseded(obsoleteListRequest);
    await show(leaf(dialog, "work-first.txt"));
    expect(await leaf(dialog, "obsolete-list.txt").count()).toBe(0);
    console.info(`M3 superseded responses list=${obsoleteListStatus}, diff=${obsoleteDiffStatus}`);
    await getPatch("working first patch");

    const waiting = dialog.getByText("变更数据待刷新", exact);
    const counts = () => ({ changes: listCount(traffic), diff: diffCount(traffic) });
    type Counts = ReturnType<typeof counts>;
    const recorded: Record<string, { before: Counts; after: Counts }> = {};
    const verifyUnchanged = async (label: string, before: Counts) => {
      await settleFrames(page);
      const after = counts();
      recorded[label] = { before, after };
      expect(after, label).toEqual(before);
    };
    const beforeMilestone = counts();
    const event = fixture.alpha.ledger!.recordDecision({
      task_id: primaryTask,
      key: "browser-m3-live",
      summary: "Chrome fixture commit",
    });
    fixture.alpha.ledger!.db.run("PRAGMA wal_checkpoint(FULL)");
    await waitFrame(page, "ledger.milestone", { task_id: primaryTask, seq: event.seq });
    await show(waiting);
    await show(patch(dialog).getByText("working first patch"));
    await verifyUnchanged("ledger.milestone", beforeMilestone);

    // A successful directory refresh acknowledges the notice and refreshes the selected patch.
    const refreshPatch = async (generation: string) => {
      const dir = requestAfter(page, `${taskApi}/changes`, () => refresh.click());
      const diff = page.waitForRequest((request) => {
        const url = new URL(request.url());
        return url.pathname === `${taskApi}/diff` && url.searchParams.get("path") === sameFile;
      });
      expect((await (await dir).response())?.status()).toBe(200);
      expect((await (await diff).response())?.status()).toBe(200);
      await show(leaf(dialog, `work-${generation}.txt`));
      await show(patch(dialog).getByText(`working ${generation} patch`));
      await waiting.waitFor({ state: "hidden" });
      expect(diffCount(traffic)).toBe(++reads);
    };
    data.generation = "updated";
    await refreshPatch(data.generation);
    expect(await leaf(dialog, "work-first.txt").count()).toBe(0);

    const beforeActivity = counts();
    appendFileSync(fixture.child, encodeRecord(turn(90, "live-fixture", "task_started")));
    await waitFrame(page, "session.activity", { task_id: primaryTask, session_id: childSession });
    await show(waiting);
    await show(patch(dialog).getByText("working updated patch"));
    await verifyUnchanged("session.activity", beforeActivity);
    await refreshPatch(data.generation);

    const beforeHealth = counts();
    const database = fixture.alpha.dbPath;
    // A live read model holds a locking WAL reader. Checkpoint the test writer
    // and retire its sidecars before replacing the actual database file.
    fixture.alpha.ledger!.db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    fixture.alpha.ledger!.closeDb();
    for (const suffix of ["-wal", "-shm"]) {
      if (existsSync(database + suffix)) renameSync(database + suffix, database + suffix + ".m3-retired");
    }
    renameSync(database, `${database}.m3-backup`);
    writeFixtureFile(database, "Browser M3 simulated corrupt database");
    try {
      await waitFrame(page, "instance.health", { available: false });
      await show(page.getByRole("alert").first());
      await patch(dialog).waitFor({ state: "detached" });
      expect(await dialog.getByText("working updated patch", exact).count()).toBe(0);
      await verifyUnchanged("instance.health unavailable", beforeHealth);
    } finally {
      renameSync(`${database}.m3-backup`, database);
    }
    await waitFrame(page, "instance.health", { available: true });
    // A withdrawn binding must establish current workflow identity before Git evidence may be opened again.
    await show(title(page, primaryTask));
    await show(leaf(dialog, sameFile));
    expect(diffCount(traffic)).toBe(beforeHealth.diff);
    await emptySelection(dialog);
    await switchScope(() => button(dialog, "工作区").click(), { mode: "working", repo: "." });
    await getPatch("working updated patch");

    const beforeReconnect = counts();
    const detail = page.waitForResponse(
      (response) => new URL(response.url()).pathname === taskApi + "/workflow",
    );
    proxy.disconnect();
    await page.waitForFunction(() =>
      (Reflect.get(window, "m3TestFrames") as { topic: string }[]).some(({ topic }) => topic === "error"),
    );
    await page.waitForFunction(() => {
      const frames = Reflect.get(window, "m3TestFrames") as { topic: string }[];
      const error = frames.findLastIndex(({ topic }) => topic === "error");
      return error >= 0 && frames.slice(error + 1).some(({ topic }) => topic === "open");
    });
    const reconciled = await detail;
    expect(reconciled.status()).toBe(200);
    expect(await reconciled.finished()).toBeNull();
    await show(waiting);
    await show(patch(dialog).getByText("working updated patch"));
    await verifyUnchanged("reconnect", beforeReconnect);
    data.generation = "recovered";
    await refreshPatch(data.generation);

    data.failDiff = true;
    const failed = await requestAfter(page, `${taskApi}/diff`, () =>
      selectFile(dialog, "work-recovered.txt"),
    );
    expect((await failed.response())?.status()).toBe(503);
    expect(diffCount(traffic)).toBe(++reads);
    const error = dialog.getByRole("alert");
    await show(error.getByText("Fixture diff unavailable", exact));
    const retry = await requestAfter(page, `${taskApi}/diff`, () => button(error, "重试").click());
    expect((await retry.response())?.status()).toBe(200);
    await show(patch(dialog).getByText("working recovered patch"));
    expect(diffCount(traffic)).toBe(++reads);
    data.unavailableDiff = true;
    await selectFile(dialog, sameFile);
    await show(dialog.getByText("Fixture comparison unavailable.", exact));
    expect(await patch(dialog).count()).toBe(0);
    console.info(`T06 Chrome SSE seq=${event.seq} Git request counts ${JSON.stringify(recorded)}`);
    const evidenceDir = process.env.FORGE_BROWSER_SNAPSHOT_EVIDENCE;
    if (evidenceDir) {
      await mkdir(evidenceDir, { recursive: true });
      const frames = await page.evaluate(() => Reflect.get(window, "m3TestFrames"));
      const requests = traffic.paths
        .filter(({ pathname }) => pathname.startsWith("/api/"))
        .map(({ pathname, search }) => ({ method: "GET", path: pathname + search }));
      await Bun.write(
        join(evidenceDir, "chrome-T06-git.json"),
        JSON.stringify(
          {
            chrome: browser.version(),
            requests,
            responses: traffic.responses,
            upstream: proxy.exchanges,
            frames,
            git: recorded,
          },
          null,
          2,
        ),
      );
    }
  });
}, 30_000);

function bucket(at: Locator | Page, table: string, label: string) {
  return at
    .getByRole("table", { name: table })
    .getByRole("rowheader", { name: label, ...exact })
    .locator("..");
}

async function metrics(at: Locator | Page, wanted: readonly string[]) {
  const values = at.locator(".cost-metrics .cost-metric > strong");
  await show(values.nth(3));
  expect(await values.allTextContents()).toEqual([...wanted]);
}

async function checkBuckets(at: Locator | Page, roleShare: string | null, totals: readonly string[]) {
  const executor = bucket(at, "按角色", "executor");
  const stage = bucket(at, "按阶段", "verify");
  const model = bucket(at, "按模型", `${marker} model`);
  for (const [index, row] of [executor, stage, model].entries()) {
    await show(row);
    expect(await row.getByRole("cell").first().textContent()).toBe(totals[index]);
  }
  if (roleShare === null) {
    for (const row of [executor, stage, model]) {
      expect(await row.getByRole("progressbar").count()).toBe(0);
      expect(await row.getByRole("cell").last().textContent()).toBe("—");
    }
  } else {
    expect(await executor.getByRole("progressbar").getAttribute("value")).toBe(roleShare);
    expect(await executor.getByRole("cell").last().textContent()).toBe(`${Number(roleShare) * 100}%`);
    expect(await stage.getByRole("progressbar").getAttribute("value")).toBe("1");
    expect(await model.getByRole("progressbar").getAttribute("value")).toBe("1");
  }
  expect(await bucket(at, "按角色", "unknown").getByRole("progressbar").count()).toBe(0);
}

test("M3 B03 built cost navigation, concrete windows, lazy panels and existing task deep links", async () => {
  await withPage("light", "B03", async ({ page, fixture, traffic }) => {
    const url = fixture.origin + costHref;
    await page.goto(`${fixture.origin}/w/alpha`);
    const nav = page.getByRole("navigation", { name: "工作台路径" });
    const overviewLink = nav.locator('a[href="/w/alpha"]');
    const costLink = page.getByRole("banner").getByRole("link", { name: "成本与返工", ...exact });
    await show(overviewLink);
    expect(await overviewLink.getAttribute("aria-current")).toBe("page");
    const instanceCost = `${instanceApi}/cost`;
    const initial = await requestAfter(
      page,
      instanceCost,
      () => costLink.click(),
      (query) => query.get("days") === "30",
    );
    expect((await initial.response())?.status()).toBe(200);
    await page.waitForURL(url);
    expect(await costLink.getAttribute("aria-current")).toBe("page");
    await show(title(page, "成本与返工"));
    await metrics(page, ["2,000", "50%", "$0.0456", "2 / 3"]);
    await checkBuckets(page, "0.25", ["500", "2,000", "2,000"]);
    await show(page.getByText("缺少摘要", exact));
    await literalAndInert(page, bucket(page, "按模型", `${marker} model`), `${marker} model`);

    await page.goto(url);
    await metrics(page, ["2,000", "50%", "$0.0456", "2 / 3"]);
    await page.reload();
    await metrics(page, ["2,000", "50%", "$0.0456", "2 / 3"]);
    const windows = page.getByRole("group", { name: "成本时间范围" });
    const choose = async (label: string, days: string) => {
      const control = button(windows, label);
      const req = await requestAfter(
        page,
        instanceCost,
        () => control.click(),
        (query) => query.get("days") === days,
      );
      expect((await req.response())?.status()).toBe(200);
      expect(await control.getAttribute("aria-pressed")).toBe("true");
    };
    await choose("7 天", "7");
    await metrics(page, ["1,000", "25%", "$0.0123", "1 / 1"]);
    await checkBuckets(page, "0.5", ["500", "1,000", "1,000"]);
    expect(await page.getByText("完整估价不可用", exact).count()).toBe(0);
    await choose("90 天", "90");
    await metrics(page, ["2,000", "50%", "—", "3 / 5"]);
    await show(page.getByText("完整估价不可用", exact));
    await show(page.getByText(missingPrice, exact));
    await checkBuckets(page, "0.25", ["500", "2,000", "2,000"]);
    await choose("全部", "all");
    await metrics(page, ["—", "—", "—", "3 / 5"]);
    await checkBuckets(page, null, ["500", "2,000", "2,000"]);
    expect(await page.locator(".cost-since").count()).toBe(0);
    await choose("30 天", "30");
    await metrics(page, ["2,000", "50%", "$0.0456", "2 / 3"]);

    const rank = page.locator(".rework-rank");
    const mainLink = rank.getByRole("link", { name: new RegExp(primaryTask) });
    expect(await mainLink.getAttribute("href")).toBe(taskHref("alpha"));
    await mainLink.click();
    await page.waitForURL(fixture.origin + taskHref("alpha"));
    await show(title(page, primaryTask));
    const taskCost = `${taskApi}/cost`;
    const archiveCost = `${instanceApi}/tasks/${archiveTask}/cost`;
    expect([count(traffic, taskCost), count(traffic, archiveCost)]).toEqual([0, 0]);
    const taskPanel = await activate(page, "成本");
    await metrics(taskPanel, ["1,000", "25%", "$0.0123", "1 / 1"]);
    await checkBuckets(taskPanel, "0.5", ["500", "1,000", "1,000"]);
    expect(count(traffic, taskCost)).toBe(1);
    await show(taskPanel.getByText("此任务与其他任务共享会话。", exact));
    expect(await taskPanel.getByRole("link", { name: archiveTask, ...exact }).getAttribute("href")).toBe(
      taskHref("alpha", archiveTask),
    );
    expect(await taskPanel.getByLabel("返工明细").locator("dd").allTextContents()).toEqual([
      "11",
      "3",
      "1",
      "2",
      "3",
      "4",
      "5",
      "6",
      "7",
    ]);
    expect(await taskPanel.getByText("完整估价不可用", exact).count()).toBe(0);
    await page.goBack();
    await page.waitForURL(fixture.origin + taskHref("alpha"));
    await page.goBack();
    await page.waitForURL(url);
    await metrics(page, ["2,000", "50%", "$0.0456", "2 / 3"]);

    await rank.getByRole("link", { name: new RegExp(archiveTask) }).click();
    await page.waitForURL(fixture.origin + taskHref("alpha", archiveTask));
    await show(title(page, archiveTask));
    expect(count(traffic, archiveCost)).toBe(0);
    const archivePanel = await activate(page, "成本");
    await metrics(archivePanel, ["2,000", "50%", "—", "3 / 5"]);
    await checkBuckets(archivePanel, "0.25", ["500", "2,000", "2,000"]);
    await show(archivePanel.getByText("完整估价不可用", exact));
    await show(archivePanel.getByText(missingPrice, exact));
    const archiveRework = archivePanel.getByLabel("返工明细");
    expect(await archiveRework.locator("dt").allTextContents()).toEqual([
      "评审记录数",
      "评审轮数",
      "评审受阻",
      "评审未完成",
      "验证失败",
      "测试失败",
      "Lint 失败",
      "构建失败",
      "规格修订",
    ]);
    expect(await archiveRework.locator("dd").allTextContents()).toEqual([
      "—",
      "—",
      "0",
      "2",
      "3",
      "4",
      "5",
      "6",
      "7",
    ]);
    expect(count(traffic, archiveCost)).toBe(1);
    await page.goBack();
    await page.waitForURL(fixture.origin + taskHref("alpha", archiveTask));
    await page.goBack();
    await page.waitForURL(url);
    await show(title(page, "成本与返工"));

    await page.goto(fixture.origin + taskHref("alpha"));
    await page.reload();
    await activate(page, "会话");
    await show(title(page, "会话树"));
    expect(await page.getByRole("dialog").count()).toBe(0);
    const session = page.locator(".session-card").filter({ has: page.getByText(childSession, exact) });
    await session.click();
    const inspector = page.getByRole("tabpanel", { name: "会话", ...exact });
    await show(inspector.getByText("Child question fixture", exact));
    expect(await inspector.locator(".transcript-session-select code").textContent()).toBe(childSession);
    const artifacts = await activate(page, "文件与事件");
    const artifactTree = artifacts.getByRole("navigation", { name: "任务文件" });
    await show(button(artifactTree, "specs/"));
    await show(button(artifactTree, "runs/"));
    await button(artifactTree, "a.txt").first().click();
    await show(artifacts.getByText("Plain file fixture", exact));
    expect(await artifactTree.getByTitle("a.txt", exact).first().getAttribute("aria-pressed")).toBe("true");
    expect([count(traffic, taskCost), count(traffic, archiveCost)]).toEqual([1, 1]);
  });
}, 30_000);

test("M3 B04 registered task modules use frozen slots, subscriptions and lazy mount boundaries", async () => {
  await withPage("light", "B04", async ({ page, fixture, traffic }) => {
    await page.route("**/browser-changes-cost-registry", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: "<!doctype html><title>Module registration fixture</title>",
      }),
    );
    await page.goto(`${fixture.origin}/browser-changes-cost-registry`);
    await page.addScriptTag({ content: registryScript });
    const registered = await page.evaluate(() => Reflect.get(globalThis, "changeCostRegistry"));
    expect(registered).toEqual([
      {
        id: "changed-files",
        slot: "changes",
        order: 10,
        defaultOpen: true,
        lazy: true,
        topics: ["ledger.milestone", "approval.changed", "instance.health", "session.activity"],
      },
      {
        id: "cost-analytics",
        slot: "cost",
        order: 10,
        defaultOpen: true,
        lazy: true,
        topics: ["ledger.milestone", "instance.health"],
      },
    ]);

    await page.goto(fixture.origin + taskHref("alpha"));
    await show(title(page, primaryTask));
    expect(await page.getByRole("dialog").count()).toBe(0);
    expect([listCount(traffic), diffCount(traffic), count(traffic, `${taskApi}/cost`)]).toEqual([0, 0, 0]);
    const diff = await activate(page, "变更");
    await show(leaf(page, sameFile));
    expect([listCount(traffic), diffCount(traffic), count(traffic, `${taskApi}/cost`)]).toEqual([1, 0, 0]);
    const root = button(tree(page), "./");
    await root.click();
    expect(await root.getAttribute("aria-expanded")).toBe("false");
    expect(await leaf(page, sameFile).count()).toBe(0);
    await root.click();
    await show(leaf(page, sameFile));
    expect([listCount(traffic), diffCount(traffic), count(traffic, `${taskApi}/cost`)]).toEqual([1, 0, 0]);
    await emptySelection(diff);
    expect([listCount(traffic), diffCount(traffic), count(traffic, `${taskApi}/cost`)]).toEqual([1, 0, 0]);
    await selectFile(diff, sameFile);
    await show(patch(diff));
    await activate(page, "门禁与进展");
    await show(title(page, "Spec & Freeze"));
    await settleFrames(page);
    expect([listCount(traffic), diffCount(traffic), count(traffic, `${taskApi}/cost`)]).toEqual([1, 1, 0]);
    const cost = await activate(page, "成本");
    await metrics(cost, ["1,000", "25%", "$0.0123", "1 / 1"]);
    await activate(page, "门禁与进展");
    expect([listCount(traffic), diffCount(traffic), count(traffic, `${taskApi}/cost`)]).toEqual([1, 1, 1]);
  });
}, 25_000);
