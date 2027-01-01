import { afterAll, beforeAll, expect, test } from "bun:test";
import { cpSync, renameSync } from "node:fs";
import type { Browser, Page } from "playwright-core";
import { primaryTask } from "./browser-content";
import { browserBuild, type browserFixture, taskHref } from "./browser-fixture";
import {
  jumpButton,
  jumpDialog,
  jumpScenario,
  options,
  quietJump,
  selectJumpOption,
} from "./browser-jump-fixture";
import { advance, observedSource, settleFrames } from "./browser-snapshot-fixture";
import { taskWithSession } from "./session-fixture";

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

const alphaOnly = "other-task";
const bravoOnly = "bravo-only";
const alphaLate = "Fixture late Alpha candidate";
const alphaOverview = "/api/instances/alpha/workspace";
const alphaStream = "/api/events";

/** Two equivalent-looking registrations and shared tasks, plus one distinct task per binding. */
function seed(fixture: ReturnType<typeof browserFixture>) {
  const alpha = { ...fixture.entries[0], name: "Fixture Twin Workbench" };
  const bravo = { ...fixture.entries[1], name: alpha.name };
  taskWithSession(fixture.bravo.ledger!, bravoOnly);
  fixture.bravo.ledger!.db.run("PRAGMA wal_checkpoint(FULL)");
  fixture.registry([alpha, bravo]);
  return { alpha, bravo };
}

const waitText = (page: Page, name: string) => page.getByText(name, { exact: true }).first().waitFor();

