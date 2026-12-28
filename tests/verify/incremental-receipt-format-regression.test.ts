import { expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import type { VerificationStageResult } from "../../src/verification-contracts/verification-receipt";
import { withReadLedger } from "../../src/ui/projections/ledger-reader";
import { task as projectTask } from "../../src/ui/projections/task-projections";
import { selectionTask } from "./change-selection-fixture";
import { incrementalFixture, inherited } from "./incremental-fixture";

for (const stripAllRows of [false, true]) {
  test(`R2 Q2 missing all stage proof fields rejects a new-format receipt (all rows: ${stripAllRows})`, () => {
    const f = incrementalFixture();
    try {
      const r = f.initial([
        { id: "stageA", globs: ["a/**"] },
        { id: "stageB", globs: ["b/**"] },
      ]);
      const first = f.run(r, ["stageA", "stageB"]).receipt;
      f.makeCandidate(r, "b/one.txt", "second candidate");
      f.review(r);
      const restore = f.saveLedger();
      const mixed = f.run(r, ["stageB"]).receipt;
      inherited(mixed, "stageA", first);
      expect(mixed.meta.offline).toBe(false);
      for (const row of mixed.meta.stages as VerificationStageResult[]) {
        expect(row.incremental_policy_sha256).toMatch(/^[a-f0-9]{64}$/);
        expect(row.incremental_execution_sha256).toMatch(/^[a-f0-9]{64}$/);
      }
      const project = () =>
        withReadLedger(realpathSync(f.s.work), (ledger) => projectTask(ledger, selectionTask));
      expect(f.readiness(r.name).ready).toBe(true);
      expect(project().readiness?.attachments[0]?.result).toMatchObject({ ready: true });

      restore();
      const malformed = structuredClone(mixed);
      malformed.meta.stages = malformed.meta.stages.map((row, index) =>
        stripAllRows || index === 0 ? { stage: row.stage, exit_code: row.exit_code } : row,
      );
      f.appendReceipt(r, malformed);
      expect(f.readiness(r.name).ready).toBe(false);
      expect(project().readiness?.attachments[0]?.result).toMatchObject({ ready: false });
      expect(f.call("ledger", "close", selectionTask).code).not.toBe(0);
      expect(f.ledger("status", "--task", selectionTask, "--json").task.status).toBe("OPEN");

      const sameHeadOffset = f.events().length;
      expect(f.checkPass(f.verify(r, "--mode", "all")).reused).not.toBe(true);
      expect(
        f
          .events()
          .slice(sameHeadOffset)
          .map(({ id }) => id),
      ).toContain("stageA");
      expect(f.readiness(r.name).ready).toBe(true);

      restore();
      f.appendReceipt(r, malformed);
      const malformedHead = r.head;
      f.makeCandidate(r, "docs/guide.md", "unrelated change");
      f.review(r);
      const advances = () =>
        f
          .ledger("status", "--task", selectionTask, "--json")
          .events.filter((event: { event_type: string }) => event.event_type === "EVIDENCE_ADVANCED");
      const before = advances();
      const attempt = f.call(
        "ledger",
        "advance",
        selectionTask,
        "--repo",
        r.name,
        "--branch",
        r.branch,
        "--from",
        malformedHead,
        "--kind",
        "verify",
        "--reason",
        "Fixture attempted advancement",
        "--json",
      );
      expect(attempt.code).not.toBe(0);
      expect(advances()).toEqual(before);
      expect(f.readiness(r.name).ready).toBe(false);
      const offset = f.events().length;
      expect(f.checkPass(f.verify(r, "--mode", "all")).reused).not.toBe(true);
      expect(
        f
          .events()
          .slice(offset)
          .map(({ id }) => id),
      ).toContain("stageA");
      expect(f.readiness(r.name).ready).toBe(true);
      expect(project().readiness?.attachments[0]?.result).toMatchObject({ ready: true });
    } finally {
      f.s.cleanup();
    }
  }, 30_000);
}
