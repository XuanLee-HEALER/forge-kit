import { expect, test } from "bun:test";
import { captureEvidence, type Evidence } from "../../src/audit/archive/summary-evidence";
import { stageClassifier } from "../../src/audit/archive/summary-stages";
import { Ledger } from "../../src/ledger/ledger";
import { auditEpoch, auditFixture, row } from "../helpers/audit-cli";
import { complete, context, event, input } from "../helpers/audit-request-fixture";
import { reviewSession } from "../helpers/review-session";
import { candidateCli, withParentFixture } from "../ledger/parent-fixture";

const cases = [
  {
    title: "S01 a referenced incremental pass clears the blocker in the same freeze",
    refreeze: false,
    range: "incremental",
  },
  {
    title: "S01 a referenced incremental pass clears the blocker across locked-test refreeze",
    refreeze: true,
    range: "incremental",
  },
  {
    title: "S01 a referenced full-range pass uses the gate snapshot for its refreeze",
    refreeze: true,
    range: "full",
  },
  {
    title: "S02 an unreferenced full-range pass leaves a blocker at forced close",
    refreeze: false,
    range: "unreferenced",
  },
  {
    title: "S02 an unreferenced pass after refreeze leaves the audit blocker",
    refreeze: true,
    range: "unreferenced",
  },
  {
    title: "S02 a forced close after valid evidence does not earn ship",
    refreeze: false,
    range: "incremental",
    forceClose: true,
  },
] as const;

for (const scenario of cases) {
  const { title, refreeze, range } = scenario;
  const resolvesBlock = range !== "unreferenced";
  const ready = resolvesBlock || refreeze;
  const forced = !ready || ("forceClose" in scenario && scenario.forceClose);
  test(
    title,
    () =>
      withParentFixture((f) => {
        const id = "review-resolution";
        const audit = auditFixture(f.s);
        const session = reviewSession(id);
        const reviewer = reviewSession(id + "-reviewer");
        const repo = f.repo("app");
        const branch = "local/review-resolution";
        repo.git("switch", "-c", branch);
        f.open(session, id, "local", "--session-id", session);
        const binding = ["--repo", repo.name, "--branch", branch];
        f.ledger(session, "attach", id, ...binding, "--base", repo.base, "--head", repo.base);
        const originalFreeze = f.freeze(session, id);
        const firstHead = repo.commit(branch, "first revision");
        const review = (base: string, head: string, status: string, summary: string) => {
          const report = f.s.privateFile(`.workbench/runs/${id}/${status}.md`, summary + "\n");
          return f.ledger(
            session,
            "review-record",
            id,
            ...binding,
            "--role",
            "quality",
            "--base",
            base,
            "--head",
            head,
            "--status",
            status,
            ...(status === "blocked" ? ["--risk", "L2"] : []),
            "--summary",
            summary,
            "--report",
            report,
            "--session-id",
            reviewer,
          );
        };
        const { seq } = review(repo.base, firstHead, "blocked", "Fixture issue remains open");
        const checkpoint = refreeze
          ? f.ledger(
              session,
              "record",
              id,
              "--kind",
              "note",
              "--status",
              "info",
              "--summary",
              "Refreeze checkpoint",
            ).seq
          : undefined;
        const freeze = refreeze ? f.freeze(session, id) : originalFreeze;
        if (refreeze) expect(freeze).toBeGreaterThan(originalFreeze);
        const checkpointAfterFreeze =
          range === "full"
            ? f.ledger(
                session,
                "record",
                id,
                "--kind",
                "note",
                "--status",
                "info",
                "--summary",
                "Current freeze checkpoint",
              ).seq
            : undefined;
        if (refreeze && range === "incremental")
          review(repo.base, firstHead, "pass", "Re-reviewed the prefix at the current freeze");
        const head = repo.commit(branch, "second revision");
        review(
          range === "incremental" ? firstHead : repo.base,
          head,
          "pass",
          resolvesBlock ? `Verified the repair #${seq}` : "Reviewed the entire range",
        );
        const verification = f.invoke(
          candidateCli,
          session,
          ["verify", "--task", id, "--repo", repo.name, "--mode", "all"],
          repo.dir,
        );
        expect(verification.code, verification.err).toBe(0);
        expect(JSON.parse(verification.out)).toMatchObject({ ok: true, head });

        const turn = "after-successful-verification";
        const usage = input(23);
        const at = (Date.now() - Date.parse(auditEpoch)) / 1_000;
        audit.put(session, [
          row(at, "event_msg", { type: "task_started", turn_id: turn }),
          context(at, turn),
          event(at, turn, usage, undefined, "delivery-probe"),
          complete(at, turn, at),
        ]);
        const readiness = f.call(session, "readiness", id, "--json");
        expect(readiness.code, readiness.err + readiness.out).toBe(ready ? 0 : 1);
        expect(JSON.parse(readiness.out).ready).toBe(ready);
        const force = ["--force-incomplete", "--reason", "Fixture operator acknowledged forced closure"];
        if (!ready) f.reject(new RegExp(`quality[^\n]*#${seq}`), session, "close", id);
        const result = f.ledger(session, "close", id, ...(forced ? force : []));
        expect(result.task.status).toBe("CLOSED");

        const payload = JSON.parse(f.status(id).events.at(-1).payload_json);
        expect(payload.force_incomplete ?? false).toBe(forced);
        expect(payload.gate_snapshot).toMatchObject({
          attachments: [{ freeze_seq: freeze, stages: { review: { state: ready ? "pass" : "fail" } } }],
        });
        const stage = forced || !resolvesBlock ? "unclassified" : "ship";
        const summary = audit.summary(id);
        expect(summary.usage).toMatchObject(usage);
        expect(summary.usage_entries).toMatchObject([{ stage, usage }]);
        expect(f.ledger(session, "cost", id, "--json")).toMatchObject({
          usage,
          by_stage: { [stage]: usage },
        });

        if (range === "full") {
          const ledger = new Ledger(f.s.work);
          try {
            expectInvalidProofs(
              captureEvidence(ledger, id, session),
              originalFreeze,
              checkpoint,
              checkpointAfterFreeze,
              Date.parse(auditEpoch) + at * 1_000,
            );
          } finally {
            ledger.closeDb();
          }
        }
      }),
    30_000,
  );
}

