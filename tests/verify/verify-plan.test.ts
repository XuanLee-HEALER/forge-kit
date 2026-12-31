import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { selectionTask } from "./change-selection-fixture";
import { incrementalFixture } from "./incremental-fixture";

type Fixture = ReturnType<typeof incrementalFixture>;
type Candidate = ReturnType<Fixture["initial"]>;
type StagePlan = {
  id: string;
  decision: string;
  timeout_ms: number;
  reason?: string;
  invalidation_reason?: string;
  reused_from_seq?: number;
  reused_from_sha?: string;
  prior_pass_seq?: number;
  prior_pass_sha?: string;
};
type Plan = {
  ok: boolean;
  repo: string;
  base_sha: string;
  head_sha: string;
  profile: string | null;
  inputs: { ok: boolean; reason?: string };
  forbidden_paths: { ok: boolean; reason?: string };
  stages: StagePlan[];
};

function files(path: string): unknown {
  if (!existsSync(path)) return null;
  return readdirSync(path, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => [
      entry.name,
      entry.isDirectory()
        ? files(join(path, entry.name))
        : entry.isFile()
          ? createHash("sha256")
              .update(readFileSync(join(path, entry.name)))
              .digest("hex")
          : entry.isSymbolicLink()
            ? "symlink"
            : "other",
    ]);
}

function snapshot(f: Fixture, r: Candidate) {
  const ledger = f.ledger("status", "--task", selectionTask, "--json");
  return {
    ledger,
    persisted: files(join(f.s.work, ".workbench/ledger")),
    runs: files(join(f.s.work, ".workbench/runs")),
    probes: f.events(),
    head: f.git(r.dir, "rev-parse", "HEAD"),
    status: f.git(r.dir, "status", "--porcelain"),
    worktrees: f.git(r.source, "worktree", "list", "--porcelain"),
    tmp: files(f.s.env.TMPDIR),
  };
}

function plan(f: Fixture, r: Candidate, args: string[] = [], ok = true) {
  const before = snapshot(f, r);
  const started = performance.now();
  const out = f.verify(r, "--mode", "all", "--plan", "--json", ...args);
  const elapsed = performance.now() - started;
  expect(out.code, out.err + out.out).toBe(ok ? 0 : 1);
  const data: Plan = JSON.parse(out.out);
  expect(data).toMatchObject({ ok, repo: r.name, base_sha: r.base, head_sha: r.head });
  expect(snapshot(f, r)).toEqual(before);
  return { data, elapsed };
}

function row(data: Plan, id: string) {
  const result = data.stages.find((stage) => stage.id === id);
  expect(result, id).toBeDefined();
  return result!;
}

test("P01/P04 preview agrees with execution on reuse, run, skip and dependencies without writes", () => {
  const f = incrementalFixture();
  try {
    f.configure(
      [
        { id: "A", globs: ["a/**"] },
        { id: "B", globs: ["b/**"] },
        { id: "D", globs: ["never/**"], dependsOn: ["A"] },
        { id: "C", globs: ["never/**"] },
      ],
      {
        stages: ["A", "B", "C"],
        profiles: { acceptance: { stages: ["A", "D"], environment: "isolated", prepare: ["prepare"] } },
      },
    );
    const r = f.changedRepo();
    f.makeCandidate(r, "a/one.txt", "candidate A");
    f.open([r]);
    const first = f.run(r, ["A"]).receipt;
    f.makeCandidate(r, "b/one.txt", "candidate B");
    const { data, elapsed } = plan(f, r);
    expect(elapsed).toBeLessThan(1000);
    console.log("P04 JSON plan elapsed ms:", Math.round(elapsed));
    expect(data.profile).toBeNull();
    expect(data.inputs.ok).toBe(true);
    expect(data.forbidden_paths.ok).toBe(true);
    expect(row(data, "A")).toMatchObject({
      decision: "reuse",
      reused_from_seq: first.seq,
      reused_from_sha: first.sha,
    });
    expect(row(data, "A")).not.toHaveProperty("invalidation_reason");
    expect(row(data, "B")).toMatchObject({ decision: "run", invalidation_reason: "no_prior_pass" });
    expect(row(data, "C")).toMatchObject({ decision: "skip", reason: expect.any(String) });
    const before = snapshot(f, r);
    const start = performance.now();
    const output = f.verify(r, "--mode", "all", "--plan");
    const textElapsed = performance.now() - start;
    expect(output.code, output.err + output.out).toBe(0);
    expect(textElapsed).toBeLessThan(1000);
    console.log("P04 text plan elapsed ms:", Math.round(textElapsed));
    for (const value of ["A", "B", "C", "reuse", "run", "skip", r.head, r.base])
      expect(output.out).toContain(value);
    expect(snapshot(f, r)).toEqual(before);
    const run = f.run(r, ["B"]);
    expect(run.receipt.meta.stages).toContainEqual(
      expect.objectContaining({
        stage: "A",
        reused: true,
        reused_from_seq: first.seq,
        reused_from_sha: first.sha,
      }),
    );
    expect(run.receipt.meta.skipped_stages).toContainEqual(expect.objectContaining({ id: "C" }));
    f.ledger("phase", "start", selectionTask, "--id", "p1", "--title", "Plan phase fixture", "--json");
    const args = ["--profile", "acceptance", "--stage", "D"];
    const targeted = plan(f, r, args).data;
    expect(targeted.profile).toBe("acceptance");
    expect(row(targeted, "A").decision).toBe("run");
    expect(row(targeted, "D").decision).toBe("run");
    const executed = f.run(r, ["prepare", "A", "D"], ...args);
    expect(executed.receipt.meta.stages.map(({ stage }) => stage)).toEqual(["A", "D"]);
  } finally {
    f.s.cleanup();
  }
}, 40_000);

