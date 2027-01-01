import { expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { isolateHome } from "../helpers/hermetic";
import type { GateSnapshot } from "../../src/ledger/readiness/gate-snapshot";
import type { Overview } from "../../ui/src/contracts";
import type { ArchivedData } from "../../ui/src/telemetry/types";
import { browserBuild, taskHref } from "./browser-fixture";
import { type ClosedDetail, historicClose } from "./closed-gate-fixture";
import { httpFixture, instancePath, openTask, taskPath, writeFixtureFile } from "./http-fixture";
import { projectionFixture } from "./projection-fixture";

isolateHome();

const instance = "archives";
const historic = "historic-force";
const captured = "captured-force";
const readable = '可读说明 <span id="archive-force-markup">原始文本</span>';
const diagnostics = ["评审/验证未完成", "GET /health 返回 503"];
const reason = [
  readable,
  ...diagnostics,
  "诊断文件：/Users/FixtureOperator/ExternalPrivate/run.log，继续说明",
  "记录在/Users/FixtureOperator/AdjacentPrivate/detail.log；另行跟进",
  "日志位于/data/FixtureMount/ArchiveProbe/adjacent-report.trace；交给值班同事",
  "报告位于/diagnostic-store/MountPrivate/ArchivePrivate/custom-report.trace，稍后复核",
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
  "/data/FixtureMount",
  "ArchiveProbe",
  "adjacent-report.trace",
  "/diagnostic-store/MountPrivate",
  "ArchivePrivate",
  "custom-report.trace",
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
  for (const marker of [
    readable,
    ...diagnostics,
    "继续说明",
    "另行跟进",
    "日志位于",
    "交给值班同事",
    "报告位于",
    "稍后复核",
    "等待交接",
    "查阅完成",
    "cmd --password",
  ])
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
    const archived = await f.json<ArchivedData>(server, instancePath(instance) + "/archived?limit=20");
    expectPrivate(JSON.stringify(archived));
    for (const [id, status, round] of [
      [historic, "missing", historicalRound],
      [captured, "available", priorRound],
    ] as const) {
      const path = taskPath(instance, id);
      const detail = await f.json<ClosedDetail>(server, path);
      const card = overview.archived_tasks.find(({ task_id }) => task_id === id);
      expect(detail.closure).toMatchObject({ status, force_incomplete: true });
      expect(card?.closure).toEqual(detail.closure);
      const archivedRow = archived.archived_tasks.find(({ task_id }) => task_id === id);
      if (id === historic) {
        expect(archivedRow?.closure).toBeNull();
        expect(archivedRow?.closure_summary).toEqual(detail.closure);
      } else expect(archivedRow?.closure).toEqual(detail.closure);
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
      const archive = page.locator("section").filter({ has: page.getByRole("button", { name: /归档账本/ }) });
      await archive.getByRole("button", { name: /归档账本/ }).click();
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
      const headingReason = page.locator(".pipeline-header").getByText(/强关原因/);
      await headingReason.waitFor();
      expectReadableReason(await headingReason.innerText());
      expect(await page.locator("#archive-force-markup").count()).toBe(0);

      const review = page.locator("#workflow-review");
      const historicRound = review.locator(".pipeline-group").filter({ hasText: "Fixture review" });
      await historicRound.getByText("Fixture review", exact).waitFor();
      expect(await historicRound.getByText("quality", exact).count()).toBeGreaterThan(0);
      expect(await historicRound.getByText("未知 / 待刷新", exact).count()).toBeGreaterThan(0);
      expect(await historicRound.getByText("未记录", exact).count()).toBe(0);

      await page.getByRole("button", { name: /账本事件/ }).click();
      await page.getByRole("textbox", { name: "事件类型" }).fill("TASK_CLOSED");
      await page.getByRole("button", { name: "筛选", exact: true }).click();
      const event = page.locator(".event-browser li").filter({ has: page.getByText("TASK_CLOSED", exact) });
      await event.locator("summary").click();
      const data = event.getByText(/继续说明/);
      await data.waitFor();
      const rawEvent = await data.innerText();
      expectPrivate(rawEvent);
      for (const diagnostic of diagnostics) expect(rawEvent).toContain(diagnostic);
      expect(await page.locator("#archive-force-markup").count()).toBe(0);

      await page.goto(origin + taskHref(instance, captured));
      await headingReason.waitFor();
      expectReadableReason(await headingReason.innerText());
      const capturedGroup = review
        .locator(".pipeline-group")
        .filter({ has: page.getByText("已记录", exact) });
      const quality = capturedGroup.getByRole("row").filter({ has: page.getByText("quality", exact) });
      await quality.getByText("已记录", exact).waitFor();
      expect(await quality.getByText("必需", exact).count()).toBe(1);
      expect(await quality.getByText("未记录", exact).count()).toBe(0);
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

test.each(["", "dev/", "home/"])(
  "archived Unicode branches and locks (%s)",
  async (prefix) => {
    const f = httpFixture();
    try {
      const w = projectionFixture(f, instance);
      const id = "localized-bindings";
      const originalPaths = ["业务/登录.test.ts", "业务/结算.test.ts"];
      const paths = prefix
        ? [...originalPaths, `业务/${prefix}登录.test.ts`, `业务/${prefix}结算.test.ts`]
        : originalPaths;
      for (const path of paths) writeFixtureFile(join(w.app.dir, path), `Fixture lock ${path}\n`);
      w.git(w.app.dir, "add", "--", ...paths);
      w.git(w.app.dir, "commit", "-m", "Localized locked tests");
      const loginBranch = prefix ? `功能/${prefix}login` : "功能/登录";
      const settlementBranch = prefix ? `功能/${prefix}settlement` : "功能/结算";
      w.git(w.app.dir, "switch", "-c", loginBranch);
      const login = { ...w.app, branch: loginBranch, head: w.git(w.app.dir, "rev-parse", "HEAD") };
      const checkout = join(w.workspace.path, "checkout-settlement");
      w.git(login.dir, "worktree", "add", "-b", settlementBranch, checkout);
      w.git(checkout, "commit", "--allow-empty", "-m", "Separate settlement head");
      const settlement = {
        ...login,
        branch: settlementBranch,
        dir: checkout,
        head: w.git(checkout, "rev-parse", "HEAD"),
      };

      openTask(w.ledger, id);
      w.attach(id, login);
      w.attach(id, settlement);
      const round = w.freeze(id, paths);
      w.evidence(id, round, login);
      w.cli("close", id, "--force-incomplete", "--reason", reason, "--no-archive");
      f.registry();

      const server = f.start();
      const path = taskPath(instance, id);
      const detail = await f.json<ClosedDetail>(server, path);
      expect(detail.closure.status).toBe("available");
      const locks = detail.spec!.locked_test_files;
      expect(Object.keys(locks).sort()).toEqual(paths.map((path) => `app/${path}`).sort());
      expect(locks["app/业务/登录.test.ts"]).not.toEqual(locks["app/业务/结算.test.ts"]);
      if (prefix) {
        expect(locks[`app/业务/${prefix}登录.test.ts`]).not.toEqual(locks[`app/业务/${prefix}结算.test.ts`]);
      }
      const expectedBindings = [login, settlement].map(({ repo, branch, head }) => ({
        repo,
        branch,
        head_sha: head,
      }));
      expect(detail.task_repos.map(({ repo, branch, head_sha }) => ({ repo, branch, head_sha }))).toEqual(
        expectedBindings,
      );
      const { events: closed } = await f.json<{ events: { payload: { gate_snapshot: GateSnapshot } }[] }>(
        server,
        path + "/events?type=TASK_CLOSED",
      );
      expect(closed).toHaveLength(1);
      expect(
        closed[0].payload.gate_snapshot.attachments.map(({ repo, branch, head_sha }) => ({
          repo,
          branch,
          head_sha,
        })),
      ).toEqual(expectedBindings);
      const { events: frozen } = await f.json<{
        events: { payload: { locked_test_files: Record<string, unknown> } }[];
      }>(server, path + "/events?type=SPEC_FROZEN");
      expect(frozen).toHaveLength(1);
      expect(frozen[0].payload.locked_test_files).toEqual(locks);
      expect(detail.attachment_evidence).toEqual([
        expect.objectContaining({
          repo: login.repo,
          branch: login.branch,
          evidence_summary: expect.objectContaining({
            verify: expect.objectContaining({
              pass_count: 1,
              latest_pass: expect.objectContaining({ branch: login.branch, sha: login.head }),
            }),
          }),
        }),
        expect.objectContaining({
          repo: settlement.repo,
          branch: settlement.branch,
          evidence_summary: expect.objectContaining({
            verify: expect.objectContaining({ pass_count: 0, latest_pass: null }),
          }),
        }),
      ]);
      const overview = await f.json<Overview>(server, instancePath(instance) + "/overview");
      const card = overview.archived_tasks.find(({ task_id }) => task_id === id);
      expect(card?.stages).toEqual(detail.stages);
      expect(card?.readiness).toEqual(detail.readiness);
    } finally {
      await f.close();
    }
  },
  20_000,
);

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
    const archived = await f.json<ArchivedData>(server, instancePath(instance) + "/archived?limit=20");
    expectPrivate(JSON.stringify(archived));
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
      const archivedRow = archived.archived_tasks.find(({ task_id }) => task_id === id);
      expect(archivedRow?.closure).toBeNull();
      expect(archivedRow?.closure_summary).toEqual(detail.closure);
      expectReadableReason(detail.closure.force_reason!);
    }
  } finally {
    await f.close();
  }
}, 20_000);
