import { expect, test } from "bun:test";
import { realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { selectionTask } from "../verify/change-selection-fixture";
import { incrementalFixture, type IncrementalReceipt } from "../verify/incremental-fixture";
import { withAsyncPhaseFixture } from "../helpers/phase-checkpoint";
import { bootstrap } from "../helpers/sandbox";
import { success, withAsyncLifecycle } from "../helpers/lifecycle-fixture";
import { create, targeted } from "../helpers/verification-waiver";
import { projectionFixture } from "./projection-fixture";
import { recordReview } from "../../src/ledger/review/review-record";
import type { VerificationStageResult } from "../../src/verification-contracts/receipt-types";
import { fixtureTime, httpFixture, taskPath, writeFixtureFile } from "./http-fixture";

type Stage = { stage: string; status: string; [key: string]: unknown };
type Round = { seq: number; head_sha: string; selected_stages: string[]; stages: Stage[] };
type Workflow = {
  freshness: { stale: boolean; refreshing: boolean };
  verify: { latest: Round; history: Round[] };
  task_repos: Array<{ repo: string; head_sha: string; source: string }>;
  task: { task_id: string; status: string };
};

function register(http: ReturnType<typeof httpFixture>, root: string) {
  http.registry([
    {
      id: "workflow",
      name: "workflow",
      root: realpathSync(root),
      registered_at: fixtureTime,
      last_seen_at: fixtureTime,
    },
  ]);
  return http.start();
}

async function fresh(http: ReturnType<typeof httpFixture>, server: ReturnType<typeof register>, id: string) {
  const deadline = performance.now() + 12_000;
  let last: Workflow;
  do {
    last = await http.json<Workflow>(server, taskPath("workflow", id) + "/workflow");
    if (!last.freshness.stale && !last.freshness.refreshing) return last;
    await Bun.sleep(25);
  } while (performance.now() < deadline);
  throw new Error(`Workflow did not converge: ${JSON.stringify(last.freshness)}`);
}

function assertReceipt(result: Workflow, receipt: IncrementalReceipt, statuses: Record<string, string>) {
  const round = result.verify.history.find(({ seq }) => seq === receipt.seq)!;
  expect(round).toMatchObject({
    head_sha: receipt.sha,
    seq: receipt.seq,
    selected_stages: receipt.meta.selected_stages,
  });
  for (const stage of receipt.meta.stages as VerificationStageResult[]) {
    expect(round.stages.find((row) => row.stage === stage.stage)).toMatchObject({
      stage: stage.stage,
      status: statuses[stage.stage],
      duration_ms: stage.duration_ms ?? null,
      attempts: stage.attempts ?? null,
      flaky_recovered: stage.flaky_recovered ?? null,
      reused_from_sha: stage.reused_from_sha ?? null,
      non_inherited_reason: stage.non_inherited_reason ?? null,
      non_inherited_detail: stage.non_inherited_detail ?? null,
      verification_scope: receipt.meta.verification_scope ?? null,
      verification_profile: receipt.meta.verification_profile ?? null,
    });
  }
  expect(round.stages.map(({ stage }) => stage).sort()).toEqual(Object.keys(statuses).sort());
  for (const row of round.stages) expect(row.status).toBe(statuses[row.stage]);
  return round;
}

test("N06 workflow preserves real failure, blocked execution, recovered retry and reuse rounds", async () => {
  const f = incrementalFixture();
  const http = httpFixture();
  try {
    const marker = join(f.s.root, "retry-marker");
    const r = f.initial(
      [
        { id: "build" },
        { id: "test", dependsOn: ["build"] },
        { id: "stable", globs: ["b/**"] },
        {
          id: "retry",
          always: true,
          argvExtra: `if (!existsSync(${JSON.stringify(marker)})) { await Bun.write(${JSON.stringify(marker)}, "once"); process.exit(7); }`,
        },
        { id: "skipped", globs: ["never/**"] },
      ],
      { fail_fast: false },
    );
    f.edit(({ extensions }) => {
      extensions.stages.retry.flaky_retries = 1;
    });
    f.review(r);
    writeFileSync(f.control, JSON.stringify({ id: "build", exit: 19, build: { exit: 19 } }));
    const failed = f.verify(r, "--mode", "all");
    expect(failed.code, failed.out + failed.err).toBe(1);
    const first = f.evidence().at(-1)!;
    rmSync(f.control);
    rmSync(marker);
    const recovered = f.verify(r, "--mode", "all");
    expect(recovered.code, recovered.out + recovered.err).toBe(0);
    const second = f.evidence().at(-1)!;
    f.makeCandidate(r, "a/changed.txt", "new candidate");
    f.review(r);
    const thirdResult = f.verify(r, "--mode", "all");
    expect(thirdResult.code, thirdResult.out + thirdResult.err).toBe(0);
    const third = f.evidence().at(-1)!;
    const server = register(http, f.s.work);
    const result = await fresh(http, server, selectionTask);
    expect(result.verify.history.map(({ seq }) => seq)).toEqual([third.seq, second.seq, first.seq]);
    expect(result.verify.latest).toEqual(result.verify.history[0]);
    assertReceipt(result, first, { build: "fail", test: "blocked", stable: "pass", retry: "retried" });
    assertReceipt(result, second, { build: "pass", test: "pass", stable: "reused", retry: "retried" });
    assertReceipt(result, third, { build: "pass", test: "pass", stable: "reused", retry: "pass" });
    const close = f.call("ledger", "close", selectionTask, "--no-archive");
    expect(close.code, close.out + close.err).toBe(0);
    const closedServer = register(http, f.s.work);
    const closed = await fresh(http, closedServer, selectionTask);
    expect(closed.task.status).toBe("CLOSED");
    expect(closed.task_repos).toContainEqual(
      expect.objectContaining({ repo: r.name, head_sha: third.sha, source: "close" }),
    );
    f.makeCandidate(r, "a/post-close.txt", "later revision");
    expect(r.head).not.toBe(third.sha);
    const drifted = await fresh(http, register(http, f.s.work), selectionTask);
    expect(drifted.task_repos).toEqual(closed.task_repos);
    expect(drifted.verify).toEqual(closed.verify);
    expect(JSON.stringify(result)).not.toMatch(/"(?:raw_events|transcript|diff)":/);
  } finally {
    await http.close();
    f.s.cleanup();
  }
}, 60_000);

test("N06 workflow retains approved waiver and earlier nonzero execution", async () => {
  await withAsyncLifecycle(bootstrap, async (f) => {
    const t = f.open(f.initRepo("service"), "waived-workflow");
    t.review();
    expect(t.verify().code).toBe(1);
    const failed = t.evidence().at(-1)!;
    const waiver = success(create(f, t));
    f.approve(waiver.waiver_id);
    targeted(t);
    expect(t.verify().code).toBe(0);
    const receipt = t.evidence().at(-1)!;
    const http = httpFixture();
    try {
      const result = await fresh(http, register(http, f.s.work), t.id);
      expect(result.verify.history.find(({ seq }) => seq === failed.seq)?.stages).toContainEqual(
        expect.objectContaining({ stage: "baseline", status: "fail" }),
      );
      expect(result.verify.history.find(({ seq }) => seq === receipt.seq)?.stages).toContainEqual(
        expect.objectContaining({ stage: "baseline", status: "waived" }),
      );
    } finally {
      await http.close();
    }
  });
}, 60_000);

test("N05 workflow matches ledger bindings, amended review rounds and open gaps", async () => {
  const http = httpFixture();
  try {
    const w = projectionFixture(http, "workflow");
    const id = "review-workflow";
    const api = w.clone();
    w.ledger.openTask({
      task_id: id,
      title: id,
      session_id: "workflow-review-session",
      depth: "targeted",
      endpoint: "push",
    });
    w.attach(id);
    w.attach(id, api);
    w.ledger.openTask({
      task_id: "workflow-child",
      title: "Workflow child",
      session_id: "workflow-child-session",
      parent_task_id: id,
      depth: "targeted",
      endpoint: "local",
    });
    const first = w.freeze(id);
    const report = join(w.workspace.path, ".workbench/runs", id, "blocked.md");
    writeFixtureFile(report, "Fixture review blocked by missing contract.\n");
    const blocked = recordReview(w.ledger, id, {
      repo: w.app.repo,
      branch: w.app.branch,
      base: w.app.base,
      head: w.app.head,
      role: "quality",
      status: "blocked",
      risk: "L2",
      summary: "Fixture review needs contract",
      report,
    });
    w.cli("amend", id, "--scope", "tech_spec", "--repo", w.app.repo, "--reason", "Revised contract");
    const amendment = w.ledger.getTaskEvents(id).at(-1)!;
    const second = w.freeze(id);
    w.evidence(id, second, w.app);
    w.evidence(id, second, api);
    w.cli("blocker", id, "open", "--id", "fixture-hold", "--summary", "Fixture dependency");
    const ledgerReadiness = w.call("ledger", "readiness", id, "--json");
    expect(ledgerReadiness.exitCode).toBe(1);
    const cli = JSON.parse(ledgerReadiness.stdout.toString());
    expect(cli.ready).toBe(false);
    const state = w.ledger.getSpecState(id);
    const server = register(http, w.workspace.path);
    const route = taskPath("workflow", id) + "/workflow";
    const result = await fresh(http, server, id);
    const response = await http.json<Record<string, unknown>>(server, route);
    expect(result.task).toMatchObject({ task_id: id, status: "OPEN", endpoint: "push" });
    expect(result.task_repos).toEqual(
      expect.arrayContaining(
        [w.app, api].map(({ repo, branch, base, head }) =>
          expect.objectContaining({ repo, branch, base_sha: base, head_sha: head, source: "live" }),
        ),
      ),
    );
    expect(response.spec).toMatchObject({
      state: state.state,
      freeze_seq: second,
      drift_detected: false,
      repos: expect.arrayContaining([
        expect.objectContaining({
          repo: w.app.repo,
          amend_seq: amendment.seq,
          review_floor_seq: state.review_floor_seq,
        }),
        expect.objectContaining({ repo: api.repo, amend_seq: null }),
      ]),
    });
    expect(response.review).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          repo: w.app.repo,
          freeze_seq: first,
          rounds: [
            expect.objectContaining({
              seq: blocked.seq,
              role: "quality",
              status: "fail",
              summary: "Fixture review needs contract",
              head_sha: w.app.head,
              freeze_seq: first,
              ts: blocked.ts,
            }),
          ],
        }),
        ...[w.app, api].map(({ repo, head }) =>
          expect.objectContaining({
            repo,
            head_sha: head,
            freeze_seq: second,
            required_roles: ["quality"],
            recorded_roles: ["quality"],
            rounds: [
              expect.objectContaining({
                role: "quality",
                status: "pass",
                summary: "Fixture review",
                freeze_seq: second,
              }),
            ],
          }),
        ),
      ]),
    );
    expect(response.gaps).toMatchObject({
      missing: expect.arrayContaining(
        cli.missing.map((gap: string) =>
          gap.startsWith("Child task ") ? expect.stringContaining(gap) : gap,
        ),
      ),
      blockers: [expect.objectContaining({ blocker_id: "fixture-hold", status: "OPEN" })],
    });
    expect(response.ship).toMatchObject({ endpoint: "push", receipts: [] });
    expect(response.phase).toBeNull();
    expect(response.parent).toBeNull();
    const childRoute = taskPath("workflow", "workflow-child") + "/workflow";
    await fresh(http, server, "workflow-child");
    expect(await http.json(server, childRoute)).toMatchObject({
      parent: { task_id: id, title: id, status: "OPEN" },
    });
    expect(response.children).toEqual([
      expect.objectContaining({ task_id: "workflow-child", title: "Workflow child", status: "OPEN" }),
    ]);
    writeFixtureFile(join(w.workspace.path, ".workbench/specs", id, "scope.md"), "Changed frozen scope\n");
    const driftState = w.ledger.getSpecState(id);
    expect(driftState.drift_detected).toBe(true);
    const driftServer = register(http, w.workspace.path);
    await fresh(http, driftServer, id);
    expect(await http.json(driftServer, route)).toMatchObject({
      spec: {
        drift_detected: true,
        drifted_files: driftState.drifted_files,
        drifted_locked_tests: driftState.drifted_locked_tests,
      },
    });
    expect(await http.exchange(server, taskPath("workflow", "absent-task") + "/workflow")).toMatchObject({
      status: 404,
    });
  } finally {
    await http.close();
  }
}, 60_000);

