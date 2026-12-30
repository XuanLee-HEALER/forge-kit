import { expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { selectionTask } from "./change-selection-fixture";
import { inherited, incrementalFixture } from "./incremental-fixture";
import { diagnose, noDiagnostic, snapshot, stage } from "./non-inherited-diagnostics-fixture";

test("D01 exact first execution reasons, reuse, skips and forced precedence", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial();
    const first = diagnose(f, r, {
      stageA: "no_prior_receipt",
      stageB: "no_prior_receipt",
      smoke: "always_stage",
    }).receipt;
    const same = diagnose(f, r, { smoke: "always_stage" }, { reuse: ["stageA", "stageB"] }).receipt;
    for (const id of ["stageA", "stageB"]) {
      inherited(same, id, first);
      noDiagnostic(stage(same, id));
    }
    diagnose(
      f,
      r,
      { stageA: "no_reuse_flag", stageB: "no_reuse_flag", smoke: "no_reuse_flag" },
      { args: ["--no-reuse"] },
    );
    const narrowed = diagnose(
      f,
      r,
      { smoke: "always_stage" },
      { args: ["--narrow-stage", "stageA=Fixture report", "--narrow-stage", "stageB=Fixture report"] },
    );
    expect(narrowed.plan.stages.find((row: { id: string }) => row.id === "stageA").decision).toBe("skip");
  } finally {
    f.s.cleanup();
  }
}, 60_000);

test("D01/D09 whole-batch cache and old receipts keep proof and readiness", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial([{ id: "A", globs: ["a/**"] }]);
    const restore = f.saveLedger();
    const first = diagnose(f, r, { A: "no_prior_receipt" }).receipt;
    f.review(r);
    const ready = f.readiness(r.name);
    expect(ready.ready).toBe(true);
    const cache = diagnose(f, r, {}, { reuse: ["A"] }).output;
    expect(cache).toMatchObject({ reused: true, receipt_seq: first.seq });
    const forced = diagnose(f, r, { A: "no_reuse_flag" }, { args: ["--no-reuse"] }).receipt;
    for (const key of ["policy_sha256", "reuse_key"]) expect(forced.meta[key]).toBe(first.meta[key]);
    for (const key of ["incremental_policy_sha256", "incremental_execution_sha256"])
      expect(Reflect.get(stage(forced, "A"), key)).toBe(Reflect.get(stage(first, "A"), key));
    for (const legacy of [true, false]) {
      restore();
      const copy = structuredClone(first);
      if (legacy) {
        Reflect.deleteProperty(copy.meta.stages[0], "non_inherited_reason");
        Reflect.deleteProperty(copy.meta.stages[0], "non_inherited_detail");
      } else
        Object.assign(copy.meta.stages[0], {
          non_inherited_reason: "always_stage",
          non_inherited_detail: "synthetic",
        });
      f.appendReceipt(r, copy);
      f.review(r);
      expect(f.readiness(r.name)).toMatchObject({
        ready: ready.ready,
        missing: ready.missing,
        verification_hints: ready.verification_hints,
      });
      const reused = diagnose(f, r, {}, { reuse: ["A"] });
      expect(reused.output).toMatchObject({ reused: true, receipt_seq: reused.receipt.seq });
      for (const key of ["incremental_policy_sha256", "incremental_execution_sha256"])
        expect(Reflect.get(reused.output.results[0], key)).toBe(Reflect.get(stage(first, "A"), key));
      for (const key of ["policy_sha256", "reuse_key"])
        expect(reused.receipt.meta[key]).toBe(first.meta[key]);
      for (const key of ["incremental_policy_sha256", "incremental_execution_sha256"])
        expect(Reflect.get(stage(reused.receipt, "A"), key)).toBe(Reflect.get(stage(first, "A"), key));
    }
  } finally {
    f.s.cleanup();
  }
}, 60_000);

