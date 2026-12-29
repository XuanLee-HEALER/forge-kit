import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { appendEventInTx, withImmediateTx } from "../../src/ledger/base/transactions";
import type { EventRecord } from "../../src/ledger/base/types";
import { withReviewDelivery } from "../helpers/review-delivery";
import { withAbsorbFixture, parent, parentSession, child, childSession } from "./absorb-fixture";
import { rewriteFixtureHistory } from "./absorb-receipt-fixture";

type Fixture = Parameters<Parameters<typeof withReviewDelivery>[0]>[0];
const timeout = 90_000;
const roles = ["business", "comments", "quality", "simplify"];
const plan = (f: Fixture) => f.ledger("review-plan", f.task, "--json");
function readiness(f: Fixture, expected: boolean) {
  const result = f.s.run([f.s.forge, "ledger", "readiness", f.task, "--json"]);
  expect(result.code, result.err + result.out).toBe(expected ? 0 : 1);
  const value = JSON.parse(result.out);
  expect(value.ready).toBe(expected);
  return value;
}

test(
  "S04 F1 native reviews issued after upgrading a legacy test-spec refreeze are effective immediately",
  () => {
    withReviewDelivery(
      (f) => {
        const head = f.change("legacy reviewed revision");
        const expired = f.native(f.base, head, { role: "quality", status: "blocked" }).seq;
        f.ledger("amend", f.task, "--scope", "test_spec", "--reason", "Refine the fixture checks");
        f.s.privateFile(f.specDir + "/test-spec.md", "Exercise an additional revision.\n");
        f.freeze();

        // Reproduce a pre-role-floor freeze history. The scalar issuance floor was retained
        // on a test-spec refreeze, although reviews from the earlier freeze had expired.
        const history: EventRecord[] = f.status().events;
        const db = new Database(join(f.s.work, ".workbench/ledger/ledger.sqlite"), { create: false });
        try {
          withImmediateTx(db, () => {
            db.run("DELETE FROM events WHERE task_id = ?", [f.task]);
            for (const row of history) {
              const payload = JSON.parse(row.payload_json);
              if (row.event_type === "SPEC_FROZEN") delete payload.review_floor_seq;
              expect(appendEventInTx(db, { ...row, payload }).seq).toBe(row.seq);
            }
          });
        } finally {
          db.close();
        }
        const priorFreeze = f.ledger("spec-status", f.task);
        expect(priorFreeze.review_floor_seq.quality).toBeGreaterThan(expired);
        expect(priorFreeze.evidence_floor_seq.review).toBeLessThan(expired);
        for (const role of roles) f.native(f.base, head, { role });
        f.verify();
        readiness(f, true);
        const blocked = f.native(f.base, head, { role: "quality", status: "blocked" }).seq;
        const diagnostic = readiness(f, false).missing.join("\n");
        expect(diagnostic).toContain("#" + blocked);
        expect(diagnostic).not.toContain("#" + expired);
        expect(f.ledger("spec-status", f.task).freeze_seq).toBe(priorFreeze.freeze_seq);
        f.native(f.base, head, { role: "quality", summary: `Resolved #${blocked}` });
        readiness(f, true);
      },
      { full: true },
    );
  },
  timeout,
);

