import { expect, test } from "bun:test";
import { auditFixture, row, tokens } from "../helpers/audit-cli";
import { withReviewDelivery } from "../helpers/review-delivery";
import { reviewSession } from "../helpers/review-session";

const iso = (milliseconds: number) => new Date(milliseconds).toISOString();

function measuredTurn(start: number, turn_id: string, amount: number) {
  return [
    row(0, "event_msg", { type: "task_started", turn_id }),
    row(0, "turn_context", { turn_id, model: "fixture-stage-model" }),
    row(0, "token_usage_record", {
      turn_id,
      request_id: turn_id,
      model: "fixture-stage-model",
      usage: tokens(amount, 0, 0, 0, 0),
    }),
    row(0, "event_msg", { type: "task_complete", turn_id }),
  ].map((record, index) => ({ ...record, timestamp: iso(start + index) }));
}

test("reusing a reviewer session binds each review receipt to its own dispatch", () => {
  withReviewDelivery((w) => {
    const f = auditFixture(w.s);
    const reviewer = reviewSession("two-dispatches");
    const operator = w.s.env.FORGE_SESSION_ID;
    const changeA = w.change("first candidate");
    const firstStart = Date.now();
    const first = measuredTurn(firstStart, "first-review", 11);
    const options = { parent: operator, role: "reviewer-quality", startedAt: iso(firstStart) };
    f.put(reviewer, first, options);
    const firstReceipt = w.native(w.base, changeA, { session: reviewer, status: "blocked" });

    const changeB = w.change("repaired candidate");
    w.verify();
    const verification = w
      .status()
      .events.map((event: { payload_json: string }) => JSON.parse(event.payload_json))
      .find((payload: { kind: string }) => payload.kind === "verify");
    const verifyStart = Date.parse(verification.meta.started_at);
    expect(verification.meta.duration_ms).toBeGreaterThan(4);
    const repairStart = Date.parse(firstReceipt.ts) + 1;
    expect(repairStart + 3).toBeLessThan(verifyStart);

    const secondStart = Date.now();
    const second = measuredTurn(secondStart, "second-review", 13);
    f.put(reviewer, [...first, ...second], options);
    const lastReceipt = w.native(changeA, changeB, { session: reviewer });
    const timing = (start: number) => ({
      started_at: iso(start),
      completed_at: iso(start + 3),
      duration_ms: 3,
    });
    expect(JSON.parse(firstReceipt.payload_json).meta).toMatchObject(timing(firstStart));
    expect(JSON.parse(lastReceipt.payload_json).meta).toMatchObject(timing(secondStart));

    f.put(operator, measuredTurn(verifyStart + 1, "verification", 19), {
      startedAt: w.status().task.created_at,
    });
    f.put("fixture-repair", measuredTurn(repairStart, "repair", 17), {
      parent: operator,
      role: "implementer",
      startedAt: iso(repairStart),
    });
    f.json("archive", w.task);
    expect(f.summary(w.task)).toMatchObject({
      usage: { total_tokens: 60 },
      by_stage: {
        review: { total_tokens: 24 },
        impl: { total_tokens: 17 },
        verify: { total_tokens: 19 },
      },
    });
  });
}, 30_000);
