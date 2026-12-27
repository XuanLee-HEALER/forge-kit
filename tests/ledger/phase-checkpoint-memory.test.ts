import { expect, test } from "bun:test";
import {
  type PhaseFixture,
  type PhaseTask,
  phaseSession,
  withPhaseFixture,
} from "../helpers/phase-checkpoint";

function textMemory(f: PhaseFixture, task: PhaseTask) {
  return f.s.ok([f.s.forge, "ledger", "memory", task.id]);
}

function relay(f: PhaseFixture, task: PhaseTask, summary: string) {
  f.ledger("relay", task.id, "--summary", summary, "--next", "Resume prior work");
  expect(task.memory().relay.stale).toBe(false);
}

function staleRelay(f: PhaseFixture, task: PhaseTask, summary: string) {
  expect(task.memoryFile()).toContain("[STALE]");
  expect(task.memory().relay.stale).toBe(true);
  const view = textMemory(f, task);
  expect(view).toContain("[STALE]");
  expect(view).not.toContain(summary);
}

function compactViews(f: PhaseFixture, session = phaseSession) {
  return [
    f.s.hook("PostCompact", { session_id: session, trigger: "auto" }).map((row) => {
      expect(row.code, row.text).toBe(0);
      return JSON.parse(row.text).systemMessage as string;
    }),
    f.s.hook("SessionStart", { session_id: session, source: "compact" }).map((row) => {
      expect(row.code, row.text).toBe(0);
      return JSON.parse(row.text).hookSpecificOutput.additionalContext as string;
    }),
  ].flat();
}

test("PC08 phase relays become stale immediately and compact retains essential history", () => {
  withPhaseFixture((f) => {
    const task = f.open();
    relay(f, task, "Relay before start");
    task.start("p1");
    staleRelay(f, task, "Relay before start");
    expect(task.memoryFile()).toContain("p1");

    const head = f.primary.commit("first.txt");
    task.review();
    expect(task.verify(f.primary, "--stage", "test").code).toBe(0);
    relay(f, task, "Relay before checkpoint");
    task.checkpoint();
    staleRelay(f, task, "Relay before checkpoint");
    expect(task.memoryFile()).toContain(head);

    const decision = f.ledger("decide", task.id, "--key", "old", "--summary", "Prior decision").seq;
    for (let i = 0; i < 8; i++)
      f.ledger("decide", task.id, "--key", "long-" + i, "--summary", "上下文记录".repeat(90));
    f.s.privateFile("AGENTS.local.md", "Local fixture rules. " + "复核冻结规格。".repeat(68));
    relay(f, task, "Relay before pivot");
    task.phaseJson(
      "pivot",
      "--reason",
      "Change direction",
      "--to",
      "p2",
      "--title",
      "Second phase",
      "--supersede-decision",
      String(decision),
    );
    staleRelay(f, task, "Relay before pivot");
    expect(task.memoryFile()).toContain("Change direction");

    const status = task.phaseJson("status");
    expect(status.current).toMatchObject({ phase_id: "p2", status: "ACTIVE" });
    expect(status.history).toEqual([
      expect.objectContaining({ phase_id: "p1", status: "PIVOTED" }),
      expect.objectContaining({ phase_id: "p2", status: "ACTIVE" }),
    ]);
    expect(status.targets).toContainEqual(
      expect.objectContaining({
        effective_base_sha: head,
        chain: [expect.objectContaining({ checkpoint_sha: head, valid: true })],
      }),
    );
    expect(status.pivots).toContainEqual(
      expect.objectContaining({
        from_phase_id: "p1",
        to_phase_id: "p2",
        reason: "Change direction",
        superseded_decision_seqs: [decision],
      }),
    );
    expect(task.status().phase).toEqual(status);
    expect(task.memory().phase).toEqual(status);
    const listed = task.phaseJson("list");
    expect(JSON.stringify(listed)).toContain("p1");
    expect(JSON.stringify(listed)).toContain("p2");

    for (const view of [textMemory(f, task), ...compactViews(f)]) {
      expect(view).toMatch(/Phase/);
      expect(view).toContain("p2");
      expect(view).toContain("ACTIVE");
      expect(view).toContain(head);
      expect(view).toContain("Change direction");
      expect(view).toMatch(/superseded decisions\s+1/i);
      expect(view).toContain("[STALE]");
      expect(view).not.toContain("Relay before pivot");
      expect(view).not.toContain("\uFFFD");
    }
    for (const view of compactViews(f)) expect(Buffer.byteLength(view, "utf8")).toBeLessThanOrEqual(4500);

    task.phaseJson(
      "pivot",
      "--reason",
      "Discard signed prefix",
      "--to",
      "p3",
      "--title",
      "Third",
      "--invalidate-checkpoints",
    );
    const invalidated = task.memory().phase;
    expect(invalidated.targets).toContainEqual(
      expect.objectContaining({
        effective_base_sha: f.primary.base,
        chain: [expect.objectContaining({ checkpoint_sha: head, valid: false })],
      }),
    );
    const view = textMemory(f, task);
    expect(view).toMatch(/invalidated checkpoint|Invalid checkpoint/i);
    expect(view).toContain(f.primary.base);
    expect(view).toContain(head);
  });
}, 120_000);

test("PC01 ordinary task uses original plan, readiness, close, memory and compact fields", () => {
  withPhaseFixture((f) => {
    const task = f.open("ordinary", [f.sibling]);
    f.sibling.commit("ordinary.txt");
    expect(task.status()).not.toHaveProperty("phase");
    expect(task.plan(f.sibling)).not.toHaveProperty("phase");
    expect(task.plan(f.sibling).base).toBe(f.sibling.base);
    expect(task.memory()).not.toHaveProperty("phase");
    expect(textMemory(f, task)).not.toMatch(/^#+ Phase/m);
    for (const view of compactViews(f)) expect(view).not.toMatch(/^#+ Phase/m);

    task.review(f.sibling);
    const before = task.events();
    expect(task.verify(f.sibling, "--stage", "test").code).not.toBe(0);
    expect(task.events()).toEqual(before);
    expect(f.trace()).toEqual([]);
    expect(task.verify(f.sibling, "--mode", "all").code).toBe(0);
    const receipt = task.receipts().findLast((item) => item.receipt.kind === "verify")!;
    expect(receipt.receipt.meta).not.toHaveProperty("verification_scope");
    const readiness = f.ledger("readiness", task.id, "--json");
    expect(readiness.ready).toBe(true);
    expect(readiness).not.toHaveProperty("phase");
    const closed = f.ledger("close", task.id);
    expect(closed.task.status).toBe("CLOSED");
    expect(closed).not.toHaveProperty("phase");
  });
}, 120_000);
