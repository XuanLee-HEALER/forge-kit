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

const home = "/api/home";
const task = taskHref("alpha");
const stream = "/api/events";
const updated = "Fixture revised jump candidate";
const other = "other-task";
const original = "Fixture initial jump candidate";
const exact = { exact: true };

async function degradedOptions(page: Page) {
  const rows = options(page);
  await rows.first().waitFor();
  const texts = await rows.allTextContents();
  expect(texts).toHaveLength(7);
  expect(texts.slice(0, 5).map((text) => text.trim())).toEqual([
    "门禁与进展",
    "会话",
    "变更",
    "文件与事件",
    "成本",
  ]);
  expect(texts.some((text) => text.includes("总览"))).toBe(true);
  expect(texts.some((text) => text.includes("成本与返工"))).toBe(true);
  expect(texts.some((text) => text.includes("alpha"))).toBe(false);
  expect(texts.some((text) => text.includes("bravo"))).toBe(false);
  expect(texts.some((text) => text.includes(primaryTask) || text.includes(other))).toBe(false);
}

test("K03 Chrome keeps navigation usable during initial and background global catalog failures", async () => {
  await jumpScenario(chrome, build.dist, "K03", async (scenario) => {
    const { page, fixture, proxy, traffic } = scenario;
    fixture.alpha.ledger!.db.query("UPDATE tasks SET title=? WHERE task_id=?").run(original, other);
    const early = proxy.hold(home, false, transientFailure);
    await page.goto(proxy.origin + task);
    await observedSource(page, "open", stream);
    await page.getByRole("heading", { name: primaryTask, ...exact }).waitFor();
    expect(traffic.calls().filter((call) => call === "GET " + home)).toHaveLength(0);
    await jumpButton(page).click();
    await early.arrived;
    await degradedOptions(page);
    const failure = jumpDialog(page).getByRole("alert").filter({ hasText: failureMessage });
    await early.release();
    await failure.waitFor();
    expect(await failure.textContent()).not.toContain("更新失败");
    await selectJumpOption(page, "门禁与进展", "门禁与进展");
    await page.keyboard.press("Enter");
    await page.waitForURL(proxy.origin + task + "?tab=overview");
    await jumpDialog(page).waitFor({ state: "hidden" });

    const failAgain = proxy.hold(home, false, transientFailure);
    await jumpButton(page).click();
    await failAgain.arrived;
    await failAgain.release();
    await failure.waitFor();
    await failure.getByRole("button", { name: "重试", ...exact }).click();
    await selectJumpOption(page, other, original);
    await failure.waitFor({ state: "hidden" });
    const execution = traffic.entries.length;
    await page.keyboard.press("Enter");
    await page.getByRole("heading", { name: original, ...exact }).waitFor();
    await page.waitForURL(proxy.origin + taskHref("alpha", other));
    await settleFrames(page);
    traffic.phase("task navigation", execution);
    const executionCalls = traffic.calls(execution);
    const workflow = "/api/instances/alpha/tasks/" + other + "/workflow";
    expect(executionCalls).toContain("GET " + workflow);
    expect(executionCalls.every((call) => call === "GET " + workflow)).toBe(true);

    await jumpButton(page).click();
    await selectJumpOption(page, other, original);
    const failedUpdate = proxy.hold(home, false, transientFailure);
    advance(fixture, fixture.alpha.path, other, updated);
    await failedUpdate.arrived;
    await failedUpdate.release();
    await failure.waitFor();
    expect(await failure.textContent()).toContain("更新失败");
    await selectJumpOption(page, other, original);
    expect(await options(page).filter({ hasText: updated }).count()).toBe(0);
    await failure.getByRole("button", { name: "重试", ...exact }).click();
    await selectJumpOption(page, other, updated);
    await failure.waitFor({ state: "hidden" });
    expect(await options(page).filter({ hasText: original }).count()).toBe(0);
    await page.keyboard.press("Escape");
    await jumpDialog(page).waitFor({ state: "hidden" });
    expect(traffic.calls().some((call) => call.includes("/bravo/") || call.includes("instance=bravo"))).toBe(
      false,
    );
  });
}, 35_000);
