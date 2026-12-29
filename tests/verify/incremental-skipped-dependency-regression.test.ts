import { expect, test } from "bun:test";
import { skipped } from "./change-selection-fixture";
import { incrementalFixture } from "./incremental-fixture";

for (const always of [false, true]) {
  test(`R3 selected dependent succeeds with an unselected upstream (always: ${always})`, () => {
    const f = incrementalFixture();
    try {
      f.configure([
        { id: "stageA", globs: ["a/**"] },
        { id: "stageB", globs: ["b/**"], dependsOn: ["stageA"], always },
      ]);
      const r = f.repo("app", {
        "a/one.txt": "base a",
        "b/one.txt": "base b",
        "outside.txt": "base outside",
      });
      // The always case deliberately matches neither stage's glob.
      f.makeCandidate(r, always ? "outside.txt" : "b/one.txt", "first candidate");
      f.open([r]);
      f.review(r);
      const first = f.run(r, ["stageB"]).receipt;
      expect(first.meta).toMatchObject({
        selected_stages: ["stageB"],
        skipped_stages: [skipped("stageA")],
        stages: [expect.objectContaining({ stage: "stageB", exit_code: 0 })],
      });
      expect(first.meta.stages[0].reused).toBeUndefined();
      expect(f.readiness(r.name)).toMatchObject({ ready: true, missing: [] });

      const sameHead = f.run(r, always ? ["stageB"] : []).output;
      if (always) expect(sameHead.reused).not.toBe(true);
      else {
        expect(sameHead.reused).toBe(true);
        expect(f.evidence().at(-1)?.seq).toBe(first.seq);
      }

      // The upstream was never bound for execution, so a real pass cannot supply
      // a complete cross-commit dependency execution proof for its dependent.
      f.makeCandidate(r, "outside.txt", "unrelated next candidate");
      f.review(r);
      const next = f.run(r, ["stageB"]).receipt;
      expect(next.meta).toMatchObject({
        selected_stages: ["stageB"],
        skipped_stages: [skipped("stageA")],
        stages: [expect.objectContaining({ stage: "stageB", exit_code: 0 })],
      });
      expect(next.meta.stages[0].reused).toBeUndefined();
      expect(next.seq).toBeGreaterThan(first.seq);
      expect(f.readiness(r.name)).toMatchObject({ ready: true, missing: [] });
      expect(f.events().map(({ id }) => id)).toEqual(
        always ? ["stageB", "stageB", "stageB"] : ["stageB", "stageB"],
      );
    } finally {
      f.s.cleanup();
    }
  }, 30_000);
}
