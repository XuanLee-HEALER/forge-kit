import { expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { incrementalFixture } from "./incremental-fixture";
import { selectionTask } from "./change-selection-fixture";

for (const failFast of [false, true]) {
  test("T09 dependency failures block even always stages, fail_fast=" + failFast, () => {
    const f = incrementalFixture();
    try {
      const r = f.initial(
        [
          { id: "independent", globs: ["b/**"] },
          { id: "stageA", globs: ["a/**"] },
          { id: "stageB", globs: ["b/**"], dependsOn: ["stageA"] },
          { id: "smoke", always: true, dependsOn: ["stageA"] },
          { id: "last", always: true },
        ],
        { fail_fast: failFast },
      );
      f.run(r, ["independent", "stageA", "stageB", "smoke", "last"]);
      f.makeCandidate(r, "a/one.txt", "broken");
      writeFileSync(f.control, JSON.stringify({ id: "stageA", exit: 19 }));
      const offset = f.events().length;
      const result = f.verify(r, "--mode", "all");
      expect(result.code).toBe(1);
      expect(
        f
          .events()
          .slice(offset)
          .map(({ id }) => id),
      ).toEqual(failFast ? ["stageA"] : ["stageA", "last"]);
      const receipt = f.evidence().at(-1)!;
      expect(receipt.status).toBe("fail");
      expect(receipt.meta.stages).toContainEqual(expect.objectContaining({ stage: "stageA", exit_code: 19 }));
      const blocked = [
        { id: "stageB", reason: "dependency_failed", blocked_by: ["stageA"], duration_ms: 0 },
        { id: "smoke", reason: "dependency_failed", blocked_by: ["stageA"], duration_ms: 0 },
      ];
      expect(receipt.meta.blocked_stages ?? []).toEqual(failFast ? [] : blocked);
      expect(JSON.parse(result.out).blocked_stages ?? []).toEqual(failFast ? [] : blocked);
      expect(f.readiness(r.name).ready).toBe(false);
      rmSync(f.control);
      f.makeCandidate(r, "a/one.txt", "repaired");
      const recoveryOffset = f.events().length;
      f.checkPass(f.verify(r, "--mode", "all"));
      expect(
        f
          .events()
          .slice(recoveryOffset)
          .map(({ id }) => id)
          .filter((id) => id !== "independent"),
      ).toEqual(["stageA", "stageB", "smoke", "last"]);
      f.review(r);
      expect(f.readiness(r.name).ready).toBe(true);
    } finally {
      f.s.cleanup();
    }
  }, 30_000);
}

test("T09 frozen test drift blocks verification even when stage inheritance would apply", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial();
    f.run(r, ["stageA", "stageB", "smoke"]);
    f.makeCandidate(r, "outside.txt", "unrelated");
    const relativeScope = ".workbench/specs/" + selectionTask + "/scope.md";
    const original = f.s.read(relativeScope);
    f.s.privateFile(relativeScope, original + "\nchanged frozen scope\n");
    const count = f.events().length;
    const result = f.verify(r, "--mode", "all");
    expect(result.code).not.toBe(0);
    expect(result.err + result.out).toMatch(/frozen|spec drift/i);
    expect(f.events()).toHaveLength(count);
    expect(f.readiness(r.name).ready).toBe(false);
    f.s.privateFile(relativeScope, original);
    f.run(r, ["smoke"]);
  } finally {
    f.s.cleanup();
  }
}, 30_000);

test("T09 a changed locked test prevents an inherited candidate from passing the gate", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial();
    f.ledger("freeze", selectionTask, "--lock-tests", "outside.txt");
    f.run(r, ["stageA", "stageB", "smoke"]);
    f.makeCandidate(r, "outside.txt", "changed locked test");
    f.review(r);
    const result = f.verify(r, "--mode", "all");
    expect(result.code).not.toBe(0);
    expect(result.out + result.err).toMatch(/lock|drift|Frozen specification or tests changed/i);
    expect(f.readiness(r.name).ready).toBe(false);
  } finally {
    f.s.cleanup();
  }
}, 30_000);

