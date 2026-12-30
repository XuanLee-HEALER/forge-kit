import { expect, test } from "bun:test";
import { parse, stringify } from "yaml";
import { verify } from "../../src/ledger/base/chain-check";
import { appendEventInTx, withImmediateTx } from "../../src/ledger/base/transactions";
import { Ledger } from "../../src/ledger/ledger";
import { success } from "../helpers/lifecycle-fixture";
import {
  phaseRoles,
  phaseSession,
  withPhaseFixture,
  type PhaseFixture,
  type PhaseTask,
} from "../helpers/phase-checkpoint";

type FixturePolicy = {
  stages: Record<string, { flaky_retries?: number }>;
  actions: Record<string, { argv: string[] }>;
};

function editPolicy(f: PhaseFixture, edit: (config: FixturePolicy) => void) {
  const config = parse(f.s.read(".workbench/workbench.yaml"));
  edit(config.extensions);
  f.s.privateFile(".workbench/workbench.yaml", stringify(config));
}

function latestVerification(t: PhaseTask) {
  return t.receipts().findLast(({ receipt }) => receipt.kind === "verify")!;
}

function targetedFailure(f: PhaseFixture, t: PhaseTask) {
  const r = f.primary;
  const result = f.call(
    "verify",
    "--task",
    t.id,
    "--repo",
    r.name,
    "--cwd",
    r.dir,
    "--offline",
    "--kind",
    "test",
    "--",
    "bun",
    "-e",
    "process.exit(19)",
  );
  expect(result.code, result.out + result.err).toBe(1);
  const event = t.receipts().at(-1)!;
  expect(event.sha).toBe(r.head());
  expect(event.receipt).toMatchObject({ kind: "test", source: "tool", status: "fail" });
  return event.seq;
}

// Model the older checkpoint writer, which accepted an actual full pass despite a subsequent
// targeted failure. Review and verification references still come from public CLI receipts.
function appendLegacyCheckpoint(f: PhaseFixture, t: PhaseTask, verificationSeq: number) {
  const r = f.primary;
  const freezeSeq = t.status().spec.freeze_seq;
  const reviewSeqs = t
    .receipts()
    .filter(({ receipt }) => receipt.kind === "review")
    .map(({ seq }) => seq);
  expect(reviewSeqs).toHaveLength(phaseRoles.length);
  const ledger = new Ledger(f.s.work);
  try {
    const event = withImmediateTx(ledger.db, () =>
      appendEventInTx(ledger.db, {
        task_id: t.id,
        event_type: "PHASE_CHECKPOINTED",
        actor: "agent",
        session_id: phaseSession,
        payload: {
          phase_id: "p1",
          freeze_seq: freezeSeq,
          summary: "Accepted by historical writer",
          targets: [
            {
              repo: r.name,
              branch: r.branch,
              base_sha: r.base,
              checkpoint_sha: r.head(),
              verification_seq: verificationSeq,
              review_seqs: reviewSeqs,
              required_review_roles: [...phaseRoles].sort(),
            },
          ],
        },
      }),
    );
    expect(verify(ledger, t.id).ok).toBe(true);
    return event.seq;
  } finally {
    ledger.closeDb();
  }
}

for (const failBeforeCheckpoint of [true, false]) {
  test("Q1-03 historical checkpoint uses its signed cutoff, preceding failure=" +
    failBeforeCheckpoint, () => {
    withPhaseFixture((f) => {
      const t = f.open();
      const r = f.primary;
      t.start("p1");
      const head = r.commit("p1.txt");
      t.review();
      success(t.verify());
      const full = latestVerification(t);
      let cutoff: number;
      let failure: number;
      if (failBeforeCheckpoint) {
        failure = targetedFailure(f, t);
        cutoff = appendLegacyCheckpoint(f, t, full.seq);
        expect(full.seq).toBeLessThan(failure);
        expect(failure).toBeLessThan(cutoff);
      } else {
        t.checkpoint();
        cutoff = t.phaseJson("status").current.checkpoint_seq;
        failure = targetedFailure(f, t);
        expect(full.seq).toBeLessThan(cutoff);
        expect(cutoff).toBeLessThan(failure);
      }
      const checkPrefix = () => {
        const projection = t.phaseJson("status").targets[0];
        expect(projection).toMatchObject({
          effective_base_sha: failBeforeCheckpoint ? r.base : head,
          chain: [{ valid: !failBeforeCheckpoint, seq: cutoff, verification_seq: full.seq }],
        });
        const plan = t.plan();
        expect(plan.base).toBe(failBeforeCheckpoint ? r.base : head);
        if (failBeforeCheckpoint) {
          expect(plan.dispatch_ranges.length).toBeGreaterThan(0);
        } else {
          expect(plan.dispatch_ranges).toEqual([]);
        }
        expect(JSON.parse(f.call("ledger", "readiness", t.id, "--json").out).ready).toBe(false);
      };
      checkPrefix();
      editPolicy(f, (extensions) => {
        extensions.stages.build.flaky_retries = 1;
      });
      checkPrefix();
    });
  }, 120_000);
}

