import { expect, test } from "bun:test";
import { withPhaseFixture } from "../helpers/phase-checkpoint";

test("R1 B-4 same-phase narrowing references a real targeted pass without satisfying full verification", () => {
  withPhaseFixture((f) => {
    const t = f.open();
    t.start("p1");
    const head = f.primary.commit("candidate.txt");
    t.review();
    const result = t.verify(f.primary, "--stage", "build");
    expect(result.code, result.out + result.err).toBe(0);
    const source = t.receipts().at(-1)!;
    expect(source.receipt.meta).toMatchObject({ verification_scope: "phase", phase_id: "p1" });
    expect(f.trace()).toEqual(["build"]);

    const narrow = t.verify(
      f.primary,
      "--stage",
      "build",
      "--narrow-stage",
      "build=Same-phase passing probe",
    );
    const skipped = t.receipts().at(-1)!;
    expect(skipped.seq).toBeGreaterThan(source.seq);
    expect(skipped.receipt.meta).toMatchObject({
      verification_scope: "phase",
      phase_id: "p1",
      narrowed_stages: [{ id: "build", prior_pass_seq: source.seq, prior_pass_sha: head }],
    });
    expect(skipped.receipt.meta.stages).toEqual([]);
    expect(narrow.code, narrow.out + narrow.err).toBe(0);
    expect(f.trace()).toEqual(["build"]);
    const readiness = f.call("ledger", "readiness", t.id, "--json");
    expect(JSON.parse(readiness.out).ready).toBe(false);
    expect(f.call("ledger", "close", t.id).code).not.toBe(0);
  });
}, 90_000);

test("Q1-5 cross-SHA targeted narrowing cannot cite an unfiltered stage across an empty commit", () => {
  withPhaseFixture((f) => {
    const t = f.open();
    const r = f.primary;
    t.start("p1");
    const oldHead = r.commit("candidate.txt");
    t.review();
    const original = t.verify(r, "--stage", "build");
    expect(original.code, original.out + original.err).toBe(0);
    expect(f.trace()).toEqual(["build"]);
    const source = t.receipts().at(-1)!;
    expect(source.sha).toBe(oldHead);

    r.git("commit", "--allow-empty", "-m", "Advance candidate without tree changes");
    const head = r.head();
    expect(head).not.toBe(oldHead);
    expect(r.git("rev-parse", "HEAD^{tree}")).toBe(r.git("rev-parse", `${oldHead}^{tree}`));
    t.review();
    const narrow = t.verify(r, "--stage", "build", "--narrow-stage", "build=Prior passing probe");
    expect(narrow.code, narrow.out + narrow.err).toBe(1);
    const skipped = t.receipts().at(-1)!;
    expect(skipped.sha).toBe(head);
    expect(skipped.seq).toBeGreaterThan(source.seq);
    expect(skipped.receipt.meta).toMatchObject({
      verification_scope: "phase",
      phase_id: "p1",
      narrowed_stages: [{ id: "build", reason: "Prior passing probe" }],
      stages: [],
    });
    const proof = skipped.receipt.meta.narrowed_stages[0];
    expect(proof).not.toHaveProperty("prior_pass_seq");
    expect(proof).not.toHaveProperty("prior_pass_sha");
    expect(f.trace()).toEqual(["build"]);
    expect(JSON.parse(f.call("ledger", "readiness", t.id, "--json").out).ready).toBe(false);
    expect(f.call("ledger", "close", t.id).code).not.toBe(0);

    const rerun = t.verify(r, "--stage", "build");
    expect(rerun.code, rerun.out + rerun.err).toBe(0);
    expect(f.trace()).toEqual(["build", "build"]);
    expect(t.receipts().at(-1)!.receipt.meta.stages[0].reused).not.toBe(true);
  });
}, 90_000);
