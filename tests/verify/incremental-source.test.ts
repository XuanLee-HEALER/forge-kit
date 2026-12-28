import { expect, test } from "bun:test";
import { Ledger } from "../../src/ledger/ledger";
import { incrementalEvidence } from "../../src/ledger/domain-queries/incremental-verification";
import { resolveInstance } from "../../src/workbench/instance";
import { selectionTask } from "./change-selection-fixture";
import { inherited, incrementalFixture } from "./incremental-fixture";
import type {
  FullVerificationMeta,
  VerificationStageResult,
} from "../../src/verification-contracts/verification-receipt";

test("T04 independently rejects source receipts outside the test/lint floors or task/repo/branch", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial();
    const first = f.run(r, ["stageA", "stageB", "smoke"]).receipt;
    f.makeCandidate(r, "outside.txt", "other");
    const current = f.run(r, ["smoke"]).receipt;
    inherited(current, "stageA", first);
    const spec = f.ledger("status", "--task", selectionTask, "--json").spec;
    const context = {
      task: selectionTask,
      repo: r.name,
      branch: r.branch,
      base: r.base,
      head: r.head,
      dir: r.dir,
      freeze: spec.freeze_seq,
      floors: { test: spec.evidence_floor_seq.test, lint: spec.evidence_floor_seq.lint },
      before: current.seq,
      config: resolveInstance(f.s.work),
    };
    const source = current.meta.stages.find(({ stage }) => stage === "stageA")! as VerificationStageResult;
    const meta = current.meta as FullVerificationMeta;
    const ledger = new Ledger(f.s.work);
    try {
      expect(incrementalEvidence(ledger, context).accepts(meta, source)).toBe(true);
      for (const changed of [
        { floors: { ...context.floors, test: first.seq + 1 } },
        { floors: { ...context.floors, lint: first.seq + 1 } },
        { task: "another-task" },
        { repo: "another-repo" },
        { branch: "another-branch" },
      ]) {
        const query = incrementalEvidence(ledger, { ...context, ...changed });
        expect(query.accepts(meta, source)).toBe(false);
        expect(query.candidate("stageA", source, meta)).toBeUndefined();
      }
    } finally {
      ledger.closeDb();
    }
  } finally {
    f.s.cleanup();
  }
}, 30_000);

test("T05 records with no real passing execution cannot establish a reusable source", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial([{ id: "stageA", globs: ["a/**"] }]);
    const restore = f.saveLedger();
    const first = f.run(r, ["stageA"]).receipt;
    for (const label of ["skip", "blocked", "waived"]) {
      restore();
      r.head = first.sha;
      f.git(r.dir, "reset", "--hard", first.sha);
      const claim = structuredClone(first);
      if (label === "skip") {
        claim.meta.selected_stages = [];
        claim.meta.skipped_stages = [{ id: "stageA", reason: "no_matching_changes" }];
        claim.meta.stages = [];
      } else if (label === "blocked") {
        claim.status = "fail";
        claim.meta.blocked_stages = [{ id: "stageA", reason: "dependency_failed", blocked_by: ["other"] }];
        claim.meta.stages = [];
      } else {
        Object.assign(claim.meta.stages[0], { exit_code: 19, waiver_id: "bw-0001-abcd" });
      }
      f.appendReceipt(r, claim);
      f.makeCandidate(r, "outside.txt", label);
      f.run(r, ["stageA"]);
    }
  } finally {
    f.s.cleanup();
  }
}, 30_000);

test("T04 a new task on the same repository, branch and base cannot inherit another task's pass", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial([{ id: "stageA", globs: ["a/**"] }]);
    const first = f.run(r, ["stageA"]).receipt;
    f.review(r);
    f.ledger("close", selectionTask);
    f.makeCandidate(r, "outside.txt", "new task content");
    const another = "other-task";
    f.open([r], another);
    const before = f.events().length;
    f.checkPass(f.call("verify", "--task", another, "--cwd", r.dir, "--mode", "all"));
    expect(
      f
        .events()
        .slice(before)
        .map(({ id }) => id),
    ).toEqual(["stageA"]);
    const fresh = f.evidence(another).at(-1)!;
    expect(fresh.sha).toBe(r.head);
    expect(fresh.branch).toBe(first.branch);
    expect(fresh.repo).toBe(first.repo);
    expect(fresh.meta.stages[0].reused).not.toBe(true);
  } finally {
    f.s.cleanup();
  }
}, 30_000);

for (const mismatch of ["repo", "branch"] as const) {
  test("T04 a source with mismatched " + mismatch + " forces a new execution", () => {
    const f = incrementalFixture();
    try {
      const r = f.initial([{ id: "stageA", globs: ["a/**"] }]);
      const restore = f.saveLedger();
      const first = f.run(r, ["stageA"]).receipt;
      restore();
      f.appendReceipt(
        { ...r, ...(mismatch === "repo" ? { name: "different-repo" } : { branch: "different-branch" }) },
        first,
      );
      f.makeCandidate(r, "outside.txt", "new content");
      const fresh = f.run(r, ["stageA"]).receipt;
      expect(fresh.meta.stages[0].reused).not.toBe(true);
    } finally {
      f.s.cleanup();
    }
  }, 30_000);
}
