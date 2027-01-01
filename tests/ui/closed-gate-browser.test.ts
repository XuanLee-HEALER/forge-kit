import { expect, test } from "bun:test";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { parseDocument } from "yaml";
import { costArchive, exclusiveParent } from "../audit/cost-rollup-fixture";
import { browserBuild, taskHref } from "./browser-fixture";
import {
  closedReadProbe,
  emptyDoctorReads,
  historicClose,
  missingSnapshot,
  unavailableSnapshot,
} from "./closed-gate-fixture";
import { httpFixture, openTask, taskPath, writeFixtureFile } from "./http-fixture";
import { projectionFixture } from "./projection-fixture";

const exact = { exact: true };
const instance = "gates";

function stage(page: Page, name: string) {
  return page.getByRole("region", { name, ...exact });
}

async function archiveSection(page: Page) {
  const toggle = page.getByRole("button", { name: "归档账本", ...exact });
  await toggle.waitFor();
  if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
  return page.locator("section").filter({ has: toggle });
}

async function openFromArchive(page: Page, id: string) {
  if (new URL(page.url()).pathname !== "/w/gates")
    await page.getByRole("navigation", { name: "工作台路径" }).locator('a[href="/w/gates"]').first().click();
  const archive = await archiveSection(page);
  await archive.locator(`a[href="${taskHref(instance, id)}"]`).click();
  await page.getByRole("heading", { name: id, ...exact }).waitFor();
}

