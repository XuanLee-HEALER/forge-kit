import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson, computeEntryHash } from "../../src/ledger/base/types";
import { reviewSession } from "../helpers/review-session";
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

const timeout = 50_000;
const changed = "check.ts";
const untouched = "shared.txt";
const firstLock = "app/" + changed;
const secondLock = "app/" + untouched;
const drift = /冻结测试文件发生漂移|frozen spec.*(?:drift|changed)|locked test.*(?:drift|changed)/i;

function freeze(f: AbsorbFixture, id: string, session: string, paths: string[]) {
  f.s.privateFile(
    `.workbench/specs/${id}/scope.md`,
    "Keep approved test files frozen.\n\n## Assumptions & Missing Inputs\n- NONE\n",
  );
  return f.ledger(session, "freeze", id, ...paths.flatMap((file) => ["--lock-tests", file])).spec;
}

function requiredRoles(f: AbsorbFixture) {
  f.config.extensions.review.required_roles.targeted = ["quality", "business"];
  f.configure();
}

function setup(f: AbsorbFixture) {
  requiredRoles(f);
  f.task(parentSession, parent);
  const repo = f.repo("app");
  const base = repo.startParent();
  f.attach("parent", repo, repo.base, base);
  const spec = freeze(f, parent, parentSession, [changed, untouched]);
  const frozen = f.event("SPEC_FROZEN");
  expect(Object.keys(spec.locked_test_files).sort()).toEqual([firstLock, secondLock]);
  return { repo, base, spec, frozen };
}

type ChildOptions = {
  lock?: string;
  review?: "missing role" | "incomplete range";
  forced?: boolean;
};

function closeFirstChild(f: AbsorbFixture, repo: AbsorbRepo, base: string, options: ChildOptions = {}) {
  f.task(childSession, child, "--parent", parent);
  repo.startChild(base);
  const lockCommit = repo.childCommit(changed, 'console.log("reviewed child contract");');
  const head =
    options.review === "incomplete range"
      ? repo.childCommit("child-notes.txt", "notes outside the locked-test change")
      : lockCommit;
  f.attach("child", repo, base, head);
  freeze(f, child, childSession, [options.lock ?? changed]);
  f.review("child", repo, base, head, "quality");
  if (options.review !== "missing role") {
    f.review("child", repo, options.review === "incomplete range" ? lockCommit : base, head, "business");
  }
  f.verify("child", repo);
  if (options.review) {
    // A formerly sufficient close cannot satisfy the current role policy at absorption.
    f.config.extensions.review.required_roles.targeted = ["quality"];
    f.configure();
  }
  const close = options.forced
    ? f.closeChild("--force-incomplete", "--reason", "Fixture deliberately takes the forced close path")
    : f.closeChild();
  if (options.review) requiredRoles(f);
  return { head, close };
}

function gitLock(repo: AbsorbRepo, head: string, path: string) {
  const result = Bun.spawnSync(["git", "-C", repo.dir, "show", `${head}:${path}`]);
  expect(result.exitCode).toBe(0);
  return {
    blob: repo.git("rev-parse", `${head}:${path}`),
    sha256: createHash("sha256").update(result.stdout).digest("hex"),
  };
}

function verifyParent(f: AbsorbFixture, repo: AbsorbRepo) {
  return f.call(
    parentSession,
    "verify",
    "--task",
    parent,
    "--repo",
    repo.name,
    "--cwd",
    repo.dir,
    "--mode",
    "all",
  );
}

function expectNoDrift(f: AbsorbFixture, repo: AbsorbRepo) {
  expect(f.status().spec.drifted_locked_tests).toEqual([]);
  expect(f.readiness(repo.name).missing.join("\n")).not.toMatch(drift);
  expect(success(verifyParent(f, repo))).toMatchObject({ ok: true, head: repo.head() });
  expect(f.readiness(repo.name).missing.join("\n")).not.toMatch(drift);
}

