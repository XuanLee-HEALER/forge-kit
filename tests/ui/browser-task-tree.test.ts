import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Browser, Locator, Page } from "playwright-core";
import type { WorkspaceData, ArchivedData } from "../../ui/src/telemetry/types";
import { archiveTask, primaryTask } from "./browser-content";
import {
  archiveChild,
  archiveTitle,
  familyChildren,
  familyTitle,
  missingParent,
  orphan,
  seedBrowserFamily,
} from "./browser-family-fixture";
import { browserBuild, browserFixture, observeBrowser, taskHref } from "./browser-fixture";
import { advance, installSnapshotTrace, observedSource, snapshotProxy } from "./browser-snapshot-fixture";
import { instancePath } from "./http-fixture";
import { taskWithSession } from "./session-fixture";

const build = browserBuild();
const workspaceApi = instancePath("alpha") + "/workspace";
const archiveApi = instancePath("alpha") + "/archived";
const stream = "/api/events";
const exact = { exact: true };
const repairedTitle = "Archive parent supplied by refreshed workspace";
const orphanTitle = "Orphan family task";
const sister = "archive-sister";
const originalMatch = "Archive filter needle";
const changedMatch = "New archive filter needle";
const formerMatch = "Former archive result";
const sisterTitle = "Archive sister before refresh";
const updatedTitle = "Activity after snapshot refresh";
const retryTitle = "Activity after retry";
const retryChildTitle = "Child delivered by successful retry";
const bravoTitle = "Bravo copy of the active parent";
const bravoChildTitle = "Bravo child in its own workspace";
const transferId = "moving-parent";
const transferTitle = "Parent moving to the archive";
const transferChildTitle = "Cancelled child moving with the parent";
let browser: Browser;

beforeAll(async () => {
  await build.prepare();
  browser = await build.launch();
}, 45_000);

afterAll(async () => {
  try {
    await browser?.close();
  } finally {
    build.cleanup();
  }
});

function zones(page: Page) {
  return {
    active: page.locator("section").filter({ has: page.getByRole("heading", { name: /^活动任务/ }) }),
    archive: page.locator("section").filter({ has: disclosure(page) }),
  };
}

function disclosure(page: Page) {
  return page.getByRole("button", { name: "归档账本", exact: true });
}

function tree(zone: Locator, title: string) {
  return zone.getByRole("button", { name: new RegExp(`^(展开|收起).*${title}$`) });
}

function title(scope: Locator, name: string) {
  return scope.getByText(name, exact);
}

async function expansion(button: Locator, expanded: boolean) {
  await button.waitFor();
  expect(await button.getAttribute("aria-expanded")).toBe(String(expanded));
}

async function counts(scopes: ReturnType<typeof zones>, active: number, archive: number) {
  await scopes.active.getByRole("heading", { name: new RegExp(`^活动任务\\s+${active}$`) }).waitFor();
  await scopes.archive.getByText(`${archive} 条`, exact).waitFor();
  return [active, archive];
}

function databaseState(fixture: ReturnType<typeof browserFixture>) {
  return [fixture.alpha.ledger!, fixture.bravo.ledger!].map(({ db }) => ({
    tasks: db.query("SELECT * FROM tasks ORDER BY task_id").all(),
    events: db.query("SELECT * FROM events ORDER BY seq").all(),
  }));
}

function workspaceResult(page: Page, status: number) {
  return page.waitForResponse(
    (response) => new URL(response.url()).pathname === workspaceApi && response.status() === status,
  );
}