test("N06 selected but unexecuted stages and absent historical fields never become successful facts", async () => {
  const f = incrementalFixture();
  const http = httpFixture();
  try {
    const r = f.initial([{ id: "first" }, { id: "later" }], {
      fail_fast: true,
      profiles: { acceptance: { stages: ["first", "later"] } },
    });
    f.review(r);
    writeFileSync(f.control, JSON.stringify({ id: "first", exit: 19 }));
    expect(f.verify(r, "--mode", "all", "--profile", "acceptance").code).toBe(1);
    const failed = f.evidence().at(-1)!;
    expect(failed.meta.selected_stages).toEqual(["first", "later"]);
    expect(failed.meta.verification_profile).toBe("acceptance");
    expect(failed.meta.stages.map(({ stage }) => stage)).toEqual(["first"]);
    const legacy = structuredClone(failed);
    const old = legacy.meta.stages[0] as VerificationStageResult;
    delete old.duration_ms;
    delete old.non_inherited_reason;
    delete old.non_inherited_detail;
    f.appendReceipt(r, legacy);
    const historical = f.evidence().at(-1)!;
    const result = await fresh(http, register(http, f.s.work), selectionTask);
    for (const receipt of [failed, historical]) {
      const round = assertReceipt(result, receipt, { first: "fail" });
      expect(round.selected_stages).toContain("later");
      expect(round.stages.find(({ stage }) => stage === "later")).toBeUndefined();
    }
  } finally {
    await http.close();
    f.s.cleanup();
  }
}, 60_000);