test(
  "C01 F2 first upgraded parent absorption preserves child review on a legacy freeze",
  async () => {
    await withAbsorbFixture((f) => {
      f.task(parentSession, parent);
      const repo = f.repo("app");
      const p0 = repo.startParent();
      f.attach("parent", repo, repo.base, p0);
      f.freeze(parentSession, parent);
      rewriteFixtureHistory<Record<string, unknown>>(f, f.event("SPEC_FROZEN"), (payload) => {
        delete payload.review_floor_seq;
      });
      f.review("parent", repo, repo.base, p0);
      f.verify("parent", repo);
      expect(f.readiness(repo.name).ready).toBe(true);
      f.task(childSession, child, "--parent", parent);
      repo.startChild(p0);
      const c1 = repo.childCommit("child.txt", "independent adjustment");
      f.attach("child", repo, p0, c1);
      f.freeze(childSession, child);
      f.review("child", repo, p0, c1);
      f.verify("child", repo);
      f.closeChild();
      repo.merge("--ff-only");
      const result = f.absorb();
      expect(result.results[0].review_sources).toMatchObject([{ role: "quality", base: p0, head: c1 }]);
      // Parent integration verification remains an independent gate.
      f.verify("parent", repo);
      expect(f.readiness(repo.name)).toMatchObject({ ready: true, missing: [] });
      expect(
        f.ledger(parentSession, "review-plan", parent, "--repo", repo.name, "--json").pending_ranges,
      ).toEqual([]);
    });
  },
  timeout,
);

for (const sameTree of [false, true]) {
  test(
    `S05 F3 planned dispatch registers directly against HEAD for ${sameTree ? "a reverted tree" : "an interior gap"}`,
    () => {
      withReviewDelivery(
        (f) => {
          const h1 = f.change("reviewed prefix");
          for (const role of roles) f.native(f.base, h1, { role });
          const h2 = f.change("unreviewed update");
          const h3 = f.change(sameTree ? "reviewed prefix" : "reviewed suffix", "revision.txt");
          if (!sameTree) for (const role of roles) f.native(h2, h3, { role });
          const pending = plan(f);
          expect(pending.pending_ranges).toMatchObject([{ base: h1, head: sameTree ? h3 : h2, roles }]);
          expect(pending.dispatch_ranges).toMatchObject([
            { base: sameTree ? f.base : h1, head: h3, roles, tier: "standard" },
          ]);
          for (const dispatch of pending.dispatch_ranges) {
            for (const role of dispatch.roles) f.native(dispatch.base, dispatch.head, { role });
          }
          expect(plan(f).pending_ranges).toEqual([]);
          expect(plan(f).dispatch_ranges).toEqual([]);
          f.verify();
          readiness(f, true);
        },
        { full: true },
      );
    },
    timeout,
  );
}

test(
  "W02 F4 an approved disposition remains effective during a stable-floor amendment",
  () => {
    withReviewDelivery(
      (f) => {
        const head = f.change("reviewed revision");
        const review = f.native(f.base, head, { role: "quality", status: "blocked" });
        for (const role of roles.filter((role) => role !== "quality")) f.native(f.base, head, { role });
        const waiver = f.ledger(
          "waiver",
          "create",
          "--task",
          f.task,
          "--repo",
          "app",
          "--review",
          String(review.seq),
          "--disposition",
          "wont_fix",
          "--reason",
          "Accept the recorded fixture impact",
          "--revisit",
          "Revisit if the impact changes",
        );
        f.s.hook("UserPromptSubmit", {
          session_id: f.s.env.FORGE_SESSION_ID,
          prompt: `批准 ${waiver.waiver_id}`,
        });
        f.verify();
        const effective = readiness(f, true).review_waivers;
        expect(effective).toMatchObject([
          { waiver_id: waiver.waiver_id, review_seq: review.seq, status: "APPROVED" },
        ]);
        f.ledger("amend", f.task, "--scope", "test_spec", "--reason", "Refine the fixture checks");
        expect(f.ledger("waiver", "list", "--task", f.task)).toMatchObject([
          { waiver_id: waiver.waiver_id, effective: true, status: "APPROVED" },
        ]);
        expect(f.ledger("memory", f.task, "--json").review_waivers).toEqual(effective);
        const [{ repo: _repo, branch: _branch, ...disposition }] = effective;
        expect(plan(f).review_waivers).toEqual([disposition]);
        expect(readiness(f, false).review_waivers).toEqual(effective);
        f.s.privateFile(f.specDir + "/test-spec.md", "Exercise an additional revision.\n");
        f.freeze();
        f.verify();
        expect(readiness(f, true).review_waivers).toEqual(effective);
      },
      { full: true },
    );
  },
  timeout,
);
