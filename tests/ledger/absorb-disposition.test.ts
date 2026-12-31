import { expect, spyOn, test } from "bun:test";
import { existsSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Ledger } from "../../src/ledger/ledger";
import { absorb } from "../../src/ledger/absorb/absorb";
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
import { verifyHistoricalChild } from "./absorb-receipt-fixture";

const timeout = 50_000;

function prepare(
  f: AbsorbFixture,
  count: 1 | 2 | 3 = 1,
  { childClosed = true, branchOffOriginalBase = false } = {},
) {
  f.task(parentSession, parent);
  const all = [
    f.repo("app"),
    ...(count > 1 ? [f.repo("docs")] : []),
    ...(count > 2 ? [f.repo("new-service")] : []),
  ];
  const repos = all.map((repo) => {
    const old = repo.name === "new-service" ? repo.base : repo.startParent();
    if (repo.name !== "new-service") f.attach("parent", repo, repo.base, old);
    return { repo, old };
  });
  f.freeze(parentSession, parent);
  f.task(childSession, child, "--parent", parent);
  const withChild = repos.map(({ repo, old }) => {
    const base = branchOffOriginalBase ? repo.base : old;
    repo.startChild(base);
    const head = repo.childCommit("adjustment.txt", `fix ${repo.name}`);
    f.attach("child", repo, base, head);
    return { repo, old, base, head };
  });
  f.freeze(childSession, child);
  if (childClosed) {
    for (const { repo, base, head } of withChild) {
      f.review("child", repo, base, head);
      if (base === repo.base) f.verify("child", repo);
      else verifyHistoricalChild(f, repo);
    }
    f.closeChild();
  }
  return withChild;
}

function dispositionEvents(f: AbsorbFixture) {
  return f.status().events.filter((e) => ["CHILD_ABSORBED", "CHILD_DISCARDED"].includes(e.event_type));
}

function expectChain(f: AbsorbFixture, id = parent) {
  expect(f.ledger(parentSession, "verify", "--task", id, "--json")).toMatchObject({ ok: true });
}

function expectNoGitChanges(repos: AbsorbRepo[], before: ReturnType<AbsorbRepo["gitState"]>[]) {
  expect(repos.map((repo) => repo.gitState())).toEqual(before);
}

test(
  "Multi-repo absorb shares one spec replay per task in preparation and rechecks the parent before writing",
  async () =>
    withAbsorbFixture((f) => {
      const repos = prepare(f, 2);
      for (const { repo } of repos) repo.merge();
      const ledger = new Ledger(f.s.work);
      const queries = spyOn(ledger.db, "query");
      const previous = process.env.CODEX_THREAD_ID;
      try {
        process.env.CODEX_THREAD_ID = parentSession;
        const result = absorb(ledger, parent, { child });
        expect(result.reused).toBe(false);
        expect(result.results.map((row) => ({ repo: row.repo, new_head: row.new_head }))).toEqual(
          repos.map(({ repo, head }) => ({ repo: repo.name, new_head: head })),
        );
        const statements = queries.mock.calls.map(([sql]) => sql);
        const appendIndex = statements.findIndex((sql) => sql.includes("INSERT INTO events ("));
        expect(appendIndex).toBeGreaterThan(0);
        const isReplay = (sql: string) =>
          sql.includes("SELECT id, seq, event_type, payload_json, repo, branch,") &&
          sql.includes("'SPEC_FROZEN', 'SPEC_AMENDED', 'CHILD_ABSORBED', 'REPO_ATTACHED', 'REPO_DETACHED'");
        // Preparation reads parent and child once; write-time selection rechecks the parent.
        expect(statements.slice(0, appendIndex).filter(isReplay)).toHaveLength(3);
        // The post-commit memory refresh must see the new event for each task.
        expect(statements.slice(appendIndex + 1).filter(isReplay)).toHaveLength(2);
      } finally {
        if (previous === undefined) delete process.env.CODEX_THREAD_ID;
        else process.env.CODEX_THREAD_ID = previous;
        queries.mockRestore();
        ledger.closeDb();
      }
      expect(dispositionEvents(f)).toHaveLength(1);
      expectChain(f);
    }),
  timeout,
);