test("T04 Chrome recomputes archived search and families over SSE, retains trees through retry and resets on instance switch", async () => {
  const fixture = browserFixture(build.dist);
  const proxy = snapshotProxy(fixture.origin);
  const page = await browser.newPage();
  page.setDefaultTimeout(5500);
  const traffic = observeBrowser(page);
  const { active, archive } = zones(page);
  const search = archive.getByRole("searchbox", { name: "搜索归档任务", ...exact });
  const checkCounts = () => counts({ active, archive }, 6, 7);
  const initialChild = familyChildren[0];
  try {
    seedBrowserFamily(fixture);
    const { alpha, bravo } = fixture;
    const alphaLedger = alpha.ledger!;
    const bravoLedger = bravo.ledger!;
    taskWithSession(alphaLedger, sister, { status: "CANCELLED", end: 92 });
    alphaLedger.db
      .query("UPDATE tasks SET parent_task_id=?, title=? WHERE task_id=?")
      .run(archiveTask, sisterTitle, sister);
    bravoLedger.db.query("UPDATE tasks SET title=? WHERE task_id=?").run(bravoTitle, primaryTask);
    bravoLedger.openTask({
      task_id: initialChild.id,
      parent_task_id: primaryTask,
      title: bravoChildTitle,
      endpoint: "local",
      depth: "targeted",
    });
    const initialState = databaseState(fixture);
    await fixture.start();
    await installSnapshotTrace(page, []);
    const initial = workspaceResult(page, 200);
    await page.goto(proxy.origin + "/w/alpha");
    const first = (await (await initial).json()) as WorkspaceData;
    expect(first.active_tasks?.find(({ task_id }) => task_id === orphan)?.parent_task_id).toBe(missingParent);

    await observedSource(page, "open", stream);
    await title(active, orphanTitle).waitFor();
    const initialCounts = await counts({ active, archive }, 6, 6);
    expect(await active.locator(`a[href="${taskHref("alpha", missingParent)}"]`).count()).toBe(0);
    const activeTree = tree(active, familyTitle);
    await activeTree.click();
    await expansion(activeTree, true);
    await expansion(disclosure(page), false);
    expect(traffic.paths.filter(({ pathname }) => pathname === archiveApi)).toEqual([]);
    await disclosure(page).click();
    await search.fill("filter needle");
    await title(archive, originalMatch).waitFor();
    await expansion(disclosure(page), true);
    await title(archive, sisterTitle).waitFor({ state: "hidden" });
    expect(databaseState(fixture)).toEqual(initialState);

    const refresh = workspaceResult(page, 200);
    taskWithSession(alphaLedger, missingParent, { status: "CANCELLED", end: 92 });
    alphaLedger.db.query("UPDATE tasks SET title=? WHERE task_id=?").run(repairedTitle, missingParent);
    alphaLedger.db.query("UPDATE tasks SET title=? WHERE task_id=?").run(formerMatch, archiveChild);
    alphaLedger.db.query("UPDATE tasks SET title=? WHERE task_id=?").run(changedMatch, sister);
    advance(fixture, alpha.path, primaryTask, updatedTitle);
    const afterRefreshWrite = databaseState(fixture);
    await observedSource(page, "ledger.milestone", stream, 1, primaryTask);
    const second = (await (await refresh).json()) as WorkspaceData;
    expect(second.active_tasks?.find(({ task_id }) => task_id === orphan)?.parent_task_id).toBe(
      missingParent,
    );
    await title(archive, changedMatch).waitFor();
    await title(archive, originalMatch).waitFor({ state: "hidden" });
    await title(archive, formerMatch).waitFor({ state: "hidden" });
    await title(active, orphanTitle).waitFor();
    const repairedCounts = await checkCounts();
    await search.clear();
    await expansion(tree(active, updatedTitle), true);
    await title(active, initialChild.title).waitFor();
    await expansion(disclosure(page), true);
    await title(archive, repairedTitle).waitFor();
    await active
      .locator(`a[href="${taskHref("alpha", missingParent)}"]`)
      .filter({ hasText: repairedTitle })
      .waitFor();
    expect(databaseState(fixture)).toEqual(afterRefreshWrite);

    const activeUpdatedTree = tree(active, updatedTitle);
    const refreshFailure = proxy.hold(workspaceApi, false, (reply) => {
      reply.status = 503;
      reply.body = JSON.stringify({
        error: { code: "ledger_busy", message: "Family fixture read busy", retryable: true },
      });
    });
    const failure = workspaceResult(page, 503);
    alphaLedger.db.query("UPDATE tasks SET title=? WHERE task_id=?").run(retryChildTitle, initialChild.id);
    advance(fixture, alpha.path, primaryTask, retryTitle);
    const afterRetryWrite = databaseState(fixture);
    await observedSource(page, "ledger.milestone", stream, 2, primaryTask);
    await refreshFailure.arrived;
    const pendingCounts = await checkCounts();
    await expansion(activeUpdatedTree, true);
    await expansion(disclosure(page), true);
    await title(active, initialChild.title).waitFor();
    await title(active, retryTitle).waitFor({ state: "hidden" });
    await title(archive, formerMatch).waitFor();
    await refreshFailure.release();
    expect((await (await failure).json()).error.retryable).toBe(true);
    const problem = page.getByRole("alert").filter({ hasText: "Family fixture read busy" }).first();
    await problem.waitFor();
    const failedCounts = await checkCounts();
    await expansion(activeUpdatedTree, true);
    await expansion(disclosure(page), true);
    await title(active, initialChild.title).waitFor();
    await activeUpdatedTree.click();
    await title(active, initialChild.title).waitFor({ state: "hidden" });
    await activeUpdatedTree.click();

    const retry = workspaceResult(page, 200);
    await problem.getByRole("button", { name: "重试", ...exact }).click();
    const retried = (await (await retry).json()) as WorkspaceData;
    expect(retried.active_tasks?.find(({ task_id }) => task_id === initialChild.id)?.title).toBe(
      retryChildTitle,
    );
    await title(active, retryChildTitle).waitFor();
    await title(active, updatedTitle).waitFor({ state: "hidden" });
    await problem.waitFor({ state: "hidden" });
    const retriedCounts = await checkCounts();
    await expansion(tree(active, retryTitle), true);
    await expansion(disclosure(page), true);

    await page.locator(".breadcrumbs").getByRole("link", { name: "工作台", exact: true }).click();
    await page.locator(`a[href="/w/bravo"]`).first().click();
    await page.waitForURL("**/w/bravo");
    const bravoTree = tree(active, bravoTitle);
    await expansion(bravoTree, false);
    await title(active, bravoChildTitle).waitFor({ state: "hidden" });
    await bravoTree.click();
    const bravoChild = active.getByRole("link", { name: bravoChildTitle, ...exact });
    await bravoChild.waitFor();
    expect(await bravoChild.getAttribute("href")).toBe(taskHref("bravo", initialChild.id));
    await title(active, retryChildTitle).waitFor({ state: "hidden" });
    await page.locator(".breadcrumbs").getByRole("link", { name: "工作台", exact: true }).click();
    await page.locator(`a[href="/w/alpha"]`).first().click();
    await page.waitForURL("**/w/alpha");
    await expansion(tree(active, retryTitle), false);
    await expansion(disclosure(page), false);

    await title(active, retryChildTitle).waitFor({ state: "hidden" });
    await title(active, bravoChildTitle).waitFor({ state: "hidden" });
    expect(databaseState(fixture)).toEqual(afterRetryWrite);
    expect([...traffic.methods]).toEqual(["GET"]);
    expect(traffic.errors).toEqual([]);
    console.info("T04 Chrome " + browser.version(), {
      overview: traffic.responses.filter(({ path }) => path.endsWith("/workspace")),
      counts: { initialCounts, repairedCounts, pendingCounts, failedCounts, retriedCounts },
      methods: [...traffic.methods],
    });
  } finally {
    await page.close();
    await proxy.close();
    await fixture.close();
  }
}, 35_000);

