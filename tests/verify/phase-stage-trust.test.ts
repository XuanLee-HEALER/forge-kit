import { expect, test } from "bun:test";
import { parse, stringify } from "yaml";
import { Ledger } from "../../src/ledger/ledger";
import { finalVerificationWitness } from "../../src/ledger/phase/verification-witness";
import { success } from "../helpers/lifecycle-fixture";
import { withPhaseFixture, type PhaseFixture, type PhaseTask } from "../helpers/phase-checkpoint";

function latest(t: PhaseTask) {
  return t.receipts().findLast(({ receipt }) => receipt.kind === "verify")!;
}

function witness(f: PhaseFixture, t: PhaseTask) {
  const ledger = new Ledger(f.s.work);
  try {
    const r = f.primary;
    return finalVerificationWitness(
      ledger,
      t.id,
      ledger.getTaskRepos(t.id)[0],
      r.dir,
      r.head(),
      t.status().spec.freeze_seq,
    );
  } finally {
    ledger.closeDb();
  }
}

function configure(f: PhaseFixture) {
  const config = parse(f.s.read(".workbench/workbench.yaml"));
  config.extensions.stages.docs.depends_on = [];
  config.extensions.stages.build.when_globs = ["build.txt", "docs.txt"];
  config.extensions.stages.test.when_globs = ["test.txt"];
  config.extensions.stages.docs.when_globs = ["docs.txt"];
  f.s.privateFile(".workbench/workbench.yaml", stringify(config));
}

test("T12/T13 phase closure supplies original execution proof to subsequent full verification", () => {
  withPhaseFixture((f) => {
    const t = f.open();
    const r = f.primary;
    t.start("p1");
    r.commit("candidate.txt");
    t.review();
    success(t.verify(r, "--stage", "test"));
    expect(f.trace()).toEqual(["build", "test"]);
    const source = latest(t);
    expect(source.receipt.meta.selected_stages).toEqual(["build", "test"]);
    expect(witness(f, t)).toBeUndefined();
    expect(JSON.parse(f.call("ledger", "readiness", t.id, "--json").out).ready).toBe(false);
    success(t.verify());
    expect(f.trace()).toEqual(["build", "test", "docs"]);
    const full = latest(t);
    expect(full.seq).toBeGreaterThan(source.seq);
    for (const stage of ["build", "test"]) {
      const proof = full.receipt.meta.stages.find((row: { stage: string }) => row.stage === stage);
      expect(proof).toMatchObject({ reused: true, reused_from_seq: source.seq, reused_from_sha: source.sha });
    }
    expect(witness(f, t)).toBe(full.seq);
    success(t.verify());
    expect(f.trace()).toEqual(["build", "test", "docs"]);
    for (const stage of ["build", "test"]) {
      expect(
        latest(t).receipt.meta.stages.find((row: { stage: string }) => row.stage === stage),
      ).toMatchObject({ reused_from_seq: source.seq, reused_from_sha: source.sha });
    }
  });
}, 60_000);

test("T25 a newer failing phase at the same HEAD invalidates the older full witness", () => {
  withPhaseFixture((f) => {
    const t = f.open();
    const r = f.primary;
    t.start("p1");
    r.commit("candidate.txt");
    t.review();
    success(t.verify());
    const full = latest(t);
    expect(witness(f, t)).toBe(full.seq);
    expect(
      success(f.call("ledger", "memory", t.id, "--json", "--refresh")).repos[0].final_full_verification,
    ).toMatchObject({ status: "pass" });
    expect(JSON.parse(f.call("ledger", "readiness", t.id, "--json").out).ready).toBe(true);
    f.configure([19, 0, 0]);
    expect(t.verify(r, "--stage", "build").code).toBe(1);
    const failure = latest(t);
    expect(failure.receipt).toMatchObject({
      status: "fail",
      meta: { verification_scope: "phase", stages: [{ stage: "build", exit_code: 19 }] },
    });
    expect(failure.sha).toBe(full.sha);
    expect(witness(f, t)).toBeUndefined();
    expect(
      success(f.call("ledger", "memory", t.id, "--json", "--refresh")).repos[0].final_full_verification
        .status,
    ).not.toBe("pass");
    expect(JSON.parse(f.call("ledger", "readiness", t.id, "--json").out).ready).toBe(false);
    expect(f.call("ledger", "close", t.id).code).not.toBe(0);
    const offset = f.trace().length;
    expect(t.verify().code).toBe(1);
    expect(f.trace().slice(offset)).toContain("build");
    f.configure();
    expect(success(t.verify()).ok).toBe(true);
    expect(witness(f, t)).toBe(latest(t).seq);
    expect(JSON.parse(f.call("ledger", "readiness", t.id, "--json").out).ready).toBe(true);
  });
}, 60_000);

for (const narrow of [false, true]) {
  test("T26 source actual changed paths must cover the full candidate, narrow=" + narrow, () => {
    withPhaseFixture((f) => {
      configure(f);
      const t = f.open();
      const r = f.primary;
      t.start("p1");
      if (narrow) {
        r.commit("docs.txt");
        t.review();
        success(t.verify(r, "--stage", "docs"));
        t.checkpoint();
        t.start("p2");
      }
      r.commit("build.txt");
      r.commit("test.txt");
      t.review();
      success(t.verify(r, "--stage", "test"));
      const phase = latest(t);
      expect(phase.receipt.meta.selected_stages).toEqual(["build", "test"]);
      const offset = f.trace().length;
      success(t.verify());
      const full = latest(t);
      expect(full.sha).toBe(phase.sha);
      const build = full.receipt.meta.stages.find((row: { stage: string }) => row.stage === "build");
      if (narrow) {
        expect(phase.receipt.meta.base_sha).not.toBe(full.receipt.meta.base_sha);
        expect(phase.receipt.meta.changed_files_sha256).not.toBe(full.receipt.meta.changed_files_sha256);
        expect(f.trace().slice(offset)).toContain("build");
        expect(build.reused).not.toBe(true);
      } else {
        expect(phase.receipt.meta.base_sha).toBe(full.receipt.meta.base_sha);
        expect(phase.receipt.meta.changed_files_sha256).toBe(full.receipt.meta.changed_files_sha256);
        expect(f.trace().slice(offset)).not.toContain("build");
        expect(build).toMatchObject({ reused: true, reused_from_seq: phase.seq, reused_from_sha: phase.sha });
      }
    });
  }, 60_000);
}
