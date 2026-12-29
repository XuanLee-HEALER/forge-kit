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