test("D02 distinguish refreeze history from unseen stages, repositories and tasks", () => {
  const f = incrementalFixture(["app", "other"]);
  try {
    const r = f.initial([
      { id: "A", globs: ["a/**"] },
      { id: "B", globs: ["new/**"] },
    ]);
    const other = f.repo("other", { "a/one.txt": "base" });
    f.makeCandidate(other, "a/one.txt", "candidate");
    f.attach(other);
    const first = diagnose(f, r, { A: "no_prior_receipt" }).receipt;
    const refreeze = () => {
      const path = ".workbench/specs/" + selectionTask + "/scope.md";
      f.ledger("amend", selectionTask, "--scope", "requirement", "--reason", "Clarify fixture");
      f.s.privateFile(path, "Clarification.\n" + f.s.read(path));
      f.ledger("freeze", selectionTask);
    };
    refreeze();
    const same = diagnose(f, r, {}, { reuse: ["A"] }).receipt;
    inherited(same, "A", first);
    refreeze();
    f.makeCandidate(r, "new/one.txt", "first selection");
    const fresh = diagnose(f, r, { A: "no_prior_receipt_in_freeze", B: "no_prior_receipt" }).receipt;
    expect(fresh.sha).not.toBe(first.sha);
    diagnose(f, r, {}, { reuse: ["A", "B"] });
    diagnose(f, other, { A: "no_prior_receipt" });
    f.ledger("cancel", selectionTask, "--reason", "Release fixture branch");
    f.open([r], "another-task");
    diagnose(f, r, { A: "no_prior_receipt", B: "no_prior_receipt" }, { task: "another-task" });
  } finally {
    f.s.cleanup();
  }
}, 90_000);

test("D03/D04/D08 path decisions, dependency detail, exclude and bounded safe samples", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial([
      { id: "A", globs: ["a/**"] },
      { id: "B", globs: ["b/**"], dependsOn: ["A"] },
      { id: "C", globs: ["c/**"], dependsOn: ["B"] },
      { id: "U", globs: ["b/**"] },
      { id: "global" },
    ]);
    f.edit(({ extensions }) => {
      extensions.stages.A.exclude_globs = ["a/ignored/**"];
    });
    f.makeCandidate(r, "c/one.txt", "candidate");
    const first = diagnose(
      f,
      r,
      Object.fromEntries(["A", "B", "C", "U", "global"].map((id) => [id, "no_prior_receipt"])),
    ).receipt;
    diagnose(f, r, {}, { reuse: ["A", "B", "C", "U", "global"] });
    f.makeCandidate(r, "a/ignored/one.txt", "excluded");
    const excluded = diagnose(
      f,
      r,
      { global: "unconditional_cross_commit" },
      { reuse: ["A", "B", "C", "U"] },
    ).receipt;
    inherited(excluded, "A", first);
    const canary = "ghp_" + "x".repeat(36);
    for (const name of [
      "a/app",
      "a/non_inherited_reason",
      "a/one",
      "a/two",
      "a/" + "x".repeat(180),
      "a/" + canary,
      "a/ignored/no",
    ])
      f.write(r.dir, name, "candidate");
    r.head = f.commit(r.dir, "affected samples", ["a"]);
    const changed = diagnose(
      f,
      r,
      {
        A: "affected_paths_changed",
        B: "dependency_reexecuted",
        C: "dependency_reexecuted",
        global: "unconditional_cross_commit",
      },
      { reuse: ["U"] },
    ).receipt;
    const detail = stage(changed, "A").non_inherited_detail!;
    expect(detail).toBeDefined();
    expect(detail).not.toContain(canary);
    expect(detail).not.toContain("ignored");
    expect(detail).not.toContain(r.dir);
    expect(detail).toMatch(/a\/(app|non_inherited_reason|one|two)/);
    expect(detail.split(", ").length).toBeLessThanOrEqual(3);
    expect(stage(changed, "B").non_inherited_detail).toBe("depends_on: A");
    expect(stage(changed, "C").non_inherited_detail).toBe("depends_on: B");
    for (const key of ["incremental_policy_sha256", "incremental_execution_sha256"])
      expect(Reflect.get(stage(changed, "A"), key)).toBe(Reflect.get(stage(first, "A"), key));
    inherited(changed, "U", first);
  } finally {
    f.s.cleanup();
  }
}, 60_000);