test(
  "T07 verifies all selected repositories before an atomic multi-repo update",
  async () => {
    await withAbsorbFixture((f) => {
      const [{ repo: a, old: p0, head: c1 }, { repo: d, old: d0, head: d1 }, { repo: n, head: n1 }] = prepare(
        f,
        3,
      );
      a.merge();
      const repos = [a, d, n];
      const before = repos.map((repo) => repo.gitState());
      const unmerged = f.rejectAbsorb(/not merged|ancestor|未合/i);
      expect(unmerged).toContain(d.name);
      expect(dispositionEvents(f)).toEqual([]);
      expectNoGitChanges(repos, before);
      d.merge();
      const merged = repos.map((repo) => repo.gitState());
      f.unsafeSql(
        `CREATE TRIGGER fail_absorb_event BEFORE INSERT ON events WHEN NEW.event_type = 'CHILD_ABSORBED' BEGIN SELECT RAISE(ABORT, 'fixture event failure'); END`,
      );
      f.rejectAbsorb(/fixture event failure/i);
      expect(dispositionEvents(f)).toEqual([]);
      expect(f.attachment(a.name).head_sha).toBe(p0);
      expect(f.attachment(d.name).head_sha).toBe(d0);
      expect(f.status().repos.some((row) => row.repo === n.name)).toBe(false);
      expectNoGitChanges(repos, merged);
      f.unsafeSql("DROP TRIGGER fail_absorb_event");
      const close = f.event("TASK_CLOSED", child);
      const first = f.absorb("--repo", a.name, "--repo", d.name);
      expect(first).toMatchObject({
        parent_id: parent,
        child_id: child,
        close_seq: close.seq,
        close_hash: close.entry_hash,
        repos: [a.name, d.name],
        reused: false,
      });
      expect(first.results).toMatchObject([
        {
          repo: a.name,
          branch: a.branch("parent"),
          old_head: p0,
          new_head: c1,
          base_sha: a.base,
          child_base: p0,
          child_head: c1,
          is_new: false,
        },
        {
          repo: d.name,
          branch: d.branch("parent"),
          old_head: d0,
          new_head: d1,
          base_sha: d.base,
          child_base: d0,
          child_head: d1,
          is_new: false,
        },
      ]);
      for (const row of first.results) {
        expect(JSON.stringify(row.review)).toContain("quality");
        expect(JSON.stringify(row.review)).toContain(row.child_head);
        expect(row.verification.inherited).toBe(true);
        expect(Array.isArray(row.gaps)).toBe(true);
        expect(Array.isArray(row.next_steps)).toBe(true);
      }
      expect(f.attachment(a.name)).toMatchObject({
        branch: a.branch("parent"),
        base_sha: a.base,
        head_sha: c1,
      });
      expect(f.attachment(d.name)).toMatchObject({
        branch: d.branch("parent"),
        base_sha: d.base,
        head_sha: d1,
      });
      expect(f.status().task.children).toMatchObject([
        { task_id: child, status: "CLOSED", absorbed: [a.name, d.name], discarded: [], pending: [n.name] },
      ]);
      const blocked = f.readiness(a.name);
      expect(blocked.ready).toBe(false);
      expect(blocked.missing.some((gap) => gap.includes(child) && gap.includes(n.name))).toBe(true);
      f.config.extensions.review.role_triggers.push({
        role: "comments",
        globs: ["adjustment.txt"],
        repos: [n.name],
      });
      f.configure();
      const human = f.call(parentSession, ...f.absorbArgs());
      expect(human.code, human.err).toBe(0);
      expect(human.out.split("\n")[0]).toBe(`Absorbed ${child} (close #${close.seq}) · parent ${parent}`);
      for (const value of [parent, child, n.name, n.base.slice(0, 8), n1.slice(0, 8), "quality"])
        expect(human.out).toContain(value);
      expect(human.out).toMatch(/verify|verification|验证/i);
      expect(human.out).toMatch(/Gap.*comments/i);
      expect(human.out).toMatch(/forge ledger review-record .*--role comments/);
      const events = dispositionEvents(f);
      expect(events).toHaveLength(2);
      for (const [index, event] of events.entries()) {
        const payload = JSON.parse(event.payload_json);
        expect(payload).toMatchObject({
          parent_id: parent,
          child_id: child,
          close_seq: close.seq,
          close_hash: close.entry_hash,
          repos: index === 0 ? [a.name, d.name] : [n.name],
        });
        expect(payload.results).toHaveLength(index === 0 ? 2 : 1);
      }
      expect(f.status().task.children).toMatchObject([
        { task_id: child, status: "CLOSED", absorbed: [a.name, d.name, n.name], discarded: [], pending: [] },
      ]);
      const newBinding = f.attachment(n.name);
      const childBinding = f.attachment(n.name, child);
      expect(newBinding).toMatchObject({
        repo: childBinding.repo,
        branch: childBinding.branch,
        base_sha: childBinding.base_sha,
        head_sha: n1,
      });
      expectNoGitChanges(repos, merged);
      expectChain(f);
    });
  },
  timeout,
);

