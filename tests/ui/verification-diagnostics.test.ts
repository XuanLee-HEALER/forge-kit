import { expect, test } from "bun:test";
import { realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "playwright-core";
import type { VerificationStageResult } from "../../src/verification-contracts/receipt-types";
import { selectionTask } from "../verify/change-selection-fixture";
import { incrementalFixture, type IncrementalReceipt } from "../verify/incremental-fixture";
import { browserBuild, taskHref } from "./browser-fixture";
import { fixtureTime, httpFixture, instancePath, taskPath } from "./http-fixture";

type Diagnostic = Pick<VerificationStageResult, "stage" | "non_inherited_reason" | "non_inherited_detail">;
type Row = Diagnostic & {
  seq: number;
  status: string;
  duration_ms?: number;
  reused_from_seq?: number;
  reused_from_sha?: string;
};
type Fact = { sha: string; stage_diagnostics?: Diagnostic[] };
type Summary = { verify: { latest_pass: Fact; latest_failure: Fact | null } };
const label = ".non-inherited-diagnostic";
const secret = "fixture-sensitive-canary-123456";
const markup = '<img id="diagnostic-fixture-tag" onerror="window.diagnosticFixtureExecuted=true">';
const stages = [
  { id: "stable", globs: ["b/**"] },
  { id: "affected", globs: ["a/**"] },
  { id: "dependent", globs: ["b/**"], dependsOn: ["affected"] },
  { id: "always", always: true },
  { id: "skipped", globs: ["never/**"] },
];

/** Keep real source proofs intact while simulating receipts from before diagnosis fields. */
function legacyPass(f: ReturnType<typeof incrementalFixture>) {
  const r = f.initial(stages, { fail_fast: false });
  const restore = f.saveLedger();
  const first = f.run(r, ["stable", "affected", "dependent", "always"]).receipt;
  const legacy = structuredClone(first);
  for (const row of legacy.meta.stages as VerificationStageResult[]) {
    delete row.non_inherited_reason;
    delete row.non_inherited_detail;
  }
  restore();
  f.appendReceipt(r, legacy);
  return { r, legacy: f.evidence().at(-1)! };
}
function diagnosticSet(rows: IncrementalReceipt["meta"]["stages"]) {
  return rows.flatMap((row: Diagnostic) =>
    row.non_inherited_reason ? [{ stage: row.stage, non_inherited_reason: row.non_inherited_reason }] : [],
  );
}
async function assertLabel(locator: Locator, diagnostic: Diagnostic) {
  expect(await locator.count()).toBe(1);
  expect(await locator.isVisible()).toBe(true);
  expect(await locator.innerText()).toContain(diagnostic.non_inherited_reason!);
  if (diagnostic.non_inherited_detail) {
    const text = await locator.innerText();
    const title = await locator.getAttribute("title");
    expect(
      text.includes(diagnostic.non_inherited_detail) || title?.includes(diagnostic.non_inherited_detail),
    ).toBe(true);
  }
}

/** Text must fit its box and viewport, or be reachable in a scroll region. */
async function assertAccessibleLabels(page: Page, scope: Locator) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
    page.viewportSize()!.width + 1,
  );
  const labels = scope.locator(label);
  expect(await labels.count()).toBeGreaterThan(0);
  for (const item of await labels.all()) {
    expect(
      await item.evaluate((element) => {
        const box = element.getBoundingClientRect();
        if (box.width === 0 || box.height === 0 || element.scrollWidth > element.clientWidth + 1)
          return false;
        for (let parent = element.parentElement; parent; parent = parent.parentElement) {
          const bounds = parent.getBoundingClientRect();
          const overflow = getComputedStyle(parent).overflowX;
          if (overflow === "auto" || overflow === "scroll") {
            return box.width <= parent.scrollWidth + 1 && parent.clientWidth > 0;
          }
          if (overflow === "hidden" || overflow === "clip") {
            if (box.left < bounds.left - 1 || box.right > bounds.right + 1) return false;
          }
        }
        return box.left >= -1 && box.right <= window.innerWidth + 1;
      }),
    ).toBe(true);
  }
}

