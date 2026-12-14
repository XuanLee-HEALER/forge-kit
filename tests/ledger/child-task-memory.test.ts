import { expect, test } from "bun:test";
import { snapshot } from "../helpers/ledger-snapshot";
import {
  type AbsorbFixture,
  type AbsorbRepo,
  child,
  childSession,
  parent,
  parentSession,
  withAbsorbFixture,
} from "./absorb-fixture";
import { memoryFixture, openChildNoRepos } from "./memory-fixture";

const timeout = 50_000;

function mountChild(f: AbsorbFixture, repo: AbsorbRepo, isNew = false) {
  const base = isNew ? repo.base : repo.head();
  repo.startChild(base);
  const head = repo.childCommit("adjustment.txt", `Follow-up for ${repo.name}`);
  f.attach("child", repo, base, head);
  return { repo, base, head };
}

test(
  "M03–M06 child memory keeps dispositions per closure and only publishes a committed absorption",
  () =>
    withAbsorbFixture((f) => {
      const m = memoryFixture(f);
      const app = f.repo("app");
      const docs = f.repo("docs");
      const newService = f.repo("new-service");
      f.task(parentSession, "other-task");
      f.s.privateFile(m.memoryPath("other-task"), "unrelated cache marker");
      f.task(parentSession, parent);
      for (const repo of [app, docs]) f.attach("parent", repo, repo.base, repo.startParent());
      f.freeze(parentSession, parent);
      f.task(childSession, "active-child", "--parent", parent);
      f.task(childSession, "cancelled-child", "--parent", parent);
      f.ledger(childSession, "cancel", "cancelled-child", "--reason", "No longer requested");
      openChildNoRepos(f, "closed-no-repos", parent);

      f.task(childSession, child, "--parent", parent);
      const pending = () => m.currentCache(parent).pending_absorb;
      const matchPending = (repos: string[]) =>
        expect(pending()).toContainEqual(
          expect.objectContaining({
            task_id: child,
            status: "CLOSED",
            absorbed: [],
            discarded: [],
            pending: repos,
          }),
        );
      const start = m.currentCache(parent);
      expect(start.children).toHaveLength(4);
      expect(start.children).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ task_id: child, status: "OPEN" }),
          expect.objectContaining({ task_id: "active-child", status: "OPEN" }),
          expect.objectContaining({ task_id: "cancelled-child", status: "CANCELLED" }),
          expect.objectContaining({ task_id: "closed-no-repos", status: "CLOSED" }),
        ]),
      );
      expect(start.pending_absorb).toMatchObject([
        { task_id: "closed-no-repos", pending: [], pending_without_repos: true },
      ]);
      expect(m.currentCache(child)).toMatchObject({ parent_task_id: parent, parent_title: parent });

      const first = mountChild(f, app);
      f.freeze(childSession, child);
      f.review("child", app, first.base, first.head);
      f.verify("child", app);
      const firstClose = f.closeChild("--no-archive");
      matchPending([app.name]);
      expect(m.currentCache(child).task.status).toBe("CLOSED");

      f.ledger(childSession, "reopen", child, "--reason", "Add the remaining verified repositories");
      expect(pending().map((entry: { task_id: string }) => entry.task_id)).toEqual(["closed-no-repos"]);
      expect(m.currentCache(child).task.status).toBe("OPEN");
      const all = [first, mountChild(f, docs), mountChild(f, newService, true)];
      f.ledger(
        childSession,
        "amend",
        child,
        "--scope",
        "test_spec",
        "--reason",
        "Lock the expanded repository tests",
      );
      f.freeze(childSession, child);
      for (const { repo, base, head } of all) {
        f.review("child", repo, base, head);
        f.verify("child", repo);
      }
      const secondClose = f.closeChild("--no-archive");
      expect(secondClose.seq).toBeGreaterThan(firstClose.seq);
      matchPending([app.name, docs.name, newService.name]);
      expect(m.currentCache(child).repos).toHaveLength(3);

      app.merge();
      const before = snapshot(f.s.work);
      const statusBefore = [f.status(parent), f.status(child)];
      const cacheBefore = [m.cache(parent), m.cache(child)];
      f.unsafeSql(
        `CREATE TRIGGER fail_memory_absorb BEFORE INSERT ON events WHEN NEW.event_type='CHILD_ABSORBED' BEGIN SELECT RAISE(ABORT,'fixture publication rollback'); END`,
      );
      try {
        f.rejectAbsorb(/fixture publication rollback/, ["--repo", app.name]);
        expect([f.status(parent), f.status(child)]).toEqual(statusBefore);
        expect([m.cache(parent), m.cache(child)]).toEqual(cacheBefore);
      } finally {
        f.unsafeSql("DROP TRIGGER fail_memory_absorb");
      }
      expect(snapshot(f.s.work)).toEqual(before);

      f.s.privateFile(m.memoryPath(child), "child cache prior to acceptance");
      const accepted = f.absorb("--repo", app.name);
      expect(accepted).toMatchObject({
        close_seq: secondClose.seq,
        close_hash: secondClose.entry_hash,
        repos: [app.name],
        reused: false,
      });
      expect(pending()).toContainEqual(
        expect.objectContaining({
          task_id: child,
          absorbed: [app.name],
          discarded: [],
          pending: [docs.name, newService.name],
        }),
      );
      m.currentCache(child);
      const readinessBeforeReview = f.readiness(app.name);
      expect(readinessBeforeReview.ready).toBe(false);
      expect(readinessBeforeReview.missing).toContainEqual(expect.stringMatching(/review|评审/i));
      const a = m.currentCache(parent).repos.find((repo: { repo: string }) => repo.repo === app.name);
      expect(a).toMatchObject({ head_sha: first.head });
      expect(JSON.stringify(a)).toMatch(/gap|missing|stale|缺口/i);
      f.review("parent", app, app.base, first.head);
      const readinessAfterReview = f.readiness(app.name);
      expect(readinessAfterReview.missing).not.toContainEqual(expect.stringMatching(/review|评审/i));
      expect(readinessAfterReview.missing).toContainEqual(expect.stringContaining("closed-no-repos"));

      const after = snapshot(f.s.work);
      const tips = [f.status(parent).events.at(-1), f.status(child).events.at(-1)];
      const published = [m.cache(parent), m.cache(child)];
      expect(f.absorb("--repo", app.name)).toEqual({ ...accepted, reused: true });
      expect([f.status(parent).events.at(-1), f.status(child).events.at(-1)]).toEqual(tips);
      expect(snapshot(f.s.work)).toEqual(after);
      expect([m.cache(parent), m.cache(child)]).toEqual(published);

      const gitBefore = [docs.gitState(), newService.gitState()];
      f.s.privateFile(m.memoryPath(child), "child cache prior to discard");
      f.absorb("--discard", "--reason", "Remaining repositories are out of scope");
      expect(m.currentCache(parent).children).toContainEqual(
        expect.objectContaining({
          task_id: child,
          absorbed: [app.name],
          discarded: [docs.name, newService.name],
          pending: [],
        }),
      );
      expect(pending()).toMatchObject([{ task_id: "closed-no-repos", pending_without_repos: true }]);
      m.currentCache(child);
      expect([docs.gitState(), newService.gitState()]).toEqual(gitBefore);
      expect(m.cache("other-task").toString()).toBe("unrelated cache marker");
    }),
  timeout,
);
