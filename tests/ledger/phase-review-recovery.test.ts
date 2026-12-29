import { expect, test } from "bun:test";
import {
  type PhaseFixture,
  phaseSession,
  type PhaseTask,
  withPhaseFixture,
} from "../helpers/phase-checkpoint";
import { refusal, success } from "../helpers/lifecycle-fixture";

const timeout = 120_000;

function review(
  f: PhaseFixture,
  t: PhaseTask,
  role: string,
  base: string,
  head: string,
  status: string,
  ...args: string[]
) {
  return success(t.reviewRecord(f.primary, role, "--base", base, "--head", head, "--status", status, ...args))
    .seq as number;
}

function rejectCheckpoint(t: PhaseTask, diagnostic: RegExp) {
  const before = t.events();
  const phase = t.phaseJson("status");
  refusal(t.phase("checkpoint", "--summary", "Fixture acceptance"), diagnostic);
  expect(t.events()).toEqual(before);
  expect(t.phaseJson("status")).toEqual(phase);
}

function approveWaiver(f: PhaseFixture, t: PhaseTask, seq: number) {
  const waiver = f.ledger(
    "waiver",
    "create",
    "--task",
    t.id,
    "--repo",
    f.primary.name,
    "--review",
    String(seq),
    "--reason",
    "Accept recorded fixture risk",
    "--revisit",
    "Revisit if the impact changes",
  );
  expect(waiver).toMatchObject({ status: "PENDING", review_seq: seq });
  const id = waiver.waiver_id as string;
  for (const hook of f.s.hook("UserPromptSubmit", { session_id: phaseSession, prompt: `批准 ${id}` }))
    expect(hook.code, hook.text).toBe(0);
  expect(f.ledger("waiver", "list", "--task", t.id)).toContainEqual(
    expect.objectContaining({ waiver_id: id, review_seq: seq, status: "APPROVED", effective: true }),
  );
  return id;
}

test(
  "Q3 reattaching a phase target preserves unresolved optional-role findings at the same frozen binding",
  () =>
    withPhaseFixture((f) => {
      const t = f.open();
      const { base } = f.primary;
      const head = f.primary.commit("p1.txt");
      const blocked = review(f, t, "comments", base, head, "blocked", "--risk", "L3");
      const incomplete = review(f, t, "simplify", base, head, "incomplete");
      t.attach(f.primary);
      t.start("p1");
      review(f, t, "business", base, head, "pass");
      review(f, t, "quality", base, head, "pass");
      success(t.verify());
      for (const seq of [blocked, incomplete])
        expect(t.plan().blockers.join("\n")).toMatch(new RegExp(`#${seq}\\b`));
      const readiness = JSON.parse(f.call("ledger", "readiness", t.id, "--json").out);
      expect(readiness.ready).toBe(false);
      for (const seq of [blocked, incomplete])
        expect(readiness.missing.join("\n")).toMatch(new RegExp(`#${seq}\\b`));
      rejectCheckpoint(t, /review|blocked|incomplete/i);

      review(f, t, "comments", base, head, "pass", "--summary", `Resolved #${blocked}`);
      expect(t.plan().blockers.join("\n")).not.toContain(`#${blocked}`);
      rejectCheckpoint(t, /review|incomplete/i);
      review(f, t, "simplify", base, head, "pass", "--summary", `Resolved #${incomplete}`);
      expect(t.plan().blockers).toEqual([]);
      t.checkpoint();
      expect(t.phaseJson("status").current.status).toBe("CHECKPOINTED");
      expect(success(f.call("ledger", "readiness", t.id, "--json")).ready).toBe(true);
    }),
  timeout,
);

test(
  "Q4 phase review plan dispatches actual passing coverage missing after incremental finding resolution",
  () =>
    withPhaseFixture((f) => {
      const t = f.open();
      const { base } = f.primary;
      t.start("p1");
      const h1 = f.primary.commit("p1.txt");
      const blocked = review(f, t, "business", base, h1, "blocked", "--risk", "L1");
      const h2 = f.primary.commit("p2.txt");
      review(f, t, "business", h1, h2, "pass", "--summary", `Resolved #${blocked}`);
      review(f, t, "quality", base, h2, "pass");
      success(t.verify());
      rejectCheckpoint(t, /review|coverage/i);

      const plan = t.plan();
      expect(plan.blockers).toEqual([]);
      expect(plan.dispatch_ranges).toContainEqual(
        expect.objectContaining({ base, roles: expect.arrayContaining(["business"]) }),
      );
      t.review();
      expect(t.plan().dispatch_ranges).toEqual([]);
      t.checkpoint();
      expect(t.phaseJson("status").current.status).toBe("CHECKPOINTED");
    }),
  timeout,
);

test(
  "B1 checkpoint honors exact review dispositions at signing time and still requires real passes",
  () =>
    withPhaseFixture((f) => {
      const t = f.open();
      const { base } = f.primary;
      t.start("p1");
      const head = f.primary.commit("p1.txt");
      const required = review(f, t, "business", base, head, "blocked", "--risk", "L3");
      const optional = review(f, t, "comments", base, head, "blocked", "--risk", "L3");
      approveWaiver(f, t, required);
      const optionalId = approveWaiver(f, t, optional);
      review(f, t, "quality", base, head, "pass");
      success(t.verify());
      rejectCheckpoint(t, /passing|coverage|business/i);

      review(f, t, "business", base, head, "pass", "--summary", `Resolved #${required}`);
      f.ledger("waiver", "revoke", optionalId);
      rejectCheckpoint(t, new RegExp(`#${optional}\\b`));
      const replacement = approveWaiver(f, t, optional);
      expect(replacement).not.toBe(optionalId);
      t.checkpoint();
      const signed = t.events().find((event) => event.event_type === "PHASE_CHECKPOINTED")!;
      const target = JSON.parse(signed.payload_json).targets[0];
      expect(target.review_seqs).toHaveLength(2);
      expect(target.review_seqs).not.toContain(required);
      expect(target.review_seqs).not.toContain(optional);

      // Later revocation must not retroactively change the recorded signing-time witness.
      f.ledger("waiver", "revoke", replacement);
      expect(t.phaseJson("status").targets).toContainEqual(
        expect.objectContaining({
          chain: [expect.objectContaining({ checkpoint_sha: head, valid: true })],
        }),
      );
    }),
  timeout,
);
