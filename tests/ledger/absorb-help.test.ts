import { expect, test } from "bun:test";
import { bootstrap, sandbox } from "../helpers/sandbox";

test("absorb help explains when verification and required evidence carry over", () => {
  const s = sandbox();
  try {
    const result = s.run([bootstrap, "ledger", "absorb", "--help"]);
    expect(result.code, result.err).toBe(0);
    expect(result.err).toBe("");
    const help = result.out.replace(/\s+/g, " ");
    expect(help).toMatch(/exact child HEAD to the new parent HEAD when the Git trees match/);
    expect(help).toMatch(/receipt meets the required depth, ordered stages/);
    expect(help).toMatch(/both heads' current policies for its execution environment/);
    expect(help).toMatch(/repo configured for worktree accepts worktree or isolated receipts/);
    expect(help).toMatch(/repo configured for isolated requires isolated receipts/);
    expect(help).toMatch(
      /frozen parent with the same tree, each required evidence kind can inherit an eligible pass for the same repo at the exact child HEAD/,
    );
    expect(help).toMatch(/valid advancement/);
    expect(help).toMatch(/child evidence must be effective before normal closure/);
    expect(help).toMatch(/parent results take precedence/);
    expect(help).toMatch(/parent endpoint's delivery receipts independently/);
  } finally {
    s.cleanup();
  }
});