test("D08/D10 new and legacy verification reasons reach real Observatory history and task cards", async () => {
  const f = incrementalFixture();
  const old = incrementalFixture();
  const http = httpFixture();
  const build = browserBuild();
  try {
    const { r, legacy } = legacyPass(f);
    const onlyLegacy = legacyPass(old);
    const safePath = "a/" + "readable-detail-".repeat(7) + "fixture.txt";
    f.makeCandidate(r, safePath, "fixture path content");
    writeFileSync(f.control, JSON.stringify({ id: "affected", exit: 19 }));
    const failedResult = f.verify(r, "--mode", "all");
    expect(failedResult.code).toBe(1);
    const failed = f.evidence().at(-1)!;
    expect(failed.sha).toBe(r.head);
    const failedStage = failed.meta.stages.find((row) => row.stage === "affected") as VerificationStageResult;
    expect(failedStage).toMatchObject({ exit_code: 19, non_inherited_reason: "affected_paths_changed" });
    expect(failedStage.non_inherited_detail).toContain(safePath);
    expect(JSON.parse(failedResult.out).results.find((row: Row) => row.stage === "affected")).toMatchObject({
      non_inherited_reason: failedStage.non_inherited_reason,
      non_inherited_detail: failedStage.non_inherited_detail,
    });
    // Untrusted diagnostic in a disposable historical fixture. The event must retain its bytes.
    const unsafeInputs = ["API_TOKEN=" + secret, join(f.s.root, "private-input"), "x".repeat(200), markup];
    const untrusted = unsafeInputs.map((unsafe) => {
      const historical = structuredClone(failed);
      const row = historical.meta.stages.find((entry) => entry.stage === "always") as VerificationStageResult;
      row.non_inherited_reason = "affected_paths_changed";
      row.non_inherited_detail = unsafe;
      f.appendReceipt(r, historical);
      const stored = f.evidence().at(-1)!;
      expect(stored.meta.stages.find((entry) => entry.stage === "always")).toMatchObject({
        non_inherited_reason: "affected_paths_changed",
        non_inherited_detail: unsafe,
      });
      return stored;
    });
    const rawFailure = untrusted.at(-1)!;
    rmSync(f.control);
    const recovered = f.run(r, ["affected", "dependent", "always"]).receipt;
    expect(recovered.seq).toBeGreaterThan(rawFailure.seq);
    expect(recovered.meta.stages.find((row) => row.stage === "affected")).toMatchObject({
      non_inherited_reason: "prior_stage_not_passed",
    });
    expect(recovered.meta.stages.find((row) => row.stage === "dependent")).toMatchObject({
      non_inherited_reason: "prior_stage_not_passed",
    });

    const capturedBytes = () =>
      f
        .ledger("status", "--task", selectionTask, "--json")
        .events.filter((event: { event_type: string }) => event.event_type === "EVIDENCE_CAPTURED")
        .map((event: { seq: number; payload_json: string }) => [event.seq, event.payload_json]);
    const beforeUi = capturedBytes();
    const instance = "diagnostic-fixture";
    const oldInstance = "legacy-fixture";
    http.registry(
      (
        [
          [instance, f],
          [oldInstance, old],
        ] as const
      ).map(([id, fixture]) => ({
        id,
        name: id,
        root: realpathSync(fixture.s.work),
        registered_at: fixtureTime,
        last_seen_at: fixtureTime,
      })),
    );
    await build.prepare();
    const server = http.start({ staticRoot: realpathSync(join(build.dist, "ui")) });
    const detail = await http.json<{ verification: Row[]; evidence_summary: Summary }>(
      server,
      taskPath(instance, selectionTask),
    );
    const overview = await http.json<{ active_tasks: { task_id: string; evidence_summary: Summary }[] }>(
      server,
      instancePath(instance) + "/overview",
    );
    const summary = overview.active_tasks.find((task) => task.task_id === selectionTask)!.evidence_summary
      .verify;
    expect(summary).toEqual(detail.evidence_summary.verify);
    for (const [receipt, projected] of [
      [rawFailure, summary.latest_failure!],
      [recovered, summary.latest_pass],
    ] as const) {
      expect(projected.sha).toBe(receipt.sha);
      expect(
        projected.stage_diagnostics?.map(({ stage, non_inherited_reason }) => ({
          stage,
          non_inherited_reason,
        })),
      ).toEqual(diagnosticSet(receipt.meta.stages));
    }
    expect(
      summary.latest_failure!.stage_diagnostics!.find((item) => item.stage === "affected"),
    ).toMatchObject({
      non_inherited_detail: failedStage.non_inherited_detail,
    });
    expect(
      summary.latest_failure!.stage_diagnostics!.find((item) => item.stage === "always"),
    ).not.toHaveProperty("non_inherited_detail");
    const find = (seq: number, stage: string) =>
      detail.verification.find((row) => row.seq === seq && row.stage === stage)!;
    expect(find(rawFailure.seq, "affected")).toMatchObject({
      status: "fail",
      non_inherited_reason: "affected_paths_changed",
      non_inherited_detail: failedStage.non_inherited_detail,
    });
    for (const receipt of untrusted) {
      expect(find(receipt.seq, "always").non_inherited_reason).toBe("affected_paths_changed");
      expect(find(receipt.seq, "always")).not.toHaveProperty("non_inherited_detail");
    }
    expect(find(recovered.seq, "stable")).toMatchObject({
      status: "reused",
      duration_ms: 0,
      reused_from_seq: legacy.seq,
      reused_from_sha: legacy.sha,
    });
    expect(find(recovered.seq, "skipped")).toMatchObject({ status: "skipped", duration_ms: 0 });
    for (const row of detail.verification) {
      if (row.seq === legacy.seq || ["reused", "skipped", "blocked"].includes(row.status)) {
        expect(row).not.toHaveProperty("non_inherited_reason");
        expect(row).not.toHaveProperty("non_inherited_detail");
      }
      if (row.non_inherited_detail) expect(row.non_inherited_detail.length).toBeLessThanOrEqual(160);
    }
    for (const projected of [detail.verification, summary]) {
      expect(JSON.stringify(projected)).not.toContain(secret);
      expect(JSON.stringify(projected)).not.toContain(join(f.s.root, "private-input"));
    }
    const oldOverview = await http.json<{ active_tasks: { evidence_summary: Summary }[] }>(
      server,
      instancePath(oldInstance) + "/overview",
    );
    expect(oldOverview.active_tasks[0].evidence_summary.verify.latest_pass.sha).toBe(onlyLegacy.legacy.sha);
    expect(
      oldOverview.active_tasks[0].evidence_summary.verify.latest_pass.stage_diagnostics ?? [],
    ).toHaveLength(0);
    const browser = await build.launch();
    try {
      const page = await browser.newPage();
      page.setDefaultTimeout(6000);
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.name));
      const origin = "http://127.0.0.1:" + server.port;
      for (const width of [1280, 375]) {
        await page.setViewportSize({ width, height: 850 });
        await page.goto(origin + taskHref(instance, selectionTask));
        const gate = page.locator("#workflow-verify");
        const rendered = gate.locator(
          ".pipeline-verify-table tbody > tr, .pipeline-selection-table tbody > tr",
        );
        await rendered.first().waitFor();
        expect(await rendered.count()).toBe(detail.verification.length);
        for (const row of detail.verification) {
          const round = gate.locator(".pipeline-group").filter({
            has: page
              .locator(".pipeline-line .pipeline-evidence > code")
              .getByText("#" + row.seq, { exact: true }),
          });
          const entry = round
            .locator(".pipeline-verify-table tbody > tr, .pipeline-selection-table tbody > tr")
            .filter({
              has: page.locator("td:first-child > code").getByText(row.stage, { exact: true }),
            });
          expect(await entry.count()).toBe(1);
          expect(await entry.locator("td:first-child > code").innerText()).toBe(row.stage);
          expect(await entry.locator(".state").getAttribute("data-state")).toBe(row.status);
          expect(await entry.locator("td:nth-child(3)").innerText()).toBe(
            row.duration_ms == null ? "未知" : row.duration_ms + " ms",
          );
          if (row.reused_from_seq) {
            expect(await entry.innerText()).toContain("#" + row.reused_from_seq);
            expect(await entry.innerText()).toContain(row.reused_from_sha!);
          }
          if (row.non_inherited_reason) await assertLabel(entry.locator(label), row);
          else expect(await entry.locator(label).count()).toBe(0);
        }
        await assertAccessibleLabels(page, gate);
        expect(await page.locator("#diagnostic-fixture-tag").count()).toBe(0);
        expect(await page.evaluate(() => Reflect.get(window, "diagnosticFixtureExecuted"))).toBeUndefined();
        expect(await gate.innerText()).not.toContain(secret);
        await page.goto(origin + "/w/" + instance);
        const taskRow = page
          .locator("tr")
          .filter({ has: page.locator(`a[href="${taskHref(instance, selectionTask)}"]`) });
        await taskRow.locator("details.telemetry-history > summary").click();
        const history = taskRow.getByLabel("历史取证");
        const expand = history.getByText("查看历史回执", { exact: true });
        await expand.waitFor();
        await expand.click();
        const records = history.locator(".history-records .history-receipt");
        for (const [name, receipt] of [
          ["最近通过", summary.latest_pass],
          ["最近未通过", summary.latest_failure!],
        ] as const) {
          const record = records.filter({ has: page.getByText(name, { exact: true }) });
          expect(await record.count()).toBe(1);
          const diagnostics = receipt.stage_diagnostics!;
          expect(await record.locator(label).count()).toBe(diagnostics.length);
          for (const diagnostic of diagnostics) {
            const item = record
              .locator(label)
              .filter({ has: page.getByText(diagnostic.stage, { exact: true }) });
            await assertLabel(item, diagnostic);
          }
        }
        await assertAccessibleLabels(page, history);
        expect(await page.locator("#diagnostic-fixture-tag").count()).toBe(0);
        expect(await page.evaluate(() => Reflect.get(window, "diagnosticFixtureExecuted"))).toBeUndefined();
        expect(await page.locator("body").innerText()).not.toContain(secret);

        await page.goto(origin + "/w/" + oldInstance);
        await page.locator("details.telemetry-history > summary").click();
        const legacyHistory = page.getByLabel("历史取证");
        await legacyHistory.getByText("查看历史回执", { exact: true }).click();
        await legacyHistory.getByText("最近通过", { exact: true }).waitFor();
        expect(await legacyHistory.locator(label).count()).toBe(0);
      }
      expect(errors).toEqual([]);
    } finally {
      await browser.close();
    }
    expect(capturedBytes()).toEqual(beforeUi);
    for (const receipt of untrusted)
      expect(f.evidence().find((event) => event.seq === receipt.seq)).toEqual(receipt);
    expect(f.evidence().find((event) => event.seq === legacy.seq)).toEqual(legacy);
  } finally {
    await http.close();
    build.cleanup();
    old.s.cleanup();
    f.s.cleanup();
  }
}, 90_000);
