import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Sandbox } from "../helpers/sandbox";
import { success } from "../helpers/lifecycle-fixture";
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
import { candidateCli } from "./parent-fixture";

const timeout = 45_000;
const reviewGap = (gap: string) => /review|评审/i.test(gap);

function hook(s: Sandbox, command: "guard" | "ledger-hook", cwd: string, input: Record<string, unknown>) {
  const result = Bun.spawnSync([process.execPath, candidateCli, command], {
    cwd,
    env: s.env,
    stdin: Buffer.from(JSON.stringify({ cwd, tool_name: "Bash", ...input })),
    timeout: 12_000,
  });
  expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(0);
  const output = result.stdout.toString().trim();
  return output ? JSON.parse(output).hookSpecificOutput : undefined;
}

function childGuard(s: Sandbox, cwd: string, command: string) {
  return hook(s, "guard", cwd, {
    hook_event_name: "PreToolUse",
    session_id: childSession,
    tool_input: { command },
  });
}

function closeReviewedChild(f: AbsorbFixture, a: AbsorbRepo, base: string, file: string, role = "quality") {
  f.task(childSession, child, "--parent", parent);
  a.startChild(base);
  const head = a.childCommit(file, "child adjustment");
  f.attach("child", a, base, head);
  f.freeze(childSession, child);
  f.review("child", a, base, head, role);
  verifyHistoricalChild(f, a);
  f.closeChild();
  return head;
}

test(
  "T13 a PostToolUse commit keeps the child review and exposes the conflict-resolution review",
  () =>
    withAbsorbFixture((f) => {
      f.task(parentSession, parent);
      const a = f.repo("app");
      const p0 = a.startParent();
      f.attach("parent", a, a.base, p0);
      f.freeze(parentSession, parent);
      f.review("parent", a, a.base, p0);
      const c1 = closeReviewedChild(f, a, p0, "shared.txt");
      const first = a.parentCommit("shared.txt", "parent adjustment");
      f.review("parent", a, p0, first);

      const merge = f.s.run(["git", "merge", "--no-ff", "--no-commit", a.branch("child")], a.dir);
      expect(merge.code, merge.out + merge.err).toBe(1);
      expect(a.git("diff", "--name-only", "--diff-filter=U")).toBe("shared.txt");
      f.s.privateFile(join(a.name, "shared.txt"), "combined adjustment\n");
      a.git("add", "--", "shared.txt");
      const commit = f.s.run(["git", "commit", "-m", "Resolve conflict"], a.dir);
      expect(commit.code, commit.out + commit.err).toBe(0);
      const p1 = a.head();
      hook(f.s, "ledger-hook", a.dir, {
        hook_event_name: "PostToolUse",
        session_id: parentSession,
        tool_use_id: "parent-conflict-resolution",
        tool_input: { command: "git commit -m 'Resolve conflict'" },
        tool_response: { exit_code: commit.code, output: commit.out },
      });
      expect(f.event("COMMIT_RECORDED")).toMatchObject({ repo: a.name, sha: p1 });
      expect(f.attachment(a.name).head_sha).toBe(p1);

      const [result] = f.absorb().results;
      expect(result.review).toMatchObject([
        {
          role: "quality",
          intervals: expect.arrayContaining([{ base: p0, head: c1 }]),
          gaps: [{ head: p1, parents: [first, c1] }],
        },
      ]);
      const [gap] = result.review[0].gaps;
      const step = result.next_steps.find((item) => item.includes("forge ledger review-record"));
      expect(step).toContain("independent review");
      expect(step).toContain("--status '<actual status>'");
      expect(step).toContain("--session-id '<reviewer session ID>'");
      expect(step).toContain("--risk");
      expect(step).toContain(`--base ${gap.base} --head ${p1}`);

      expect(f.readiness(a.name).missing.filter(reviewGap).join("\n")).toContain(p1.slice(0, 8));
      f.review("parent", a, gap.base, p1);
      expect(f.readiness(a.name).missing.filter(reviewGap)).toEqual([]);
      expect(f.readiness(a.name).ready).toBe(false);
      f.verify("parent", a);
      expect(f.readiness(a.name)).toMatchObject({ ready: true, missing: [] });
    }),
  timeout,
);

