import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { appendEventInTx, withImmediateTx } from "../../src/ledger/base/transactions";
import { type PhaseFixture, type PhaseTask, withPhaseFixture } from "../helpers/phase-checkpoint";

type Result = ReturnType<PhaseFixture["call"]>;
const timeout = 120_000;
const stage = (...names: string[]) => names.flatMap((name) => ["--stage", name]);
const fullGap = /final.*full|full.*verif|最终.*全量|全量.*验证/i;

function passed(result: Result) {
  expect(result.code, result.err + result.out).toBe(0);
  return JSON.parse(result.out);
}
function rejected(result: Result, message?: RegExp) {
  expect(result.code, result.err + result.out).not.toBe(0);
  if (message) expect(result.err + result.out).toMatch(message);
}
function verifyReceipt(task: PhaseTask) {
  const event = task.receipts().findLast((row) => row.receipt.kind === "verify");
  expect(event).toBeDefined();
  return event!;
}
function verifyStages(f: PhaseFixture, task: PhaseTask, requested: string[], selected: string[], ok = true) {
  const before = f.trace().length;
  const result = task.verify(f.primary, ...stage(...requested));
  expect(result.code, result.err + result.out).toBe(ok ? 0 : 1);
  expect(JSON.parse(result.out).ok).toBe(ok);
  expect(f.trace().slice(before)).toEqual(selected);
  const event = verifyReceipt(task);
  expect(event.sha).toBe(f.primary.head());
  expect(event.receipt).toMatchObject({
    source: "tool",
    kind: "verify",
    status: ok ? "pass" : "fail",
    meta: {
      verification_scope: "phase",
      requested_stages: [...new Set(requested)],
      selected_stages: selected,
      phase_id: task.phaseJson("status").current.phase_id,
      policy_sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      freeze_seq: task.status().spec.freeze_seq,
    },
  });
  expect(event.receipt.meta.stages.map((row: { stage: string }) => row.stage)).toEqual(selected);
  return event;
}
function rejectsCheckpoint(task: PhaseTask) {
  const before = task.events();
  rejected(task.phase("checkpoint", "--summary", "Accept current phase"), /verif|验证/i);
  expect(task.events()).toEqual(before);
  expect(task.status().task.status).toBe("OPEN");
}
function finalGate(f: PhaseFixture, task: PhaseTask) {
  const result = f.call("ledger", "readiness", task.id, "--json");
  rejected(result, fullGap);
  expect(JSON.parse(result.out).ready).toBe(false);
  for (const options of [
    ["--summary", "Fixture close"],
    ["--force-incomplete", "--reason", "Fixture phase-only close"],
  ]) {
    rejected(f.call("ledger", "close", task.id, ...options), fullGap);
    expect(task.status().task.status).toBe("OPEN");
  }
}

// Negative fixture: retain the real tool bindings but simulate incomplete full evidence.
function appendIncompleteFull(f: PhaseFixture, task: PhaseTask) {
  const { receipt, ...event } = verifyReceipt(task);
  const meta = { ...receipt.meta, mode: "all", verification_scope: "full" };
  delete meta.phase_id;
  delete meta.phase_start_seq;
  delete meta.requested_stages;
  const db = new Database(join(f.s.work, ".workbench/ledger/ledger.sqlite"), { create: false });
  try {
    withImmediateTx(db, () =>
      appendEventInTx(db, {
        ...event,
        payload: { ...receipt, meta },
      }),
    );
  } finally {
    db.close();
  }
}

test(
  "PC06 explicit stages execute DAG closure once and retain actual failure witnesses",
  () => {
    withPhaseFixture((f) => {
      const task = f.open();
      task.start("p1");
      f.primary.commit("first.txt");
      task.review();
      verifyStages(f, task, ["test"], ["build", "test"]);
      const before = f.trace();
      const events = task.events();
      rejected(task.verify(f.primary, ...stage("unknown-stage")), /unknown|stage|未知|阶段/i);
      expect(f.trace()).toEqual(before);
      expect(task.events()).toEqual(events);
      verifyStages(f, task, ["test", "docs", "test"], ["build", "test", "docs"]);
      const memory = f.call("ledger", "memory", task.id);
      expect(memory.code).toBe(0);
      expect(memory.out).toMatch(/phase/i);
      expect(memory.out).toMatch(/pass/i);
      expect(memory.out).toMatch(fullGap);
      expect(memory.out).not.toContain("insufficient_depth");
      expect(JSON.stringify(task.memory())).not.toContain("insufficient_depth");

      f.configure([0, 19, 0]);
      const failed = verifyStages(f, task, ["test"], ["build", "test"], false);
      rejectsCheckpoint(task);
      const repeated = verifyStages(f, task, ["test"], ["build", "test"], false);
      expect(repeated.seq).toBeGreaterThan(failed.seq);
      rejectsCheckpoint(task);
      f.configure();
      verifyStages(f, task, ["test"], ["build", "test"]);
      task.checkpoint();
    });
  },
  timeout,
);

