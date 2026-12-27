import { expect, test } from "bun:test";
import { renderMemory } from "../../src/ledger/memory/memory";
import { withPhaseFixture } from "../helpers/phase-checkpoint";

test("PC08 tight multi-repository recovery retains stale phase evidence and pivot details", () => {
  withPhaseFixture((f) => {
    const repos = [f.primary, f.sibling];
    const task = f.open("multi-pivot", repos);
    task.start("p1");
    for (const repo of repos) {
      repo.commit("signed.txt");
      task.review(repo);
      expect(task.verify(repo, "--stage", "test").code).toBe(0);
    }
    task.checkpoint();
    const decision = f.ledger("decide", task.id, "--key", "old", "--summary", "Prior decision").seq;
    const reason = "Switch focus to recovery hooks and UI";
    task.phaseJson(
      "pivot",
      "--reason",
      reason,
      "--to",
      "p2",
      "--title",
      "Second phase",
      "--supersede-decision",
      String(decision),
    );

    const memory = task.memory();
    expect(memory.phase.current).toMatchObject({ phase_id: "p2", status: "ACTIVE" });
    expect(memory.repos).toHaveLength(2);
    for (const repo of memory.repos) {
      expect(repo.phase_verification).toMatchObject({
        status: "pass",
        freshness: "stale",
        reason: "different_phase",
      });
    }
    // Compact context can allocate a fraction of the total budget to each focused task.
    for (const budget of [635, 896, 924, 1200]) {
      const view = renderMemory(memory, budget);
      expect(Buffer.byteLength(view, "utf8")).toBeLessThanOrEqual(budget);
      const phase = view.match(/## Phase\n([\s\S]*?)(?=\n\n##|$)/)?.[1] ?? "";
      expect(phase).toContain("p2");
      expect(phase).toContain("ACTIVE");
      expect(phase).toContain(reason);
      expect(phase).toMatch(/superseded decisions\s+1/i);
      expect(phase).toMatch(/Phase verification[^\n]*stale/i);
      expect(phase).not.toMatch(/Phase verification pass(?=\s*·|\s*$)/im);
    }
  });
}, 120_000);