test("T04 Chrome preserves the active tree and updates the opened archive when a family becomes terminal", async () => {
  const fixture = browserFixture(build.dist);
  const page = await browser.newPage();
  page.setDefaultTimeout(5500);
  const traffic = observeBrowser(page);
  const scopes = zones(page);
  const { active, archive } = scopes;
  try {
    seedBrowserFamily(fixture);
    const ledger = fixture.alpha.ledger!;
    ledger.openTask({
      task_id: transferId,
      title: transferTitle,
      endpoint: "local",
      depth: "targeted",
      session_id: "moving-family-session",
    });
    const child = "moving-child";
    ledger.openTask({
      task_id: child,
      parent_task_id: transferId,
      title: transferChildTitle,
      endpoint: "local",
      depth: "targeted",
    });
    ledger.cancelTask({ task_id: child, reason: "Fixture child finished before parent" });
    const initialState = databaseState(fixture);
    await fixture.start();
    await installSnapshotTrace(page, []);
    await page.goto(fixture.origin + "/w/alpha");
    await observedSource(page, "open", stream);
    await tree(active, transferTitle).click();
    await title(active, transferChildTitle).waitFor();
    await counts(scopes, 7, 6);
    await tree(active, familyTitle).click();
    await expansion(tree(active, familyTitle), true);
    await expansion(disclosure(page), false);
    await disclosure(page).click();
    await title(archive, archiveTitle).waitFor();
    expect(databaseState(fixture)).toEqual(initialState);

    const refresh = page.waitForResponse(async (response) => {
      if (new URL(response.url()).pathname !== archiveApi || response.status() !== 200) return false;
      const result = (await response.json()) as ArchivedData;
      return result.archived_tasks.some(
        ({ task_id, status }) => task_id === transferId && status === "CANCELLED",
      );
    });
    ledger.cancelTask({ task_id: transferId, reason: "Fixture completed" });
    ledger.db.query("PRAGMA wal_checkpoint(PASSIVE)").get();
    const afterCancel = databaseState(fixture);
    await observedSource(page, "ledger.milestone", stream, 1, transferId);
    const latest = (await (await refresh).json()) as ArchivedData;

    expect(latest.archived_tasks.find(({ task_id }) => task_id === transferId)?.status).toBe("CANCELLED");
    await tree(active, transferTitle).waitFor({ state: "hidden" });
    await title(archive, transferTitle).waitFor();
    const childRow = archive.getByRole("row").filter({
      has: page.locator(`a[href="${taskHref("alpha", child)}"]`).filter({ hasText: transferChildTitle }),
    });
    await childRow.waitFor();
    expect(await childRow.count()).toBe(1);
    await childRow.locator(`a[href="${taskHref("alpha", transferId)}"]`).waitFor();
    await title(active, transferChildTitle).waitFor({ state: "hidden" });
    await counts(scopes, 6, 7);
    await expansion(tree(active, familyTitle), true);
    await expansion(disclosure(page), true);
    expect(databaseState(fixture)).toEqual(afterCancel);
    expect([...traffic.methods]).toEqual(["GET"]);
  } finally {
    await page.close();
    await fixture.close();
  }
}, 20_000);
