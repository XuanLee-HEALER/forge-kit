import { expect, test } from "bun:test";
import { appendEventInTx, withImmediateTx } from "../../src/ledger/base/transactions";
import { Ledger } from "../../src/ledger/ledger";
import { refusal, success } from "../helpers/lifecycle-fixture";
import { phaseSession, type PhaseTask, withPhaseFixture } from "../helpers/phase-checkpoint";

const roles = ["business", "comments", "quality", "simplify"];
const pivot = ["--to", "p2", "--title", "Second phase", "--reason", "Refine requirement"];
const timeout = 120_000;

function projection(phase: ReturnType<PhaseTask["phaseJson"]>, name: string) {
  return phase.targets.find((row: { repo: string }) => row.repo === name);
}

function rejectsCheckpoint(t: PhaseTask) {
  const before = t.status();
  refusal(t.phase("checkpoint", "--summary", "Accept"), /review|verif|evidence|block|baseline/i);
  const after = t.status();
  expect(after.events).toEqual(before.events);
  expect(after.phase).toEqual(before.phase);
}

for (const amendFirst of [true, false]) {
  test(
    "T05 checkpoint prefixes remain independent across local and global amendments, amend first=" +
      amendFirst,
    () => {
      withPhaseFixture((f) => {
        const repos = [f.primary, f.sibling];
        const t = f.open("multi-prefix", repos);
        t.start("p1");
        const firstHeads = repos.map((r) => {
          const head = r.commit("first.txt");
          t.review(r);
          success(t.verify(r, "--stage", "test"));
          return head;
        });
        t.checkpoint();
        const initial = t.status().spec.freeze_seq;
        if (amendFirst) t.amend(false, "--repo", f.primary.name);
        t.phaseJson("pivot", ...pivot);
        if (amendFirst) t.freeze();
        else t.amend(true, "--repo", f.primary.name);
        const refrozen = t.status();
        expect(refrozen.spec.freeze_seq).toBeGreaterThan(initial);
        for (const [i, r] of repos.entries()) {
          expect(t.plan(r).dispatch_ranges).toEqual([]);
          expect(projection(refrozen.phase, r.name)).toMatchObject({
            effective_base_sha: firstHeads[i],
            chain: [{ valid: true, checkpoint_sha: firstHeads[i] }],
          });
        }
        const secondHeads = repos.map((r, i) => {
          const head = r.commit("second.txt");
          const plan = t.plan(r);
          expect(plan).toMatchObject({ base: firstHeads[i], head, total_files: 1 });
          expect(plan.dispatch_ranges).toHaveLength(1);
          expect(plan.dispatch_ranges[0]).toMatchObject({
            base: firstHeads[i],
            head,
            roles: expect.arrayContaining(roles),
          });
          expect(r.git("diff", "--name-only", plan.base, plan.head)).toBe("second.txt");
          if (i === 0) expect(t.plan(f.sibling).dispatch_ranges).toEqual([]);
          for (const role of roles) {
            success(t.reviewRecord(r, role, "--base", plan.base, "--head", plan.head, "--status", "pass"));
          }
          expect(t.plan(r).dispatch_ranges).toEqual([]);
          success(t.verify(r, "--stage", "test"));
          return head;
        });
        t.checkpoint();
        t.amend();
        const globallyRefrozen = t.phaseJson("status");
        for (const [i, r] of repos.entries()) {
          expect(t.plan(r).dispatch_ranges).toEqual([]);
          expect(projection(globallyRefrozen, r.name)).toMatchObject({
            effective_base_sha: secondHeads[i],
            chain: [
              { valid: true, checkpoint_sha: firstHeads[i] },
              { valid: true, base_sha: firstHeads[i], checkpoint_sha: secondHeads[i] },
            ],
          });
        }
        expect(f.call("ledger", "close", t.id).code).not.toBe(0);
        const invalidated = t.phaseJson(
          "pivot",
          "--to",
          "p3",
          "--title",
          "Third phase",
          "--reason",
          "Reopen primary",
          "--invalidate-checkpoints",
          ...f.target(f.primary),
        );
        const reopenedPlan = t.plan(f.primary);
        expect(reopenedPlan).toMatchObject({
          base: f.primary.base,
          head: secondHeads[0],
          total_files: 2,
        });
        expect(reopenedPlan.dispatch_ranges[0].roles).toEqual(expect.arrayContaining(roles));
        expect(
          projection(invalidated, f.primary.name).chain.map((edge: { valid: boolean }) => edge.valid),
        ).toEqual([false, false]);
        expect(t.plan(f.sibling).dispatch_ranges).toEqual([]);
        expect(
          projection(invalidated, f.sibling.name).chain.map((edge: { valid: boolean }) => edge.valid),
        ).toEqual([true, true]);
      }, roles);
    },
    timeout,
  );
}