test("T05–T06 real Chrome renders captured and neutral archives over ordinary Observatory HTTP", async () => {
  const f = httpFixture();
  const build = browserBuild();
  const w = projectionFixture(f, instance);
  const push = "chrome-closed-push";
  const local = "chrome-closed-local";
  const forced = "chrome-closed-force";
  const legacy = "chrome-legacy";
  const legacyForced = "chrome-legacy-forced";
  const unavailable = "chrome-unavailable";
  const secret = "chrome-private-force-fixture";
  const reason = `Readable force marker <span id="force-fixture-tag">inert</span> API_TOKEN=${secret} ${w.workspace.path}`;
  const ids = [push, local, forced, legacy, legacyForced, unavailable];
  const costFile = join(w.workspace.path, ".workbench/audit", legacy, "summary.json");
  try {
    const doctorReads = await emptyDoctorReads(f, instance, w.workspace.path, ["app"], "workspace");
    for (const id of ids) {
      if (id === local || id === forced) {
        openTask(w.ledger, id);
        w.attach(id);
      } else w.open(id);
      const round = w.freeze(id);
      if (id !== forced) w.evidence(id, round);
      if (id === push || id === legacy) w.sync(id);
      if (id === legacy) historicClose(w.ledger, id, { summary: "Original historical closure" });
      else if (id === legacyForced)
        historicClose(w.ledger, id, { force_incomplete: true, force_reason: reason });
      else if (id === unavailable) {
        historicClose(w.ledger, id, {
          gate_snapshot: { readiness: "broken" },
          force_incomplete: true,
          force_reason: reason,
        });
      } else {
        w.cli(
          "close",
          id,
          "--no-archive",
          ...(id === forced ? ["--force-incomplete", "--reason", "Fixture work stopped early"] : []),
        );
      }
    }
    const cost = costArchive(
      { path: (task, file) => join(w.workspace.path, ".workbench/audit", task, file ?? "") },
      legacy,
      [exclusiveParent],
    );
    const costBytes = readFileSync(costFile);
    const cfgPath = join(w.workspace.path, ".workbench/workbench.yaml");
    const config = parseDocument(f.read(cfgPath));
    config.setIn(["extensions", "actions", "check", "argv"], ["true", "different-policy"]);
    config.setIn(["extensions", "actions", "setup"], {
      purpose: "prepare",
      cwd: ".",
      argv: ["true"],
      inputs: [],
    });
    config.setIn(["extensions", "verification", "prepare"], ["setup"]);
    writeFixtureFile(cfgPath, config.toString());
    w.git(w.app.dir, "switch", "main");
    w.git(w.app.dir, "branch", "-D", w.app.branch);
    f.registry();

    await build.prepare();
    const browser = await build.launch();
    try {
      const probe = closedReadProbe(w.workspace.path, ["app"]);
      const server = f.start({ staticRoot: realpathSync(join(build.dist, "ui")) });
      const origin = `http://127.0.0.1:${server.port}`;
      const page = await browser.newPage();
      page.setDefaultTimeout(6000);
      const errors: string[] = [];
      page.on("response", (response) => {
        if (response.status() >= 400)
          errors.push(String(response.status()) + " " + new URL(response.url()).pathname);
      });
      page.on("pageerror", (error) => errors.push(error.message));
      try {
        await page.goto(origin + "/w/gates");
        const archive = await archiveSection(page);
        for (const id of ids) {
          const link = archive.locator(`a[href="${taskHref(instance, id)}"]`);
          await link.waitFor();
          if ([push, local, forced].includes(id)) {
            const captured = w.ledger.getTask(id)!.closed_at;
            const row = archive
              .getByRole("row")
              .filter({ has: page.locator(`a[href="${taskHref(instance, id)}"]`) });
            await row.locator(`[data-closure-status="available"] time[datetime="${captured}"]`).waitFor();
          }
        }
        expect(await archive.getByText(missingSnapshot, exact).count()).toBe(2);
        await archive.getByText(unavailableSnapshot, exact).waitFor();
        probe.assertClosed("Chrome overview and archive list", doctorReads);
        for (const id of [push, local, forced]) {
          await openFromArchive(page, id);
          const captured = w.ledger.getTask(id)!.closed_at;
          await page
            .locator(`.task-heading [data-closure-status="available"] time[datetime="${captured}"]`)
            .waitFor();
          if (id === forced) {
            await page
              .getByText(/Fixture work stopped early/)
              .filter({ visible: true })
              .first()
              .waitFor();
            await stage(page, "Review").getByText("证据不足", exact).first().waitFor();
          } else {
            const ship = stage(page, "Ship & Gaps");
            const expected = id === local ? "not_applicable" : "pass";
            const gate = ship.locator(".pipeline-stage-evidence");
            const summary = gate.locator("summary");
            await summary.locator(`[data-state="${expected}"]`).waitFor();
            await summary.getByText(id === local ? "不适用（本地交付）" : "通过", exact).waitFor();
            await summary.click();
            const binding = gate.locator(".pipeline-round").filter({ has: page.getByText("app", exact) });
            await binding.getByText(w.app.head, exact).first().waitFor();
            expect(await page.getByText("证据不足", exact).count()).toBe(0);
            expect(await page.getByText(/current_unverified|证据过期/).count()).toBe(0);
          }
        }

        for (const [id, state] of [
          [legacy, missingSnapshot],
          [legacyForced, missingSnapshot],
          [unavailable, unavailableSnapshot],
        ] as const) {
          await openFromArchive(page, id);
          await page.locator(".task-heading").getByText(state, exact).waitFor();
          const matrix = page.locator(".pipeline");
          await matrix.getByText(state, exact).waitFor();
          expect(await matrix.locator(".pipeline-stage-evidence.gate").count()).toBe(0);
          expect(await matrix.getByText(/\d+\s*项缺口|证据不足|证据过期/).count()).toBe(0);
          expect(await matrix.getByRole("alert").count()).toBe(0);
          if (id !== legacy) {
            await page
              .getByText(/Readable force marker <span id="force-fixture-tag">inert<\/span>/)
              .filter({ visible: true })
              .first()
              .waitFor();
            expect(await page.locator("#force-fixture-tag").count()).toBe(0);
            expect(await page.locator("body").innerText()).not.toContain(secret);
            expect(await page.locator("body").innerText()).not.toContain(w.workspace.path);
          } else {
            await page.getByRole("button", { name: "账本事件 ↗", ...exact }).click();
            const closureEvent = page
              .locator(".event-list li")
              .filter({ has: page.getByText("TASK_CLOSED", exact) });
            await closureEvent.locator("summary").click();
            await closureEvent.getByText(/Original historical closure/).waitFor();
            await page.getByRole("tab", { name: "门禁与进展", ...exact }).click();
            await stage(page, "Verify")
              .locator(".pipeline-summary")
              .getByText("Fixture verification", exact)
              .waitFor();
            await stage(page, "Ship & Gaps").locator("dd").getByText("push", exact).waitFor();
            await stage(page, "Ship & Gaps")
              .locator(".pipeline-round strong")
              .getByText("push", exact)
              .waitFor();
            const review = stage(page, "Review");
            await review.getByText("评审结果", exact).first().click();
            await review
              .getByText(/Fixture review/)
              .filter({ visible: true })
              .first()
              .waitFor();
            const evidence = page.waitForResponse(
              (response) => new URL(response.url()).pathname === taskPath(instance, id) + "/cost",
            );
            await page.getByRole("tab", { name: "成本", ...exact }).click();
            const response = await evidence;
            expect(response.status()).toBe(200);
            expect(await response.json()).toMatchObject({ usage: cost.usage });
            const total = page
              .getByRole("tabpanel", { name: "成本", ...exact })
              .locator(".cost-metric")
              .filter({ hasText: "总 Token" });
            await total.getByText(String(cost.usage?.total_tokens), exact).waitFor();
          }
        }
        probe.assertClosed("Chrome terminal views and retained history", doctorReads);
        expect(readFileSync(costFile)).toEqual(costBytes);
        expect(errors).toEqual([]);
        await openFromArchive(page, legacy);
        await page.getByRole("tab", { name: "文件与事件", ...exact }).click();
        const files = page.getByRole("tabpanel", { name: "文件与事件", ...exact });
        await files.getByRole("button", { name: "规格与运行文件", ...exact }).click();
        const tree = files.getByRole("navigation", { name: "任务文件", ...exact });
        await tree.getByRole("button", { name: "app-review.md", ...exact }).click();
        await files.getByText("Reviewed fixture candidate.", exact).waitFor();
        console.info(
          `Chrome ${browser.version()} T05–T06 archived cards, frozen bind, local Ship, neutral history and cost; zero live calls`,
        );
      } finally {
        probe.restore();
      }
    } finally {
      await browser.close();
    }
  } finally {
    await f.close();
    build.cleanup();
  }
}, 45_000);
