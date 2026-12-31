import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Browser, Locator, Page } from "playwright-core";
import type { TaskDetail } from "../../ui/src/contracts";
import { sandbox } from "../helpers/sandbox";
import { archiveTask, mainSession, missingSession, primaryTask } from "./browser-content";
import { browserBuild, browserFixture, observeBrowser, taskHref } from "./browser-fixture";
import { settleFrames } from "./browser-snapshot-fixture";
import { writeFixtureFile } from "./http-fixture";
import { taskWithSession } from "./session-fixture";

const build = browserBuild();
let browser: Browser;
const exact = { exact: true };
const detailApi = "/api/instances/alpha/tasks/";
const otherTask = "other-task";
const shown = (locator: Locator) => locator.waitFor({ state: "visible" });

beforeAll(async () => {
  await build.prepare();
  browser = await build.launch();
}, 30_000);

afterAll(async () => {
  try {
    await browser?.close();
  } finally {
    build.cleanup();
  }
});

async function withPage(
  run: (
    page: Page,
    fixture: ReturnType<typeof browserFixture>,
    traffic: ReturnType<typeof observeBrowser>,
  ) => Promise<void>,
  { localGit = false } = {},
) {
  const fixture = browserFixture(build.dist, { localGit });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: "light" });
  try {
    await fixture.start();
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    const traffic = observeBrowser(page);
    await run(page, fixture, traffic);
    expect(traffic.errors).toEqual([]);
    expect([...traffic.methods]).toEqual(["GET"]);
  } finally {
    try {
      await context.close();
    } finally {
      await fixture.close();
    }
  }
}

test("R01 archive filters intersect and clear, preserving distinct overview empty states", async () => {
  await withPage(async (page, fixture) => {
    const closed = "finished-scan";
    const cancelled = "abandoned-scan";
    const ledger = fixture.alpha.ledger!;
    for (const [id, title, status] of [
      [closed, "Shared archive report", "CLOSED"],
      [cancelled, "Shared archive inspection", "CANCELLED"],
    ]) {
      taskWithSession(ledger, id, { status, end: 100 });
      ledger.db.query("UPDATE tasks SET title=? WHERE task_id=?").run(title, id);
    }
    // Make the disposable second workbench genuinely empty, including its cascaded task events.
    fixture.bravo.ledger!.db.query("DELETE FROM tasks WHERE task_id=?").run(primaryTask);
    await page.goto(fixture.origin + "/w/alpha");

    const archiveToggle = page.getByRole("button", { name: "归档账本", ...exact });
    const section = page.locator("section").filter({ has: archiveToggle });
    await archiveToggle.click();
    const query = section.getByRole("searchbox", { name: "搜索归档任务", ...exact });
    const status = section.getByRole("combobox", { name: "归档状态", ...exact });
    const all = [archiveTask, closed, cancelled];
    const noMatches = section.getByText("没有符合筛选条件的任务。", exact);
    async function rows(ids: string[]) {
      const links = section.getByRole("table").getByRole("link");
      await page.waitForFunction((hrefs) => {
        const rows = Array.from(
          document.querySelectorAll(".telemetry-archive-meta + .telemetry-table-frame tbody a"),
          (node) => node.getAttribute("href"),
        );
        return JSON.stringify(rows.sort()) === JSON.stringify(hrefs);
      }, ids.map((id) => taskHref("alpha", id)).sort());
      expect(await links.count()).toBe(ids.length);
      await shown(section.locator(".telemetry-archive-meta").getByText(String(ids.length), exact));
    }

    await rows(all);
    await query.fill(closed.toUpperCase());
    await rows([closed]);
    await query.fill("shared ARCHIVE");
    await rows([closed, cancelled]);
    await status.selectOption("CLOSED");
    await rows([closed]);
    await query.clear();
    await rows([archiveTask, closed]);
    await query.fill(cancelled);
    await shown(noMatches);
    expect(await section.getByRole("table").count()).toBe(0);
    await shown(section.locator(".telemetry-archive-meta").getByText("0", exact));
    await status.selectOption("");
    await rows([cancelled]);
    await query.clear();
    await rows(all);
    await section.getByRole("link", { name: /Shared archive report/ }).click();
    await page.waitForURL(fixture.origin + taskHref("alpha", closed));
    await shown(page.getByRole("heading", { name: "Shared archive report", ...exact }));

    await page
      .getByRole("navigation", { name: "工作台路径" })
      .getByRole("link", { name: "工作台", ...exact })
      .click();
    await page.locator('a[href="/w/bravo"]').first().click();
    await page.waitForURL(fixture.origin + "/w/bravo");
    await shown(page.getByText("当前没有活动任务。", exact));
    await archiveToggle.click();
    await shown(noMatches);
    expect(await section.getByRole("table").count()).toBe(0);
    expect(await page.getByRole("heading", { name: /待关注/ }).count()).toBe(0);
    expect(await page.locator(".telemetry-attention").count()).toBe(0);
  });
}, 30_000);