test("N05 phase checkpoints, pivots and scoped verification retain recorded acceptance", async () => {
  await withAsyncPhaseFixture(async (f) => {
    const t = f.open("phased-workflow");
    t.start("p1");
    const head = f.primary.commit("phase-one.txt");
    t.review(f.primary);
    success(t.verify(f.primary, "--stage", "test"));
    t.checkpoint();
    t.phaseJson("pivot", "--to", "p2", "--title", "Second", "--reason", "Change direction");
    const phase = t.phaseJson("status");
    const verify = t.receipts().findLast(({ receipt }) => receipt.kind === "verify")!;
    expect(verify.receipt.meta.verification_scope).toBe("phase");
    const http = httpFixture();
    try {
      const server = register(http, f.s.work);
      const workflow = await fresh(http, server, t.id);
      const result = await http.json<Record<string, unknown>>(
        server,
        taskPath("workflow", t.id) + "/workflow",
      );
      expect(result.phase).toEqual({
        current: phase.current,
        checkpoints: phase.targets.flatMap((target: { chain: unknown[] }) => target.chain),
        pivots: phase.pivots,
        history: phase.history,
        targets: phase.targets,
      });
      expect(workflow.verify.latest).toMatchObject({
        seq: verify.seq,
        head_sha: head,
        verification_scope: "phase",
        stages: expect.arrayContaining(
          ["build", "test"].map((stage) =>
            expect.objectContaining({ stage, status: "pass", verification_scope: "phase" }),
          ),
        ),
      });
    } finally {
      await http.close();
    }
  });
}, 60_000);
