import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Browser, Page } from "playwright-core";
import { primaryTask } from "./browser-content";
import { browserBuild, taskHref } from "./browser-fixture";
import {
  failureMessage,
  jumpButton,
  jumpDialog,
  jumpScenario,
  options,
  quietJump,
  selectJumpOption,
  transientFailure,
} from "./browser-jump-fixture";
import { advance, observedSource, settleFrames } from "./browser-snapshot-fixture";

const build = browserBuild();
let chrome: Browser;
beforeAll(async () => {
  await build.prepare();
  chrome = await build.launch();
}, 30_000);
afterAll(async () => {
  try {
    await chrome?.close();
  } finally {
    build.cleanup();
  }
});

const overview = "/api/instances/alpha/overview";
const task = taskHref("alpha");
const stream = "/api/events?instance=alpha&task=" + primaryTask;
const updated = "Fixture revised jump candidate";
const other = "other-task";
const original = "Fixture initial jump candidate";
const exact = { exact: true };

async function degradedOptions(page: Page) {
  const rows = options(page);
  await rows.first().waitFor();
  const texts = await rows.allTextContents();
  expect(texts).toHaveLength(9);
  expect(texts.slice(0, 5).map((text) => text.trim())).toEqual([
    "门禁与进展",
    "会话",
    "变更",
    "文件与事件",
    "成本",
  ]);
  expect(texts.some((text) => text.includes("总览"))).toBe(true);
  expect(texts.some((text) => text.includes("成本与返工"))).toBe(true);
  expect(texts.some((text) => text.includes("alpha"))).toBe(true);
  expect(texts.some((text) => text.includes("bravo"))).toBe(true);
  expect(texts.some((text) => text.includes(primaryTask) || text.includes(other))).toBe(false);
}

test("K03 Chrome keeps navigation usable during initial and background overview failures", async () => {
  await jumpScenario(chrome, build.dist, "K03", async (scenario) => {
    const { page, fixture, proxy, traffic } = scenario;
    fixture.alpha.ledger!.db.query("UPDATE tasks SET title=? WHERE task_id=?").run(original, other);
    const failFirstReads = proxy.rewrite(overview, transientFailure);
    const early = proxy.hold(overview, false, transientFailure);
    const afterOpen = proxy.hold(overview, false, transientFailure);
    await page.goto(proxy.origin + task);
    await early.arrived;
    await observedSource(page, "open", stream);
    await afterOpen.arrived;
    await page.getByRole("heading", { name: primaryTask, ...exact }).waitFor();
    await quietJump(scenario, async () => {
      await jumpButton(page).click();
      await degradedOptions(page);
      await selectJumpOption(page, "门禁与进展", "门禁与进展");
      // Executing the current tab proves the selection works without waiting for overview.
      await page.keyboard.press("Enter");
      await page.waitForURL(proxy.origin + task + "?tab=overview");
      await jumpDialog(page).waitFor({ state: "hidden" });
    });
    await early.release();
    await afterOpen.release();
    const doctor = page.getByRole("region", { name: "Doctor", ...exact });
    const summary = page.locator(".health summary");
    const failure = doctor.getByRole("alert").filter({ hasText: failureMessage });
    await summary.click();
    await failure.waitFor();
    expect(await failure.textContent()).not.toContain("更新失败");
    await quietJump(scenario, async () => {
      await jumpButton(page).click();
      await degradedOptions(page);
      await page.keyboard.press("Escape");
      await jumpDialog(page).waitFor({ state: "hidden" });
    });

    failFirstReads();
    await failure.getByRole("button", { name: "重试", ...exact }).click();
    await failure.waitFor({ state: "hidden" });
    await quietJump(scenario, async () => {
      await jumpButton(page).click();
      await selectJumpOption(page, other, original);
      await page.keyboard.press("Escape");
    });
    await jumpButton(page).click();
    await selectJumpOption(page, other, original);
    const execution = traffic.entries.length;
    await page.keyboard.press("Enter");
    await page.getByRole("heading", { name: original, ...exact }).waitFor();
    await page.waitForURL(proxy.origin + taskHref("alpha", other));
    const otherStream = "/api/events?instance=alpha&task=" + other;
    await observedSource(page, "open", otherStream);
    await settleFrames(page);
    traffic.phase("task navigation", execution);
    const executionCalls = traffic.calls(execution);
    expect(executionCalls).toContain("GET /api/instances/alpha/tasks/" + other);
    expect(executionCalls.filter((call) => call.includes("/api/events"))).toEqual(["GET " + otherStream]);
    expect(
      executionCalls.every((call) =>
        [overview, "/api/instances", "/api/instances/alpha/tasks/" + other, otherStream].includes(
          call.slice(4),
        ),
      ),
    ).toBe(true);

    const failedUpdate = proxy.hold(overview, false, transientFailure);
    advance(fixture, fixture.alpha.path, other, updated);
    await failedUpdate.arrived;
    await failedUpdate.release();
    if (!(await doctor.isVisible())) await summary.click();
    await failure.waitFor();
    expect(await failure.textContent()).toContain("更新失败");
    await quietJump(scenario, async () => {
      await jumpButton(page).click();
      await selectJumpOption(page, other, original);
      expect(await options(page).filter({ hasText: updated }).count()).toBe(0);
      await page.keyboard.press("Escape");
    });
    await failure.getByRole("button", { name: "重试", ...exact }).click();
    await failure.waitFor({ state: "hidden" });
    await quietJump(scenario, async () => {
      await jumpButton(page).click();
      await selectJumpOption(page, other, updated);
      expect(await options(page).filter({ hasText: original }).count()).toBe(0);
      await page.keyboard.press("Escape");
    });
    expect(traffic.calls().some((call) => call.includes("/bravo") || call.includes("instance=bravo"))).toBe(
      false,
    );
  });
}, 35_000);
