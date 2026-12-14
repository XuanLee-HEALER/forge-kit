import { expect } from "bun:test";
import { join } from "node:path";
import type { Page } from "playwright-core";
import type { ChainVerification, EventPage } from "../../ui/src/contracts";
import { primaryTask } from "./browser-content";
import { type browserFixture, type observeBrowser, requestAfter, taskHref } from "./browser-fixture";
import { openTask, taskPath, writeFixtureFile } from "./http-fixture";

const exact = { exact: true };
const word = "orchidnebula";
const summary = "Exact event target fixture";
const button = (page: Page, name: string) => page.getByRole("button", { name, ...exact });
const waitText = (page: Page, text: string) =>
  page.getByText(text, exact).first().waitFor({ state: "visible" });
const pathname = (url: string) => new URL(url).pathname;

const specTasks = [
  [primaryTask, "ssot.md"],
  ["scope-fallback", "scope.md"],
  ["directory-fallback", null],
] as const;

export function seedArtifactTargets({ alpha }: ReturnType<typeof browserFixture>) {
  for (const [task, filename] of specTasks) {
    const ledger = alpha.ledger!;
    if (task !== primaryTask) openTask(ledger, task);
    const spec = join(alpha.path, ".workbench/specs", task);
    const run = join(alpha.path, ".workbench/runs", task);
    writeFixtureFile(join(spec, "guide.md"), "Unselected alternative fixture");
    if (filename) writeFixtureFile(join(spec, filename), filename + " chosen fixture");
    if (filename === "ssot.md") writeFixtureFile(join(spec, "scope.md"), "Lower priority fixture");
    writeFixtureFile(join(run, "ssot.md"), "Wrong scope fixture");
    if (task === primaryTask) {
      const frozen = join(run, "frozen");
      writeFixtureFile(join(frozen, "scope.md"), "## Assumptions & Missing Inputs\n- NONE\n");
      ledger.freezeSpec({ task_id: task, spec_dir: frozen, locked_test_globs: [] });
    }
  }
  const ledger = alpha.ledger!;
  const target = ledger.recordBlocker({
    task_id: primaryTask,
    action: "open",
    blocker_id: "deep-target",
    summary,
  });
  for (let index = 0; index < 55; index++) {
    ledger.recordDecision({ task_id: primaryTask, key: "filtered-" + index, summary: word });
  }
  ledger.recordDecision({
    task_id: primaryTask,
    key: "different-type",
    summary: word,
    supersedes_seq: target.seq,
  });
  ledger.recordDecision({ task_id: primaryTask, key: "other-search", summary: "different fixture text" });
  ledger.recordDecision({ task_id: "other-task", key: "other-task", summary: word });
}

export async function checkSpecTargets(
  page: Page,
  fixture: ReturnType<typeof browserFixture>,
  traffic: ReturnType<typeof observeBrowser>,
) {
  for (const [task, filename] of specTasks) {
    await page.goto(fixture.origin + taskHref("alpha", task));
    await page.getByRole("heading", { name: task, ...exact }).waitFor();
    await page
      .locator('nav[aria-label="四阶段门禁进度"]')
      .getByRole("button", { name: /Grill \/ Spec/ })
      .click();
    const before = traffic.paths.length;
    const path = taskPath("alpha", task) + "/artifact";
    if (filename) {
      await requestAfter(
        page,
        path,
        () => button(page, "查看规格文件").click(),
        (q) => q.get("scope") === "spec" && q.get("path") === filename,
      );
      await waitText(page, filename + " chosen fixture");
      expect(traffic.paths.slice(before).filter((url) => url.pathname === path)).toHaveLength(1);
      expect(await page.getByText("Wrong scope fixture", exact).count()).toBe(0);
      expect(await page.getByText("Lower priority fixture", exact).count()).toBe(0);
    } else {
      await button(page, "查看规格文件").click();
      await waitText(page, "选择一个文件查看内容。");
      const tree = page.getByRole("navigation", { name: "任务文件", ...exact });
      await tree.getByRole("button", { name: "specs/", ...exact }).waitFor();
      expect(await tree.getByRole("button", { name: "runs/", ...exact }).count()).toBe(0);
      expect(traffic.paths.slice(before).some((url) => url.pathname === path)).toBe(false);
    }
    await page.waitForURL("**?tab=artifacts");
    if (task === primaryTask) {
      await page.getByRole("tab", { name: "门禁与进展", ...exact }).click();
      await button(page, "规格文件").first().click();
      await waitText(page, filename + " chosen fixture");
    }
  }
}

async function eventRequest(
  page: Page,
  action: () => Promise<void>,
  query?: (q: URLSearchParams) => boolean,
) {
  const path = taskPath("alpha", primaryTask) + "/events";
  // Refreshes can cancel an event fetch after headers arrive. Read the first completed match.
  const pending = page
    .waitForEvent("requestfinished", (request) => {
      const url = new URL(request.url());
      return url.pathname === path && (query?.(url.searchParams) ?? true);
    })
    .then(async (request) => {
      const response = (await request.response())!;
      expect(response.status()).toBe(200);
      return (await response.json()) as EventPage;
    });
  const [events] = await Promise.all([pending, action()]);
  return events;
}