test("T09 new failure fingerprints cannot be converted into inherited success", () => {
  const f = incrementalFixture();
  try {
    f.s.fresh();
    f.s.env.FORGE_SESSION_ID = "fixture-main";
    const r = f.initial([
      { id: "stable", globs: ["b/**"] },
      { id: "stageA", globs: ["a/**"] },
    ]);
    const report = f.s.privateFile("failure.json", "");
    f.edit(({ extensions }) => {
      extensions.actions.stageA.argv[2] = extensions.actions.stageA.argv[2].replace(
        "if (behavior.exit) process.exit(behavior.exit);",
        "if (behavior.exit) { process.stdout.write(readFileSync(" +
          JSON.stringify(report) +
          ")); process.exit(behavior.exit); }",
      );
    });
    const failWith = (name: string) => {
      writeFileSync(report, JSON.stringify({ version: 1, failures: [name] }) + "\n");
      writeFileSync(f.control, JSON.stringify({ id: "stageA", exit: 19 }));
    };
    const first = f.run(r, ["stable", "stageA"]).receipt;
    f.makeCandidate(r, "a/one.txt", "first failure");
    f.review(r);
    failWith("first-check");
    const fail = f.verify(r, "--mode", "all");
    expect(fail.code).toBe(1);
    const old = f
      .evidence()
      .at(-1)!
      .meta.stages.find(({ stage }) => stage === "stageA")!;
    expect(old.exit_code).toBe(19);
    expect((old as Record<string, unknown>).failure_fingerprint).toBeDefined();
    const waiver = f.ledger(
      "waiver",
      "create",
      "--task",
      selectionTask,
      "--repo",
      r.name,
      "--sha",
      r.head,
      "--stage",
      "stageA",
      "--reason",
      "Accept first observed fixture failure",
    );
    expect(waiver.waiver_id).toMatch(/^bw-/);
    f.s.hook("UserPromptSubmit", { session_id: "fixture-main", prompt: "批准 " + waiver.waiver_id });
    expect(f.ledger("waiver", "list", "--task", selectionTask)).toContainEqual(
      expect.objectContaining({
        waiver_id: waiver.waiver_id,
        status: "APPROVED",
      }),
    );
    const targeted = () =>
      f.checkPass(f.verify(r, "--kind", "test", "--", "bun", "-e", 'console.log("one fixture test passed")'));
    targeted();
    const accepted = f.checkPass(f.verify(r, "--mode", "all"));
    expect(accepted.ok).toBe(true);
    const approved = f
      .evidence()
      .at(-1)!
      .meta.stages.find(({ stage }) => stage === "stageA")!;
    expect(approved).toMatchObject({ exit_code: 19, waiver_id: waiver.waiver_id });
    expect(approved.reused).not.toBe(true);
    f.makeCandidate(r, "a/one.txt", "second failure");
    f.review(r);
    targeted();
    failWith("second-check");
    const before = f.events().length;
    expect(f.verify(r, "--mode", "all").code).toBe(1);
    const current = f.evidence().at(-1)!;
    const failure = current.meta.stages.find(({ stage }) => stage === "stageA")!;
    expect(failure.exit_code).toBe(19);
    expect((failure as Record<string, unknown>).failure_fingerprint).toBeDefined();
    expect(failure.reused).not.toBe(true);
    expect(failure).not.toHaveProperty("waiver_id");
    expect((failure as Record<string, unknown>).failure_fingerprint).not.toEqual(
      (old as Record<string, unknown>).failure_fingerprint,
    );
    expect(
      f
        .events()
        .slice(before)
        .map(({ id }) => id),
    ).toContain("stageA");
    expect(f.readiness(r.name).ready).toBe(false);
    expect(first.status).toBe("pass");
  } finally {
    f.s.cleanup();
  }
}, 30_000);

test("T09 mixed execution cannot pass after breaking isolated checkout integrity", () => {
  const f = incrementalFixture();
  try {
    const tamper = f.s.privateFile("mutation-control", "off");
    const r = f.initial(
      [
        { id: "stageA", globs: ["a/**"] },
        {
          id: "smoke",
          always: true,
          argvExtra:
            "if (readFileSync(" +
            JSON.stringify(tamper) +
            ', "utf8") === "on") await Bun.write("input.txt", "tampered");',
        },
      ],
      { environment: "isolated" },
    );
    f.run(r, ["stageA", "smoke"]);
    f.makeCandidate(r, "outside.txt", "unrelated");
    writeFileSync(tamper, "on");
    f.review(r);
    const before = f.events().length;
    const failure = f.verify(r, "--mode", "all");
    expect(failure.code).not.toBe(0);
    expect(
      f
        .events()
        .slice(before)
        .map(({ id }) => id),
    ).toEqual(["smoke"]);
    expect(f.evidence().at(-1)?.status).toBe("fail");
    expect(f.readiness(r.name).ready).toBe(false);
  } finally {
    f.s.cleanup();
  }
}, 30_000);
