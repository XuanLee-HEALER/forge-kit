import { expect, test } from "bun:test";
import { relative } from "node:path";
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
import { verifyHistoricalChild } from "./absorb-receipt-fixture";
import { candidateCli } from "./parent-fixture";
import { reviewSession } from "../helpers/review-session";

const timeout = 50_000;

function startParent(f: AbsorbFixture, ...repos: AbsorbRepo[]) {
  f.task(parentSession, parent);
  for (const repo of repos) f.attach("parent", repo, repo.base, repo.startParent());
  f.freeze(parentSession, parent);
  f.task(childSession, child, "--parent", parent);
}

test(
  "T08 unscoped absorb retries return the accepted receipt after discarding another repository",
  () =>
    withAbsorbFixture((f) => {
      const app = f.repo("app");
      const docs = f.repo("docs");
      startParent(f, app, docs);
      const ranges = [app, docs].map((repo) => {
        const base = repo.head();
        repo.startChild(base);
        const head = repo.childCommit("adjustment.txt", "FAT feedback");
        f.attach("child", repo, base, head);
        return { repo, base, head };
      });
      f.freeze(childSession, child);
      for (const { repo, base, head } of ranges) {
        f.review("child", repo, base, head);
        f.verify("child", repo);
      }
      f.closeChild();
      app.merge();
      const accepted = f.absorb("--repo", app.name);
      expect(accepted).toMatchObject({ repos: [app.name], reused: false });
      expect(f.absorb("--discard", "--reason", "Declined the docs update").repos).toEqual([docs.name]);
      const before = snapshot(f.s.work);
      const git = [app.gitState(), docs.gitState()];

      expect(f.absorb()).toEqual({ ...accepted, reused: true });
      expect(snapshot(f.s.work)).toEqual(before);
      expect(f.rejectAbsorb(/discard|处置|放弃/i, ["--repo", docs.name])).toContain(docs.name);
      expect([app.gitState(), docs.gitState()]).toEqual(git);
    }),
  timeout,
);

test(
  "T11 fast-forward absorption inherits a blocked review interval resolved by an incremental pass",
  () =>
    withAbsorbFixture((f) => {
      const app = f.repo("app");
      startParent(f, app);
      const base = app.head();
      f.review("parent", app, app.base, base);
      app.startChild(base);
      const blockedHead = app.childCommit("adjustment.txt", "Incomplete FAT adjustment");
      f.attach("child", app, base, blockedHead);
      f.freeze(childSession, child);
      const recordReview = (from: string, to: string, summary: string, status: "blocked" | "pass") => {
        const report = f.s.privateFile(`.workbench/runs/${child}/${status}.md`, summary + "\n");
        return f.ledger(
          childSession,
          "review-record",
          child,
          ...app.bind("child"),
          "--base",
          from,
          "--head",
          to,
          "--role",
          "quality",
          "--status",
          status,
          ...(status === "blocked" ? ["--risk", "L2"] : []),
          "--summary",
          summary,
          "--report",
          report,
          "--session-id",
          reviewSession("fixture-quality"),
        );
      };
      const blocked = recordReview(base, blockedHead, "FAT adjustment is incomplete", "blocked");
      const head = app.childCommit("adjustment.txt", "Completed FAT adjustment");
      const repair = recordReview(blockedHead, head, `Verified the repair #${blocked.seq}`, "pass");
      verifyHistoricalChild(f, app);
      f.closeChild();
      app.merge();

      expect(f.absorb().results).toMatchObject([
        {
          repo: app.name,
          old_head: base,
          new_head: head,
          review: [
            {
              role: "quality",
              intervals: [{ base, head }],
              gaps: [],
            },
          ],
          review_sources: expect.arrayContaining([
            expect.objectContaining({ seq: blocked.seq, base, head: blockedHead }),
            expect.objectContaining({ seq: repair.seq, base: blockedHead, head }),
          ]),
          verification: { inherited: true },
        },
      ]);
      expect(f.readiness(app.name)).toMatchObject({ ready: true, missing: [] });
    }),
  timeout,
);

test(
  "T05 identifies a child checkout attached by its linked worktree path from another session",
  () =>
    withAbsorbFixture((f) => {
      const app = f.repo("app");
      startParent(f, app);
      const base = app.head();
      app.startChild(base);
      const head = app.childCommit("adjustment.txt", "FAT feedback");
      f.ledger(
        childSession,
        "attach",
        child,
        "--repo",
        relative(f.s.work, app.childDir),
        "--branch",
        app.branch("child"),
        "--base",
        base,
        "--head",
        head,
      );
      const before = app.gitState();
      const guard = Bun.spawnSync([process.execPath, candidateCli, "guard"], {
        cwd: app.childDir,
        env: f.s.env,
        stdin: Buffer.from(
          JSON.stringify({
            cwd: app.childDir,
            hook_event_name: "PreToolUse",
            session_id: "other-fixture-session",
            tool_name: "Bash",
            tool_input: { command: "gh pr create --base main --title Fix --body fixture" },
          }),
        ),
        timeout: 12_000,
      });
      expect(guard.exitCode, guard.stderr.toString()).toBe(0);
      const output = JSON.parse(guard.stdout.toString().trim() || "{}");
      expect(output).toMatchObject({
        hookSpecificOutput: {
          permissionDecision: "deny",
          permissionDecisionReason: expect.stringMatching(/子任务.*main/),
        },
      });
      expect(app.gitState()).toEqual(before);
    }),
  timeout,
);
