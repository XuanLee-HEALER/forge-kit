import { expect, test } from "bun:test";
import {
  captureEvidence,
  type Evidence,
  type StageResult,
} from "../../src/ledger/archive-facts/summary-evidence";
import { stageClassifier } from "../../src/ledger/archive/summary-stages";
import { Ledger } from "../../src/ledger/ledger";
import type { GateSnapshot } from "../../src/ledger/readiness/gate-snapshot";
import { success } from "../helpers/lifecycle-fixture";
import { type PhaseFixture, type PhaseTask, withPhaseFixture } from "../helpers/phase-checkpoint";

/** Keep real CLI events and review bindings, with deterministic non-overlapping execution windows. */
function capture(f: PhaseFixture, t: PhaseTask) {
  const ledger = new Ledger(f.s.work);
  try {
    const evidence = captureEvidence(ledger, t.id, f.s.env.FORGE_SESSION_ID);
    const close = evidence.events.find((event) => event.event_type === "TASK_CLOSED")!;
    const end = Date.parse(close.ts);
    const recorded = (seq: number) => end - (close.seq - seq) * 1000;
    const eventTime = (event: StageResult["event"]) => ({
      ...event,
      ts: new Date(recorded(event.seq)).toISOString(),
    });
    const timed = <T extends StageResult>(result: T): T => ({
      ...result,
      event: eventTime(result.event),
      meta: {
        ...result.meta,
        started_at: recorded(result.event.seq) - 200,
        completed_at: recorded(result.event.seq) - 100,
        ended_at: recorded(result.event.seq) - 100,
      },
    });
    const fixture = {
      ...evidence,
      events: evidence.events.map(eventTime),
      reviews: evidence.reviews.map(timed),
      receipts: evidence.receipts.map(timed),
      manual: evidence.manual.map(timed),
    };
    const classify = (input: Evidence, at = end - 50) =>
      stageClassifier(input, [], {}, end)(at, at - 10, "main");
    return { fixture, classify, recorded };
  } finally {
    ledger.closeDb();
  }
}

function blocked(t: PhaseTask, repo: PhaseFixture["primary"]) {
  return success(
    t.reviewRecord(
      repo,
      "quality",
      "--base",
      repo.base,
      "--head",
      repo.head(),
      "--status",
      "blocked",
      "--risk",
      "L2",
    ),
  ).seq as number;
}

function pass(t: PhaseTask, repo: PhaseFixture["primary"], summary: string) {
  return success(
    t.reviewRecord(
      repo,
      "quality",
      "--base",
      repo.base,
      "--head",
      repo.head(),
      "--status",
      "pass",
      "--summary",
      summary,
    ),
  );
}

/** Modify only the recorded close proof to emulate a historical archive or unmatched snapshot. */
function changeSnapshot(
  evidence: Evidence,
  change: (payload: { gate_snapshot?: GateSnapshot }) => void,
): Evidence {
  return {
    ...evidence,
    events: evidence.events.map((event) => {
      if (event.event_type !== "TASK_CLOSED") return event;
      const payload = JSON.parse(event.payload_json);
      change(payload);
      return { ...event, payload_json: JSON.stringify(payload) };
    }),
  };
}

