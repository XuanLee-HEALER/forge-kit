import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { snapshot } from "../helpers/ledger-snapshot";
import { success } from "../helpers/lifecycle-fixture";
import { candidateCli, childSession, parentSession, withParentFixture } from "./parent-fixture";

test(
  "T10 parent sessions cannot open or reopen children and lifecycle events keep the effective session",
  () =>
    withParentFixture((f) => {
      const app = f.repo("app", "trunk");
      const parent = "same-demand";
      const reopenedOwner = "fixture-new-parent-session";
      const resumeSession = "fixture-resume-session";
      const parentBranch = "feature/parent";
      const shortBranch = "fix/short";
      app.git("switch", "-c", parentBranch);
      const parentHead = app.commit(parentBranch, "parent-work");
      app.git("branch", shortBranch, parentHead);
      f.open(
        parentSession,
        parent,
        "local",
        "--repo",
        app.name,
        "--branch",
        parentBranch,
        "--base",
        app.base,
        "--head",
        parentHead,
      );

      const state = () => ({
        ledger: snapshot(f.s.work),
        refs: app.git("for-each-ref", "--format=%(refname) %(objectname)"),
        worktrees: app.git("worktree", "list", "--porcelain"),
        status: app.git("status", "--porcelain=v1", "--branch"),
      });
      const call = (codex: string, forge: string, ...args: string[]) => {
        const p = Bun.spawnSync([process.execPath, candidateCli, "ledger", ...args], {
          cwd: f.s.work,
          env: { ...f.s.env, CODEX_THREAD_ID: codex, FORGE_SESSION_ID: forge },
          timeout: 10_000,
        });
        return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
      };
      const openArgs = (child: string) => [
        "open",
        child,
        "--parent",
        parent,
        "--title",
        child,
        "--endpoint",
        "local",
        "--depth",
        "targeted",
      ];
      const attached = [
        "--repo",
        app.name,
        "--branch",
        shortBranch,
        "--base",
        parentHead,
        "--head",
        parentHead,
      ];
      const reject = (codex: string, forge: string, ...args: string[]) => {
        const before = state();
        const result = call(codex, forge, ...args);
        expect(result.code, result.out + result.err).toBe(1);
        expect(result.err).toContain(parent);
        expect(result.err).toMatch(/当前会话.*绑定.*父任务|current session.*bound.*parent task/i);
        expect(result.err).toMatch(
          /(?:QA|迭代).*(?:原任务|现有任务)|(?:QA|iteration).*(?:original|existing) task/i,
        );
        expect(result.err).toMatch(/独立会话|(?:independent|separate) session/i);
        expect(result.err).toContain("$subtask");
        expect(state()).toEqual(before);
      };
      const session = (id: string, type: string) =>
        f.status(id).events.findLast((event: { event_type: string }) => event.event_type === type).session_id;
      const close = (owner: string, id: string) =>
        f.ledger(owner, "close", id, "--force-incomplete", "--reason", "Fixture closure", "--no-archive");

      reject(childSession, childSession, ...openArgs("no-repo"), "--session-id", parentSession);
      app.git("switch", shortBranch);
      reject(parentSession, childSession, ...openArgs("with-repo"), ...attached);
      reject("invalid\tthread", parentSession, ...openArgs("with-repo"), ...attached);
      app.git("switch", parentBranch);

      // Resume a historical handoff under a third ID. It must leave the opening event as the anchor.
      const db = new Database(join(f.s.work, ".workbench/ledger/ledger.sqlite"));
      try {
        db.query("UPDATE tasks SET status='HANDED_OFF' WHERE task_id=?").run(parent);
      } finally {
        db.close();
      }
      reject(parentSession, childSession, ...openArgs("handed-off"));
      f.ledger(resumeSession, "resume", parent, "--reason", "Continue parent work");
      expect(f.status(parent)).toMatchObject({ task: { status: "OPEN" } });
      expect(session(parent, "TASK_RESUMED")).toBeNull();
      reject(parentSession, childSession, ...openArgs("resumed"));
      close(parentSession, parent);

      f.ledger(reopenedOwner, "reopen", parent, "--reason", "Continue the original demand");
      expect(session(parent, "TASK_REOPENED")).toBe(reopenedOwner);
      reject(reopenedOwner, parentSession, ...openArgs("new-owner"));
      success(call(reopenedOwner, reopenedOwner, ...openArgs("old-owner"), "--session-id", parentSession));
      expect(session("old-owner", "TASK_OPENED")).toBe(parentSession);
      success(call("invalid\tthread", "", ...openArgs("no-child-session"), "--session-id", " "));
      expect(session("no-child-session", "TASK_OPENED")).toBeNull();

      app.git("switch", shortBranch);
      success(call(childSession, reopenedOwner, ...openArgs("with-repo"), ...attached));
      expect(session("with-repo", "TASK_OPENED")).toBe(childSession);
      expect(f.status("with-repo").repos).toMatchObject([
        { repo: app.name, branch: shortBranch, base_sha: parentHead, head_sha: parentHead },
      ]);
      close(childSession, "with-repo");
      reject("invalid\tthread", reopenedOwner, "reopen", "with-repo", "--reason", "Continue the child work");
      success(
        call(
          reopenedOwner,
          reopenedOwner,
          "reopen",
          "with-repo",
          "--session-id",
          childSession,
          "--reason",
          "Continue the child work",
        ),
      );
      expect(f.status("with-repo").task.status).toBe("OPEN");
      expect(session("with-repo", "TASK_REOPENED")).toBe(childSession);

      writeFileSync(
        join(f.s.bin, "gh"),
        `#!/bin/sh
printf '%s\\n' '{"defaultBranchRef":{"name":"trunk"}}'
`,
        { mode: 0o755 },
      );
      const guard = (session_id: string) => {
        const result = Bun.spawnSync([process.execPath, candidateCli, "guard"], {
          cwd: app.dir,
          env: f.s.env,
          stdin: Buffer.from(
            JSON.stringify({
              cwd: app.dir,
              hook_event_name: "PreToolUse",
              session_id,
              tool_name: "Bash",
              tool_input: { command: "gh pr create --base trunk --title Fixture --body Fixture" },
            }),
          ),
          timeout: 10_000,
        });
        expect(result.exitCode, result.stderr.toString()).toBe(0);
        const output = result.stdout.toString().trim();
        return output ? JSON.parse(output).hookSpecificOutput : undefined;
      };
      const beforeGuard = state();
      expect(guard(childSession)).toMatchObject({
        permissionDecision: "deny",
        permissionDecisionReason: expect.stringMatching(/子任务.*trunk/),
      });
      app.git("switch", parentBranch);
      expect(guard(reopenedOwner)).toBeUndefined();
      app.git("switch", shortBranch);
      expect(state()).toEqual(beforeGuard);
    }),
  30_000,
);