function expectDrift(f: AbsorbFixture, repo: AbsorbRepo, path: string) {
  expect(f.status().spec.drifted_locked_tests).toEqual([path]);
  expect(f.readiness(repo.name).missing.join("\n")).toContain(`冻结测试文件发生漂移 (${path})`);
  refusal(verifyParent(f, repo), drift);
}

test(
  "L01 absorbs only the independently reviewed test path and preserves the immutable freeze",
  () =>
    withAbsorbFixture((f) => {
      const { repo, base, spec, frozen } = setup(f);
      const { head, close } = closeFirstChild(f, repo, base);
      const before = gitLock(repo, base, changed);
      const after = gitLock(repo, head, changed);
      expect(after).not.toEqual(before);
      expect(f.status(child).spec.locked_test_files).toEqual({ [firstLock]: after.sha256 });
      repo.merge();
      f.absorb();

      const absorbed = f.event("CHILD_ABSORBED");
      const payload = JSON.parse(absorbed.payload_json);
      expect(payload).toMatchObject({
        child_id: child,
        close_seq: close.seq,
        close_hash: close.entry_hash,
        freeze_seq: spec.freeze_seq,
        results: [
          {
            repo: repo.name,
            new_head: head,
            locked_test_updates: [
              {
                path: firstLock,
                old_sha256: before.sha256,
                new_sha256: after.sha256,
                old_blob: before.blob,
                new_blob: after.blob,
                mode: "100644",
              },
            ],
          },
        ],
      });
      expect(payload.results[0].locked_test_updates).toHaveLength(1);
      const effective = f.status().spec;
      expect(effective.freeze_seq).toBe(spec.freeze_seq);
      expect(effective.locked_test_files).toEqual({ ...spec.locked_test_files, [firstLock]: after.sha256 });
      expect(f.event("SPEC_FROZEN")).toEqual(frozen);
      expect(f.absorb().reused).toBe(true);
      expect(f.status().events.filter((entry) => entry.event_type === "CHILD_ABSORBED")).toEqual([absorbed]);
      expectNoDrift(f, repo);
    }),
  timeout,
);

