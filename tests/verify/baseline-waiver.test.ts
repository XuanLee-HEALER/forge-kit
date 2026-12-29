import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { releaseCLI } from "../helpers/historical-kit";
import { refusal, success, withLifecycle, type CommandResult } from "../helpers/lifecycle-fixture";
import { sandbox } from "../helpers/sandbox";

const bundle = sandbox();
let candidate: string;
beforeAll(() => {
  candidate = releaseCLI(bundle);
});
afterAll(() => bundle.cleanup());

const stages = ["compile", "baseline", "integration"];
const initialTrace = ["compile:0", "baseline:19"];
const continuedTrace = [...initialTrace, "integration:0"];
const reason = "The same baseline stage fails on the unchanged fixture";
const missingTargeted = /targeted|专项|kind test|targeted test/i;

type Fixture = Parameters<Parameters<typeof withLifecycle>[1]>[0];
type Task = ReturnType<Fixture["open"]>;
interface Waiver {
  waiver_id?: string;
  id?: string;
  status: string;
  task_id: string;
  stage_id: string;
  head_sha?: string;
  head?: string;
  sha?: string;
  freeze_seq: number;
  policy_sha256: string;
  repo: string;
  reason: string;
}

const waiverId = (row: Waiver) => (row.waiver_id ?? row.id)!;
function waiverRows(f: Fixture, ...args: string[]): Waiver[] {
  const response = f.json("waiver", "list", ...args);
  return Array.isArray(response) ? response : response.waivers;
}
function findWaiver(f: Fixture, id: string) {
  const row = waiverRows(f).find((row) => waiverId(row) === id);
  expect(row).toBeDefined();
  return row!;
}
function create(f: Fixture, t: Task, log?: string) {
  const output = f.json(
    "waiver",
    "create",
    "--task",
    t.id,
    "--repo",
    t.repo.name,
    "--stage",
    "baseline",
    "--sha",
    t.repo.head(),
    "--reason",
    reason,
    ...(log ? ["--baseline-log", log] : []),
  );
  const waiver: Waiver = output.waiver ?? output;
  expect(waiverId(waiver)).toMatch(/^bw-\d{4}-[0-9a-f]{4}$/);
  expect(waiver.status).toMatch(/^pending$/i);
  return waiverId(waiver);
}
const aggregate = (t: Task) =>
  t.evidence().filter((row) => row.receipt.kind === "verify" && row.receipt.meta?.stages);
function stageList(
  result: CommandResult,
  t: Task,
  expectedStages: string[],
  baselineExit: number,
  integrationExit = 0,
) {
  const expected = expectedStages.map((stage) => ({
    stage,
    exit_code: stage === "baseline" ? baselineExit : stage === "integration" ? integrationExit : 0,
  }));
  const output = JSON.parse(result.out);
  expect(output.results).toMatchObject(expected);
  const last = aggregate(t).at(-1)!;
  expect(last.sha).toBe(t.repo.head());
  expect(last.receipt.meta.stages).toMatchObject(expected);
  return last;
}
function baseline(f: Fixture, t: Task) {
  const run = t.verify();
  refusal(run, /baseline|PASS 9 tests/i);
  expect(f.trace().slice(-2)).toEqual(initialTrace);
  const evidence = stageList(run, t, stages.slice(0, 2), 19);
  expect(evidence.receipt.status).toBe("fail");
  return evidence;
}
function targeted(t: Task, repo = t.repo, shouldFail = false) {
  const run = t.targeted(repo, shouldFail);
  if (shouldFail) refusal(run, /targeted|fail|exit/i);
  else expect(run.code, run.out + run.err).toBe(0);
  const receipt = t.evidence().at(-1)!;
  expect(receipt.repo).toBe(repo.name);
  expect(receipt.sha).toBe(repo.head());
  expect(receipt.receipt).toMatchObject({
    kind: "test",
    source: "tool",
    status: shouldFail ? "fail" : "pass",
  });
  return receipt;
}
function approval(f: Fixture, t: Task) {
  const id = create(f, t);
  f.approve(id);
  expect(findWaiver(f, id).status).toMatch(/approved/i);
  return id;
}
function resumed(f: Fixture, t: Task, id: string, integrationExit = 0) {
  const before = f.trace().length;
  const result = t.verify();
  expect(f.trace().slice(before)).toEqual([...initialTrace, "integration:" + integrationExit]);
  const receipt = stageList(result, t, stages, 19, integrationExit);
  const failure = receipt.receipt.meta.stages[1];
  expect(JSON.stringify(failure)).toContain(id);
  expect(failure.exit_code).toBe(19);
  return receipt;
}
function closeAndArchive(f: Fixture, t: Task, id: string) {
  expect(success(t.close()).task.status).toBe("CLOSED");
  expect(f.ledger("verify", "--task", t.id, "--json").ok).toBe(true);
  expect(JSON.stringify(t.status().baseline_waivers)).toContain(id);
  const summary = JSON.parse(f.s.read(".workbench/audit/" + t.id + "/summary.json"));
  expect(JSON.stringify(summary.baseline_waivers)).toContain(id);
}

