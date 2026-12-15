import { expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import type { GateSnapshot } from "../../src/ledger/readiness/gate-snapshot";
import type { Overview } from "../../ui/src/contracts";
import { browserBuild, taskHref } from "./browser-fixture";
import { type ClosedDetail, historicClose } from "./closed-gate-fixture";
import { httpFixture, instancePath, openTask, taskPath } from "./http-fixture";
import { projectionFixture } from "./projection-fixture";

const instance = "archives";
const historic = "historic-force";
const captured = "captured-force";
const readable = '可读说明 <span id="archive-force-markup">原始文本</span>';
const reason = [
  readable,
  "诊断文件：/Users/FixtureOperator/ExternalPrivate/run.log，继续说明",
  "记录在/Users/FixtureOperator/AdjacentPrivate/detail.log；另行跟进",
  "检出位置：/Users/FixtureOperator/Private Folder/Current App，等待交接",
  "原始文件：“/Users/FixtureOperator/Quoted Folder/Report Draft.log”，查阅完成",
  "cmd --password /one,synthetic-credential",
].join("\n");
const privateParts = [
  "/Users/FixtureOperator",
  "ExternalPrivate",
  "run.log",
  "AdjacentPrivate",
  "detail.log",
  "Private Folder",
  "Current App",
  "Quoted Folder",
  "Report Draft.log",
  "/one",
  "synthetic-credential",
];
const exact = { exact: true };

function expectPrivate(text: string) {
  for (const fragment of privateParts) expect(text).not.toContain(fragment);
}

function expectReadableReason(text: string) {
  for (const marker of [readable, "继续说明", "另行跟进", "等待交接", "查阅完成", "cmd --password"])
    expect(text).toContain(marker);
  expectPrivate(text);
}

/** Keep a passing earlier-round report and a captured role check for the same repo and SHA. */
function archiveFixture(f: ReturnType<typeof httpFixture>) {
  const w = projectionFixture(f, instance);
  w.open(historic);
  const historicalRound = w.freeze(historic);
  w.evidence(historic, historicalRound);
  historicClose(w.ledger, historic, { force_incomplete: true, force_reason: reason });

  openTask(w.ledger, captured);
  w.attach(captured);
  const priorRound = w.freeze(captured);
  w.evidence(captured, priorRound);
  w.ledger.amendSpec({ task_id: captured, scope: "requirement", reason: "Second fixture scope" });
  const capturedRound = w.freeze(captured);
  w.evidence(captured, capturedRound);
  w.cli("close", captured, "--force-incomplete", "--reason", reason, "--no-archive");
  f.registry();
  return { w, historicalRound, priorRound, capturedRound };
}

test("archived HTTP reasons mask external paths and credentials while historical reports retain roles", async () => {
  const f = httpFixture();
  try {
    const { historicalRound, priorRound, capturedRound } = archiveFixture(f);
    const server = f.start();
    const overview = await f.json<Overview>(server, instancePath(instance) + "/overview");
    expectPrivate(JSON.stringify(overview));
    for (const [id, status, round] of [
      [historic, "missing", historicalRound],
      [captured, "available", priorRound],
    ] as const) {
      const path = taskPath(instance, id);
      const detail = await f.json<ClosedDetail>(server, path);
      const card = overview.archived_tasks.find(({ task_id }) => task_id === id);
      expect(detail.closure).toMatchObject({ status, force_incomplete: true });
      expect(card?.closure).toEqual(detail.closure);
      expectReadableReason(detail.closure.force_reason!);
      expectPrivate(JSON.stringify(detail));
      expect(detail.reviews).toContainEqual(
        expect.objectContaining({
          freeze_seq: round,
          required: null,
          recorded: null,
          result: [expect.objectContaining({ role: "quality", status: "pass", summary: "Fixture review" })],
        }),
      );
      if (id === captured) {
        expect(detail.reviews).toContainEqual(
          expect.objectContaining({
            freeze_seq: capturedRound,
            required: ["quality"],
            recorded: ["quality"],
          }),
        );
      }

      const { events } = await f.json<{
        events: {
          event_type: string;
          payload: { force_reason: string; gate_snapshot?: { force_reason: string } };
        }[];
      }>(server, path + "/events?type=TASK_CLOSED");
      expect(events).toHaveLength(1);
      expect(events[0].event_type).toBe("TASK_CLOSED");
      expectReadableReason(events[0].payload.force_reason);
      if (id === captured) expectReadableReason(events[0].payload.gate_snapshot!.force_reason);
      expectPrivate(JSON.stringify(events));
    }
  } finally {
    await f.close();
  }
});

test("Chrome shows readable archived reasons, escapes markup, and identifies historical review reports", async () => {
  const f = httpFixture();
  const build = browserBuild();
  try {
    archiveFixture(f);
    await build.prepare();
    const browser = await build.launch();
    try {
      const server = f.start({ staticRoot: realpathSync(join(build.dist, "ui")) });
      const origin = `http://127.0.0.1:${server.port}`;
      const page = await browser.newPage();
      page.setDefaultTimeout(6000);
      await page.goto(origin + "/w/" + instance);
      const archive = page
        .locator("section")
        .filter({ has: page.getByRole("heading", { name: "归档任务", ...exact }) });
      for (const id of [historic, captured]) {
        const row = archive
          .getByRole("row")
          .filter({ has: page.locator(`a[href="${taskHref(instance, id)}"]`) });
        const note = row.getByText(/强关原因/);
        await note.waitFor();
        expectReadableReason(await note.innerText());
      }
      expect(await page.locator("#archive-force-markup").count()).toBe(0);
      expectPrivate(await archive.innerText());

      await archive.locator(`a[href="${taskHref(instance, historic)}"]`).click();
      const headingReason = page.locator(".task-heading").getByText(/强关原因/);
      await headingReason.waitFor();
      expectReadableReason(await headingReason.innerText());
      expect(await page.locator("#archive-force-markup").count()).toBe(0);

      const history = page
        .locator("section")
        .filter({ has: page.getByRole("heading", { name: "历史记录", ...exact }) });
      await history.getByText("评审记录", exact).click();
      await history.getByText(/报告角色\s*quality/).waitFor();
      expect(await history.getByText(/已记录角色\s*无/).count()).toBe(0);
      await history.getByText("评审结果", exact).click();
      await history.getByText(/Fixture review/).waitFor();

      const closeMilestone = page.locator("li").filter({ has: page.getByText("TASK_CLOSED", exact) });
      await closeMilestone.getByRole("button", { name: "原始事件", ...exact }).click();
      const event = page.locator(".event-browser li").filter({ has: page.getByText("TASK_CLOSED", exact) });
      const data = event.getByText(/继续说明/);
      await data.waitFor();
      expectPrivate(await data.innerText());
      expect(await page.locator("#archive-force-markup").count()).toBe(0);

      await page.goto(origin + taskHref(instance, captured));
      await headingReason.waitFor();
      expectReadableReason(await headingReason.innerText());
      const review = page.locator("#gate-review");
      const summary = review.locator(":scope > summary");
      await summary.waitFor();
      if ((await review.getAttribute("open")) === null) await summary.click();
      await review.getByText(/报告角色\s*quality/).waitFor();
      await review.getByText(/已记录角色\s*quality/).waitFor();
      expect(await review.getByText(/已记录角色\s*无/).count()).toBe(0);
      expect(await page.locator("#archive-force-markup").count()).toBe(0);
      console.info(
        `Chrome ${browser.version()} archived reasons, raw event masking and historical review roles`,
      );
    } finally {
      await browser.close();
    }
  } finally {
    await f.close();
    build.cleanup();
  }
}, 45_000);

test("damaged snapshot revisions and contradictory stages stay neutral in archived HTTP views", async () => {
  const f = httpFixture();
  try {
    const { w } = archiveFixture(f);
    const close = w.ledger.db
      .query<{ payload_json: string }, [string]>(
        "SELECT payload_json FROM events WHERE task_id=? AND event_type='TASK_CLOSED'",
      )
      .get(captured)!;
    const { gate_snapshot: snapshot } = JSON.parse(close.payload_json) as { gate_snapshot: GateSnapshot };
    expect(snapshot.readiness.state).toBe("pass");
    expect(snapshot.spec_stage.state).toBe("pass");
    const badSnapshots: [string, GateSnapshot][] = [
      [
        "bad-head",
        { ...snapshot, attachments: snapshot.attachments.map((mount) => ({ ...mount, head_sha: "?" })) },
      ],
      [
        "contradictory-spec",
        { ...snapshot, spec_stage: { state: "fail", missing: ["synthetic failed spec"] } },
      ],
    ];
    for (const [id, gate_snapshot] of badSnapshots) {
      w.open(id);
      historicClose(
        w.ledger,
        id,
        { force_incomplete: true, force_reason: reason, gate_snapshot },
        snapshot.captured_at,
      );
    }
    const server = f.start();
    const overview = await f.json<Overview>(server, instancePath(instance) + "/overview");
    for (const [id] of badSnapshots) {
      const detail = await f.json<ClosedDetail>(server, taskPath(instance, id));
      const card = overview.archived_tasks.find(({ task_id }) => task_id === id);
      expect(detail).toMatchObject({
        closure: { status: "unavailable", force_incomplete: true },
        stages: [],
        readiness: null,
        evidence_summary: { overall: { state: "archived" } },
      });
      expect(card?.closure).toEqual(detail.closure);
      expectReadableReason(detail.closure.force_reason!);
    }
  } finally {
    await f.close();
  }
});