test(
  "L02 layers two absorptions over ordinary progress and resets both locks at refreeze",
  () =>
    withAbsorbFixture((f) => {
      const { repo, base, spec } = setup(f);
      const first = closeFirstChild(f, repo, base);
      repo.merge();
      f.absorb();
      const afterFirst = gitLock(repo, first.head, changed).sha256;
      expect(f.status().spec.locked_test_files[firstLock]).toBe(afterFirst);

      const second = "child-follow-up";
      const branch = "fix/follow-up";
      const checkout = join(f.s.work, "follow-up-checkout");
      repo.git("worktree", "add", "-b", branch, checkout, first.head);
      const secondGit = (...argv: string[]) => f.s.git(checkout, ...argv).trim();
      f.task(childSession, second, "--parent", parent);
      const newTest = join(checkout, untouched);
      writeFileSync(newTest, "Second independently reviewed contract\n");
      secondGit("add", "--", untouched);
      secondGit("commit", "-m", "Update second locked contract", "--", untouched);
      const childHead = secondGit("rev-parse", "HEAD");
      const bind = ["--repo", repo.name, "--branch", branch];
      f.ledger(
        childSession,
        "attach",
        second,
        ...bind,
        "--worktree",
        checkout,
        "--base",
        first.head,
        "--head",
        childHead,
      );
      freeze(f, second, childSession, [untouched]);
      for (const role of ["quality", "business"]) {
        const report = f.s.privateFile(
          `.workbench/runs/${second}/${role}.md`,
          "Independently reviewed the follow-up change.\n",
        );
        f.ledger(
          childSession,
          "review-record",
          second,
          ...bind,
          "--base",
          first.head,
          "--head",
          childHead,
          "--role",
          role,
          "--status",
          "pass",
          "--summary",
          "Reviewed follow-up",
          "--report",
          report,
          "--session-id",
          reviewSession(`follow-up-${role}`),
        );
      }
      expect(
        success(
          f.call(
            childSession,
            "verify",
            "--task",
            second,
            "--repo",
            repo.name,
            "--cwd",
            checkout,
            "--mode",
            "all",
          ),
        ),
      ).toMatchObject({ ok: true, head: childHead });
      f.ledger(childSession, "close", second, "--no-archive");

      const ordinary = repo.parentCommit("release-notes.txt", "Independent parent progress");
      expect(success(verifyParent(f, repo))).toMatchObject({ ok: true, head: ordinary });
      expect(f.attachment(repo.name).head_sha).toBe(ordinary);
      repo.git("merge", "--no-ff", "-m", "Integrate follow-up", branch);
      const merged = repo.head();
      expect(repo.ancestor(childHead, merged)).toBe(true);
      expect(repo.tree(childHead)).not.toBe(repo.tree(merged));
      expect(repo.git("diff", "--name-only", ordinary, merged)).toBe(untouched);
      expect(
        success(f.call(parentSession, "ledger", "absorb", parent, "--child", second, "--json")),
      ).toMatchObject({
        results: [{ old_head: ordinary, new_head: merged, verification: { inherited: false } }],
      });
      const afterSecond = gitLock(repo, childHead, untouched).sha256;
      expect(f.status().spec).toMatchObject({
        freeze_seq: spec.freeze_seq,
        locked_test_files: { [firstLock]: afterFirst, [secondLock]: afterSecond },
      });
      expect(f.readiness(repo.name).missing.join("\n")).toContain(`Verification for ${repo.name}@${merged}`);
      expectNoDrift(f, repo);

      f.ledger(
        parentSession,
        "amend",
        parent,
        "--scope",
        "tech_spec",
        "--reason",
        "Fixture refreezes technical scope",
      );
      const techRefreeze = f.ledger(parentSession, "freeze", parent).spec;
      expect(techRefreeze.freeze_seq).toBeGreaterThan(spec.freeze_seq);
      expect(techRefreeze.locked_test_files).toEqual({ [firstLock]: afterFirst, [secondLock]: afterSecond });
      expectNoDrift(f, repo);

      const revised = repo.parentCommit(changed, 'console.log("new frozen parent contract");');
      expectDrift(f, repo, firstLock);
      f.ledger(
        parentSession,
        "amend",
        parent,
        "--scope",
        "test_spec",
        "--reason",
        "Fixture freezes the revised contract",
      );
      f.ledger(parentSession, "freeze", parent);
      const next = f.status().spec;
      expect(next.freeze_seq).toBeGreaterThan(techRefreeze.freeze_seq);
      const revisedDigest = gitLock(repo, revised, changed).sha256;
      expect(revisedDigest).not.toBe(afterFirst);
      expect(next.locked_test_files).toEqual({ [firstLock]: revisedDigest, [secondLock]: afterSecond });
      expectNoDrift(f, repo);
    }),
  timeout,
);

/** Build a hash-consistent historical record in the disposable instance. */
function replaceFixturePayload(
  f: AbsorbFixture,
  id: string,
  kind: string,
  change: (payload: Record<string, any>) => void,
) {
  const row = f.event(kind, id);
  const events = f
    .status(id)
    .events.filter(({ seq }) => seq >= row.seq)
    .sort((a, b) => a.seq - b.seq);
  const payload = JSON.parse(row.payload_json);
  change(payload);
  const db = new Database(join(f.s.work, ".workbench/ledger/ledger.sqlite"));
  try {
    const trigger = db
      .query<{ sql: string }, []>("SELECT sql FROM sqlite_schema WHERE name='trg_events_no_update'")
      .get()!.sql;
    db.transaction(() => {
      db.run("DROP TRIGGER trg_events_no_update");
      const update = db.query("UPDATE events SET payload_json=?, prev_hash=?, entry_hash=? WHERE id=?");
      let prev_hash = row.prev_hash;
      for (const event of events) {
        const payload_json = event.seq === row.seq ? canonicalJson(payload) : event.payload_json;
        const entry_hash = computeEntryHash({ ...event, payload_json, prev_hash });
        update.run(payload_json, prev_hash, entry_hash, event.id);
        prev_hash = entry_hash;
      }
      db.query("UPDATE tasks SET tip_hash=? WHERE task_id=?").run(prev_hash, id);
      db.run(trigger);
    })();
  } finally {
    db.close();
  }
  expect(f.ledger(parentSession, "verify", "--task", id, "--json")).toMatchObject({ ok: true });
  expect(JSON.parse(f.event(kind, id).payload_json)).toEqual(payload);
}