test(
  "T07 an unmerged child on the primary checkout cannot be absorbed as a new linked repository",
  () =>
    withAbsorbFixture((f) => {
      const a = f.repo("app");
      const alias = "app-short";
      f.config.repos.push(alias);
      f.configure();
      const p0 = a.startParent();
      a.git("switch", "-c", a.branch("child"), p0);
      a.git("worktree", "add", a.childDir, a.branch("parent"));
      f.task(parentSession, parent);
      f.ledger(
        parentSession,
        "attach",
        parent,
        "--repo",
        alias,
        "--branch",
        a.branch("parent"),
        "--base",
        a.base,
        "--head",
        p0,
      );
      f.task(childSession, child, "--parent", parent);
      const c1 = a.parentCommit("child.txt", "unmerged child change");
      f.ledger(childSession, "attach", child, ...a.bind("child"));
      f.freeze(childSession, child);
      f.review("child", a, p0, c1);
      expect(
        success(
          f.call(childSession, "verify", "--task", child, "--repo", a.name, "--cwd", a.dir, "--mode", "all"),
        ),
      ).toMatchObject({ ok: true, head: c1 });
      f.closeChild();
      expect(a.ancestor(c1, p0)).toBe(false);
      f.rejectAbsorb(/repository alias|not merged/i);
      expect(f.status().repos).toMatchObject([{ repo: alias, head_sha: p0 }]);
    }),
  timeout,
);

test(
  "T12 a triggered child review preserves an unreviewed parent prefix without a role trigger",
  () =>
    withAbsorbFixture((f) => {
      Reflect.deleteProperty(f.config.extensions.review.required_roles, "targeted");
      f.config.extensions.review.role_triggers.push({ role: "comments", globs: ["api.ts"] });
      f.configure();
      f.task(parentSession, parent);
      const a = f.repo("app");
      const p0 = a.startParent();
      f.attach("parent", a, a.base, p0);
      f.freeze(parentSession, parent);
      f.verify("parent", a);
      expect(f.readiness(a.name).missing.filter(reviewGap)).not.toEqual([]);

      const c1 = closeReviewedChild(f, a, p0, "api.ts", "comments");
      a.merge();
      expect(a.head()).toBe(c1);
      expect(f.absorb().results[0]).toMatchObject({
        review: [{ role: "comments", intervals: [{ base: p0, head: c1 }], gaps: [] }],
        verification: { inherited: true },
      });
      const pending = f.readiness(a.name);
      expect(pending.ready).toBe(false);
      expect(pending.missing.filter(reviewGap).join("\n")).toContain(p0.slice(0, 8));

      f.review("parent", a, a.base, c1);
      expect(f.readiness(a.name)).toMatchObject({ ready: true, missing: [] });
    }),
  timeout,
);

test(
  "T05 a child push to an unreadable second remote cannot borrow origin's default branch",
  () =>
    withAbsorbFixture((f) => {
      const a = f.repo("app");
      a.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
      const target = join(f.s.root, "second.git");
      a.git("remote", "add", "second", target);
      f.task(parentSession, parent);
      f.task(childSession, child, "--parent", parent);
      a.startChild();
      f.attach("child", a, a.base, a.childHead());
      const push = "git push second HEAD:refs/heads/trunk";
      a.git("remote", "set-url", "second", a.bare);
      expect(childGuard(f.s, a.childDir, push)).toBeUndefined();
      a.git("remote", "set-url", "second", target);
      expect(childGuard(f.s, a.childDir, push)).toMatchObject({
        permissionDecision: "deny",
        permissionDecisionReason: expect.stringMatching(/目标|默认分支/),
      });
    }),
  timeout,
);

test(
  "T05 a child edit checks the default branch of the URL-selected PR repository",
  () =>
    withAbsorbFixture((f) => {
      const a = f.repo("app");
      f.task(parentSession, parent);
      f.task(childSession, child, "--parent", parent);
      a.startChild();
      f.attach("child", a, a.base, a.childHead());
      const target = "https://github.com/fixture/other";
      writeFileSync(
        join(f.s.bin, "gh"),
        `#!/bin/sh
[ "$1" = repo ] && [ "$2" = view ] || exit 1
if [ "$3" = '${target}' ] || [ "$3" = github.com/fixture/other ] || [ "$3" = fixture/other ]; then
  printf '%s\\n' '{"defaultBranchRef":{"name":"trunk"}}'
else
  printf '%s\\n' '{"defaultBranchRef":{"name":"main"}}'
fi
`,
        { mode: 0o755 },
      );
      expect(childGuard(f.s, a.dir, `gh pr edit ${target}/pull/42 --base trunk`)).toMatchObject({
        permissionDecision: "deny",
        permissionDecisionReason: expect.stringMatching(/子任务.*trunk/),
      });
      expect(childGuard(f.s, a.dir, `gh pr edit ${target}/pull/42 --base release`)).toBeUndefined();
    }),
  timeout,
);
