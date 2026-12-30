import { expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { selectionTask } from "./change-selection-fixture";
import { incrementalFixture, inherited } from "./incremental-fixture";

type Fixture = ReturnType<typeof incrementalFixture>;
type Candidate = ReturnType<Fixture["initial"]>;
type StagePlan = {
  id: string;
  decision: string;
  invalidation_reason?: string;
  reused_from_seq?: number;
  reused_from_sha?: string;
};

function plans(f: Fixture, r: Candidate) {
  const before = f.evidence();
  const probes = f.events();
  const json = f.verify(r, "--mode", "all", "--plan", "--json");
  const text = f.verify(r, "--mode", "all", "--plan");
  expect(json.code, json.err + json.out).toBe(0);
  expect(text.code, text.err + text.out).toBe(0);
  const stages: StagePlan[] = JSON.parse(json.out).stages;
  expect(f.events()).toEqual(probes);
  expect(f.evidence()).toEqual(before);
  return {
    row: (id: string) => stages.find((stage) => stage.id === id),
    line: (id: string) => text.out.split("\n").find((line) => line.startsWith(id + ": ")),
  };
}

function refreeze(f: Fixture) {
  const path = ".workbench/specs/" + selectionTask + "/scope.md";
  const old = f.ledger("status", "--task", selectionTask, "--json").spec.freeze_seq;
  f.ledger("amend", selectionTask, "--scope", "requirement", "--reason", "Clarify fixture requirement");
  f.s.privateFile(path, "Clarification of existing fixture.\n" + f.s.read(path));
  const next = f.ledger("freeze", selectionTask).spec.freeze_seq;
  expect(next).toBeGreaterThan(old);
  return next;
}

test("B-05 fail-fast unvisited independent stage retains its original pass after refreeze", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial([{ id: "A" }, { id: "B" }, { id: "C", dependsOn: ["A"] }], { fail_fast: true });
    const first = f.run(r, ["A", "B", "C"]).receipt;
    writeFileSync(f.control, JSON.stringify({ id: "A", exit: 19 }));
    const offset = f.events().length;
    expect(f.verify(r, "--mode", "all", "--no-reuse").code).toBe(1);
    expect(
      f
        .events()
        .slice(offset)
        .map(({ id }) => id),
    ).toEqual(["A"]);
    const failed = f.evidence().at(-1)!;
    expect(failed.status).toBe("fail");
    expect(failed.meta.selected_stages).toEqual(["A", "B", "C"]);
    expect(failed.meta.stages).toEqual([expect.objectContaining({ stage: "A", exit_code: 19 })]);
    expect(failed.meta.blocked_stages ?? []).toEqual([]);
    rmSync(f.control);
    const freeze = refreeze(f);
    const preview = plans(f, r);
    expect(preview.row("A")).toMatchObject({ decision: "run", invalidation_reason: "prior_failed" });
    expect(preview.row("B")).toMatchObject({
      decision: "reuse",
      reused_from_seq: first.seq,
      reused_from_sha: first.sha,
    });
    expect(preview.row("C")).toMatchObject({ decision: "run" });
    expect(preview.line("B")).toContain("from seq " + first.seq + " " + first.sha);
    const result = f.run(r, ["A", "C"]).receipt;
    expect(result.meta.freeze_seq).toBe(freeze);
    inherited(result, "B", first);
    for (const id of ["A", "C"])
      expect(result.meta.stages.find(({ stage }) => stage === id)?.reused).not.toBe(true);
  } finally {
    f.s.cleanup();
  }
}, 30_000);