for (const invalid of [
  "missing lock",
  "mismatched hash",
  "missing role",
  "incomplete range",
  "conflict edit",
  "extra change",
  "prior drift",
] as const) {
  test(
    `L03 rejects ${invalid} with no partial absorption or lock update`,
    () =>
      withAbsorbFixture((f) => {
        const initial = setup(f);
        const { repo } = initial;
        let { base, spec, frozen } = initial;
        const { head } = closeFirstChild(f, repo, base, {
          ...(invalid === "missing lock" ? { lock: untouched } : {}),
          ...(invalid === "missing role" || invalid === "incomplete range" ? { review: invalid } : {}),
        });

        if (invalid === "mismatched hash") {
          const prior = gitLock(repo, base, changed).sha256;
          const final = gitLock(repo, head, changed).sha256;
          expect(f.status(child).spec.locked_test_files[firstLock]).toBe(final);
          replaceFixturePayload(f, child, "SPEC_FROZEN", (payload) => {
            payload.locked_test_files[firstLock] = prior;
          });
          expect(f.status(child).spec.locked_test_files[firstLock]).toBe(prior);
          expect(JSON.parse(f.event("TASK_CLOSED", child).payload_json).force_incomplete).not.toBe(true);
        }

        if (invalid === "prior drift") {
          const priorDrift = repo.parentCommit(untouched, "Unapproved change made before integration");
          f.attach("parent", repo, repo.base, priorDrift);
          base = priorDrift;
          expectDrift(f, repo, secondLock);
          repo.git("merge", "--no-ff", "-m", "Integrate child after prior drift", repo.branch("child"));
          expect(repo.ancestor(priorDrift, repo.head())).toBe(true);
          expect(repo.git("diff", "--name-only", priorDrift, repo.head())).toBe(changed);
        } else if (invalid === "conflict edit" || invalid === "extra change") {
          if (invalid === "conflict edit") {
            base = repo.parentCommit(changed, 'console.log("approved parent contract");');
            f.ledger(
              parentSession,
              "amend",
              parent,
              "--scope",
              "test_spec",
              "--reason",
              "Fixture authorizes the parent contract before integrating",
            );
            spec = f.ledger(parentSession, "freeze", parent).spec;
            frozen = f.event("SPEC_FROZEN");
            expect(success(verifyParent(f, repo))).toMatchObject({ head: base });
            expect(f.attachment(repo.name).head_sha).toBe(base);
          }
          const merge = f.s.run([
            "git",
            "-C",
            repo.dir,
            "merge",
            "--no-ff",
            "--no-commit",
            repo.branch("child"),
          ]);
          expect(merge.code, merge.out + merge.err).toBe(invalid === "conflict edit" ? 1 : 0);
          if (invalid === "conflict edit")
            expect(repo.git("diff", "--name-only", "--diff-filter=U")).toBe(changed);
          const path = invalid === "conflict edit" ? changed : "unrelated.txt";
          writeFileSync(join(repo.dir, path), "Unapproved edit staged inside the merge\n");
          repo.git("add", "--", path);
          repo.git("commit", "-m", "Merge includes an unapproved edit");
          expect(repo.git("diff", "--name-only", head, repo.head())).toBe(path);
        } else {
          repo.merge();
        }
        expect(repo.ancestor(head, repo.head())).toBe(true);
        const diagnostic = f.rejectAbsorb(/frozen test drift|冻结测试文件发生漂移/i);
        if (invalid === "prior drift")
          expect(diagnostic).toContain(secondLock + " differs before absorption");
        expect(f.status().events.filter((entry) => entry.event_type === "CHILD_ABSORBED")).toEqual([]);
        expect(f.attachment(repo.name).head_sha).toBe(base);
        expect(f.event("SPEC_FROZEN")).toEqual(frozen);
        expect(f.status().spec.locked_test_files).toEqual(spec.locked_test_files);
        if (invalid === "prior drift") {
          expect(f.status().spec.drifted_locked_tests.sort()).toEqual([firstLock, secondLock]);
          expect(f.readiness(repo.name).missing.join("\n")).toContain(secondLock);
        }
      }),
    timeout,
  );
}

