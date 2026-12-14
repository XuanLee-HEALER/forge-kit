import { expect, test } from "bun:test";
import {
  candidateCli,
  childSession,
  type parentFixture,
  parentSession,
  withParentFixture,
} from "../ledger/parent-fixture";

const shortBranch = "fix/remote-head";
const trunkRef = "refs/heads/trunk";
const protectedTrunk = /child.*protected.*trunk/i;

/** Change the actual origin default after attachment, keeping the local tracking symref stale. */
function changedDefault(f: ReturnType<typeof parentFixture>) {
  f.config.extensions.delivery.endpoint = "push";
  f.config.guard.protected_branches = [];
  f.config.guard.allow_protected_ff = [];
  f.configure();
  const app = f.repo("app");
  app.git("push", "origin", `HEAD:${trunkRef}`);
  app.git("branch", shortBranch, app.base);
  const head = app.commit(shortBranch, "short-change");
  f.open(parentSession, "parent");
  f.open(
    childSession,
    "child",
    "push",
    "--parent",
    "parent",
    "--repo",
    "app",
    "--branch",
    shortBranch,
    "--base",
    app.base,
  );

  const bare = (...args: string[]) => f.s.git(app.bare, ...args).trim();
  bare("symbolic-ref", "HEAD", trunkRef);
  expect(app.git("symbolic-ref", "refs/remotes/origin/HEAD")).toBe("refs/remotes/origin/main");
  expect(app.git("ls-remote", "--symref", "origin", "HEAD").split("\n")[0]).toBe(`ref: ${trunkRef}\tHEAD`);
  return { app, bare, head };
}

test(
  "T05 child Guard checks the live default for explicit and upstream pushes",
  () =>
    withParentFixture((f) => {
      const { app, bare, head } = changedDefault(f);
      app.git("config", "push.default", "upstream");
      app.git("config", `branch.${shortBranch}.remote`, "origin");
      app.git("config", `branch.${shortBranch}.merge`, trunkRef);
      function guard(command: string) {
        const result = Bun.spawnSync([process.execPath, candidateCli, "guard"], {
          cwd: app.dir,
          env: f.s.env,
          stdin: Buffer.from(
            JSON.stringify({
              cwd: app.dir,
              hook_event_name: "PreToolUse",
              session_id: childSession,
              tool_name: "Bash",
              tool_input: { command },
            }),
          ),
          timeout: 12_000,
        });
        expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(0);
        const output = result.stdout.toString().trim();
        return output ? JSON.parse(output).hookSpecificOutput : undefined;
      }

      const before = bare("show-ref");
      for (const command of [`git push origin HEAD:${trunkRef}`, "git push"]) {
        const decision = guard(command);
        expect(decision?.permissionDecision, command).toBe("deny");
        expect(decision.permissionDecisionReason).toMatch(/子任务.*trunk/);
        expect(bare("show-ref")).toBe(before);
      }
      const ref = `refs/heads/${shortBranch}`;
      expect(guard(`git push origin HEAD:${ref}`)).toBeUndefined();
      app.git("push", "origin", `HEAD:${ref}`);
      expect(bare("rev-parse", ref)).toBe(head);
      expect(bare("rev-parse", trunkRef)).toBe(app.base);
    }),
  30_000,
);

test(
  "T05 child exact push refuses the live default branch without recording an authorization",
  () =>
    withParentFixture((f) => {
      const { app, bare } = changedDefault(f);
      f.completeEvidence(childSession, "child", app, shortBranch);
      const before = bare("show-ref");
      f.reject(
        protectedTrunk,
        childSession,
        "runbook",
        "create",
        "--task",
        "child",
        "--title",
        "Fixture authorization",
        "--exact",
        "--push",
        "app:trunk",
      );
      expect(bare("show-ref")).toBe(before);
    }),
  30_000,
);

test(
  "T05 child push-sync refuses the live default branch as fallback and accepts its published short branch",
  () =>
    withParentFixture((f) => {
      const { app, bare, head } = changedDefault(f);
      // The remote already contains the child commit, but the child's own branch is unpublished.
      app.git("push", "origin", `HEAD:${trunkRef}`);
      const before = bare("show-ref");
      const sync = ["push-sync", "child", "--repo", "app"];
      f.reject(protectedTrunk, childSession, ...sync);
      expect(bare("show-ref")).toBe(before);

      const ref = `refs/heads/${shortBranch}`;
      app.git("push", "origin", `HEAD:${ref}`);
      expect(f.ledger(childSession, ...sync)).toMatchObject({
        kind: "push",
        status: "pass",
        meta: { remote_ref: ref, pushed_head: head },
      });
    }),
  30_000,
);