test("D05 independently changed policy, execution, fixture and environment", () => {
  const f = incrementalFixture();
  try {
    const fixture = join(f.s.root, "fixture.txt");
    writeFileSync(fixture, "first");
    const r = f.initial([
      { id: "A", globs: ["a/**"], inputs: ["input.txt"], required_fixture_env: ["FORGE_FIXTURE_TEST"] },
    ]);
    const args = ["--fixture-env", "FORGE_FIXTURE_TEST=" + fixture];
    let prior = diagnose(f, r, { A: "no_prior_receipt" }, { args }).receipt;
    const run = (flags = args) =>
      diagnose(f, r, { A: "policy_or_execution_changed" }, { args: flags }).receipt;
    const key = (row: typeof prior, name: string) => Reflect.get(stage(row, "A"), name);
    const policy = "incremental_policy_sha256",
      execution = "incremental_execution_sha256";
    f.edit(({ extensions }) => {
      extensions.stages.A.timeout_ms = 5000;
    });
    let next = run();
    expect(key(next, policy)).not.toBe(key(prior, policy));
    prior = next;
    args.push("--offline");
    next = run();
    expect(key(next, execution)).not.toBe(key(prior, execution));
    expect(key(next, policy)).toBe(key(prior, policy));
    prior = next;
    writeFileSync(fixture, "second");
    next = run();
    expect(next.meta.fixture_sha256).not.toEqual(prior.meta.fixture_sha256);
    expect(key(next, policy)).toBe(key(prior, policy));
    prior = next;
    next = run([...args, "--isolated"]);
    expect(next.meta.environment).toBe("isolated");
    expect(prior.meta.environment).toBe("worktree");
    prior = next;
    f.makeCandidate(r, "input.txt", "changed action input");
    next = run([...args, "--isolated"]);
    expect(key(next, policy)).not.toBe(key(prior, policy));
    prior = next;
    f.makeCandidate(r, "a/one.txt", "changed affected path");
    f.edit(({ extensions }) => {
      extensions.stages.A.timeout_ms = 6000;
    });
    next = run([...args, "--isolated"]);
    expect(key(next, policy)).not.toBe(key(prior, policy));
    diagnose(f, r, {}, { args: [...args, "--isolated"], reuse: ["A"] });
  } finally {
    f.s.cleanup();
  }
}, 90_000);

test("D06 failure and same-HEAD recovery preserve probes and skipped dependent", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial([
      { id: "A", globs: ["a/**"] },
      { id: "B", globs: ["b/**"], dependsOn: ["A"] },
    ]);
    writeFileSync(f.control, JSON.stringify({ id: "A", exit: 19 }));
    const failed = diagnose(f, r, { A: "no_prior_receipt" }, { fail: true }).receipt;
    expect(stage(failed, "A").exit_code).toBe(19);
    expect(failed.meta.blocked_stages).toContainEqual(
      expect.objectContaining({ id: "B", blocked_by: ["A"] }),
    );
    rmSync(f.control);
    const recovered = diagnose(f, r, { A: "prior_stage_not_passed", B: "prior_stage_not_passed" }).receipt;
    expect(stage(recovered, "A").exit_code).toBe(0);
    diagnose(f, r, {}, { reuse: ["A", "B"] });
  } finally {
    f.s.cleanup();
  }
}, 60_000);

test("D07 incomplete binding and phase scope remain run decisions", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial([
      { id: "A", globs: ["a/**"] },
      { id: "B", globs: ["b/**"], dependsOn: ["A"] },
    ]);
    const first = diagnose(f, r, { A: "no_prior_receipt", B: "no_prior_receipt" }).receipt;
    f.makeCandidate(r, "a/one.txt", "base a");
    const partial = diagnose(f, r, { B: "history_or_scope_ineligible" }).receipt;
    expect(Reflect.get(stage(partial, "B"), "incremental_execution_sha256")).not.toBe(
      Reflect.get(stage(first, "B"), "incremental_execution_sha256"),
    );
    f.ledger("phase", "start", selectionTask, "--id", "p1", "--title", "Fixture", "--json");
    diagnose(
      f,
      r,
      { A: "history_or_scope_ineligible", B: "history_or_scope_ineligible" },
      { args: ["--stage", "B"] },
    );
  } finally {
    f.s.cleanup();
  }
}, 60_000);