test(
  "T08 equivalent races and retries write once, then discard only the unresolved repository",
  async () => {
    await withAbsorbFixture(async (f) => {
      const [{ repo: a }, { repo: d, old: d0 }] = prepare(f, 2);
      a.merge();
      d.merge();
      const beforeGit = [a.gitState(), d.gitState()];
      const results = await Promise.all([f.launch("--repo", a.name), f.launch("--repo", a.name)]);
      const receipts = results.map(success);
      expect(receipts.map((result) => result.reused).sort()).toEqual([false, true]);
      expect(receipts[0].results).toEqual(receipts[1].results);
      const afterFirst = snapshot(f.s.work);
      expect(f.absorb("--repo", a.name)).toMatchObject({ ...receipts[0], reused: true });
      expect(snapshot(f.s.work)).toEqual(afterFirst);
      expect(dispositionEvents(f)).toHaveLength(1);
      f.rejectAbsorb(/reason|原因/i, ["--discard"]);
      f.rejectAbsorb(/reason|原因/i, ["--discard", "--reason", " \t "]);
      const before = f.status();
      const reason = "Replaced by a separately accepted FAT change";
      expect(f.absorb("--discard", "--reason", reason)).toMatchObject({
        parent_id: parent,
        child_id: child,
        repos: [d.name],
        reason,
        results: [],
      });
      const after = f.status();
      expect(after.repos).toEqual(before.repos);
      expect(after.events.filter((e) => e.event_type === "EVIDENCE_CAPTURED")).toEqual(
        before.events.filter((e) => e.event_type === "EVIDENCE_CAPTURED"),
      );
      expect(f.attachment(d.name).head_sha).toBe(d0);
      expect(after.task.children).toMatchObject([
        { task_id: child, status: "CLOSED", absorbed: [a.name], discarded: [d.name], pending: [] },
      ]);
      expect(dispositionEvents(f).map((e) => e.event_type)).toEqual(["CHILD_ABSORBED", "CHILD_DISCARDED"]);
      expect(JSON.parse(dispositionEvents(f)[1].payload_json)).toMatchObject({
        close_seq: f.event("TASK_CLOSED", child).seq,
        close_hash: f.event("TASK_CLOSED", child).entry_hash,
        repos: [d.name],
        reason,
      });
      const diagnostic = f.rejectAbsorb(/discard|disposed|处置|放弃/i, ["--repo", d.name]);
      expect(diagnostic).toContain(d.name);
      expectNoGitChanges([a, d], beforeGit);
      const unresolved = f.readiness(d.name);
      expect(unresolved.ready).toBe(false);
      expect(unresolved.missing.join("\n")).toMatch(/review|verify|验证|评审/i);
      expect(unresolved.missing.join("\n")).not.toContain(child);
      expectChain(f);
    });
  },
  timeout,
);

test(
  "T08 concurrent absorb and discard yield one success and one explicit conflict",
  async () => {
    await withAbsorbFixture(async (f) => {
      const [{ repo: a, old, head }] = prepare(f);
      a.merge();
      const beforeGit = a.gitState();
      const requests = await Promise.all([
        f.launch("--repo", a.name),
        f.launch("--discard", "--reason", "superseded"),
      ]);
      expect(requests.map((request) => request.code).sort()).toEqual([0, 1]);
      const loser = requests.find((request) => request.code !== 0)!;
      expect(loser.out + loser.err).toMatch(/already|conflict|disposed|discard|absorb|处置|冲突/i);
      expect(loser.out + loser.err).toContain(a.name);
      const events = dispositionEvents(f);
      expect(events).toHaveLength(1);
      expect(JSON.parse(events[0].payload_json).repos).toEqual([a.name]);
      expect(f.attachment(a.name).head_sha).toBe(events[0].event_type === "CHILD_ABSORBED" ? head : old);
      expect(a.gitState()).toEqual(beforeGit);
      expectChain(f);
    });
  },
  timeout,
);

