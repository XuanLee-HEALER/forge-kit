import { expect, test } from "bun:test";
import { readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { recordReview } from "../../src/ledger/review/review-record";
import { appendEventInTx } from "../../src/ledger/base/transactions";
import type { EventRecord } from "../../src/ledger/base/types";
import { taskGates } from "../../src/ui/projections/task-gates";
import { task as projectTask } from "../../src/ui/projections/task-projections";
import { resolveInstance } from "../../src/workbench/instance";
import { verificationPolicy } from "../../src/workflow/workflow-config";
import { isolateHome } from "../helpers/hermetic";
import { httpFixture, instancePath, taskPath, writeFixtureFile } from "./http-fixture";
import { gitProbe } from "./projection-cache-fixture";
import { projectionFixture } from "./projection-fixture";
import { noMarkers } from "./session-fixture";
import { externalWriter, subscribe } from "./sse-fixture";
import { reviewSession } from "../helpers/review-session";

isolateHome();

type Stack = ReturnType<typeof projectionFixture>;
type Mount = Stack["app"];
type Fact = {
  repo: string;
  branch: string;
  sha: string;
  ts: string;
  freeze_seq: number | null;
  role: string | null;
};
type Receipt = {
  state: "none" | "fresh" | "stale";
  pass_count: number;
  latest_pass: Fact | null;
  latest_failure: unknown;
  reason: string | null;
};
type Summary = Record<"review" | "verify" | "fat" | "overall", Receipt>;
type HistoryDetail = {
  evidence_summary: Summary;
  attachment_evidence: { repo: string; branch: string; evidence_summary: Summary }[];
  stages: { state: string; missing: string[] }[];
  readiness: { state: string; missing: string[] };
  approvals: unknown;
  delivery: unknown;
};
type HistoryOverview = {
  active_tasks: { task_id: string; evidence_summary: Summary }[];
  archived_tasks: { task_id: string; evidence_summary: Summary }[];
};

function configure(w: Stack) {
  const file = join(w.workspace.path, ".workbench/workbench.yaml");
  const config = parse(readFileSync(file, "utf8"));
  config.extensions.review.required_roles.targeted = ["quality", "business"];
  config.extensions.verification.stages = ["check", "secondary"];
  config.extensions.stages.secondary = { action: "check" };
  writeFixtureFile(file, stringify(config));
}

function openMounted(w: Stack, task_id: string, mount = w.app, endpoint = "push") {
  w.ledger.openTask({
    task_id,
    title: task_id,
    endpoint,
    depth: "targeted",
    session_id: task_id + "-session",
  });
  w.attach(task_id, mount);
}

function movement(w: Stack, mount = w.app) {
  writeFixtureFile(join(mount.dir, "next.txt"), "Second candidate\n");
  w.git(mount.dir, "add", "--", "next.txt");
  w.git(mount.dir, "commit", "-m", "Second candidate");
  return { ...mount, head: w.git(mount.dir, "rev-parse", "HEAD") };
}

function review(
  w: Stack,
  task: string,
  mount = w.app,
  status: "pass" | "blocked" = "pass",
  role = "quality",
) {
  const report = join(w.workspace.path, ".workbench/runs", task, `${mount.repo}-${role}.md`);
  writeFixtureFile(report, "Fixture independent review.\n");
  return recordReview(w.ledger, task, {
    repo: mount.repo,
    branch: mount.branch,
    base: mount.base,
    head: mount.head,
    role,
    status,
    ...(status === "blocked" && { risk: "L2" }),
    summary: `Fixture review ${status}`,
    report,
    "session-id": reviewSession(`review-${role}`),
  });
}

/** Append a hash-chained fixture receipt with explicit timestamp and the ledger's policy digest. */
function evidence(
  w: Stack,
  task_id: string,
  freeze_seq: number,
  {
    mount = w.app,
    kind = "verify",
    status = "pass",
    ts = "2026-01-02T00:00:00.000Z",
    summary = "Fixture verification",
    results = [{ stage: "check", exit_code: status === "pass" ? 0 : 1 }],
    source = "tool",
  }: {
    mount?: Mount;
    kind?: "verify" | "fat" | "push";
    status?: "pass" | "fail";
    ts?: string;
    summary?: string;
    results?: { stage: string; exit_code: number }[];
    source?: string;
  } = {},
) {
  const { repo, branch, head: sha, dir } = mount;
  return appendEventInTx(w.ledger.db, {
    task_id,
    repo,
    branch,
    sha,
    ts,
    event_type: "EVIDENCE_CAPTURED",
    actor: source === "tool" ? "tool" : "agent",
    payload: {
      kind,
      status,
      source,
      summary,
      meta:
        kind === "verify"
          ? {
              mode: "all",
              review_task_id: task_id,
              freeze_seq,
              environment: "isolated",
              policy_sha256: verificationPolicy(
                w.workspace.path,
                repo,
                sha,
                resolveInstance(w.workspace.path),
                "isolated",
                dir,
              ),
              stages: results,
            }
          : { freeze_seq },
    },
  });
}

const boundFact = (event: EventRecord, freeze_seq: number, role: string | null = null) => ({
  repo: event.repo!,
  branch: event.branch!,
  sha: event.sha!,
  ts: event.ts,
  freeze_seq,
  role,
});

const expectReceipt = (
  receipt: Receipt,
  state: Receipt["state"],
  pass_count: number,
  latest_pass: Fact | null,
) => expect(receipt).toMatchObject({ state, pass_count, latest_pass });

function currentGates(w: Stack, id: string, result: HistoryDetail) {
  const legacy = taskGates(w.ledger, w.ledger.getTask(id)!, w.ledger.getTaskRepos(id));
  expect(result.stages).toEqual(legacy.stages);
  expect(result.readiness).toEqual(legacy.readiness);
}

test("H08 history counts event sequence, verification runs, repository branches and task scope", async () => {
  const f = httpFixture();
  try {
    const w = projectionFixture(f, "history");
    configure(w);
    const id = "bound-history";
    openMounted(w, id);
    const api = w.clone();
    w.attach(id, api);
    const first = w.freeze(id);
    review(w, id);
    const stages = [
      { stage: "check", exit_code: 0 },
      { stage: "secondary", exit_code: 0 },
    ];
    const firstVerify = evidence(w, id, first, { results: stages, ts: "2026-08-01T00:00:00.000Z" });
    evidence(w, id, first, { kind: "fat" });
    const unit = projectTask(w.ledger, id) as unknown as HistoryDetail;
    expectReceipt(unit.evidence_summary.verify, "stale", 1, boundFact(firstVerify, first));
    expect(unit.evidence_summary.review).toMatchObject({
      state: "stale",
      pass_count: 1,
      latest_pass: { role: "quality" },
    });
    expect(unit.stages[1].state).toBe("insufficient");

    w.ledger.amendSpec({ task_id: id, scope: "requirement", reason: "Historical fixture amendment" });
    const second = w.freeze(id);
    review(w, id, api);
    const lastReview = review(w, id, api, "pass", "business");
    const lastVerify = evidence(w, id, second, {
      mount: api,
      results: stages,
      ts: "2026-01-01T00:00:00.000Z",
    });
    const lastFat = evidence(w, id, second, { mount: api, kind: "fat" });
    const fatFailure = evidence(w, id, second, { mount: api, kind: "fat", status: "fail" });
    const reviewFailure = review(w, id, api, "blocked", "quality");
    expect(lastVerify.seq).toBeGreaterThan(firstVerify.seq);
    expect(lastVerify.ts < firstVerify.ts).toBe(true);
    evidence(w, id, second, {
      mount: api,
      status: "fail",
      results: [
        { stage: "check", exit_code: 0 },
        { stage: "secondary", exit_code: 1 },
      ],
      summary: "Second stage failed",
    });
    evidence(w, id, second, { mount: api, source: "manual", results: stages });
    evidence(w, id, second, { mount: api, kind: "push" });
    // A historical sibling checkout can share a revision without changing the API attachment's history.
    const side = { ...api, branch: "other-feature" };
    w.git(side.dir, "branch", side.branch, side.head);
    w.attach(id, side);
    const newestVerify = evidence(w, id, second, { mount: side, results: stages });
    w.ledger.openTask({
      task_id: "independent-child",
      title: "Independent child",
      parent_task_id: id,
      endpoint: "local",
      depth: "targeted",
    });
    const childMount = { ...w.app, branch: "child-branch" };
    const otherMount = { ...w.app, branch: "separate-branch" };
    w.git(w.app.dir, "branch", childMount.branch, childMount.head);
    w.git(w.app.dir, "branch", otherMount.branch, otherMount.head);
    w.attach("independent-child", childMount);
    const childFreeze = w.freeze("independent-child");
    evidence(w, "independent-child", childFreeze, { mount: childMount, results: stages });
    openMounted(w, "other-task", otherMount);
    evidence(w, "other-task", w.freeze("other-task"), { mount: otherMount, results: stages });
    // The parent remains independently addressable and its overview may be warm.
    const http = w.start();
    const result = (await http.detail(id)) as unknown as HistoryDetail;
    expectReceipt(result.evidence_summary.review, "stale", 3, boundFact(lastReview, second, "business"));
    expectReceipt(result.evidence_summary.fat, "stale", 2, boundFact(lastFat, second));
    expect(result.evidence_summary.fat.latest_failure).toMatchObject(boundFact(fatFailure, second));
    expect(result.evidence_summary.review.latest_failure).toMatchObject(
      boundFact(reviewFailure, second, "quality"),
    );
    expectReceipt(result.evidence_summary.verify, "stale", 3, boundFact(newestVerify, second));
    const attachment = (mount: Mount) =>
      result.attachment_evidence.find(({ repo, branch }) => repo === mount.repo && branch === mount.branch)!
        .evidence_summary;
    expectReceipt(attachment(api).verify, "stale", 1, boundFact(lastVerify, second));
    expect(attachment(api).verify.latest_failure).not.toBeNull();
    expect(attachment(side).verify.pass_count).toBe(1);
    expect(attachment(w.app).verify.pass_count).toBe(1);
    expect(result.attachment_evidence).toHaveLength(3);
    expect(((await http.detail(id)) as unknown as HistoryDetail).evidence_summary).toEqual(
      result.evidence_summary,
    );
    currentGates(w, id, result);
  } finally {
    await f.close();
  }
}, 30_000);

test("H09 evidence recovers by commit and frozen round without altering the four current gates", async () => {
  const f = httpFixture();
  try {
    const w = projectionFixture(f, "history");
    const id = "moving-history";
    openMounted(w, id);
    const freeze = w.freeze(id);
    const http = w.start();
    const read = async () => {
      const result = (await http.active(id)) as unknown as HistoryDetail;
      currentGates(w, id, result);
      return result;
    };
    const baseline = await read();
    for (const receipt of Object.values(baseline.evidence_summary)) expectReceipt(receipt, "none", 0, null);

    w.evidence(id, freeze);
    w.sync(id);
    const passing = await read();
    expect(passing.stages.map(({ state }) => state)).toEqual(["pass", "pass", "pass", "pass"]);
    expect(passing.evidence_summary.overall.state).toBe("fresh");
    expect(passing.evidence_summary.review.pass_count).toBe(1);
    expect(passing.evidence_summary.verify.pass_count).toBe(1);

    const next = movement(w);
    const moved = await read();
    expect(moved.evidence_summary.overall.state).toBe("stale");
    expect(moved.evidence_summary.verify).toMatchObject({
      state: "stale",
      reason: "different_head",
      pass_count: 1,
      latest_pass: passing.evidence_summary.verify.latest_pass,
    });
    expect(moved.stages[2].state).toBe("insufficient");

    w.evidence(id, freeze, next);
    const refreshed = await read();
    expect(refreshed.evidence_summary.overall.state).toBe("fresh");
    expect(refreshed.evidence_summary.verify).toMatchObject({
      state: "fresh",
      pass_count: 2,
      latest_pass: { sha: next.head, freeze_seq: freeze },
    });
    w.ledger.amendSpec({ task_id: id, scope: "requirement", reason: "Revisit the requirement" });
    const nextRound = w.freeze(id);
    const refrozen = await read();
    expect(refrozen.evidence_summary.verify).toMatchObject({
      state: "stale",
      reason: "different_freeze",
      pass_count: 2,
      latest_pass: refreshed.evidence_summary.verify.latest_pass,
    });
    expect(refrozen.stages[2].state).toBe("insufficient");
    expect(refrozen.approvals).toEqual(refreshed.approvals);
    expect(refrozen.delivery).toEqual(refreshed.delivery);

    evidence(w, id, nextRound, { mount: next, status: "fail", summary: "Round check failed" });
    const failed = await read();
    expect(failed.evidence_summary.verify.latest_failure).toMatchObject({
      repo: next.repo,
      branch: next.branch,
      sha: next.head,
      freeze_seq: nextRound,
      summary: expect.stringMatching(/verif.*fail|round check failed/i),
    });
    expect(failed.evidence_summary.verify).toMatchObject({
      state: "stale",
      pass_count: 2,
      latest_pass: refreshed.evidence_summary.verify.latest_pass,
      latest_failure: expect.any(Object),
      reason: expect.any(String),
    });

    expect(failed.stages[2].state).toBe("fail");
    w.evidence(id, nextRound, next);
    const recovered = await read();
    expect(recovered.evidence_summary.verify).toMatchObject({
      state: "fresh",
      pass_count: 3,
      latest_pass: { sha: next.head, freeze_seq: nextRound },
    });
    expect(recovered.evidence_summary.overall.state).toBe("fresh");

    const separate = projectionFixture(f, "failure-only");
    openMounted(separate, "only-failure");
    const failFreeze = separate.freeze("only-failure");
    evidence(separate, "only-failure", failFreeze, { status: "fail" });
    const failureOnly = (await separate.start().detail("only-failure")) as unknown as HistoryDetail;
    expectReceipt(failureOnly.evidence_summary.verify, "none", 0, null);
    expect(failureOnly.evidence_summary.verify.latest_failure).not.toBeNull();
    expect(failureOnly.evidence_summary.overall.state).toBe("none");
    currentGates(separate, "only-failure", failureOnly);
  } finally {
    await f.close();
  }
}, 45_000);

test("H10 historical facts stay distinct from mixed, unavailable, archive and FAT readiness", async () => {
  const f = httpFixture();
  const probe = gitProbe();
  try {
    const w = projectionFixture(f, "history");
    const id = "multi-mount";
    openMounted(w, id);
    const api = w.clone();
    w.attach(id, api);
    const freeze = w.freeze(id);
    w.evidence(id, freeze);
    const empty = "no-mounts";
    const oldMount = { ...w.app, branch: "old-mount" };
    w.git(w.app.dir, "branch", oldMount.branch, oldMount.head);
    openMounted(w, empty, oldMount, "local");
    evidence(w, empty, w.freeze(empty), { mount: oldMount, kind: "fat" });
    w.ledger.detachRepo({ task_id: empty, repo: oldMount.repo, branch: oldMount.branch });
    const fatId = "fat-delivery";
    const fat = projectionFixture(f, "fat");
    const fatConfig = join(fat.workspace.path, ".workbench/workbench.yaml");
    const fatSettings = parse(readFileSync(fatConfig, "utf8"));
    fatSettings.extensions.delivery.endpoint = "fat";
    writeFixtureFile(fatConfig, stringify(fatSettings));
    openMounted(fat, fatId, fat.app, "fat");
    const fatFreeze = fat.freeze(fatId);
    fat.evidence(fatId, fatFreeze);
    f.registry();
    const server = f.start();
    const detail = (task: string) => f.json<HistoryDetail>(server, taskPath("history", task));
    const overview = () => f.json<HistoryOverview>(server, instancePath("history") + "/overview");

    const mixed = await detail(id);
    expect(
      mixed.attachment_evidence
        .map(({ repo, branch, evidence_summary }) => [repo, branch, evidence_summary.review.state])
        .sort(),
    ).toEqual([
      ["api", api.branch, "none"],
      ["app", w.app.branch, "fresh"],
    ]);
    expect(mixed.evidence_summary).toMatchObject({
      review: { state: "stale", pass_count: 1 },
      verify: { state: "stale", pass_count: 1 },
      overall: { state: "stale", reason: expect.any(String) },
    });
    expect(mixed.readiness.missing.join(" ")).toMatch(/api/);
    const active = (await overview()).active_tasks.find(({ task_id }) => task_id === id);
    expect(active?.evidence_summary).toEqual(mixed.evidence_summary);

    w.evidence(id, freeze, api);
    const passing = await detail(id);
    expect(passing.evidence_summary).toMatchObject({
      review: { state: "fresh", pass_count: 2 },
      verify: { state: "fresh", pass_count: 2 },
      fat: { state: "none" },
      overall: { state: "fresh" },
    });
    const fatDetail = () => f.json<HistoryDetail>(server, taskPath("fat", fatId));
    expect((await fatDetail()).evidence_summary.overall.state).toBe("stale");
    evidence(fat, fatId, fatFreeze, { kind: "fat" });
    expect((await fatDetail()).evidence_summary).toMatchObject({
      fat: { state: "fresh", pass_count: 1 },
      overall: { state: "fresh" },
    });
    expect((await detail(empty)).evidence_summary).toMatchObject({
      fat: { state: "stale", pass_count: 1, reason: "current_unverified" },
      overall: { state: "stale" },
    });
    expect((await detail(empty)).attachment_evidence).toEqual([]);

    const gitDir = join(api.dir, ".git");
    renameSync(gitDir, gitDir + ".saved");
    try {
      const unavailable = await detail(id);
      expect(unavailable.evidence_summary.verify).toMatchObject({ state: "stale", pass_count: 2 });
      expect(
        unavailable.attachment_evidence.find(({ repo }) => repo === "api")?.evidence_summary.verify,
      ).toMatchObject({ state: "stale", reason: "current_unverified" });
    } finally {
      renameSync(gitDir + ".saved", gitDir);
    }
    expect((await detail(id)).evidence_summary).toEqual(passing.evidence_summary);
    w.ledger.closeTask({
      task_id: id,
      archive: false,
      forceIncomplete: true,
      forceReason: "Fixture archive",
    });
    probe.reset();
    const archive = (await overview()).archived_tasks.find(({ task_id }) => task_id === id);
    expect(archive?.evidence_summary.verify).toMatchObject({
      state: "passed",
      pass_count: 2,
      reason: null,
    });
    expect(probe.commands.some((argv) => argv.includes(api.dir))).toBe(false);
    expect((await detail(id)).evidence_summary).toEqual(archive!.evidence_summary);
  } finally {
    probe.restore();
    await f.close();
  }
}, 30_000);

test("H07 relationship and evidence projections redact text while SSE remains a bounded notification", async () => {
  const f = httpFixture();
  let stream: Awaited<ReturnType<typeof subscribe>> | undefined;
  try {
    const w = projectionFixture(f, "history");
    const id = "safe-family";
    const secretTitle = "RELATION_FAMILY_SECRET";
    const secretEvidence = "VERIFY_FAILURE_SECRET";
    openMounted(w, id);
    w.ledger.openTask({
      task_id: "safe-child",
      title: `Readable title API_TOKEN=${secretTitle}`,
      parent_task_id: id,
      endpoint: "local",
      depth: "targeted",
    });
    const freeze = w.freeze(id);
    f.registry();
    const server = f.start();
    stream = await subscribe(server, "history");
    await stream.next("snapshot.required");
    const failure = {
      task_id: id,
      repo: w.app.repo,
      branch: w.app.branch,
      sha: w.app.head,
      kind: "verify",
      actor: "tool",
      source: "tool",
      status: "fail",
      summary: `Readable failure API_TOKEN=${secretEvidence}`,
      meta: {
        mode: "all",
        review_task_id: id,
        freeze_seq: freeze,
        environment: "isolated",
        policy_sha256: verificationPolicy(
          w.workspace.path,
          w.app.repo,
          w.app.head,
          resolveInstance(w.workspace.path),
          "isolated",
          w.app.dir,
        ),
        stages: [{ stage: "check", exit_code: 1 }],
      },
    };
    externalWriter(f, w.workspace.path, "ledger.recordEvidence(JSON.parse(args[0]));", [
      JSON.stringify(failure),
    ]);
    const notice = await stream.next(
      "ledger.milestone",
      ({ event_type }) => event_type === "EVIDENCE_CAPTURED",
    );
    noMarkers(notice.raw, [secretTitle, secretEvidence, "payload_json", "usage_entries"]);
    for (const path of [instancePath("history") + "/overview", taskPath("history", id)]) {
      const result = await f.exchange(server, path);
      expect(result.status).toBe(200);
      noMarkers(result.body, [secretTitle, secretEvidence, "payload_json", "usage_entries"]);
      expect(result.body).toContain("Readable title API_TOKEN=***");
      expect(result.body).toContain("latest_failure");
    }
  } finally {
    await stream?.close();
    await f.close();
  }
}, 35_000);
