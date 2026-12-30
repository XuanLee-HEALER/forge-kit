import { expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { incrementalFixture, inherited } from "./incremental-fixture";

for (const globs of [["a/**"], undefined]) {
  test("T03/T08 independent latest real success survives ordinary partial failure, globs=" + globs, () => {
    const f = incrementalFixture();
    try {
      const r = f.initial(
        [
          { id: "stageA", globs },
          { id: "stageB", globs: ["b/**"] },
        ],
        { fail_fast: false },
      );
      const original = f.run(r, ["stageA", "stageB"]).receipt;
      f.makeCandidate(r, "a/one.txt", "changed A");
      f.makeCandidate(r, "b/one.txt", "broken B");
      writeFileSync(f.control, JSON.stringify({ id: "stageB", exit: 19 }));
      const offset = f.events().length;
      expect(f.verify(r, "--mode", "all").code).toBe(1);
      expect(
        f
          .events()
          .slice(offset)
          .map(({ id }) => id),
      ).toEqual(["stageA", "stageB"]);
      const partial = f.evidence().at(-1)!;
      expect(partial.seq).toBeGreaterThan(original.seq);
      expect(partial.status).toBe("fail");
      expect(partial.meta.stages).toMatchObject([
        { stage: "stageA", exit_code: 0 },
        { stage: "stageB", exit_code: 19 },
      ]);
      expect(partial.meta.stages[0].reused).not.toBe(true);
      rmSync(f.control);
      f.makeCandidate(r, "b/one.txt", "repaired B");
      const recovered = f.run(r, globs ? ["stageB"] : ["stageA", "stageB"]).receipt;
      expect(recovered.meta.stages[1].reused).not.toBe(true);
      if (globs) inherited(recovered, "stageA", partial);
      else expect(recovered.meta.stages[0].reused).not.toBe(true);
      f.makeCandidate(r, "a/one.txt", "another A");
      const changed = f.run(r, ["stageA"]).receipt;
      inherited(changed, "stageB", recovered);
    } finally {
      f.s.cleanup();
    }
  }, 30_000);
}

test("T07 same SHA proofs work with and without finite globs alongside an always stage", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial([
      { id: "finite", globs: ["a/**"] },
      { id: "unconditional" },
      { id: "always", always: true },
    ]);
    const first = f.run(r, ["finite", "unconditional", "always"]).receipt;
    const next = f.run(r, ["always"]).receipt;
    expect(next.seq).toBeGreaterThan(first.seq);
    inherited(next, "finite", first);
    inherited(next, "unconditional", first);
    expect(next.meta.stages[2].reused).not.toBe(true);
  } finally {
    f.s.cleanup();
  }
}, 30_000);

test("T10 missing stage reuse proofs force real execution at the same SHA", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial([{ id: "stageA" }]);
    const restore = f.saveLedger();
    const first = f.run(r, ["stageA"]).receipt;
    restore();
    const old = structuredClone(first);
    const row = old.meta.stages[0] as Record<string, unknown>;
    delete row.incremental_policy_sha256;
    delete row.incremental_execution_sha256;
    f.appendReceipt(r, old);
    const offset = f.events().length;
    writeFileSync(f.control, JSON.stringify({ id: "stageA", exit: 19 }));
    expect(f.verify(r, "--mode", "all").code).toBe(1);
    expect(
      f
        .events()
        .slice(offset)
        .map(({ id }) => id),
    ).toEqual(["stageA"]);
    expect(f.evidence().at(-1)).toMatchObject({
      status: "fail",
      meta: { stages: [{ stage: "stageA", exit_code: 19 }] },
    });
    expect(f.readiness(r.name).ready).toBe(false);
    rmSync(f.control);
    f.run(r, ["stageA"]);
  } finally {
    f.s.cleanup();
  }
}, 30_000);