test("B-01 full-range sibling repair survives a same-content locked-test refreeze", () => {
  withPhaseFixture(
    (f) => {
      const { primary: a, sibling: b } = f;
      const t = f.open("repair-lock-refreeze", [a, b]);
      const initial = f.ledger("spec-status", t.id).freeze_seq;
      a.commit("first.txt");
      b.commit("first.txt");
      t.review(a);
      const issue = blocked(t, b);
      const next = t.amend(true, "--repo", a.name)!;
      t.review(a);
      const head = b.commit("second.txt");
      const repair = pass(t, b, `Verified repair #${issue}`);
      expect(JSON.parse(repair.payload_json).meta).toMatchObject({
        freeze_seq: next,
        review_floor_seq: initial,
        base: b.base,
        head,
      });
      expect(t.plan(b).blockers).toEqual([]);
      const final = f.ledger("freeze", t.id, "--lock-tests", "contract.txt", "--lock-tests", "initial.txt")
        .spec.freeze_seq;
      expect(final).toBeGreaterThan(next);
      success(t.verify(a));
      success(t.verify(b));
      expect(f.ledger("readiness", t.id, "--json").ready).toBe(true);
      expect(f.ledger("close", t.id).task.status).toBe("CLOSED");
      const { fixture, classify, recorded } = capture(f, t);
      expect(classify(fixture)).toBe("ship");
      expect(classify(fixture, recorded(issue) - 120)).toBe("review");
      const result = fixture.reviews.find((review) => review.event.seq === repair.seq)!;
      expect(classify({ ...fixture, reviews: fixture.reviews.filter((r) => r !== result) })).toBe(
        "unclassified",
      );
      expect(
        classify({
          ...fixture,
          reviews: fixture.reviews.map((r) =>
            r === result ? { ...r, meta: { ...r.meta, review_floor_seq: final } } : r,
          ),
        }),
      ).toBe("unclassified");
      expect(
        classify(
          changeSnapshot(fixture, (payload) => {
            const row = payload.gate_snapshot!.attachments.find((row) => row.repo === b.name)!;
            row.freeze_seq = next;
            row.spec.freeze_seq = next;
          }),
        ),
      ).toBe("unclassified");
      expect(classify(changeSnapshot(fixture, (payload) => delete payload.gate_snapshot))).toBe(
        "unclassified",
      );
    },
    ["quality"],
  );
}, 180_000);

test("B-04 detached sibling's unresolved review retains timing without blocking normal close", () => {
  withPhaseFixture(
    (f) => {
      const { primary: a, sibling: b } = f;
      const t = f.open("detach-review", [a, b]);
      a.commit("first.txt");
      b.commit("first.txt");
      const issue = blocked(t, a);
      t.review(b);
      f.ledger("detach", t.id, ...f.target(a), "--reason", "Fixture scope changed");
      t.amend(true, "--repo", b.name);
      t.review(b);
      success(t.verify(b));
      expect(f.ledger("readiness", t.id, "--json").ready).toBe(true);
      expect(f.ledger("close", t.id).task.status).toBe("CLOSED");
      const { fixture, classify, recorded } = capture(f, t);
      expect(classify(fixture)).toBe("ship");
      expect(classify(fixture, recorded(issue) - 120)).toBe("review");
      expect(classify(changeSnapshot(fixture, (payload) => delete payload.gate_snapshot))).toBe(
        "unclassified",
      );
      const oldFreeze = fixture.reviews.find((r) => r.event.seq === issue)!.meta.freeze_seq as number;
      expect(
        classify(
          changeSnapshot(fixture, (payload) => {
            const snapshot = payload.gate_snapshot!;
            snapshot.spec.freeze_seq = oldFreeze;
            for (const row of snapshot.attachments) {
              row.freeze_seq = oldFreeze;
              row.spec.freeze_seq = oldFreeze;
            }
          }),
        ),
      ).toBe("unclassified");
      // A valid snapshot that still lists A's original branch cannot clear its old blocker.
      const withAttachment = (branch: string) =>
        changeSnapshot(fixture, (payload) => {
          const snapshot = payload.gate_snapshot!;
          const template = snapshot.attachments[0];
          snapshot.attachments.push({
            ...template,
            repo: a.name,
            branch,
            head_sha: a.head(),
            evidence_advancements: [],
            evidence_sources: [],
          });
        });
      expect(classify(withAttachment(a.branch))).toBe("unclassified");
      expect(classify(withAttachment("feature/replacement"))).toBe("ship");
    },
    ["quality"],
  );
}, 180_000);