test(
  "V01 real process exit codes govern stages and pending waivers bind the failure",
  () =>
    withLifecycle(candidate, (f) => {
      f.configure({ failFast: true });
      const repo = f.initRepo("service");
      const sibling = f.initRepo("sibling");
      const t = f.open(repo, "exit-contract");
      const other = f.open(sibling, "other-failure");
      const prior = f.open(f.checkout(repo, "baseline-fixture", repo.base), "baseline-revision");
      expect(prior.repo.head()).toBe(repo.base);
      const historical = baseline(f, prior);
      t.review();
      const original = baseline(f, t);
      const receipt = original.receipt.meta.stages[1];
      expect(receipt.output_excerpt).toContain("PASS 9 tests");
      expect(receipt.log_path && existsSync(receipt.log_path)).toBe(true);
      const baselineLog = f.s.privateFile(
        ".workbench/runs/" + t.id + "/baseline.log",
        readFileSync(historical.receipt.meta.stages[1].log_path, "utf8"),
      );
      const withLog = create(f, t, baselineLog);
      baseline(f, other);
      const withoutLog = create(f, other);
      for (const [scope, id] of [
        [t, withLog],
        [other, withoutLog],
      ] as const) {
        const row = findWaiver(f, id);
        const failure = aggregate(scope)[0]!;
        expect(row).toMatchObject({
          task_id: scope.id,
          repo: scope.repo.name,
          stage_id: "baseline",
          reason,
          freeze_seq: failure.receipt.meta.freeze_seq,
          policy_sha256: failure.receipt.meta.policy_sha256,
        });
        expect(row.head ?? row.head_sha ?? row.sha).toBe(scope.repo.head());
        expect(row.policy_sha256).toMatch(/^[0-9a-f]{64}$/);
        expect(waiverRows(f, "--task", scope.id).map(waiverId)).toEqual([id]);
      }
      expect(waiverRows(f).map(waiverId).sort()).toEqual([withLog, withoutLog].sort());
      t.unready(/baseline|verification|verify/i);
      expect(aggregate(t)).toContainEqual(original);
    }),
  30_000,
);

test(
  "V02 only an isolated main-session approval directive is accepted and revocation blocks closing",
  () =>
    withLifecycle(candidate, (f) => {
      f.configure({ failFast: true });
      const t = f.open(f.initRepo("service"), "approve-contract");
      t.review();
      baseline(f, t);
      const id = create(f, t);
      f.approve(id, "fixture-child");
      expect(findWaiver(f, id).status).toMatch(/pending/i);
      f.approve(id, "fixture-main", " and continue");
      expect(findWaiver(f, id).status).toMatch(/pending/i);
      f.approve(id);
      expect(findWaiver(f, id).status).toMatch(/approved/i);
      targeted(t);
      f.json("waiver", "revoke", id);
      expect(findWaiver(f, id).status).toMatch(/revoked/i);
      baseline(f, t);
      t.unready(/baseline|verification|verify/i);
    }),
  30_000,
);

test(
  "V03 approved baseline failure is re-executed, linked and archived with a current targeted receipt",
  () =>
    withLifecycle(candidate, (f) => {
      f.configure({ failFast: true });
      const t = f.open(f.initRepo("service"), "waived-close");
      t.review();
      const original = baseline(f, t);
      const id = approval(f, t);
      const targetedReceipt = targeted(t);
      expect(targetedReceipt.receipt.meta.freeze_seq).toBe(original.receipt.meta.freeze_seq);
      const rerun = resumed(f, t, id);
      expect(rerun.seq).toBeGreaterThan(original.seq);
      closeAndArchive(f, t, id);
      expect(aggregate(t)).toContainEqual(original);
      expect(aggregate(t)).toContainEqual(rerun);
    }),
  30_000,
);

