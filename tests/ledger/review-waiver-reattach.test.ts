import { expect, test } from "bun:test";
import { withReviewDelivery } from "../helpers/review-delivery";
import { reviewSession } from "../helpers/review-session";

test("W02 W03 F6 reattaching the same branch retains accepted and outstanding reviews without lending approval to another branch", () => {
  withReviewDelivery(
    (f) => {
      const head = f.change("Reviewed candidate");
      const blocked = [
        { role: "business", risk: "L1", disposition: "wont_fix" },
        { role: "quality", risk: "L3", disposition: "risk_waiver" },
        { role: "simplify", risk: "L2", disposition: "wont_fix" },
      ] as const;
      const issues = blocked.map(({ role, risk, disposition }) => ({
        role,
        risk,
        disposition,
        seq: f.native(f.base, head, { role, risk, status: "blocked", summary: `${role} finding` })
          .seq as number,
      }));
      f.native(f.base, head, { role: "comments" });
      const waiverArgs = (issue: (typeof issues)[number]) => [
        "waiver",
        "create",
        "--task",
        f.task,
        "--repo",
        "app",
        "--review",
        String(issue.seq),
        ...(issue.disposition === "wont_fix" ? ["--disposition", issue.disposition] : []),
        "--reason",
        "Accept the recorded fixture impact",
        "--revisit",
        "Revisit if the impact changes",
      ];
      const request = (issue: (typeof issues)[number]) => {
        const waiver = f.ledger(...waiverArgs(issue));
        expect(waiver).toMatchObject({
          status: "PENDING",
          branch: "main",
          head,
          review_seq: issue.seq,
          role: issue.role,
          risk: issue.risk,
          disposition: issue.disposition,
        });
        return waiver.waiver_id as string;
      };
      const approve = (id: string) => {
        f.s.hook("UserPromptSubmit", { session_id: f.s.env.FORGE_SESSION_ID, prompt: `批准 ${id}` });
      };
      const waivers = () => f.ledger("waiver", "list", "--task", f.task);
      const gate = (expected: boolean) => {
        const result = f.s.run([f.s.forge, "ledger", "readiness", f.task, "--json"]);
        expect(result.code, result.err + result.out).toBe(expected ? 0 : 1);
        const view = JSON.parse(result.out);
        expect(view.ready).toBe(expected);
        return view;
      };
      const active = () => f.ledger("memory", f.task, "--json").review_waivers;
      const ids = issues.slice(0, 2).map(request);
      for (const id of ids) approve(id);
      const pending = request(issues[2]);
      const assertBlocked = (view: ReturnType<typeof gate>, expected: number[]) => {
        for (const { seq } of issues) {
          expect(new RegExp(`#${seq}\\b`).test(view.missing.join("\n"))).toBe(expected.includes(seq));
        }
      };
      f.verify();
      const before = gate(false);
      assertBlocked(before, [issues[2].seq]);
      const accepted = before.review_waivers;
      expect(accepted).toHaveLength(2);
      for (const [index, id] of ids.entries()) {
        expect(accepted).toContainEqual(
          expect.objectContaining({
            waiver_id: id,
            review_seq: issues[index].seq,
            branch: "main",
            effective: true,
          }),
        );
      }
      const recorded = f.status().repos[0];
      const freezeSeq = before.freeze_seq;
      const detach = (branch: string) => f.ledger("detach", f.task, "--repo", "app", "--branch", branch);
      const attach = (branch: string) =>
        f.ledger("attach", f.task, "--repo", "app", "--branch", branch, "--base", f.base, "--head", head);

      detach("main");
      expect(active()).toEqual([]);
      expect(gate(false).review_waivers).toEqual([]);
      f.git("checkout", "-b", "alternate");
      attach("alternate");
      // The alternate branch has precisely the same Git range, but its finding is independent.
      const report = f.s.privateFile(`.workbench/runs/${f.task}/alternate.md`, "business finding\n");
      const foreign = f.ledger(
        "review-record",
        f.task,
        "--repo",
        "app",
        "--branch",
        "alternate",
        "--base",
        f.base,
        "--head",
        head,
        "--role",
        "business",
        "--status",
        "blocked",
        "--risk",
        "L1",
        "--summary",
        "business finding",
        "--report",
        report,
        "--session-id",
        reviewSession("fixture-reviewer"),
      ).seq;
      const foreignGate = gate(false);
      expect(foreignGate.review_waivers).toEqual([]);
      expect(foreignGate.missing.join("\n")).toMatch(new RegExp(`#${foreign}\\b`));
      const detachedState = f.status();
      for (const issue of issues) {
        const result = f.s.run([f.s.forge, "ledger", ...waiverArgs(issue)]);
        expect(result.code).not.toBe(0);
        expect(result.err + result.out).toMatch(/current native blocked/i);
      }
      expect(f.status()).toEqual(detachedState);
      detach("alternate");
      f.git("checkout", "main");
      attach("main");

      expect(f.status().repos[0]).toMatchObject({
        repo: recorded.repo,
        branch: recorded.branch,
        base_sha: recorded.base_sha,
        head_sha: recorded.head_sha,
      });
      f.verify();
      const restored = gate(false);
      expect(restored.freeze_seq).toBe(freezeSeq);
      expect(restored.review_waivers).toEqual(accepted);
      expect(active()).toEqual(accepted);
      assertBlocked(restored, [issues[2].seq]);
      expect(restored.missing.join("\n")).not.toMatch(new RegExp(`#${foreign}\\b`));
      expect(waivers()).toContainEqual(
        expect.objectContaining({ waiver_id: pending, status: "PENDING", effective: false }),
      );
      approve(pending);
      expect(gate(true).review_waivers).toHaveLength(3);

      for (const [index, id] of ids.entries()) {
        f.ledger("waiver", "revoke", id);
        const revoked = gate(false);
        assertBlocked(revoked, [issues[index].seq]);
        expect(revoked.review_waivers).toHaveLength(2);
        expect(waivers()).toContainEqual(
          expect.objectContaining({ waiver_id: id, status: "REVOKED", effective: false }),
        );
        const replacement = request(issues[index]);
        expect(replacement).not.toBe(id);
        assertBlocked(gate(false), [issues[index].seq]);
        approve(replacement);
        expect(gate(true).review_waivers).toHaveLength(3);
      }
    },
    { full: true },
  );
}, 90_000);