test("R02 empty events, artifact folder and clean change range keep recovery navigation usable", async () => {
  await withPage(
    async (page, fixture, traffic) => {
      const { alpha, origin } = fixture;
      const repository = sandbox();
      try {
        repository.git(alpha.path, "init", "-b", "fixture-work");
        repository.git(alpha.path, "config", "user.name", "Fixture");
        repository.git(alpha.path, "config", "user.email", "fixture@example.invalid");
        repository.git(alpha.path, "commit", "--allow-empty", "-m", "Fixture base");
        const head = repository.git(alpha.path, "rev-parse", "HEAD").trim();
        alpha.ledger!.attachRepo({
          task_id: otherTask,
          repo: ".",
          branch: "fixture-work",
          base_sha: head,
          head_sha: head,
          worktree: alpha.path,
        });
      } finally {
        repository.cleanup();
      }

      const file = "fixture-recovery.md";
      const preview = "Recovered artifact heading";
      mkdirSync(join(alpha.path, ".workbench/specs", otherTask, "empty-folder"), { recursive: true });
      writeFixtureFile(join(alpha.path, ".workbench/runs", otherTask, file), "# " + preview + "\n");
      // Missing required arrays are HTTP-success protocol failures, scoped to the requested panel.
      let missing: "approvals" | "milestones" | null = "approvals";
      await page.route(origin + detailApi + otherTask, async (route) => {
        const response = await route.fetch();
        const detail: TaskDetail = await response.json();
        expect(response.ok()).toBe(true);
        expect(detail.task.task_id).toBe(otherTask);
        if (missing) {
          const malformed = { ...detail } as Partial<TaskDetail>;
          delete malformed[missing];
          await route.fulfill({ response, json: malformed });
        } else {
          // The ledger always has TASK_OPENED; control just the milestone projection for an empty result.
          await route.fulfill({ response, json: { ...detail, milestones: [] } satisfies TaskDetail });
        }
      });
      await page.goto(origin + taskHref("alpha", otherTask));
      const workflow = page.getByRole("tabpanel", { name: "门禁与进展", ...exact });
      const toggle = workflow.getByText("完整任务证据", exact);
      const evidence = toggle.locator("..");
      const retry = evidence.getByRole("button", { name: "重试", ...exact });
      await toggle.click();
      for (const next of ["milestones", null] as const) {
        await shown(evidence.getByRole("alert"));
        await shown(retry);
        await shown(workflow.getByRole("heading", { name: "Spec & Freeze", ...exact }));
        await shown(workflow.getByRole("heading", { name: "Ship & Gaps", ...exact }));
        expect(traffic.errors).toEqual([]);
        missing = next;
        const response = page.waitForResponse(
          (response) => new URL(response.url()).pathname === detailApi + otherTask,
        );
        await retry.click();
        expect((await response).status()).toBe(200);
      }
      await shown(evidence.getByText("没有符合条件的里程碑。", exact));
      expect(await evidence.getByRole("alert").count()).toBe(0);
      await page.getByRole("button", { name: "账本事件 ↗", ...exact }).click();
      const emptyEvents = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return (
          url.pathname === detailApi + otherTask + "/events" &&
          url.searchParams.get("type") === "NO_MATCH_FIXTURE_EVENT"
        );
      });
      await page.getByRole("textbox", { name: "事件类型", ...exact }).fill("NO_MATCH_FIXTURE_EVENT");
      await page.getByRole("button", { name: "筛选", ...exact }).click();
      const empty = await emptyEvents;
      expect(empty.status()).toBe(200);
      expect((await empty.json()).events).toEqual([]);
      await shown(page.getByText("没有匹配的事件。", exact));
      await page.getByRole("tab", { name: "文件与事件", ...exact }).click();
      const files = page.getByRole("tabpanel", { name: "文件与事件", ...exact });
      await files.getByRole("button", { name: "规格与运行文件", ...exact }).click();
      const tree = files.getByRole("navigation", { name: "任务文件", ...exact });
      await tree.getByRole("button", { name: "empty-folder", ...exact }).click();
      await shown(tree.getByText("这一组没有可浏览的文件。", exact));
      await shown(files.getByText("选择一个文件查看内容。", exact));
      await tree.getByRole("button", { name: file, ...exact }).click();
      await shown(files.getByRole("heading", { name: preview, ...exact }));

      await page.getByRole("tab", { name: "变更", ...exact }).click();
      const changes = page.getByRole("tabpanel", { name: "变更", ...exact });
      await shown(changes.getByText("此范围内没有文件变更。", exact));
      expect(traffic.paths.filter(({ pathname }) => pathname.endsWith("/diff"))).toHaveLength(0);
      expect(await page.getByRole("heading", { name: preview, ...exact }).count()).toBe(0);
      await page.getByRole("navigation", { name: "工作台路径" }).locator('a[href="/w/alpha"]').click();
      await page.waitForURL(origin + "/w/alpha");
      await page.getByRole("link", { name: primaryTask, ...exact }).click();
      await shown(page.getByRole("tabpanel", { name: "门禁与进展", ...exact }));
      await page.getByText("完整任务证据", exact).click();
      await shown(page.getByRole("button", { name: "原始事件", ...exact }).first());
      expect(await page.getByText("没有符合条件的里程碑。", exact).count()).toBe(0);
      await page.getByRole("button", { name: "账本事件 ↗", ...exact }).click();
      await shown(page.getByText("TASK_OPENED", exact).first());
      expect(await page.getByText("没有匹配的事件。", exact).count()).toBe(0);
    },
    { localGit: true },
  );
}, 30_000);