async function beginTracking(page: Page, switching = false) {
  return page.evaluateHandle(
    ({ alphaOnly, alphaLate, switching }) => {
      const trigger = document.activeElement!;
      const trace = { afterInvalidation: [] as string[], removedFocus: 0 };
      trigger.addEventListener("focus", () => {
        if (!trigger.isConnected) trace.removedFocus++;
      });
      let invalidated = false;
      const sample = () => {
        invalidated ||= Boolean(
          switching ? location.pathname.startsWith("/w/bravo") : document.querySelector("main [role=alert]"),
        );
        if (invalidated) {
          const text = document.querySelector(switching ? "main" : "dialog[open]")?.textContent ?? "";
          for (const value of [alphaOnly, alphaLate]) {
            if (text.includes(value)) trace.afterInvalidation.push(value);
          }
        }
      };
      new MutationObserver(sample).observe(document.body, {
        subtree: true,
        childList: true,
        attributes: true,
        characterData: true,
      });
      const frame = () => {
        sample();
        requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
      return trace;
    },
    { alphaOnly, alphaLate, switching },
  );
}

test("K04 Chrome switches twin registrations while an obsolete workspace response is in flight", async () => {
  await jumpScenario(chrome, build.dist, "K04 switch", async (scenario) => {
    const { page, proxy, fixture, traffic } = scenario;
    seed(fixture);
    await page.goto(proxy.origin + "/w/alpha");
    await waitText(page, alphaOnly);
    await observedSource(page, "open", alphaStream);
    const late = proxy.hold(alphaOverview);
    advance(fixture, fixture.alpha.path, alphaOnly, alphaLate);
    await late.arrived;

    await jumpButton(page).focus();
    const samples = await beginTracking(page, true);
    await quietJump(scenario, async () => {
      await page.keyboard.press("Control+k");
      await selectJumpOption(page, alphaOnly, alphaOnly);
      await jumpDialog(page).locator("input").fill("bravo");
    });
    expect(traffic.calls().some((call) => /\/bravo|instance=bravo/.test(call))).toBe(false);
    const switchStart = traffic.entries.length;
    await jumpDialog(page)
      .getByRole("group", { name: "工作台" })
      .getByRole("option", { name: /Fixture Twin Workbench.*bravo/ })
      .click();
    await page.waitForURL(proxy.origin + "/w/bravo");
    await jumpDialog(page).waitFor({ state: "hidden" });
    await waitText(page, bravoOnly);
    await observedSource(page, "open", alphaStream);
    await late.release();
    await settleFrames(page);
    traffic.phase("workspace navigation", switchStart);
    await quietJump(scenario, async () => {
      await jumpButton(page).click();
      await selectJumpOption(page, bravoOnly, bravoOnly);
      await selectJumpOption(page, primaryTask, primaryTask);
      const task = jumpDialog(page).getByRole("option", { selected: true });
      expect(await task.innerText()).toContain("bravo");
    });
    const taskStart = traffic.entries.length;
    await page.keyboard.press("Enter");
    await page.waitForURL(proxy.origin + taskHref("bravo"));
    await page.getByRole("heading", { name: primaryTask, exact: true }).waitFor();
    await observedSource(page, "open", alphaStream);
    await settleFrames(page);
    traffic.phase("task navigation", taskStart);
    expect(traffic.calls()).toContain("GET /api/instances/bravo/tasks/" + primaryTask + "/workflow");
    expect(traffic.calls()).not.toContain("GET /api/instances/alpha/tasks/" + primaryTask + "/workflow");
    expect(await samples.jsonValue()).toEqual({ afterInvalidation: [], removedFocus: 0 });
  });
}, 30_000);

for (const mode of ["unregister", "redirect", "lose", "replace"] as const) {
  test(`K04 Chrome discards open selection after binding change: ${mode}`, async () => {
    await jumpScenario(chrome, build.dist, "K04 " + mode, async (scenario) => {
      const { page, fixture, proxy, traffic } = scenario;
      const { alpha, bravo } = seed(fixture);
      await page.goto(proxy.origin + "/w/alpha");
      await waitText(page, alphaOnly);
      await observedSource(page, "open", alphaStream);
      let pending = proxy.hold(alphaOverview);
      advance(fixture, fixture.alpha.path, alphaOnly, alphaLate);
      // SWR can return the previous snapshot before the completed update is available.
      while (
        !JSON.parse((await pending.arrived)!.body).active_tasks.some(
          ({ title }: { title: string }) => title === alphaLate,
        )
      ) {
        const previous = pending;
        pending = proxy.hold(alphaOverview);
        await previous.release();
      }
      expect(
        JSON.parse((await pending.arrived)!.body).active_tasks.map(({ title }: { title: string }) => title),
      ).toContain(alphaLate);

      const opener = page.getByRole("button", { name: "配置与健康", exact: true });
      await opener.focus();
      const original = await opener.elementHandle();
      const samples = await beginTracking(page);
      await quietJump(scenario, async () => {
        await page.keyboard.press("Control+k");
        await selectJumpOption(page, alphaOnly, alphaOnly);
      });
      if (mode === "unregister") {
        fixture.registry([bravo]);
      } else if (mode === "redirect") {
        const redirectedRoot = alpha.root + "-redirected";
        cpSync(bravo.root, redirectedRoot, { recursive: true });
        fixture.registry([{ ...alpha, root: redirectedRoot }, bravo]);
      } else {
        renameSync(alpha.root, alpha.root + "-previous");
        if (mode === "replace") cpSync(bravo.root, alpha.root, { recursive: true });
        fixture.registry([{ ...alpha, last_seen_at: "2026-01-02T00:00:00.000Z" }, bravo]);
      }

      const unavailable = page.locator("main").getByRole("alert").first();
      await unavailable.waitFor();
      expect(await unavailable.innerText()).toMatch(
        /工作台或任务已变化|instance.*not found|instance.*unavailable|instance.*not registered/i,
      );
      await jumpDialog(page).waitFor({ state: "hidden" });
      expect(await original!.evaluate((node) => node.isConnected || node === document.activeElement)).toBe(
        false,
      );
      await page.keyboard.press("Enter");
      await settleFrames(page);
      expect(new URL(page.url()).pathname).toBe("/w/alpha");
      await pending.release();
      await observedSource(page, "open", "/api/events");
      await quietJump(scenario, async () => {
        await jumpButton(page).click();
        await selectJumpOption(page, bravoOnly, bravoOnly);
        await jumpDialog(page).locator("input").clear();
        const texts = (await options(page).allTextContents()).join(" ");
        expect(texts).toContain(bravo.name);
        expect(texts).not.toContain(alphaOnly);
        expect(texts).not.toContain(alphaLate);
        expect(texts).toContain(bravoOnly);
        expect(texts).toContain(primaryTask);
        await page.keyboard.press("Escape");
      });
      expect(traffic.calls().some((call) => /\/bravo|instance=bravo/.test(call))).toBe(false);
      expect(traffic.calls()).not.toContain("GET /api/instances/alpha/tasks/" + alphaOnly + "/workflow");
      const selected = mode === "redirect" || mode === "replace" ? "alpha" : "bravo";
      await jumpButton(page).click();
      await jumpDialog(page).locator("input").fill(selected);
      await jumpDialog(page)
        .getByRole("group", { name: "工作台" })
        .getByRole("option", { name: new RegExp(`Fixture Twin Workbench.*${selected}`) })
        .click();
      await page.waitForURL(proxy.origin + "/w/" + selected);
      await waitText(page, bravoOnly);
      await observedSource(page, "open", alphaStream);
      await quietJump(scenario, async () => {
        await jumpButton(page).click();
        await selectJumpOption(page, bravoOnly, bravoOnly);
      });
      expect(await samples.jsonValue()).toEqual({ afterInvalidation: [], removedFocus: 0 });
    });
  }, 25_000);
}
