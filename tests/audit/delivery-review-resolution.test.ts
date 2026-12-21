import { expect, test } from "bun:test";
import { auditEpoch, auditFixture, row } from "../helpers/audit-cli";
import { complete, context, event, input } from "../helpers/audit-request-fixture";
import { reviewSession } from "../helpers/review-session";
import { candidateCli, withParentFixture } from "../ledger/parent-fixture";

for (const resolvesBlock of [true, false]) {
  test(
    resolvesBlock
      ? "A05 a referenced incremental review clears the blocker for local ship attribution"
      : "A05 an unreferenced full-range pass leaves a blocker at forced close",
    () =>
      withParentFixture((f) => {
        const id = "review-resolution";
        const audit = auditFixture(f.s);
        const session = reviewSession(id);
        const reviewer = reviewSession(id + "-reviewer");
        const repo = f.repo("app");
        const branch = "local/review-resolution";
        repo.git("switch", "-c", branch);
        f.open(session, id, "local", "--session-id", session);
        const binding = ["--repo", repo.name, "--branch", branch];
        f.ledger(session, "attach", id, ...binding, "--base", repo.base, "--head", repo.base);
        f.freeze(session, id);
        const firstHead = repo.commit(branch, "first revision");
        const review = (base: string, head: string, status: string, summary: string) => {
          const report = f.s.privateFile(`.workbench/runs/${id}/${status}.md`, summary + "\n");
          return f.ledger(
            session,
            "review-record",
            id,
            ...binding,
            "--role",
            "quality",
            "--base",
            base,
            "--head",
            head,
            "--status",
            status,
            ...(status === "blocked" ? ["--risk", "L2"] : []),
            "--summary",
            summary,
            "--report",
            report,
            "--session-id",
            reviewer,
          );
        };
        const { seq } = review(repo.base, firstHead, "blocked", "Fixture issue remains open");
        const head = repo.commit(branch, "second revision");
        review(
          resolvesBlock ? firstHead : repo.base,
          head,
          "pass",
          resolvesBlock ? `Verified the repair #${seq}` : "Reviewed the entire range",
        );
        const verification = f.invoke(
          candidateCli,
          session,
          ["verify", "--task", id, "--repo", repo.name, "--mode", "all"],
          repo.dir,
        );
        expect(verification.code, verification.err).toBe(0);
        expect(JSON.parse(verification.out)).toMatchObject({ ok: true, head });

        const turn = "after-successful-verification";
        const usage = input(23);
        const at = (Date.now() - Date.parse(auditEpoch)) / 1_000;
        audit.put(session, [
          row(at, "event_msg", { type: "task_started", turn_id: turn }),
          context(at, turn),
          event(at, turn, usage, undefined, "delivery-probe"),
          complete(at, turn, at),
        ]);
        const force = ["--force-incomplete", "--reason", "Fixture operator accepted the outstanding review"];
        if (!resolvesBlock) f.reject(new RegExp(`quality[^\n]*#${seq}`), session, "close", id);
        const result = f.ledger(session, "close", id, ...(resolvesBlock ? [] : force));
        expect(result.task.status).toBe("CLOSED");

        const stage = resolvesBlock ? "ship" : "unclassified";
        const summary = audit.summary(id);
        expect(summary.usage).toMatchObject(usage);
        expect(summary.usage_entries).toMatchObject([{ stage, usage }]);
        expect(f.ledger(session, "cost", id, "--json")).toMatchObject({
          usage,
          by_stage: { [stage]: usage },
        });
      }),
    30_000,
  );
}