test("Q1-01 policy change after a mixed failure reports the successful stage's true invalidation", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial([{ id: "A" }, { id: "B" }], { fail_fast: false });
    writeFileSync(f.control, JSON.stringify({ id: "A", exit: 19 }));
    expect(f.verify(r, "--mode", "all").code).toBe(1);
    expect(f.events().map(({ id }) => id)).toEqual(["A", "B"]);
    const failed = f.evidence().at(-1)!;
    expect(failed.status).toBe("fail");
    expect(failed.meta.stages).toEqual([
      expect.objectContaining({ stage: "A", exit_code: 19 }),
      expect.objectContaining({ stage: "B", exit_code: 0 }),
    ]);
    f.edit(({ extensions }) => {
      extensions.stages.B.timeout_ms = 6000;
    });
    rmSync(f.control);
    const preview = plans(f, r);
    expect(preview.row("A")).toMatchObject({ decision: "run", invalidation_reason: "prior_failed" });
    expect(preview.line("A")).toContain("prior_failed");
    expect(preview.row("B")).toMatchObject({ decision: "run", invalidation_reason: "policy_changed" });
    expect(preview.line("B")).toContain("timeout_ms=6000) policy_changed");
    const result = f.run(r, ["A", "B"]).receipt;
    expect(result.meta.policy_sha256).not.toBe(failed.meta.policy_sha256);
    expect(result.meta.stages.every(({ reused }) => !reused)).toBe(true);
  } finally {
    f.s.cleanup();
  }
}, 30_000);

for (const revoked of [false, true]) {
  test("Q1-02 historical waiver witness and refreeze, revoked=" + revoked, () => {
    const f = incrementalFixture();
    try {
      f.s.fresh();
      f.s.env.FORGE_SESSION_ID = "fixture-main";
      const r = f.initial([{ id: "A" }, { id: "B" }], { fail_fast: false });
      f.review(r);
      writeFileSync(f.control, JSON.stringify({ id: "A", exit: 19 }));
      expect(f.verify(r, "--mode", "all").code).toBe(1);
      const { waiver_id } = f.ledger(
        "waiver",
        "create",
        "--task",
        selectionTask,
        "--repo",
        r.name,
        "--sha",
        r.head,
        "--stage",
        "A",
        "--reason",
        "Accept observed fixture failure",
      );
      expect(waiver_id).toMatch(/^bw-/);
      f.s.hook("UserPromptSubmit", { session_id: "fixture-main", prompt: "批准 " + waiver_id });
      expect(f.ledger("waiver", "list", "--task", selectionTask)).toContainEqual(
        expect.objectContaining({ waiver_id, status: "APPROVED" }),
      );
      f.checkPass(f.verify(r, "--kind", "test", "--", "bun", "-e", 'console.log("fixture test passed")'));
      const offset = f.events().length;
      f.checkPass(f.verify(r, "--mode", "all", "--no-reuse"));
      expect(
        f
          .events()
          .slice(offset)
          .map(({ id }) => id),
      ).toEqual(["A", "B"]);
      const mixed = f.evidence().at(-1)!;
      expect(mixed.status).toBe("pass");
      expect(mixed.meta.stages).toEqual([
        expect.objectContaining({ stage: "A", exit_code: 19, waiver_id, targeted_seq: expect.any(Number) }),
        expect.objectContaining({ stage: "B", exit_code: 0 }),
      ]);
      expect(mixed.meta.stages.every(({ reused }) => !reused)).toBe(true);
      const freeze = refreeze(f);
      if (revoked) f.ledger("waiver", "revoke", waiver_id);
      rmSync(f.control);
      const preview = plans(f, r);
      expect(preview.row("A")).toMatchObject({ decision: "run" });
      expect(preview.row("A")).not.toHaveProperty("reused_from_seq");
      if (revoked) {
        expect(preview.row("B")).toMatchObject({ decision: "run" });
        f.run(r, ["A", "B"]);
      } else {
        expect(preview.row("B")).toMatchObject({
          decision: "reuse",
          reused_from_seq: mixed.seq,
          reused_from_sha: mixed.sha,
        });
        const result = f.run(r, ["A"]).receipt;
        inherited(result, "B", mixed);
        expect(result.meta.freeze_seq).toBe(freeze);
        expect(result.meta.stages.find(({ stage }) => stage === "A")).toMatchObject({ exit_code: 0 });
        expect(result.meta.stages.find(({ stage }) => stage === "A")).not.toHaveProperty("waiver_id");
      }
    } finally {
      f.s.cleanup();
    }
  }, 40_000);
}
