import { expect, test } from "bun:test";
import { snapshot } from "../helpers/ledger-snapshot";
import { childSession, type parentFixture, parentSession, withParentFixture } from "../ledger/parent-fixture";
import { deny, guard, recordGit } from "./default-branch-fixture";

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
  "T02 child Guard observes local default changes for explicit and upstream pushes",
  () =>
    withParentFixture((f) => {
      const { app, bare, head } = changedDefault(f);
      app.git("config", "push.default", "upstream");
      app.git("config", `branch.${shortBranch}.remote`, "origin");
      app.git("config", `branch.${shortBranch}.merge`, trunkRef);
      const git = recordGit(f, { "*": { exit: 1 } });
      const before = bare("show-ref");
      const commands = [`git push origin HEAD:${trunkRef}`, "git push"];
      for (const command of commands) expect(guard(f, app, command).decision, command).toBeUndefined();
      git.expectLocal();
      app.git("fetch", "origin");
      app.git("remote", "set-head", "origin", "-a");
      expect(app.git("symbolic-ref", "refs/remotes/origin/HEAD")).toBe("refs/remotes/origin/trunk");
      git.reset();
      for (const command of commands) {
        deny(guard(f, app, command), /子任务.*trunk/);
        expect(bare("show-ref")).toBe(before);
      }
      git.expectLocal();
      const ref = `refs/heads/${shortBranch}`;
      expect(guard(f, app, `git push origin HEAD:${ref}`).decision).toBeUndefined();
      git.expectLocal();
      app.git("push", "origin", `HEAD:${ref}`);
      expect(bare("rev-parse", ref)).toBe(head);
      expect(bare("rev-parse", trunkRef)).toBe(app.base);
    }),
  30_000,
);

test(
  "T02 child exact push refuses the refreshed local default before recording an authorization",
  () =>
    withParentFixture((f) => {
      const { app, bare } = changedDefault(f);
      app.git("fetch", "origin");
      app.git("remote", "set-head", "origin", "-a");
      app.git("push", "origin", `${app.base}:refs/heads/${shortBranch}`);
      f.completeEvidence(childSession, "child", app, shortBranch);
      const git = recordGit(f, { "*": { exit: 1 } });
      const before = bare("show-ref");
      const book = ["runbook", "create", "--task", "child", "--title", "Fixture authorization", "--exact"];
      f.reject(protectedTrunk, childSession, ...book, "--push", "app:trunk");
      expect(bare("show-ref")).toBe(before);
      expect(f.ledger(childSession, ...book, "--push", `app:${shortBranch}`)).toMatchObject({
        status: "PENDING",
      });
      expect(bare("show-ref")).toBe(before);
      expect(git.defaultCalls()).toEqual([]);
    }),
  30_000,
);

test(
  "T03 child push-sync refuses an unpublished short branch and accepts its real published SHA",
  () =>
    withParentFixture((f) => {
      const { app, bare, head } = changedDefault(f);
      // The remote already contains the child commit, but the child's own branch is unpublished.
      app.git("push", "origin", `HEAD:${trunkRef}`);
      app.git("fetch", "origin");
      app.git("remote", "set-head", "origin", "-a");
      app.git("update-ref", `refs/remotes/origin/${shortBranch}`, head);
      const git = recordGit(f);
      const before = bare("show-ref");
      const sync = ["push-sync", "child", "--repo", "app"];
      const ledgerBefore = snapshot(f.s.work);
      f.reject(protectedTrunk, childSession, ...sync);
      expect(snapshot(f.s.work)).toEqual(ledgerBefore);
      expect(bare("show-ref")).toBe(before);

      const ref = `refs/heads/${shortBranch}`;
      app.git("push", "origin", `HEAD:${ref}`);
      expect(bare("rev-parse", ref)).toBe(head);
      expect(bare("rev-parse", trunkRef)).toBe(head);
      git.reset();
      expect(f.ledger(childSession, ...sync)).toMatchObject({
        kind: "push",
        status: "pass",
        meta: { remote_ref: ref, pushed_head: head },
      });
      expect(git.remoteCalls().some((argv) => argv.includes(ref))).toBe(true);
      expect(git.defaultCalls()).toEqual([]);
    }),
  30_000,
);
