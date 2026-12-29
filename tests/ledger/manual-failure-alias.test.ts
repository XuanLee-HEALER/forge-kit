import { expect, test } from "bun:test";
import { realpathSync, symlinkSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { Ledger } from "../../src/ledger/ledger";
import { appendEventInTx, withImmediateTx } from "../../src/ledger/base/transactions";
import { parentSession, withParentFixture } from "./parent-fixture";

test(
  "E2 retargeting a legacy repository alias cannot clear another repository's manual failure",
  () =>
    withParentFixture((f) => {
      const id = "manual-alias-fixture";
      const branch = "feature/manual";
      const target = f.repo("other");
      target.git("branch", branch, target.base);
      const head = target.commit(branch, "candidate");
      const legacyRepo = join(f.s.work, "app");
      f.s.git(f.s.work, "clone", "--no-local", target.dir, legacyRepo);
      expect(f.s.git(legacyRepo, "rev-parse", "HEAD").trim()).toBe(head);
      expect(f.s.git(legacyRepo, "branch", "--show-current").trim()).toBe(branch);
      const alias = "current-app";
      const link = join(f.s.work, alias);
      symlinkSync(legacyRepo, link, "dir");
      expect(realpathSync(link)).toBe(realpathSync(legacyRepo));

      f.open(
        parentSession,
        id,
        "local",
        "--repo",
        target.name,
        "--branch",
        branch,
        "--base",
        target.base,
        "--head",
        head,
      );
      f.completeEvidence(parentSession, id, target, branch);
      const record = (status: "pass" | "fail") =>
        f.ledger(
          parentSession,
          "record",
          id,
          "--repo",
          target.name,
          "--branch",
          branch,
          "--sha",
          head,
          "--kind",
          "manual",
          "--status",
          status,
          "--summary",
          "Fixture manual acceptance",
        );
      const readiness = (ready: boolean) => {
        const result = f.call(parentSession, "readiness", id, "--json");
        expect(result.code, result.out + result.err).toBe(ready ? 0 : 1);
        const report = JSON.parse(result.out);
        expect(report.ready).toBe(ready);
        return report.missing as string[];
      };
      expect(readiness(true)).toEqual([]);
      const failure = record("fail");
      const diagnostic = new RegExp(`unresolved manual/fail evidence \\(event #${failure.seq}\\)`);
      expect(readiness(false)).toEqual([expect.stringMatching(diagnostic)]);

      // Model the old writer's literal alias using a valid event and hash in the isolated ledger.
      const ledger = new Ledger(f.s.work);
      try {
        const event = withImmediateTx(ledger.db, () =>
          appendEventInTx(ledger.db, {
            task_id: id,
            actor: "agent",
            event_type: "EVIDENCE_CAPTURED",
            repo: alias,
            branch,
            sha: head,
            payload: {
              kind: "manual",
              status: "pass",
              source: "manual",
              summary: "Legacy fixture accepted the original alias target",
            },
          }),
        );
        expect(event.seq).toBeGreaterThan(failure.seq);
      } finally {
        ledger.closeDb();
      }
      expect(readiness(false)).toEqual([expect.stringMatching(diagnostic)]);

      unlinkSync(link);
      symlinkSync(target.dir, link, "dir");
      expect(realpathSync(link)).toBe(realpathSync(target.dir));
      expect(readiness(false)).toEqual([expect.stringMatching(diagnostic)]);
      f.reject(diagnostic, parentSession, "close", id, "--no-archive");
      expect(f.status(id).task.status).toBe("OPEN");

      record("pass");
      expect(readiness(true)).toEqual([]);
      f.ledger(parentSession, "close", id, "--no-archive");
      expect(f.status(id).task.status).toBe("CLOSED");
    }),
  30_000,
);