test("D03 changed prepare input is a policy change before path impact", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial([{ id: "A", globs: ["a/**"] }], { environment: "isolated", prepare: ["prepare"] }, [
      "prepare.txt",
    ]);
    const first = diagnose(f, r, { A: "no_prior_receipt" }, { probes: ["prepare", "A"] }).receipt;
    f.makeCandidate(r, "prepare.txt", "new prepare content");
    const revised = diagnose(f, r, { A: "policy_or_execution_changed" }, { probes: ["prepare", "A"] });
    expect(revised.plan.stages[0].invalidation_reason).toBe("policy_changed");
    expect(Reflect.get(stage(revised.receipt, "A"), "incremental_policy_sha256")).not.toBe(
      Reflect.get(stage(first, "A"), "incremental_policy_sha256"),
    );
  } finally {
    f.s.cleanup();
  }
}, 60_000);

test("D06 retry recovery retains first cause and preflight does not manufacture stages", () => {
  const f = incrementalFixture();
  try {
    const fixture = join(f.s.root, "fixture.txt");
    writeFileSync(fixture, "fixture");
    const r = f.initial(
      [
        { id: "A", required_fixture_env: ["FORGE_FIXTURE_TEST"] },
        { id: "B", dependsOn: ["A"] },
      ],
      { fail_fast: true },
    );
    f.edit(({ extensions }) => {
      extensions.stages.A.flaky_retries = 1;
      extensions.actions.A.argv[2] +=
        "\nconst count = readFileSync(" +
        JSON.stringify(f.trace) +
        ', "utf8").trim().split("\\n").length; if (count === 1) process.exit(7);';
    });
    const args = ["--fixture-env", "FORGE_FIXTURE_TEST=" + fixture];
    const run = diagnose(
      f,
      r,
      { A: "no_prior_receipt", B: "no_prior_receipt" },
      { args, probes: ["A", "A", "B"] },
    );
    expect(stage(run.receipt, "A")).toMatchObject({ attempts: 2, flaky_recovered: true, exit_code: 0 });
    expect(run.output.results[0]).toMatchObject({ attempts: 2, flaky_recovered: true, exit_code: 0 });
    rmSync(fixture);
    const beforePlan = snapshot(f, r);
    const preview = f.verify(r, "--mode", "all", "--plan", "--json", ...args);
    expect(snapshot(f, r)).toEqual(beforePlan);
    expect(preview.code).toBe(1);
    expect(JSON.parse(preview.out).stages.map((row: { decision: string }) => row.decision)).toEqual([
      "blocked_preflight",
      "blocked_preflight",
    ]);
    const before = f.events();
    const result = f.verify(r, "--mode", "all", "--json", ...args);
    expect(result.code).toBe(1);
    expect(f.events()).toEqual(before);
    for (const row of f
      .evidence()
      .slice(1)
      .flatMap((receipt) => receipt.meta.stages))
      noDiagnostic(row);
    writeFileSync(fixture, "fixture");
    writeFileSync(f.control, JSON.stringify({ id: "A", exit: 19 }));
    const failed = diagnose(
      f,
      r,
      { A: "no_reuse_flag" },
      {
        args: [...args, "--no-reuse"],
        fail: true,
        probes: ["A", "A"],
      },
    );
    expect(failed.receipt.meta.stages.map((row) => row.stage)).toEqual(["A"]);
    expect(stage(failed.receipt, "A")).toMatchObject({ attempts: 2, exit_code: 19 });
    expect(failed.plan.stages.find((row: { id: string }) => row.id === "B")).toMatchObject({
      decision: "run",
      non_inherited_reason: "no_reuse_flag",
    });
  } finally {
    f.s.cleanup();
  }
}, 60_000);