test(
  "T09 only the parent session can dispose a direct, closed child",
  async () => {
    await withAbsorbFixture((f) => {
      const [{ repo: a }] = prepare(f, 1, { childClosed: false });
      f.rejectAbsorb(/CLOSED|OPEN/i);
      // Historical status fixture. Current child endpoints intentionally have no PR handoff path.
      f.unsafeSql(`UPDATE tasks SET status='HANDED_OFF' WHERE task_id='${child}'`);
      f.rejectAbsorb(/CLOSED|HANDED_OFF/i);
      f.ledger(childSession, "resume", child);
      f.ledger(childSession, "cancel", child, "--reason", "Superseded during FAT");
      f.rejectAbsorb(/CLOSED|CANCELLED/i);
      const other = "unrelated-parent";
      const otherChild = "unrelated-child";
      f.task(parentSession, other);
      f.task(childSession, otherChild, "--parent", other);
      f.ledger(
        childSession,
        "close",
        otherChild,
        "--force-incomplete",
        "--reason",
        "Fixture has no results",
        "--no-archive",
      );
      f.rejectAbsorb(/direct child|parent|直属/i, [], parentSession, [
        "ledger",
        "absorb",
        parent,
        "--child",
        otherChild,
      ]);
      expect(f.status().task.children).toMatchObject([{ task_id: child, status: "CANCELLED", pending: [] }]);
      expect(f.readiness(a.name).missing.join("\n")).not.toContain(child);
    });
    await withAbsorbFixture((f) => {
      const [{ repo: a }] = prepare(f);
      a.merge();
      for (const session of [childSession, "unrelated-session"])
        f.rejectAbsorb(/parent session|session|会话/i, [], session);
      expect(f.absorb().repos).toEqual([a.name]);
      const before = snapshot(f.s.work);
      refusal(
        f.call(childSession, "ledger", "reopen", child, "--reason", "Already consumed"),
        /reopen|dispos|absorb|处置/i,
      );
      expect(snapshot(f.s.work)).toEqual(before);
    });
  },
  timeout,
);

test(
  "T09 handed-off parent resumes through the public PR workflow before absorbing",
  async () => {
    await withAbsorbFixture((f) => {
      f.task(parentSession, parent, "--endpoint", "pr");
      const a = f.repo("app");
      const p0 = a.startParent();
      f.attach("parent", a, a.base, p0);
      f.freeze(parentSession, parent);
      f.review("parent", a, a.base, p0);
      f.verify("parent", a);
      a.git("remote", "set-url", "--push", "origin", a.bare);
      a.git("remote", "set-url", "origin", "https://github.com/fixture/app.git");
      const gh = {
        url: "https://github.com/fixture/app/pull/1",
        state: "OPEN",
        baseRefName: "main",
        headRefName: a.branch("parent"),
        headRefOid: p0,
        isCrossRepository: false,
        headRepository: { name: "app" },
        headRepositoryOwner: { login: "fixture" },
      };
      writeFileSync(
        join(f.s.bin, "gh"),
        `#!/usr/bin/env bun\nconsole.log(${JSON.stringify(JSON.stringify(gh))});\n`,
        { mode: 0o755 },
      );
      f.ledger(
        parentSession,
        "pr-sync",
        parent,
        "--repo",
        a.name,
        "--branch",
        a.branch("parent"),
        "--pr",
        "1",
      );
      f.ledger(parentSession, "handoff", parent);
      expect(f.status().task.status).toBe("HANDED_OFF");
      f.task(childSession, child, "--parent", parent);
      a.startChild(p0);
      const c1 = a.childCommit("adjustment.txt", "FAT feedback");
      f.attach("child", a, p0, c1);
      f.freeze(childSession, child);
      f.review("child", a, p0, c1);
      f.verify("child", a);
      f.closeChild();
      a.merge();
      f.rejectAbsorb(/OPEN|HANDED_OFF|resume/i);
      f.ledger(parentSession, "resume", parent, "--reason", "Integrate received FAT feedback");
      expect(f.absorb().results).toMatchObject([{ repo: a.name, new_head: c1 }]);
    });
  },
  timeout,
);