for (const invalid of [
  "disconnected",
  "non-ancestor",
  "wrong-repo",
  "missing-review",
  "missing-verification",
] as const) {
  test(
    "T06 historical second checkpoint rejects " + invalid + " without losing valid sibling coverage",
    () => {
      withPhaseFixture((f) => {
        const repos = [f.primary, f.sibling];
        const t = f.open("invalid-prefix", repos);
        t.start("p1");
        const firstHeads = repos.map((r) => {
          const head = r.commit("first.txt");
          t.review(r);
          success(t.verify(r, "--stage", "test"));
          return head;
        });
        t.checkpoint();
        t.amend(true, "--repo", f.primary.name);
        t.start("p2");
        for (const r of repos) r.commit("second.txt");
        t.review(f.primary, roles.slice(0, -1));
        rejectsCheckpoint(t);
        t.review(f.primary);
        success(t.verify(f.primary, "--stage", "test"));
        t.review(f.sibling);
        rejectsCheckpoint(t);
        success(t.verify(f.sibling, "--stage", "test"));
        if (invalid === "missing-review") {
          const r = f.primary;
          success(t.reviewRecord(r, "business", "--status", "blocked", "--risk", "L1"));
          const finding = t.receipts().at(-1)!;
          rejectsCheckpoint(t);
          success(
            t.reviewRecord(
              r,
              "business",
              "--status",
              "pass",
              "--summary",
              `Resolved #${finding.seq} fixture finding`,
            ),
          );
        }
        const receipts = t.receipts();
        const targets = repos.map((r, i) => ({
          repo: r.name,
          branch: r.branch,
          base_sha: firstHeads[i],
          checkpoint_sha: r.head(),
          review_seqs: receipts
            .filter((row) => row.repo === r.name && row.sha === r.head() && row.receipt.kind === "review")
            .map((row) => row.seq),
          verification_seq: receipts.findLast((row) => row.repo === r.name && row.receipt.kind === "verify")!
            .seq,
          required_review_roles: roles,
        }));
        const [a, b] = targets;
        if (invalid === "disconnected") a.base_sha = f.primary.base;
        if (invalid === "non-ancestor") a.checkpoint_sha = f.primary.base;
        if (invalid === "wrong-repo") a.verification_seq = b.verification_seq;
        if (invalid === "missing-review")
          a.review_seqs = a.review_seqs.filter(
            (seq) => receipts.find((row) => row.seq === seq)!.receipt.meta.role !== "simplify",
          );
        if (invalid === "missing-verification") a.verification_seq = a.review_seqs[0];
        const freeze = t.status().spec.freeze_seq;
        const ledger = new Ledger(f.s.work);
        try {
          withImmediateTx(ledger.db, () =>
            appendEventInTx(ledger.db, {
              task_id: t.id,
              event_type: "PHASE_CHECKPOINTED",
              actor: "agent",
              session_id: phaseSession,
              payload: { phase_id: "p2", summary: "Historical fixture", freeze_seq: freeze, targets },
            }),
          );
        } finally {
          ledger.closeDb();
        }
        const replay = t.phaseJson("status");
        expect(projection(replay, f.primary.name)).toMatchObject({
          effective_base_sha: firstHeads[0],
          chain: [{ valid: true }, { valid: false }],
        });
        expect(projection(replay, f.sibling.name)).toMatchObject({
          effective_base_sha: f.sibling.head(),
          chain: [{ valid: true }, { valid: true }],
        });
        const primaryPlan = t.plan(f.primary);
        expect(primaryPlan).toMatchObject({ base: firstHeads[0], head: f.primary.head() });
        expect(primaryPlan.dispatch_ranges[0].roles).toEqual(expect.arrayContaining(roles));
        expect(t.plan(f.sibling).dispatch_ranges).toEqual([]);
      }, roles);
    },
    timeout,
  );
}