/** Audit can encounter historical or mismatched evidence that the current CLI cannot record. */
function expectInvalidProofs(
  evidence: Evidence,
  originalFreeze: number,
  checkpoint: number,
  checkpointAfterFreeze: number,
  probe: number,
) {
  const classify = (fixture: Evidence) => stageClassifier(fixture, [], {}, probe + 10)(probe, probe, "main");
  expect(classify(evidence)).toBe("ship");

  const issue = evidence.reviews.find((review) => review.status === "fail")!;
  const pass = evidence.reviews.find((review) => review.status === "pass")!;
  for (const [label, changed] of [
    ["repo", { ...pass, event: { ...pass.event, repo: "other" } }],
    ["branch", { ...pass, event: { ...pass.event, branch: "fixture/other" } }],
    ["role", { ...pass, meta: { ...pass.meta, role: "comments" } }],
    ["task", { ...pass, meta: { ...pass.meta, review_task_id: "other" } }],
    ["floor", { ...pass, meta: { ...pass.meta, review_floor_seq: 999 } }],
    ["range", { ...pass, meta: { ...pass.meta, base: pass.meta.head } }],
  ] as const) {
    expect(classify({ ...evidence, reviews: [issue, changed] }), label).toBe("unclassified");
  }
  const rolledBack = {
    ...evidence,
    reviews: [
      {
        ...issue,
        event: { ...issue.event, seq: checkpointAfterFreeze },
        meta: { ...issue.meta, freeze_seq: pass.meta.freeze_seq },
      },
      {
        ...pass,
        summary: `Verified the repair #${checkpointAfterFreeze}`,
        meta: { ...pass.meta, base: issue.meta.head, freeze_seq: originalFreeze },
      },
    ],
  };
  expect(classify(rolledBack), "freeze sequence rolls back").toBe("unclassified");
  const differentCycle = {
    ...evidence,
    events: evidence.events.map((event) =>
      event.seq === checkpoint ? { ...event, event_type: "SPEC_AMENDED" as const } : event,
    ),
    receipts: [],
    reviews: [issue, { ...pass, meta: { ...pass.meta, freeze_seq: originalFreeze } }],
  };
  expect(classify(differentCycle), "pass refers to a freeze in an earlier cycle").toBe("unclassified");
  const staleSnapshot = {
    ...evidence,
    events: evidence.events.map((event) => {
      if (event.event_type !== "TASK_CLOSED") return event;
      const payload = JSON.parse(event.payload_json);
      for (const attachment of payload.gate_snapshot.attachments) {
        attachment.freeze_seq = originalFreeze;
        attachment.spec.freeze_seq = originalFreeze;
      }
      return { ...event, payload_json: JSON.stringify(payload) };
    }),
  };
  expect(classify(staleSnapshot), "close gate does not match the pass freeze").toBe("unclassified");
}