for (const reason of ["failed_phase", "startup_failure", "termination"] as const) {
  test("T05 later failure cannot resurrect previous evidence: " + reason, () => {
    const f = incrementalFixture();
    try {
      const r = f.initial([
        { id: "stageA", globs: ["a/**"] },
        { id: "stageB", globs: ["b/**"] },
      ]);
      const first = f.run(r, ["stageA", "stageB"]).receipt;
      const interrupted = structuredClone(first);
      interrupted.status = "fail";
      if (reason === "termination") {
        Object.assign(interrupted.meta.stages[1], { exit_code: 143, termination: "SIGTERM" });
      } else {
        interrupted.meta.stages.pop();
        interrupted.meta[reason] = reason === "startup_failure" ? true : "stage stageB";
      }
      f.appendReceipt(r, interrupted);
      f.makeCandidate(r, "outside.txt", "new unrelated candidate");
      const next = f.run(r, reason === "termination" ? ["stageB"] : ["stageA", "stageB"]).receipt;
      if (reason === "termination") inherited(next, "stageA", f.evidence()[1]);
      else expect(next.meta.stages[0].reused).not.toBe(true);
      expect(next.meta.stages[1].reused).not.toBe(true);
    } finally {
      f.s.cleanup();
    }
  }, 30_000);
}

test("T04 an explicitly unselected stage does not erase an earlier real pass", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial([
      { id: "stageA", globs: ["a/**"] },
      { id: "stageB", globs: ["b/**"] },
    ]);
    const first = f.run(r, ["stageA", "stageB"]).receipt;
    f.makeCandidate(r, "a/one.txt", "base a");
    const skipped = f.run(r, []).receipt;
    expect(skipped.meta.skipped_stages).toContainEqual({
      id: "stageA",
      reason: "no_matching_changes",
      duration_ms: 0,
    });
    f.makeCandidate(r, "a/one.txt", "candidate a");
    const result = f.verify(r, "--mode", "all");
    expect(result.code, result.out + result.err).toBe(0);
    inherited(f.evidence().at(-1)!, "stageA", first);
  } finally {
    f.s.cleanup();
  }
}, 30_000);

for (const isolatedFirst of [false, true]) {
  test("T11 same SHA environment hierarchy with independent forced stage, isolated first=" +
    isolatedFirst, () => {
    const f = incrementalFixture();
    try {
      const r = f.initial([{ id: "stageA" }, { id: "smoke", always: true }]);
      const source = f.run(r, ["stageA", "smoke"], ...(isolatedFirst ? ["--isolated"] : [])).receipt;
      const next = f.run(
        r,
        isolatedFirst ? ["smoke"] : ["stageA", "smoke"],
        ...(!isolatedFirst ? ["--isolated"] : []),
      ).receipt;
      expect(next.seq).toBeGreaterThan(source.seq);
      if (isolatedFirst) inherited(next, "stageA", source);
      else expect(next.meta.stages[0].reused).not.toBe(true);
    } finally {
      f.s.cleanup();
    }
  }, 30_000);
}

test("T05 an actual launch failure after A succeeded invalidates the whole source event", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial([
      { id: "stageA", globs: ["a/**"] },
      { id: "stageB", globs: ["b/**"] },
    ]);
    const first = f.run(r, ["stageA", "stageB"]).receipt;
    f.makeCandidate(r, "a/one.txt", "A changed");
    const runner = join(f.s.root, "broken-stage");
    writeFileSync(runner, `#!${join(f.s.root, "missing-interpreter")}\nexit 0\n`, { mode: 0o755 });
    let previous: string[] = [];
    f.edit(({ extensions }) => {
      previous = extensions.actions.stageB.argv;
      extensions.actions.stageB.argv = [runner];
    });
    const offset = f.events().length;
    expect(f.verify(r, "--mode", "all").code).toBe(1);
    expect(
      f
        .events()
        .slice(offset)
        .map(({ id }) => id),
    ).toEqual(["stageA"]);
    const failure = f.evidence().at(-1)!;
    expect(failure.seq).toBeGreaterThan(first.seq);
    expect(failure).toMatchObject({
      status: "fail",
      meta: {
        startup_failure: true,
        failed_phase: "stage stageB",
        stages: [{ stage: "stageA", exit_code: 0 }],
      },
    });
    expect(failure.meta.stages[0].reused).not.toBe(true);
    f.edit(({ extensions }) => {
      extensions.actions.stageB.argv = previous;
    });
    const next = f.run(r, ["stageA", "stageB"]).receipt;
    expect(next.meta.stages.every(({ reused }) => !reused)).toBe(true);
  } finally {
    f.s.cleanup();
  }
}, 30_000);
