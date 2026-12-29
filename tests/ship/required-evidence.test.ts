import { afterAll, beforeAll, expect, test } from "bun:test";
import { releaseCLI } from "../helpers/historical-kit";
import { refusal, success } from "../helpers/lifecycle-fixture";
import {
  approveWaiver,
  assertGap,
  configure,
  gaps,
  readiness,
  ready,
  readyCandidate,
  record,
  revoke,
  timeout,
  verification,
  verify,
  withEvidence,
} from "../helpers/evidence-fixture";
import { sandbox } from "../helpers/sandbox";

const bundle = sandbox();
let candidate: string;
beforeAll(() => {
  candidate = releaseCLI(bundle);
});
afterAll(() => bundle.cleanup());

for (const endpoint of ["pr", "prod", "fat"] as const) {
  test(
    "E06 " + endpoint + " blocks missing and failed environment evidence",
    () =>
      withEvidence(candidate, (f) => {
        f.configure({ passes: true, endpoint });
        configure(f, endpoint === "fat" ? ["fat", "staging"] : ["staging"]);
        const repo = f.initRepo("service");
        const t = f.open(repo, "gate-" + endpoint, endpoint);
        readyCandidate(f, t);
        if (endpoint === "fat") record(f, t, "fat");
        const books = f.ledger("runbook", "list");
        const remote = () => f.s.git(f.bare, "for-each-ref", "--format=%(refname):%(objectname)").trim();
        const before = remote();
        const run =
          endpoint === "fat"
            ? t.close
            : endpoint === "pr"
              ? () =>
                  f.call(
                    "ledger",
                    "runbook",
                    "create",
                    "--task",
                    t.id,
                    "--title",
                    "Fixture candidate tag",
                    "--tag",
                    `service:fixture-docs:${repo.head()}`,
                  )
              : undefined;
        for (const status of ["missing", "failed"] as const) {
          if (status === "failed") record(f, t, "staging", "fail");
          gaps(f, t, ["staging"], status);
          if (run) {
            const result = run();
            expect(result.code, result.out + result.err).not.toBe(0);
            assertGap(result.out + result.err, t, repo, "staging", status);
          }
          expect(f.ledger("runbook", "list")).toEqual(books);
          expect(t.status().task.status).toBe("OPEN");
          expect(remote()).toBe(before);
        }
        record(f, t, "staging");
        ready(f, t);
        if (run) {
          if (endpoint === "fat") expect(success(run()).task.status).toBe("CLOSED");
          else expect(success(run())).toMatchObject({ task_id: t.id, status: "PENDING" });
        }
        expect(remote()).toBe(before);
      }),
    timeout,
  );
}

for (const state of ["missing", "failed"] as const) {
  test(
    "E06 an ACTIVE push authorization loses eligibility when environment evidence is " + state,
    () =>
      withEvidence(candidate, (f) => {
        const repo = f.initRepo("service");
        const t = f.open(repo, state === "missing" ? "push-absent" : "push-negative", "push");
        readyCandidate(f, t);
        gaps(f, t, ["staging"]);
        const id = approveWaiver(f, t, "staging");
        const authorize = () => {
          const book = f.ledger(
            "runbook",
            "create",
            "--task",
            t.id,
            "--title",
            "Fixture exact push",
            "--exact",
            "--push",
            "service:main",
          );
          const prepared = f.ledger(
            "fast-track",
            "prepare",
            t.id,
            "--to",
            "push",
            "--runbook",
            book.runbook_id,
            "--paths",
            "product.txt",
          );
          const key = prepared.envelope_id as string;
          const results = f.s.hook("UserPromptSubmit", {
            session_id: "fixture-main",
            prompt: "快轨批准 " + key,
          });
          expect(results.map((result) => result.text).join(" ")).toContain("ACTIVE");
          return key;
        };
        const evaluate = (key: string) => f.call("ship", "evaluate", "--envelope", key, "--json");
        const key = authorize();
        expect(success(evaluate(key))).toMatchObject({ ok: true, status: "ELIGIBLE" });
        if (state === "failed") record(f, t, "staging", "fail");
        revoke(f, id);
        gaps(f, t, ["staging"], state);
        const books = f.ledger("runbook", "list");
        const result = evaluate(key);
        expect(result.code, result.out + result.err).not.toBe(0);
        const view = JSON.parse(result.out);
        expect(view.ok).toBe(false);
        assertGap(view.reason.message, t, repo, "staging", state);
        expect(f.ledger("runbook", "list")).toEqual(books);
        expect(f.s.git(f.bare, "rev-parse", "refs/heads/main").trim()).toBe(repo.base);
        expect(t.status().task.status).toBe("OPEN");
        record(f, t, "staging");
        ready(f, t);
        const current = view.status === "ACTIVE" ? key : authorize();
        expect(success(evaluate(current))).toMatchObject({ ok: true, status: "ELIGIBLE" });
        expect(f.s.git(f.bare, "rev-parse", "refs/heads/main").trim()).toBe(repo.base);
      }),
    timeout,
  );
}

test(
  "E06 a required pass leaves complete verification, review, blockers and endpoint checks in effect",
  () =>
    withEvidence(candidate, (f) => {
      const t = f.open(f.initRepo("service"), "independent-delivery-conditions", "prod");
      record(f, t, "staging");
      t.review();
      let pending = readiness(f, t);
      expect(pending.ready).toBe(false);
      expect(pending.missing.length).toBeGreaterThan(0);
      expect(
        pending.missing.every((gap) => verification.test(gap)),
        pending.missing.join("\n"),
      ).toBe(true);
      verify(f, t);
      ready(f, t);

      const repo = t.repo;
      const sibling = f.checkout(repo, "unreviewed", repo.head());
      t.attach(sibling);
      t.detach(repo);
      record(f, t, "staging", "pass", sibling);
      verify(f, t, sibling);
      pending = readiness(f, t);
      expect(pending.ready).toBe(false);
      expect(pending.missing).toHaveLength(1);
      expect(pending.missing[0]).toMatch(/review|评审/i);
      t.review(sibling);
      ready(f, t);
      f.ledger("blocker", t.id, "open", "--id", "fixture-hold", "--summary", "Fixture dependency");
      pending = readiness(f, t);
      expect(pending.ready).toBe(false);
      expect(pending.missing).toHaveLength(1);
      expect(pending.missing[0]).toContain("fixture-hold");
      f.ledger("blocker", t.id, "close", "--id", "fixture-hold", "--summary", "Fixture dependency resolved");
      ready(f, t);
      refusal(t.close(), /prod|delivery|上线/i);
      expect(t.status().task.status).toBe("OPEN");
      sibling.git("tag", "v1.2.3", sibling.head());
      sibling.git("push", "origin", "refs/tags/v1.2.3");
      expect(f.s.git(f.bare, "rev-parse", "refs/tags/v1.2.3").trim()).toBe(sibling.head());
      record(f, t, "prod", "pass", sibling);
      expect(success(t.close()).task.status).toBe("CLOSED");
    }),
  timeout,
);
