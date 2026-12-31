import { expect, spyOn, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { Ledger } from "../../src/ledger/ledger";
import { incrementalEvidence } from "../../src/ledger/domain-queries/incremental-verification";
import type {
  FullVerificationMeta,
  VerificationStageResult,
} from "../../src/verification-contracts/verification-receipt";
import { resolveInstance } from "../../src/workbench/instance";
import { reviewSession } from "../helpers/review-session";
import { selectionTask } from "./change-selection-fixture";
import { incrementalFixture, inherited } from "./incremental-fixture";

function review(f: ReturnType<typeof incrementalFixture>, r: ReturnType<typeof f.initial>) {
  const report = f.s.privateFile(
    `.workbench/runs/${selectionTask}/review-${r.head}.md`,
    "Reviewed fixture.\n",
  );
  f.ledger(
    "review-record",
    selectionTask,
    "--repo",
    r.name,
    "--branch",
    r.branch,
    "--base",
    r.base,
    "--head",
    r.head,
    "--role",
    "quality",
    "--status",
    "pass",
    "--summary",
    "Reviewed fixture",
    "--report",
    report,
    "--session-id",
    reviewSession(r.head),
  );
}

function advance(f: ReturnType<typeof incrementalFixture>, r: ReturnType<typeof f.initial>, from: string) {
  return f.call(
    "ledger",
    "advance",
    selectionTask,
    "--repo",
    r.name,
    "--branch",
    r.branch,
    "--from",
    from,
    "--kind",
    "verify",
    "--reason",
    "Reviewed documentation-only change",
    "--json",
  );
}

for (const always of [false, true]) {
  test(`R1 Q1 cross-commit advancement respects always=${always}`, () => {
    const f = incrementalFixture();
    try {
      const r = f.initial([{ id: "stageA", globs: ["a/**"], always }]);
      const first = f.run(r, ["stageA"]).receipt;
      review(f, r);
      expect(f.readiness(r.name).ready).toBe(true);
      if (always) f.run(r, ["stageA"]);
      else expect(f.run(r, []).output.reused).toBe(true);
      f.makeCandidate(r, "docs/guide.md", "Updated documentation");
      review(f, r);
      const count = f
        .ledger("status", "--task", selectionTask, "--json")
        .events.filter((event: { event_type: string }) => event.event_type === "EVIDENCE_ADVANCED").length;
      const result = advance(f, r, first.sha);
      if (!always) {
        expect(result.code, result.err + result.out).toBe(0);
        expect(f.readiness(r.name).ready).toBe(true);
      } else {
        expect(result.code).not.toBe(0);
        expect(
          f
            .ledger("status", "--task", selectionTask, "--json")
            .events.filter((event: { event_type: string }) => event.event_type === "EVIDENCE_ADVANCED"),
        ).toHaveLength(count);
        expect(f.readiness(r.name).ready).toBe(false);
        f.run(r, ["stageA"]);
        expect(f.readiness(r.name).ready).toBe(true);
      }
    } finally {
      f.s.cleanup();
    }
  }, 30_000);
}

test("R1 Q2 stripping the entire inheritance reference cannot create real execution evidence", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial([
      { id: "stageA", globs: ["a/**"] },
      { id: "stageB", globs: ["b/**"] },
    ]);
    const first = f.run(r, ["stageA", "stageB"]).receipt;
    f.makeCandidate(r, "b/one.txt", "second candidate");
    review(f, r);
    const restore = f.saveLedger();
    const mixed = f.run(r, ["stageB"]).receipt;
    inherited(mixed, "stageA", first);
    expect(f.readiness(r.name).ready).toBe(true);
    restore();
    const forged = structuredClone(mixed);
    delete forged.meta.stages[0].reused;
    delete forged.meta.stages[0].reused_from_sha;
    delete forged.meta.stages[0].reused_from_seq;
    f.appendReceipt(r, forged);
    expect(f.readiness(r.name).ready).toBe(false);
    const malformedHead = r.head;
    f.makeCandidate(r, "docs/guide.md", "Next documentation change");
    review(f, r);
    const attempt = advance(f, r, malformedHead);
    expect(attempt.code).not.toBe(0);
    expect(f.readiness(r.name).ready).toBe(false);
    const offset = f.events().length;
    f.checkPass(f.verify(r, "--mode", "all"));
    expect(
      f
        .events()
        .slice(offset)
        .map(({ id }) => id),
    ).toContain("stageA");
    expect(f.readiness(r.name).ready).toBe(true);
  } finally {
    f.s.cleanup();
  }
}, 30_000);