for (const invalid of ["second edit", "deletion", "symlink replacement"] as const) {
  test(
    `L04 reports ${invalid} after a legitimate absorption and ordinary progress`,
    () =>
      withAbsorbFixture((f) => {
        const { repo, base } = setup(f);
        closeFirstChild(f, repo, base);
        repo.merge();
        f.absorb();
        const effective = f.status().spec.locked_test_files;
        expectNoDrift(f, repo);

        const path = invalid === "second edit" ? firstLock : secondLock;
        if (invalid === "second edit") {
          repo.parentCommit(changed, 'console.log("unapproved edit after absorption");');
        } else if (invalid === "deletion") {
          repo.git("rm", "--", untouched);
          repo.git("commit", "-m", "Delete locked contract");
        } else {
          repo.git("rm", "--", untouched);
          symlinkSync(changed, join(repo.dir, untouched));
          repo.git("add", "--", untouched);
          repo.git("commit", "-m", "Replace locked contract with a symlink");
        }
        repo.parentCommit("release-notes.txt", "Unrelated commit after lock drift");
        expect(f.status().spec.locked_test_files).toEqual(effective);
        expectDrift(f, repo, path);
      }),
    timeout,
  );
}

test(
  "A03 a forced close with otherwise eligible evidence cannot replace a parent lock",
  () =>
    withAbsorbFixture((f) => {
      const { repo, base, spec } = setup(f);
      const { close } = closeFirstChild(f, repo, base, { forced: true });
      expect(JSON.parse(close.payload_json).force_incomplete).toBe(true);
      repo.merge();
      f.rejectAbsorb(/force|incomplete|强关/i);
      expect(f.status().spec.locked_test_files).toEqual(spec.locked_test_files);
      expectDrift(f, repo, firstLock);
      f.absorb("--discard", "--reason", "Keep the original test protection");
      expect(f.status().events.some((entry) => entry.event_type === "CHILD_ABSORBED")).toBe(false);
      expect(f.status().spec.locked_test_files).toEqual(spec.locked_test_files);
    }),
  timeout,
);

test(
  "A03 replays a pre-continuity absorption without inferring any update to parent locks",
  () =>
    withAbsorbFixture((f) => {
      const { repo, base, spec, frozen } = setup(f);
      closeFirstChild(f, repo, base);
      repo.merge();
      const absorbed = f.absorb();
      replaceFixturePayload(f, parent, "CHILD_ABSORBED", (payload) => {
        for (const result of payload.results) delete result.locked_test_updates;
      });
      const legacy = f.event("CHILD_ABSORBED");
      expect(JSON.parse(legacy.payload_json).results[0]).not.toHaveProperty("locked_test_updates");
      expect(f.absorb()).toMatchObject({
        reused: true,
        results: [{ verification: absorbed.results[0].verification }],
      });
      expect(f.event("CHILD_ABSORBED")).toEqual(legacy);
      expect(f.event("SPEC_FROZEN")).toEqual(frozen);
      expect(f.status().spec.locked_test_files).toEqual(spec.locked_test_files);
      expectDrift(f, repo, firstLock);
    }),
  timeout,
);