for (const recover of [false, true])
  test(
    `T09 forced child closure with an open blocker requires ${recover ? "reopen and completion" : "explicit discard"}`,
    async () => {
      await withAbsorbFixture((f) => {
        const [{ repo: a, old, head }] = prepare(f, 1, { childClosed: false });
        f.ledger(
          childSession,
          "blocker",
          child,
          "open",
          "--id",
          "fat-sign-off",
          "--summary",
          "FAT sign-off pending",
        );
        f.closeChild("--force-incomplete", "--reason", "Fixture forced closure");
        if (!recover) a.merge();
        f.rejectAbsorb(/force|blocker|incomplete|强关|阻断/i);
        if (!recover) {
          expect(f.absorb("--discard", "--reason", "Documented abandonment").repos).toEqual([a.name]);
          return;
        }
        f.ledger(childSession, "reopen", child, "--reason", "Finish required validation");
        f.ledger(
          childSession,
          "blocker",
          child,
          "close",
          "--id",
          "fat-sign-off",
          "--summary",
          "FAT accepted",
        );
        f.ledger(childSession, "freeze", child);
        f.review("child", a, old, head);
        f.verify("child", a);
        const close = f.closeChild();
        // Integrate only after the recovered child independently closes.
        a.merge();
        expect(f.absorb()).toMatchObject({
          close_seq: close.seq,
          close_hash: close.entry_hash,
          repos: [a.name],
        });
      });
    },
    timeout,
  );

for (const actualClosedHeadMerged of [false, true])
  test(
    `T10 moving a closed child branch ${actualClosedHeadMerged ? "preserves its witnessed head" : "does not substitute for the witnessed head"}`,
    async () => {
      await withAbsorbFixture((f) => {
        const [{ repo: a, old, head }] = prepare(f);
        if (actualClosedHeadMerged) a.merge();
        a.short("switch", "--detach", old);
        const moved = a.childCommit("other.txt", "after closure, outside witnessed history");
        a.git("update-ref", `refs/heads/${a.branch("child")}`, moved, head);
        a.short("switch", a.branch("child"));
        expect(a.childHead()).toBe(moved);
        expect(a.ancestor(head, moved)).toBe(false);
        if (!actualClosedHeadMerged) {
          a.merge();
          expect(a.ancestor(head, a.head())).toBe(false);
          expect(f.rejectAbsorb(/not merged|ancestor|未合/i)).toContain(head);
          a.git("merge", "--no-ff", "-m", "Integrate actual closed commit", head);
        }
        expect(a.ancestor(head, a.head())).toBe(true);
        expect(f.absorb().results).toMatchObject([{ repo: a.name, child_head: head, new_head: a.head() }]);
      });
    },
    timeout,
  );

test(
  "T10 cannot retreat past recorded parent progress even if the child head is present",
  async () => {
    await withAbsorbFixture((f) => {
      const [{ repo: a, old, head }] = prepare(f, 1, { branchOffOriginalBase: true });
      a.git("switch", "--detach", old);
      a.git("update-ref", `refs/heads/${a.branch("parent")}`, head, old);
      a.git("switch", a.branch("parent"));
      expect(a.head()).toBe(head);
      expect(a.ancestor(old, a.head())).toBe(false);
      expect(f.rejectAbsorb(/parent|history|ancestor|版本/i)).toContain(old);
      a.git("merge", "--no-ff", "-m", "Restore verified parent progress", old);
      expect(f.absorb().results).toMatchObject([{ old_head: old, new_head: a.head(), child_head: head }]);
    });
  },
  timeout,
);

test(
  "T10 rejects missing Git objects and ambiguous parent targets without partial writes",
  async () => {
    await withAbsorbFixture((f) => {
      const [{ repo: a, old, head }] = prepare(f);
      a.merge();
      const object = join(a.dir, ".git", "objects", head.slice(0, 2), head.slice(2));
      const held = join(f.s.root, "held-closed-object");
      expect(existsSync(object)).toBe(true);
      renameSync(object, held);
      try {
        f.rejectAbsorb(/commit|object|head|对象/i);
      } finally {
        renameSync(held, object);
      }
      a.git("branch", "feature/ambiguous", old);
      f.ledger(
        parentSession,
        "attach",
        parent,
        "--repo",
        a.name,
        "--branch",
        "feature/ambiguous",
        "--base",
        a.base,
        "--head",
        old,
      );
      expect(f.rejectAbsorb(/unambiguous|ambiguous|unique|多义/i)).toContain(a.name);
      f.ledger(
        parentSession,
        "detach",
        parent,
        "--repo",
        a.name,
        "--branch",
        "feature/ambiguous",
        "--reason",
        "Resolve ambiguous target",
      );
      expect(f.absorb().results).toMatchObject([{ old_head: old, new_head: head, child_head: head }]);
    });
  },
  timeout,
);