test("P02 required input, fixture and forbidden paths block preview and execution with recovery", () => {
  const f = incrementalFixture();
  try {
    const name = "FORGE_FIXTURE_PLAN";
    const fixture = join(f.s.root, "fixture.txt");
    writeFileSync(fixture, "fixture bytes");
    const args = ["--fixture-env", name + "=" + fixture];
    f.configure(
      [
        { id: "A", globs: ["a/**"], inputs: ["input.txt"], required_fixture_env: [name] },
        { id: "B", globs: ["b/**"] },
      ],
      { forbidden_paths: ["forbidden.txt"] },
    );
    const r = f.repo("app", { "input.txt": "base input", "a/one.txt": "base A" });
    f.makeCandidate(r, "a/one.txt", "candidate A");
    f.open([r]);
    f.run(r, ["A"], ...args);
    f.makeCandidate(r, "b/one.txt", "candidate B");
    const available = plan(f, r, args).data;
    expect(row(available, "A").decision).toBe("reuse");
    expect(row(available, "B").decision).toBe("run");
    const count = f.events().length;
    const assertBlocked = (check: "inputs" | "forbidden_paths", token: string) => {
      const blocked = plan(f, r, args, false).data;
      expect(blocked[check]).toMatchObject({ ok: false, reason: expect.stringContaining(token) });
      expect(blocked.stages.map(({ decision }) => decision)).toEqual([
        "blocked_preflight",
        "blocked_preflight",
      ]);
      expect(f.verify(r, "--mode", "all", ...args).code).not.toBe(0);
      expect(f.events()).toHaveLength(count);
    };
    rmSync(fixture);
    assertBlocked("inputs", name);
    writeFileSync(fixture, "fixture bytes");
    f.git(r.dir, "rm", "input.txt");
    r.head = f.commit(r.dir, "remove required input");
    assertBlocked("inputs", "input.txt");
    f.makeCandidate(r, "input.txt", "base input");
    f.makeCandidate(r, "forbidden.txt", "forbidden fixture");
    assertBlocked("forbidden_paths", "forbidden.txt");
    f.git(r.dir, "rm", "forbidden.txt");
    r.head = f.commit(r.dir, "remove forbidden file");
    expect(
      plan(f, r, args).data.stages.every(({ decision }) => decision === "run" || decision === "reuse"),
    ).toBe(true);
    rmSync(fixture);
    expect(f.verify(r, "--mode", "all", ...args).code).not.toBe(0);
    expect(f.events()).toHaveLength(count);
    writeFileSync(fixture, "fixture bytes");
    f.checkPass(f.verify(r, "--mode", "all", ...args));
  } finally {
    f.s.cleanup();
  }
}, 60_000);

test("P03 exact invalidation reasons correspond to actual execution", () => {
  const f = incrementalFixture();
  try {
    const fixture = join(f.s.root, "fixture.txt");
    writeFileSync(fixture, "first");
    const args = ["--fixture-env", "FORGE_FIXTURE_PLAN=" + fixture];
    const r = f.initial([
      { id: "A", inputs: ["input.txt"], required_fixture_env: ["FORGE_FIXTURE_PLAN"] },
      { id: "always", always: true },
    ]);
    const check = (reason: string, extra: string[] = []) => {
      const before = plan(f, r, [...args, ...extra]).data;
      expect(row(before, "A")).toMatchObject({ decision: "run", invalidation_reason: reason });
      expect(row(before, "A")).not.toHaveProperty("reused_from_seq");
      expect(row(before, "always").decision).toBe("run");
      if (!extra.includes("--no-reuse"))
        expect(row(before, "always").invalidation_reason).toBe("always_stage");
      return f.run(r, ["A", "always"], ...args, ...extra);
    };
    check("no_prior_pass");
    check("no_reuse_flag", ["--no-reuse"]);
    f.edit(({ extensions }) => {
      extensions.stages.A.timeout_ms = 6000;
    });
    check("policy_changed");
    writeFileSync(fixture, "second");
    check("inputs_changed");
    writeFileSync(f.control, JSON.stringify({ id: "A", exit: 17 }));
    expect(f.verify(r, "--mode", "all", "--no-reuse", ...args).code).toBe(1);
    rmSync(f.control);
    check("prior_failed");
    f.ledger("amend", selectionTask, "--scope", "requirement", "--reason", "Clarify plan fixture");
    f.s.privateFile(
      ".workbench/specs/" + selectionTask + "/scope.md",
      "Revised fixture.\n\n## Assumptions & Missing Inputs\n- NONE\n",
    );
    f.ledger("freeze", selectionTask);
    f.makeCandidate(r, "outside.txt", "after refreeze");
    check("head_changed");
  } finally {
    f.s.cleanup();
  }
}, 60_000);