test("Q1-04/B-04 an unrelated policy edit retains a legally retried phase checkpoint", () => {
  withPhaseFixture((f) => {
    editPolicy(f, (extensions) => {
      extensions.stages.build.flaky_retries = 1;
      extensions.actions.build.argv[2] = extensions.actions.build.argv[2].replace(
        "process.exit(",
        `process.exit(readFileSync(${JSON.stringify(f.s.root + "/trace.log")}, "utf8").trim().split("\\n").length === 1 ? 19 : `,
      );
    });
    const t = f.open();
    const r = f.primary;
    t.start("p1");
    const firstHead = r.commit("p1.txt");
    t.review();
    success(t.verify(r, "--stage", "build"));
    expect(f.trace()).toEqual(["build", "build"]);
    const first = latestVerification(t);
    expect(first.receipt.meta.stages).toMatchObject([
      { stage: "build", exit_code: 0, attempts: 2, flaky_recovered: true },
    ]);
    t.checkpoint();
    t.start("p2");
    editPolicy(f, (extensions) => {
      extensions.actions.docs.argv[2] += "\n// Unrelated policy change";
    });
    expect(t.phaseJson("status").targets[0]).toMatchObject({
      effective_base_sha: firstHead,
      chain: [{ valid: true, verification_seq: first.seq }],
    });
    const secondHead = r.commit("p2.txt");
    expect(t.plan()).toMatchObject({ base: firstHead, head: secondHead });
    t.review();
    success(t.verify(r, "--stage", "test"));
    expect(f.trace()).toEqual(["build", "build", "build", "test"]);
    expect(latestVerification(t).receipt.meta.policy_sha256).not.toBe(first.receipt.meta.policy_sha256);
    t.checkpoint();
    expect(t.phaseJson("status").targets[0]).toMatchObject({
      effective_base_sha: secondHead,
      chain: [{ valid: true }, { valid: true }],
    });
    expect(JSON.parse(f.call("ledger", "readiness", t.id, "--json").out).ready).toBe(false);
    editPolicy(f, (extensions) => {
      extensions.stages.build.flaky_retries = 0;
    });
    expect(t.phaseJson("status").targets[0]).toMatchObject({
      effective_base_sha: r.base,
      chain: [{ valid: false }, { valid: false }],
    });
    expect(t.plan()).toMatchObject({ base: r.base, head: secondHead });
  });
}, 120_000);

test("R1 invalid cleanup policy cannot invalidate a checkpoint or block next phase verification", () => {
  withPhaseFixture((f) => {
    const t = f.open();
    const r = f.primary;
    t.start("p1");
    r.commit("p1.txt");
    t.review();
    success(t.verify(r, "--stage", "build"));
    const first = latestVerification(t);
    t.checkpoint();
    t.start("p2");
    const head = r.commit("p2.txt");
    t.review();
    const config = parse(f.s.read(".workbench/workbench.yaml"));
    config.extensions.runs_cleanup = { triggers: ["before_verify"], keep_recent: -1 };
    f.s.privateFile(".workbench/workbench.yaml", stringify(config));
    const result = t.verify(r, "--stage", "test");
    expect(success(result)).toMatchObject({ ok: true, head });
    expect(result.err).toMatch(/warn.*cleanup|cleanup.*warn/i);
    expect(f.trace()).toEqual(["build", "build", "test"]);
    expect(latestVerification(t).receipt).toMatchObject({
      status: "pass",
      meta: {
        stages: [
          expect.objectContaining({ stage: "build", exit_code: 0 }),
          expect.objectContaining({ stage: "test", exit_code: 0 }),
        ],
      },
    });
    expect(latestVerification(t).seq).toBeGreaterThan(first.seq);
  });
}, 120_000);
