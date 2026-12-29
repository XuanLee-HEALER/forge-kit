import { expect, test } from "bun:test";
import { snapshot } from "../helpers/ledger-snapshot";
import { refusal, success } from "../helpers/lifecycle-fixture";
import {
  type AbsorbFixture,
  type AbsorbRepo,
  child,
  childSession,
  parent,
  parentSession,
  withAbsorbFixture,
} from "./absorb-fixture";

function setup(f: AbsorbFixture, fresh = false) {
  f.task(parentSession, parent);
  const repo = f.repo(fresh ? "new-service" : "app");
  const p0 = fresh ? repo.base : repo.startParent();
  if (!fresh) f.attach("parent", repo, repo.base, p0);
  f.task(childSession, child, "--parent", parent);
  repo.startChild(p0);
  f.attach("child", repo, p0, p0);
  f.freeze(childSession, child);
  return { repo, p0 };
}

function integrate(f: AbsorbFixture, repo: AbsorbRepo, childHead: string) {
  expect(f.status(parent).task.children).toMatchObject([{ task_id: child, pending: [repo.name] }]);
  // The parent owns the merge, its independent review, and the integrated verification.
  f.freeze(parentSession, parent);
  const parentHead = repo.head();
  repo.merge("--no-ff");
  const merged = repo.head();
  expect(repo.ancestor(parentHead, merged)).toBe(true);
  expect(repo.ancestor(childHead, merged)).toBe(true);
  f.review("parent", repo, repo.base, merged);
  f.verify("parent", repo, "--isolated");
  expect(f.absorb()).toMatchObject({
    parent_id: parent,
    child_id: child,
    results: [{ new_head: merged, child_head: childHead }],
  });
  expect(f.readiness(repo.name)).toMatchObject({ ready: true, missing: [] });
}

function plan(f: AbsorbFixture, repo: AbsorbRepo) {
  return f.call(childSession, "ledger", "review-plan", child, "--repo", repo.name, "--json");
}
function readiness(f: AbsorbFixture) {
  return f.call(childSession, "ledger", "readiness", child, "--json");
}
function evidence(f: AbsorbFixture, repo: AbsorbRepo, p0: string, head: string) {
  f.attach("child", repo, p0, head);
  f.review("child", repo, p0, head);
  f.verify("child", repo, "--isolated");
}

for (const scenario of ["parent advances independently", "parent remains at P0", "child owns a new repo"]) {
  test(
    `C01 independent child review and close when ${scenario}`,
    () =>
      withAbsorbFixture((f) => {
        const { repo, p0 } = setup(f, scenario === "child owns a new repo");
        const c1 = repo.childCommit("child.txt", "Child adjustment");
        if (scenario === "parent advances independently") {
          const p1 = repo.parentCommit("parent-next.txt", "Independent parent progress");
          expect(repo.ancestor(p1, c1)).toBe(false);
        }
        expect(success(plan(f, repo))).toMatchObject({ base: p0, head: c1 });
        evidence(f, repo, p0, c1);
        expect(success(readiness(f))).toMatchObject({ ready: true, missing: [] });
        f.closeChild();
        expect(f.status(child).task.status).toBe("CLOSED");
        if (scenario === "parent advances independently") integrate(f, repo, c1);
      }),
    45_000,
  );
}

for (const graph of ["merge", "fast-forward"]) {
  test(
    `C02 child cannot close or plan review after ${graph} of a real parent update`,
    () =>
      withAbsorbFixture((f) => {
        const { repo, p0 } = setup(f);
        const c1 = graph === "merge" ? repo.childCommit("child.txt", "Child adjustment") : p0;
        const p1 = repo.parentCommit("parent-next.txt", "Independent parent progress");
        repo.short("merge", graph === "merge" ? "--no-ff" : "--ff-only", "-m", "Introduce parent update", p1);
        const polluted =
          graph === "merge" ? repo.childHead() : repo.childCommit("child.txt", "Child adjustment");
        expect(repo.ancestor(p1, polluted)).toBe(true);
        evidence(f, repo, p0, polluted);
        const before = snapshot(f.s.work);
        const diagnostic = /parent|父/;
        const checkReason = (text: string) => {
          expect(text).toContain(p1);
          expect(text).toContain(repo.branch("parent"));
          expect(text).toMatch(/child|子/);
          expect(text).toMatch(/recover|restore|恢复/i);
          expect(text).toMatch(/integrat|集成/i);
        };
        const planned = plan(f, repo);
        refusal(planned, diagnostic);
        checkReason(planned.out + planned.err);
        const ready = readiness(f);
        refusal(ready, diagnostic);
        expect(JSON.parse(ready.out).ready).toBe(false);
        checkReason(JSON.parse(ready.out).missing.join("\n"));
        const close = f.call(childSession, "ledger", "close", child, "--no-archive");
        refusal(close, diagnostic);
        checkReason(close.out + close.err);
        expect(snapshot(f.s.work)).toEqual(before);
        expect(f.status(child).task.status).toBe("OPEN");
        // Restore the independent range inside the disposable Git fixture only.
        repo.short("reset", "--hard", c1);
        const restored = graph === "merge" ? c1 : repo.childCommit("child.txt", "Child adjustment");
        expect(repo.ancestor(p1, restored)).toBe(false);
        evidence(f, repo, p0, restored);
        expect(success(plan(f, repo))).toMatchObject({ base: p0, head: restored });
        expect(success(readiness(f))).toMatchObject({ ready: true, missing: [] });
        f.closeChild();
        expect(f.status(child).task.status).toBe("CLOSED");
        integrate(f, repo, restored);
      }),
    60_000,
  );
}