for (const variant of [
  "pending",
  "failed targeted",
  "another task",
  "another repo",
  "another head",
  "another freeze",
  "policy drift",
] as const) {
  test(
    "V04 current closure rejects " + variant,
    () =>
      withLifecycle(candidate, (f) => {
        f.configure({ failFast: true });
        const repo = f.initRepo("service");
        const sibling = variant === "another repo" ? f.siblingClone(repo) : undefined;
        if (sibling) f.configure({ siblingPasses: true, failFast: true });
        const t = f.open(repo, "binding-" + variant.replaceAll(" ", "-"), "local", sibling ? [sibling] : []);
        t.review();
        const original = baseline(f, t);
        const id = variant === "pending" ? create(f, t) : approval(f, t);
        switch (variant) {
          case "pending":
            targeted(t);
            baseline(f, t);
            break;
          case "failed targeted":
            targeted(t, repo, true);
            resumed(f, t, id);
            break;
          case "another task": {
            const other = f.open(f.checkout(repo, "other-task", repo.head()), "other-task");
            targeted(other);
            resumed(f, t, id);
            break;
          }
          case "another repo": {
            const otherRepo = sibling!;
            expect(otherRepo.head()).toBe(repo.head());
            t.review(otherRepo);
            expect(success(t.verify(otherRepo)).ok).toBe(true);
            targeted(t, otherRepo);
            resumed(f, t, id);
            break;
          }
          case "another head":
          case "another freeze":
            targeted(t);
            if (variant === "another head") f.bump(repo);
            else t.amend();
            t.review();
            baseline(f, t);
            t.unready(/baseline|verification|verify/i);
            const currentApproval = approval(f, t);
            resumed(f, t, currentApproval);
            t.unready(missingTargeted);
            f.json("waiver", "revoke", currentApproval);
            targeted(t);
            baseline(f, t);
            break;
          case "policy drift":
            f.configure({ policyChange: true, failFast: true });
            targeted(t);
            baseline(f, t);
            expect(aggregate(t).at(-1)!.receipt.meta.policy_sha256).not.toBe(
              original.receipt.meta.policy_sha256,
            );
            break;
        }
        const absentMatchingTargeted = ["failed targeted", "another task", "another repo"].includes(variant);
        t.unready(absentMatchingTargeted ? missingTargeted : /baseline|verification|verify/i);
        expect(aggregate(t)).toContainEqual(original);
        expect(aggregate(t).at(-1)!.receipt.meta.stages[1].exit_code).toBe(19);
        expect(
          t.status().events.some((event: { event_type: string }) => event.event_type === "TASK_CLOSED"),
        ).toBe(false);
      }),
    30_000,
  );
}

for (const condition of ["integration", "review", "blocker", "production receipt"] as const) {
  test(
    "V05 waiver preserves the independent requirement for " + condition,
    () =>
      withLifecycle(candidate, (f) => {
        f.configure({ failFast: true });
        const endpoint = condition === "production receipt" ? "prod" : "local";
        const repo = f.initRepo("service");
        const t = f.open(repo, "independent-condition", endpoint);
        if (condition !== "review") t.review();
        const fail = baseline(f, t);
        const id = approval(f, t);
        targeted(t);
        if (condition === "integration") writeFileSync(f.failureFlag, "fail");
        if (condition === "blocker")
          f.ledger(
            "blocker",
            t.id,
            "open",
            "--id",
            "fixture-hold",
            "--summary",
            "Waiting for fixture decision",
          );
        const rerun = resumed(f, t, id, condition === "integration" ? 23 : 0);
        const diagnostics = {
          integration: /integration|latest verify failed|missing completed verification/i,
          review: /review|评审/i,
          blocker: /blocker|fixture-hold/i,
          "production receipt": /prod|delivery|上线/i,
        };
        t.unready(diagnostics[condition]);
        if (condition === "integration") {
          rmSync(f.failureFlag);
          resumed(f, t, id);
        }
        if (condition === "review") t.review();
        if (condition === "blocker")
          f.ledger(
            "blocker",
            t.id,
            "close",
            "--id",
            "fixture-hold",
            "--summary",
            "Fixture decision recorded",
          );
        if (condition === "production receipt") {
          repo.git("tag", "v1.2.3", repo.head());
          repo.git("push", "origin", "refs/tags/v1.2.3");
          const observed = f.s.git(f.bare, "rev-parse", "refs/tags/v1.2.3").trim();
          expect(observed).toBe(repo.head());
          f.ledger(
            "record",
            t.id,
            "--kind",
            "prod",
            "--status",
            "pass",
            "--repo",
            repo.name,
            "--branch",
            "main",
            "--sha",
            observed,
            "--summary",
            "Production substitute confirmed fixture tag",
          );
        }
        closeAndArchive(f, t, id);
        expect(aggregate(t)).toEqual(expect.arrayContaining([fail, rerun]));
      }),
    30_000,
  );
}

test(
  "V06 approval alone permits later stages to execute while readiness still requires targeted verification",
  () =>
    withLifecycle(candidate, (f) => {
      f.configure({ failFast: true });
      const t = f.open(f.initRepo("service"), "approved-without-targeted");
      t.review();
      const fail = baseline(f, t);
      const id = approval(f, t);
      const rerun = resumed(f, t, id);
      expect(f.trace()).toEqual([...initialTrace, ...continuedTrace]);
      t.unready(missingTargeted);
      expect(aggregate(t)).toEqual([fail, rerun]);
      targeted(t);
      closeAndArchive(f, t, id);
    }),
  30_000,
);

test(
  "V07 successful targeted verification cannot cover the required stage that has not yet executed",
  () =>
    withLifecycle(candidate, (f) => {
      f.configure({ failFast: true });
      const t = f.open(f.initRepo("service"), "targeted-without-later-stage");
      t.review();
      const fail = baseline(f, t);
      const id = approval(f, t);
      targeted(t);
      t.unready(/integration/i);
      expect(f.trace()).toEqual(initialTrace);
      expect(aggregate(t)).toEqual([fail]);
      resumed(f, t, id);
      closeAndArchive(f, t, id);
    }),
  30_000,
);