test(
  "PC06 rejects evidence from old HEAD, freeze, policy and phase",
  () => {
    withPhaseFixture((f) => {
      const task = f.open();
      task.start("p1");
      f.primary.commit("first.txt");
      task.review();
      verifyStages(f, task, ["test"], ["build", "test"]);
      f.primary.commit("second.txt");
      task.review();
      rejectsCheckpoint(task);
      verifyStages(f, task, ["test"], ["build", "test"]);
      task.amend();
      task.review();
      rejectsCheckpoint(task);
      verifyStages(f, task, ["test"], ["build", "test"]);
      f.configure([0, 0, 0], true);
      rejectsCheckpoint(task);
      verifyStages(f, task, ["test"], ["build", "test"]);
      task.phaseJson("pivot", "--reason", "Changed direction", "--to", "p2", "--title", "Second");
      task.review();
      rejectsCheckpoint(task);
      passed(task.verify(f.primary, ...stage("test")));
      task.checkpoint();
    });
  },
  timeout,
);

test(
  "PC06 verification of one attachment cannot sign off another",
  () => {
    withPhaseFixture((f) => {
      const task = f.open("multi-verify", [f.primary, f.sibling]);
      task.start("p1");
      f.primary.commit("first.txt");
      f.sibling.commit("other.txt");
      task.review(f.primary);
      task.review(f.sibling);
      verifyStages(f, task, ["test"], ["build", "test"]);
      rejectsCheckpoint(task);
      passed(task.verify(f.sibling, ...stage("test")));
      task.checkpoint();
    });
  },
  timeout,
);

test(
  "PC07 phase subset and phase-all both fail readiness and both close paths",
  () => {
    withPhaseFixture((f) => {
      const task = f.open();
      task.start("p1");
      f.primary.commit("first.txt");
      task.review();
      verifyStages(f, task, ["test"], ["build", "test"]);
      task.checkpoint();
      finalGate(f, task);
      appendIncompleteFull(f, task);
      finalGate(f, task);

      task.start("p2");
      f.primary.commit("second.txt");
      task.review();
      verifyStages(f, task, ["test", "docs", "test"], ["build", "test", "docs"]);
      task.checkpoint();
      finalGate(f, task);
      f.ledger("blocker", task.id, "open", "--id", "fixture-blocker", "--summary", "Fixture blocker");
      expect(passed(task.verify(f.primary, "--mode", "all")).ok).toBe(true);
      const { sha, receipt } = verifyReceipt(task);
      expect(sha).toBe(f.primary.head());
      expect(receipt.meta.verification_scope).not.toBe("phase");
      expect(receipt.meta).toMatchObject({
        mode: "all",
        selected_stages: ["build", "test", "docs"],
        freeze_seq: task.status().spec.freeze_seq,
      });
      const blocked = f.call("ledger", "readiness", task.id, "--json");
      rejected(blocked, /fixture.blocker|blocker/i);
      expect(JSON.parse(blocked.out).ready).toBe(false);
      rejected(f.call("ledger", "close", task.id));
      f.ledger("blocker", task.id, "close", "--id", "fixture-blocker", "--summary", "Resolved");
      expect(passed(f.call("ledger", "readiness", task.id, "--json")).ready).toBe(true);
      expect(passed(f.call("ledger", "close", task.id)).task.status).toBe("CLOSED");
    });
  },
  timeout,
);

test(
  "PC07 stale HEAD, freeze, policy and actual full failure cannot satisfy final gate",
  () => {
    withPhaseFixture((f) => {
      const task = f.open();
      task.start("p1");
      f.primary.commit("first.txt");
      task.review();
      passed(task.verify(f.primary, "--mode", "all"));
      task.checkpoint();

      f.primary.commit("second.txt");
      task.start("p2");
      task.review();
      finalGate(f, task);
      passed(task.verify(f.primary, "--mode", "all"));
      task.amend();
      task.review();
      finalGate(f, task);
      passed(task.verify(f.primary, "--mode", "all"));
      f.configure([0, 0, 0], true);
      finalGate(f, task);
      f.configure([0, 19, 0], true);
      rejected(task.verify(f.primary, "--mode", "all"));
      finalGate(f, task);
      f.configure([0, 0, 0], true);
      passed(task.verify(f.primary, "--mode", "all"));
      task.checkpoint();
      expect(passed(f.call("ledger", "readiness", task.id, "--json")).ready).toBe(true);
      expect(passed(f.call("ledger", "close", task.id)).task.status).toBe("CLOSED");
    });
  },
  timeout,
);
