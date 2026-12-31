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
const alphaOverview = "/api/instances/alpha/overview";
const alphaStream = "/api/events?instance=alpha";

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

async function beginTracking(page: Page) {
  return page.evaluateHandle(
    ({ alphaOnly, alphaLate }) => {
      const trigger = document.activeElement!;
      const trace = { afterInvalidation: [] as string[], removedFocus: 0 };
      trigger.addEventListener("focus", () => {
        if (!trigger.isConnected) trace.removedFocus++;
      });
      let invalidated = false;
      const sample = () => {
        invalidated ||=
          Boolean(document.querySelector(".landing, .instance-warning")) ||
          location.pathname.startsWith("/w/bravo");
        if (invalidated) {
          const text = document.querySelector("dialog[open]")?.textContent ?? "";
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
    { alphaOnly, alphaLate },
  );
}

test("K04 Chrome switches twin registrations while an obsolete overview is in flight", async () => {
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
    const samples = await beginTracking(page);
    await quietJump(scenario, async () => {
      await page.keyboard.press("Control+k");
      await selectJumpOption(page, alphaOnly, alphaOnly);
      await selectJumpOption(page, "bravo", "Fixture Twin Workbench");
    });
    expect(traffic.calls().some((call) => /\/bravo|instance=bravo/.test(call))).toBe(false);
    const switchStart = traffic.entries.length;
    await page.keyboard.press("Enter");
    await page.waitForURL(proxy.origin + "/w/bravo");
    await jumpDialog(page).waitFor({ state: "hidden" });
    await waitText(page, bravoOnly);
    await observedSource(page, "open", "/api/events?instance=bravo");
    await late.release();
    await settleFrames(page);
    traffic.phase("workspace navigation", switchStart);
    await quietJump(scenario, async () => {
      await jumpButton(page).click();
      const texts = (await options(page).allTextContents()).join(" ");
      expect(texts).toContain(bravoOnly);
      expect(texts).not.toContain(alphaOnly);
      expect(texts).not.toContain(alphaLate);
      await selectJumpOption(page, primaryTask, primaryTask);
    });
    const taskStart = traffic.entries.length;
    await page.keyboard.press("Enter");
    await page.waitForURL(proxy.origin + taskHref("bravo"));
    await page.getByRole("heading", { name: primaryTask, exact: true }).waitFor();
    await observedSource(page, "open", "/api/events?instance=bravo&task=" + primaryTask);
    await settleFrames(page);
    traffic.phase("task navigation", taskStart);
    expect(traffic.calls()).toContain("GET /api/instances/bravo/tasks/" + primaryTask);
    expect(traffic.calls()).not.toContain("GET /api/instances/alpha/tasks/" + primaryTask);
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

      const opener = page.locator(".health summary");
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

      if (mode === "lose") {
        // A confirmed missing physical root is removed from the registration list.
        await page.locator('#instance-select option[value="alpha"]').waitFor({ state: "detached" });
      }
      await waitText(page, "此工作台当前不可用");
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
        const texts = (await options(page).allTextContents()).join(" ");
        expect(texts).toContain(bravo.name);
        expect(texts).not.toContain(alphaOnly);
        expect(texts).not.toContain(alphaLate);
        expect(texts).not.toContain(bravoOnly);
        expect(texts).not.toContain(primaryTask);
        expect(texts).not.toContain("成本与返工");
        await page.keyboard.press("Escape");
      });
      expect(traffic.calls().some((call) => /\/bravo|instance=bravo/.test(call))).toBe(false);
      expect(traffic.calls()).not.toContain("GET /api/instances/alpha/tasks/" + alphaOnly);
      const selected = mode === "redirect" || mode === "replace" ? "alpha" : "bravo";
      await page.getByRole("combobox", { name: "工作台", exact: true }).selectOption(selected);
      await page.waitForURL(proxy.origin + "/w/" + selected);
      await waitText(page, bravoOnly);
      await observedSource(page, "open", "/api/events?instance=" + selected, selected === "alpha" ? 2 : 1);
      await quietJump(scenario, async () => {
        await jumpButton(page).click();
        await selectJumpOption(page, bravoOnly, bravoOnly);
      });
      expect(await samples.jsonValue()).toEqual({ afterInvalidation: [], removedFocus: 0 });
    });
  }, 25_000);
}