test("P01 explicit narrowing remains skip with and without eligible proof or --no-reuse", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial([
      { id: "A", globs: ["a/**"] },
      { id: "B", always: true },
    ]);
    const narrow = ["--narrow-stage", "A=Fixture report"];
    const check = (extra: string[], source?: { seq: number; sha: string }) => {
      const stage = row(plan(f, r, [...narrow, ...extra]).data, "A");
      expect(stage).toMatchObject({ decision: "skip", reason: expect.stringContaining("Fixture report") });
      expect(stage).not.toHaveProperty("reused_from_seq");
      const offset = f.events().length;
      f.verify(r, "--mode", "all", ...narrow, ...extra);
      expect(
        f
          .events()
          .slice(offset)
          .map(({ id }) => id),
      ).toEqual(["B"]);
      const receipt = f.evidence().at(-1)!;
      const actual = (
        receipt.meta.narrowed_stages as Array<{ prior_pass_seq?: number; prior_pass_sha?: string }>
      )[0];
      if (source) {
        const expected = { prior_pass_seq: source.seq, prior_pass_sha: source.sha };
        expect(stage).toMatchObject(expected);
        expect(actual).toMatchObject(expected);
      } else {
        expect(stage).not.toHaveProperty("prior_pass_seq");
        expect(actual).not.toHaveProperty("prior_pass_seq");
      }
    };
    check([]);
    const source = f.run(r, ["A", "B"]).receipt;
    check([], source);
    check(["--no-reuse"]);
  } finally {
    f.s.cleanup();
  }
}, 30_000);

test("V01 all-mode plan and execution agree on initial, reused and changed dependency stages", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial([
      { id: "A", globs: ["a/**"] },
      { id: "B", globs: ["b/**"] },
      { id: "C", globs: ["never/**"] },
      { id: "D", globs: ["a/**"], dependsOn: ["A"] },
    ]);
    const compare = (executed: string[], reused: string[], source?: { seq: number; sha: string }) => {
      const preview = plan(f, r).data;
      expect(row(preview, "C")).toMatchObject({ decision: "skip", reason: expect.any(String) });
      expect(preview.stages.filter(({ decision }) => decision !== "skip").map(({ id }) => id)).toEqual([
        "A",
        "B",
        "D",
      ]);
      for (const id of executed) expect(row(preview, id).decision).toBe("run");
      for (const id of reused)
        expect(row(preview, id)).toMatchObject({
          decision: "reuse",
          reused_from_seq: source!.seq,
          reused_from_sha: source!.sha,
        });
      const { receipt, output } = f.run(r, executed);
      if (output.reused) {
        expect(executed).toEqual([]);
        expect(output.receipt_seq).toBe(source!.seq);
        expect(output.head).toBe(source!.sha);
        expect(receipt.seq).toBe(source!.seq);
        expect(output.results.map((stage: { stage: string }) => stage.stage)).toEqual(["A", "B", "D"]);
        expect(output.results.every((stage: { exit_code: number }) => stage.exit_code === 0)).toBe(true);
        return receipt;
      }
      expect(receipt.meta.selected_stages).toEqual(["A", "B", "D"]);
      expect(receipt.meta.skipped_stages).toContainEqual(expect.objectContaining({ id: "C" }));
      expect(receipt.meta.stages.map(({ stage }) => stage)).toEqual(["A", "B", "D"]);
      for (const stage of receipt.meta.stages) {
        expect(stage.exit_code).toBe(0);
        if (reused.includes(stage.stage)) {
          expect(stage).toMatchObject({
            reused: true,
            reused_from_seq: source!.seq,
            reused_from_sha: source!.sha,
          });
        } else expect(stage.reused).toBeFalsy();
      }
      return receipt;
    };
    const first = compare(["A", "B", "D"], []);
    compare([], ["A", "B", "D"], first);
    f.makeCandidate(r, "a/one.txt", "changed A");
    compare(["A", "D"], ["B"], first);
  } finally {
    f.s.cleanup();
  }
}, 40_000);