test("R05 applying saved themes leaves observed API request counts unchanged", async () => {
  await withPage(async (page, fixture, traffic) => {
    const theme = page.getByRole("button", { name: "显示主题", ...exact });
    const apiPaths = () => traffic.paths.filter(({ pathname }) => pathname.startsWith("/api/"));
    const assertTheme = (wanted: string) =>
      page.waitForFunction((value) => document.documentElement.dataset.theme === value, wanted);
    async function settledTask() {
      await shown(page.getByRole("tabpanel", { name: "会话", ...exact }));
      await shown(page.getByText(mainSession, exact));
      await shown(page.getByRole("status", { name: "实时连接", ...exact }));
      await settleFrames(page);
    }
    async function themeWithoutRequests(wanted: string, change: () => Promise<unknown>) {
      const before = apiPaths().length;
      await change();
      await assertTheme(wanted);
      await settleFrames(page);
      expect(
        apiPaths()
          .slice(before)
          .map(({ pathname }) => pathname),
      ).toEqual([]);
    }
    await page.goto(fixture.origin + taskHref("alpha") + "?tab=sessions");
    await settledTask();
    await assertTheme("light");
    await themeWithoutRequests("dark", () => theme.click());
    await page.reload();
    await settledTask();
    await assertTheme("dark");
    expect(await theme.getAttribute("aria-pressed")).toBe("true");
    await themeWithoutRequests("light", () => theme.click());
    await page.reload();
    await settledTask();
    await assertTheme("light");
    expect(await theme.getAttribute("aria-pressed")).toBe("false");
    await themeWithoutRequests("light", () => page.emulateMedia({ colorScheme: "dark" }));
  });
}, 30_000);

test("R07 observing an archived task preserves historical summary bytes and ledger schema", async () => {
  await withPage(async (page, { alpha, origin }) => {
    const file = join(alpha.path, ".workbench/audit", archiveTask, "summary.json");
    const original = readFileSync(file);
    const ledger = alpha.ledger!;
    const schema = () => ({
      definitions: ledger.db.query("SELECT type, name, sql FROM sqlite_schema ORDER BY type, name").all(),
      version: ledger.db.query("PRAGMA user_version").get(),
    });
    const initialSchema = schema();
    await page.goto(origin + taskHref("alpha", archiveTask) + "?tab=sessions");
    await shown(page.getByRole("heading", { name: archiveTask, ...exact }));
    const sessions = page.getByRole("tabpanel", { name: "会话", ...exact });
    await shown(sessions.getByText(missingSession, exact));
    await shown(sessions.getByText("historic-model · low", exact));
    const costRead = page.waitForResponse(
      (response) => new URL(response.url()).pathname === detailApi + archiveTask + "/cost",
    );
    await page.getByRole("tab", { name: "成本", ...exact }).click();
    expect((await costRead).status()).toBe(200);
    const cost = page.getByRole("tabpanel", { name: "成本", ...exact });
    const total = cost.locator(".cost-metric").filter({ hasText: "总 Token" });
    await shown(total.getByText("—", exact));
    await shown(cost.getByText("完整估价不可用", exact));
    expect(schema()).toEqual(initialSchema);
    expect(readFileSync(file)).toEqual(original);
  });
}, 30_000);
