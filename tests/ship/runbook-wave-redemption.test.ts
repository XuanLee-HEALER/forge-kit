import { afterAll, beforeAll, expect, test } from "bun:test";
import { releaseCLI } from "../helpers/historical-kit";
import { sandbox } from "../helpers/sandbox";
import { refusal, success } from "../helpers/lifecycle-fixture";
import { timeout, withRunbook } from "../helpers/runbook-fixture";

const release = sandbox();
let candidate: string;
beforeAll(() => {
  candidate = releaseCLI(release);
}, timeout);
afterAll(() => release.cleanup());

test(
  "a scoped approval refuses SQL redemption and completion after hosted PR or CI drift",
  () =>
    withRunbook(candidate, (r) => {
      const pr = r.makePull(91);
      const { number, repo, task, head } = pr;
      const book = success(
        r.create(
          "--task",
          task.id,
          "--repo",
          repo.name,
          "--pr",
          `${repo.name}:${number}`,
          "--sql",
          r.sqlFlag,
          ...r.afterTag,
        ),
      );
      const id = book.runbook_id as string;
      const complete = () => r.f.call("ledger", "runbook", "complete", id);
      r.approve(id);
      r.execute(r.sqlCommand);
      const sqlReceipt = r.sqlLog();
      expect(sqlReceipt).toContain("ALTER TABLE fixture");
      const approved = r.show(id);
      const evidence = task.events();
      const original = r.pull(number);
      const failedChecks = original.checks.map((check) => ({ ...check, bucket: "fail" }));

      for (const [patch, diagnostic] of [
        [{ headRefOid: repo.base }, /PR HEAD|checkout version/i],
        [{ baseRefName: "next" }, /PR HEAD|base|target/i],
        [{ checks: failedChecks }, /required CI/i],
      ] as const) {
        r.patchPull(number, patch);
        expect(r.deny(r.sqlCommand)).toMatch(/prod.*Runbook/i);
        refusal(complete(), diagnostic);
        expect(repo.head()).toBe(head);
        expect(r.show(id)).toEqual(approved);
        expect(task.events()).toEqual(evidence);
        expect(r.sqlLog()).toBe(sqlReceipt);
        r.patchPull(number, original);
      }

      r.execute(r.mergeCommand(pr));
      const merged = r.currentMain();
      expect(r.pull(number)).toMatchObject({ state: "MERGED", mergeCommit: { oid: merged } });
      r.tag(merged);
      r.patchPull(number, { checks: failedChecks });
      r.deny(r.tagCommand());
      expect(r.deny(r.sqlCommand)).toMatch(/prod.*Runbook/i);
      refusal(complete(), /required CI/i);
      expect(r.show(id)).toEqual(approved);
      expect(r.sqlLog()).toBe(sqlReceipt);
      expect(r.currentMain()).toBe(merged);
      expect(r.beforeRemote()).toBe("");

      r.patchPull(number, { checks: original.checks });
      r.execute(r.tagCommand());
      r.execute(r.sqlCommand);
      expect(r.sqlLog()).toBe(sqlReceipt.repeat(2));
      expect(r.beforeRemote()).toBe(merged);
      expect(success(complete()).status).toBe("COMPLETED");
    }),
  timeout,
);