test("R1 Q3 multi-stage history has bounded source validation work", () => {
  const f = incrementalFixture();
  try {
    const ids = ["one", "two", "three", "four"];
    const r = f.initial(ids.map((id) => ({ id, globs: ["a/**"] })));
    const first = f.run(r, ids).receipt;
    const rounds = 6;
    for (let i = 1; i <= rounds; i++) {
      f.makeCandidate(r, "outside.txt", `unrelated ${i}`);
      const current = f.run(r, []).receipt;
      for (const id of ids) inherited(current, id, first);
    }
    const current = f.evidence().at(-1)!;
    const spec = f.ledger("status", "--task", selectionTask, "--json").spec;
    const ledger = new Ledger(f.s.work);
    try {
      const evidence = incrementalEvidence(ledger, {
        task: selectionTask,
        repo: r.name,
        branch: r.branch,
        base: r.base,
        head: r.head,
        dir: r.dir,
        freeze: spec.freeze_seq,
        floors: spec.evidence_floor_seq,
        before: current.seq,
        config: resolveInstance(f.s.work),
      });
      const parse = spyOn(JSON, "parse");
      let accepted: boolean[];
      let reads: number;
      try {
        accepted = current.meta.stages.map((stage) =>
          evidence.accepts(current.meta as FullVerificationMeta, stage as VerificationStageResult),
        );
        reads = parse.mock.calls.filter(
          ([raw]) => typeof raw === "string" && raw.includes('"kind":"verify"'),
        ).length;
      } finally {
        parse.mockRestore();
      }
      expect(accepted).toEqual(ids.map(() => true));
      // Allow quadratic history replay per stage, while excluding exponential revalidation.
      expect(reads).toBeGreaterThan(0);
      expect(reads).toBeLessThanOrEqual(ids.length * (rounds + 1) ** 2 * 2);
    } finally {
      ledger.closeDb();
    }
  } finally {
    f.s.cleanup();
  }
}, 120_000);

test("R1 Q7 memory reports dependency-blocked stages and reasons", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial(
      [
        { id: "stageA", globs: ["a/**"] },
        { id: "stageB", globs: ["b/**"], dependsOn: ["stageA"] },
        { id: "smoke", always: true, dependsOn: ["stageA"] },
      ],
      { fail_fast: false },
    );
    writeFileSync(f.control, JSON.stringify({ id: "stageA", exit: 19 }));
    expect(f.verify(r, "--mode", "all").code).toBe(1);
    const memory = f.checkPass(f.call("ledger", "memory", selectionTask, "--json", "--refresh"));
    expect(memory.repos[0].verification).toMatchObject({
      status: "fail",
      blocked_stages: [
        { id: "stageB", reason: "dependency_failed", blocked_by: ["stageA"] },
        { id: "smoke", reason: "dependency_failed", blocked_by: ["stageA"] },
      ],
    });
    expect(memory.markdown).toContain("stageB blocked (dependency_failed: stageA)");
    expect(memory.markdown).toContain("smoke blocked (dependency_failed: stageA)");
  } finally {
    f.s.cleanup();
  }
}, 30_000);

test("V06 a later real failure invalidates the origin in a new evaluation of the same ledger", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial([{ id: "A", globs: ["a/**"] }]);
    const first = f.run(r, ["A"]).receipt;
    const spec = f.ledger("status", "--task", selectionTask, "--json").spec;
    const ledger = new Ledger(f.s.work);
    try {
      const context = {
        task: selectionTask,
        repo: r.name,
        branch: r.branch,
        base: r.base,
        head: r.head,
        dir: r.dir,
        freeze: spec.freeze_seq,
        floors: spec.evidence_floor_seq,
        before: first.seq + 1,
        config: resolveInstance(f.s.work),
      };
      const meta = first.meta as FullVerificationMeta;
      const proof = first.meta.stages[0] as VerificationStageResult;
      const decision = (before: number) =>
        incrementalEvidence(ledger, { ...context, before }).decision("A", proof, meta);
      const original = { reused_from_seq: first.seq, reused_from_sha: first.sha };
      expect(decision(context.before).candidate).toMatchObject(original);
      writeFileSync(f.control, JSON.stringify({ id: "A", exit: 19 }));
      expect(f.verify(r, "--mode", "all", "--no-reuse").code).toBe(1);
      const failure = f.evidence().at(-1)!;
      expect(failure.status).toBe("fail");
      rmSync(f.control);
      const rejected = decision(failure.seq + 1);
      expect(rejected.candidate).toBeUndefined();
      expect(rejected.invalidation_reason).toBe("prior_failed");
      expect(decision(context.before).candidate).toMatchObject(original);
      const plan = f.checkPass(f.verify(r, "--mode", "all", "--plan", "--json"));
      expect(plan.stages).toContainEqual(
        expect.objectContaining({
          id: "A",
          decision: "run",
          invalidation_reason: "prior_failed",
        }),
      );
      const recovery = f.run(r, ["A"]).receipt;
      expect(decision(recovery.seq + 1).candidate).toMatchObject({
        reused_from_seq: recovery.seq,
        reused_from_sha: recovery.sha,
      });
    } finally {
      ledger.closeDb();
    }
  } finally {
    f.s.cleanup();
  }
}, 30_000);
