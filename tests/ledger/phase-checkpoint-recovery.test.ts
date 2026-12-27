import { expect, test } from "bun:test";
import { renderMemory } from "../../src/ledger/memory/memory";
import { withPhaseFixture } from "../helpers/phase-checkpoint";

test("PC08 constrained multi-repository recovery retains a checkpoint on the second attachment", () => {
  withPhaseFixture((f) => {
    const task = f.open("multi-recovery", [f.primary, f.sibling]);
    task.start("first", ...f.target(f.sibling));
    const head = f.sibling.commit("signed.txt");
    task.review(f.sibling);
    expect(task.verify(f.sibling, "--stage", "test").code).toBe(0);
    task.checkpoint(...f.target(f.sibling));

    const memory = task.memory();
    expect(memory.phase.targets).toEqual([
      expect.objectContaining({ repo: f.primary.name, chain: [] }),
      expect.objectContaining({
        repo: f.sibling.name,
        effective_base_sha: head,
        chain: [expect.objectContaining({ checkpoint_sha: head, valid: true })],
      }),
    ]);
    const full = renderMemory(memory);
    expect(full).toContain(head);
    const limited = renderMemory(memory, 512);
    expect(Buffer.byteLength(limited, "utf8")).toBeLessThanOrEqual(512);
    const phase = limited.match(/## Phase\n([\s\S]*?)(?=\n\n##|$)/)?.[1] ?? "";
    expect(phase).toContain("first");
    expect(phase).toContain("CHECKPOINTED");
    expect(phase).toContain(f.sibling.name);
    expect(phase).toContain(head);
    expect(limited).toMatch(/omitted|shortened/i);
    expect(phase).toMatch(/Phase verification.*pass/i);
    expect(phase).toMatch(/Final full verification required/i);
    expect(phase).not.toMatch(/Checkpoint none/i);
  });
}, 120_000);