export async function checkEventTargets(
  page: Page,
  fixture: ReturnType<typeof browserFixture>,
  traffic: ReturnType<typeof observeBrowser>,
) {
  const ledger = fixture.alpha.ledger!;
  const task = taskPath("alpha", primaryTask);
  const chainPath = task + "/verify-chain";
  const snapshot = () => ledger.db.query("SELECT * FROM events ORDER BY seq").all();
  const event = ledger.db
    .query<{ seq: number }, [string]>(
      "SELECT seq FROM events WHERE task_id = ? AND event_type = 'BLOCKER_OPENED'",
    )
    .get(primaryTask)!;
  await page.goto(fixture.origin + taskHref("alpha") + "?tab=artifacts");
  const unfiltered = await eventRequest(page, () => button(page, "账本事件").click());
  expect(unfiltered.events).toHaveLength(50);
  expect(unfiltered.events.some(({ seq }) => seq === event.seq)).toBe(false);
  await page.getByRole("searchbox", { name: "事件全文搜索", ...exact }).fill(word);
  await page.getByRole("textbox", { name: "事件类型", ...exact }).fill("DECISION_LOCKED");
  const filters = (q: URLSearchParams) => q.get("q") === word && q.get("type") === "DECISION_LOCKED";
  const first = await eventRequest(
    page,
    () => button(page, "筛选").click(),
    (q) => filters(q) && !q.has("cursor"),
  );
  expect(first.events).toHaveLength(50);
  const second = await eventRequest(
    page,
    () => button(page, "下一页").click(),
    (q) => filters(q) && q.get("cursor") === String(first.next_cursor),
  );
  await waitText(page, "第 2 页");
  expect(second.events).toHaveLength(5);
  const all = [...first.events, ...second.events];
  expect(new Set(all.map(({ seq }) => seq)).size).toBe(55);
  expect(
    all.every(
      (row) =>
        row.task_id === primaryTask &&
        row.event_type === "DECISION_LOCKED" &&
        JSON.stringify(row.payload).includes(word),
    ),
  ).toBe(true);

  const targetRow = page
    .locator(".timeline-list > li")
    .filter({ has: page.getByText("#" + event.seq, exact) });
  async function jump() {
    await page.getByRole("tab", { name: "门禁与进展", ...exact }).click();
    await page.getByRole("combobox", { name: "里程碑类型", ...exact }).selectOption("BLOCKER_OPENED");
    return eventRequest(
      page,
      () => targetRow.getByRole("button", { name: "原始事件", ...exact }).click(),
      (q) =>
        q.get("limit") === "1" && q.get("cursor") === String(event.seq + 1) && !q.has("q") && !q.has("type"),
    );
  }
  const focused = await jump();
  await page.waitForURL("**?tab=artifacts");
  const expanded = page.locator(".event-list details[open]");
  await expanded.waitFor();
  expect(await expanded.count()).toBe(1);
  const displayed = JSON.parse(await expanded.locator(".data-block").innerText());
  expect(displayed.seq).toBe(event.seq);
  expect(displayed.task_id).toBe(primaryTask);
  expect(focused.events[0]).toMatchObject({ seq: event.seq, task_id: primaryTask });
  expect(traffic.paths.filter((url) => url.pathname === chainPath)).toHaveLength(0);

  async function verifyChain(ok: boolean) {
    const before = snapshot();
    const requested = await requestAfter(page, chainPath, () => button(page, "验证链完整性").click());
    const response = (await requested.response())!;
    expect(response.status()).toBe(200);
    const chain = (await response.json()) as ChainVerification;
    expect(chain.ok).toBe(ok);
    await page.locator(`.chain-result .state[data-state="${ok ? "pass" : "fail"}"]`).waitFor();
    expect(snapshot()).toEqual(before);
  }
  await verifyChain(true);

  // Remove only the requested historical event after the milestone has been rendered.
  // The ordinary cursor response then supplies a neighboring event, which must stay hidden.
  await page.route(
    (url) => url.pathname === task + "/events" && url.searchParams.get("limit") === "1",
    async (route) => {
      expect(pathname(route.request().url())).toBe(task + "/events");
      ledger.db.query("DELETE FROM events WHERE task_id = ? AND seq = ?").run(primaryTask, event.seq);
      await route.continue();
    },
    { times: 1 },
  );
  const absent = await jump();
  expect(absent.events).toHaveLength(1);
  expect(absent.events[0].seq).toBeLessThan(event.seq);
  await waitText(page, "找不到事件 #" + event.seq + "。");
  expect(await page.locator(".event-list details[open]").count()).toBe(0);
  await button(page, "查看全部事件").click();
  await page.locator(".event-list").waitFor();
  await verifyChain(false);
  expect(traffic.paths.filter((url) => url.pathname === chainPath)).toHaveLength(2);
}
