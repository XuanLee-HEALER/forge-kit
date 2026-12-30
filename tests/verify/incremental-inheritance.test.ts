import { expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { selectionTask, skipped } from "./change-selection-fixture";
import { inherited, incrementalFixture } from "./incremental-fixture";
import { withPhaseFixture } from "../helpers/phase-checkpoint";

const selected = ["stageA", "stageB", "smoke"];

test("T01/T03 independently inherit original executions and propagate upstream changes", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial();
    const first = f.run(r, selected).receipt;
    f.makeCandidate(r, "b/one.txt", "second b");
    const second = f.run(r, ["stageB", "smoke"]).receipt;
    inherited(second, "stageA", first);
    f.review(r);
    expect(f.readiness(r.name)).toMatchObject({ ready: true, missing: [] });
    f.makeCandidate(r, "outside.txt", "unrelated");
    const third = f.run(r, ["smoke"]).receipt;
    inherited(third, "stageA", first);
    inherited(third, "stageB", second);
    f.makeCandidate(r, "a/one.txt", "second a");
    const fourth = f.run(r, selected).receipt;
    for (const receipt of [first, second, third, fourth]) {
      expect(receipt.meta.selected_stages).toEqual(selected);
      expect(receipt.meta.skipped_stages).toEqual([{ ...skipped("skip"), duration_ms: 0 }]);
      expect(receipt.meta.stages.map(({ stage }) => stage)).toEqual(selected);
      expect(receipt.meta.base_sha).toBe(r.base);
    }
    expect(first.meta.stages.every(({ reused }) => !reused)).toBe(true);
    expect(fourth.meta.stages.every(({ reused }) => !reused)).toBe(true);
    expect(f.events().every(({ base }) => base === r.base)).toBe(true);
    expect(f.events().some(({ id }) => id === "skip")).toBe(false);
    expect(f.events().filter(({ id }) => id === "smoke")).toHaveLength(4);
  } finally {
    f.s.cleanup();
  }
}, 30_000);

test("T07 same HEAD reuses ordinary stages but always executes the always stage", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial();
    f.run(r, selected);
    f.makeCandidate(r, "b/one.txt", "next");
    f.run(r, ["stageB", "smoke"]);
    const before = f.evidence();
    const next = f.run(r, ["smoke"]).receipt;
    expect(f.evidence()).toHaveLength(before.length + 1);
    inherited(next, "stageA", before[0]);
    inherited(next, "stageB", before[1]);
  } finally {
    f.s.cleanup();
  }
}, 30_000);

test("T02 preserves all-skipped and explicit dependency-closure behavior", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial([{ id: "skip", globs: ["skip/**"] }]);
    const first = f.run(r, []).receipt;
    expect(first.meta).toMatchObject({
      selected_stages: [],
      skipped_stages: [skipped("skip")],
      stages: [],
    });
    f.review(r);
    expect(f.readiness(r.name).ready).toBe(true);
  } finally {
    f.s.cleanup();
  }
}, 30_000);

test("T02 explicit stages retain their dependency closure and cannot close the task", () => {
  withPhaseFixture((f) => {
    const task = f.open();
    task.start("p1");
    f.primary.commit("candidate.txt");
    task.review();
    const result = task.verify(f.primary, "--stage", "test");
    expect(result.code, result.err + result.out).toBe(0);
    expect(f.trace()).toEqual(["build", "test"]);
    const event = task.receipts().findLast((row) => row.receipt.kind === "verify")!;
    expect(event.receipt.meta).toMatchObject({
      verification_scope: "phase",
      requested_stages: ["test"],
      selected_stages: ["build", "test"],
    });
    expect(JSON.parse(f.call("ledger", "readiness", task.id, "--json").out).ready).toBe(false);
    expect(f.call("ledger", "close", task.id).code).not.toBe(0);
  });
}, 30_000);

test("T04 environment hierarchy applies to the original real run", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial();
    f.run(r, selected);
    f.makeCandidate(r, "outside.txt", "requires isolated");
    const isolated = f.run(r, selected, "--isolated").receipt;
    f.makeCandidate(r, "outside.txt", "worktree now");
    const worktree = f.run(r, ["smoke"]).receipt;
    inherited(worktree, "stageA", isolated);
    inherited(worktree, "stageB", isolated);
  } finally {
    f.s.cleanup();
  }
}, 30_000);

test("T04 a public amendment and freeze invalidate the prior stage sources", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial();
    const first = f.run(r, selected).receipt;
    const previous = f.ledger("status", "--task", selectionTask, "--json").spec;
    f.ledger("amend", selectionTask, "--scope", "requirement", "--reason", "Change fixture constraint");
    f.s.privateFile(
      ".workbench/specs/" + selectionTask + "/scope.md",
      "Revised fixture constraint.\n\n## Assumptions & Missing Inputs\n- NONE\n",
    );
    const next = f.ledger("freeze", selectionTask).spec;
    expect(next.freeze_seq).toBeGreaterThan(previous.freeze_seq);
    expect(next.evidence_floor_seq.test).toBeGreaterThan(previous.evidence_floor_seq.test);
    expect(next.evidence_floor_seq.lint).toBeGreaterThan(previous.evidence_floor_seq.lint);
    f.makeCandidate(r, "outside.txt", "post freeze");
    const fresh = f.run(r, selected).receipt;
    expect(fresh.meta.freeze_seq).not.toBe(first.meta.freeze_seq);
    expect(f.readiness(r.name).ready).toBe(false);
    f.review(r);
    expect(f.readiness(r.name).ready).toBe(true);
  } finally {
    f.s.cleanup();
  }
}, 30_000);

test("T05 a later failed run bars resurrection of an earlier pass after reverting content", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial([{ id: "stageA", globs: ["a/**"] }]);
    const first = f.run(r, ["stageA"]).receipt;
    f.makeCandidate(r, "a/one.txt", "broken a");
    writeFileSync(f.control, JSON.stringify({ id: "stageA", exit: 19 }));
    const failure = f.verify(r, "--mode", "all");
    expect(failure.code).toBe(1);
    expect(failure.out + failure.err).toMatch(/stageA/);
    expect(f.evidence().at(-1)).toMatchObject({
      status: "fail",
      meta: { stages: [expect.objectContaining({ stage: "stageA", exit_code: 19 })] },
    });
    rmSync(f.control);
    f.makeCandidate(r, "a/one.txt", "candidate a");
    expect(f.git(r.dir, "diff", "--name-only", first.sha, r.head)).toBe("");
    const recovery = f.run(r, ["stageA"]).receipt;
    f.makeCandidate(r, "outside.txt", "after recovery");
    const last = f.run(r, []).receipt;
    inherited(last, "stageA", recovery);
  } finally {
    f.s.cleanup();
  }
}, 30_000);