test(
  "T10 detects ref movement at the Git read boundary before writing",
  async () => {
    await withAbsorbFixture((f) => {
      const [{ repo: a, head }] = prepare(f);
      a.merge();
      const next = a.parentCommit("race.txt", "ref target after the planned verification");
      a.git("switch", "--detach", next);
      const ref = `refs/heads/${a.branch("parent")}`;
      a.git("update-ref", ref, head, next);
      const git = Bun.which("git", { PATH: f.s.env.PATH });
      expect(git).toBeTruthy();
      const marker = join(f.s.root, "parent-ref-moved");
      const wrapper = join(f.s.bin, "git");
      Object.assign(f.s.env, {
        FORGE_FIXTURE_REAL_GIT: git,
        FORGE_FIXTURE_REF: ref,
        FORGE_FIXTURE_REPO: a.dir,
        FORGE_FIXTURE_MARKER: marker,
        FORGE_FIXTURE_NEXT: next,
        FORGE_FIXTURE_OLD: head,
      });
      writeFileSync(
        wrapper,
        `#!/bin/sh
for arg do
  if [ "$arg" != "\${FORGE_FIXTURE_REF}^{commit}" ] || [ -e "$FORGE_FIXTURE_MARKER" ]; then continue; fi
  "$FORGE_FIXTURE_REAL_GIT" "$@" || exit $?
  "$FORGE_FIXTURE_REAL_GIT" -C "$FORGE_FIXTURE_REPO" update-ref "$FORGE_FIXTURE_REF" "$FORGE_FIXTURE_NEXT" "$FORGE_FIXTURE_OLD" || exit $?
  touch "$FORGE_FIXTURE_MARKER"
  exit 0
done
exec "$FORGE_FIXTURE_REAL_GIT" "$@"
`,
        { mode: 0o755 },
      );
      f.rejectAbsorb(/changed|drift|漂移|变化/i);
      expect(existsSync(marker)).toBe(true);
      expect(a.git("rev-parse", ref)).toBe(next);
      a.git("switch", a.branch("parent"));
      expect(f.absorb().results).toMatchObject([{ new_head: next, child_head: head }]);
    });
  },
  timeout,
);

test(
  "T10 validates attachment ownership even when the closure chain itself is valid",
  async () => {
    await withAbsorbFixture((f) => {
      const [{ repo: a, old, head }] = prepare(f);
      a.merge();
      const witnessed = f.event("TASK_CLOSED", child);
      // Corrupt a durable attachment without touching the valid, immutable close witness.
      f.unsafeSql(`UPDATE task_repos SET base_sha='${a.base}' WHERE task_id='${child}' AND repo='${a.name}'`);
      expect(f.event("TASK_CLOSED", child).entry_hash).toBe(witnessed.entry_hash);
      expectChain(f, child);
      expect(f.rejectAbsorb(/binding|baseline|closure|见证|绑定/i)).toContain(a.name);
      f.unsafeSql(`UPDATE task_repos SET base_sha='${old}' WHERE task_id='${child}' AND repo='${a.name}'`);
      expect(f.absorb()).toMatchObject({
        close_hash: witnessed.entry_hash,
        results: [{ old_head: old, new_head: head }],
      });
    });
  },
  timeout,
);

test(
  "S3-02 absorb preserves the recorded revision input boundary and resolves abbreviated commit IDs",
  async () => {
    await withAbsorbFixture((f) => {
      const [{ repo: a, old, head }] = prepare(f);
      a.merge();
      const setRecordedHead = (value: string) =>
        f.unsafeSql(
          `UPDATE task_repos SET head_sha='${value}' WHERE task_id='${parent}' AND repo='${a.name}'`,
        );
      for (const invalid of ["HEAD", old.slice(0, 6), "0".repeat(40)]) {
        setRecordedHead(invalid);
        f.rejectAbsorb(/invalid commit|cannot verify commit/i);
      }
      setRecordedHead(a.git("rev-parse", "--short=7", old));
      expect(f.absorb().results).toMatchObject([{ old_head: old, new_head: head, child_head: head }]);
      expect(f.attachment(a.name).head_sha).toBe(head);
    });
  },
  timeout,
);
