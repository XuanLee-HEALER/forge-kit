import { expect, test } from "bun:test";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { snapshot } from "../helpers/ledger-snapshot";
import { memoryFixture } from "./memory-fixture";
import { type parentFixture, parentSession, withParentFixture } from "./parent-fixture";

const id = "read-only-live-head";
const branch = "topic/live-head";
const timeout = 45_000;
type Fixture = ReturnType<typeof parentFixture>;

function queryWithoutGit(f: Fixture) {
  const m = memoryFixture(f);
  const before = snapshot(f.s.work);
  const cache = m.cache(id);
  const git = join(f.s.bin, "git");
  const marker = join(f.s.root, "unexpected-git-call");
  writeFileSync(git, '#!/bin/sh\n: > "$UNEXPECTED_GIT_CALL"\nexit 91\n', { mode: 0o755 });
  f.s.env.UNEXPECTED_GIT_CALL = marker;
  try {
    const result = m.query(id);
    expect(existsSync(marker)).toBe(false);
    expect(snapshot(f.s.work)).toEqual(before);
    expect(m.cache(id)).toEqual(cache);
    return result;
  } finally {
    rmSync(git);
  }
}

function attach(f: Fixture, base: string, head: string, ...options: string[]) {
  f.open(parentSession, id);
  f.ledger(
    parentSession,
    "attach",
    id,
    "--repo",
    "app",
    "--branch",
    branch,
    "--base",
    base,
    "--head",
    head,
    ...options,
  );
}

test(
  "memory resolves packed and overriding loose refs without running Git, then degrades on detached HEAD",
  () =>
    withParentFixture((f) => {
      const app = f.repo("app");
      app.git("switch", "-c", branch);
      const head = app.commit(branch, "bound-head");
      attach(f, app.base, head);
      app.git("pack-refs", "--all", "--prune");
      expect(existsSync(join(app.dir, ".git", "refs", "heads", branch))).toBe(false);
      expect(queryWithoutGit(f).repos).toMatchObject([{ head_sha: head, live_head_sha: head }]);

      const next = app.commit(branch, "loose-override");
      const looseRef = join(app.dir, ".git", "refs", "heads", branch);
      expect(existsSync(looseRef)).toBe(true);
      expect(queryWithoutGit(f).repos).toMatchObject([{ head_sha: head, live_head_sha: next }]);

      // A malformed loose ref cannot attest a live head or fall back to the older packed value.
      writeFileSync(looseRef, "unavailable head\n");
      expect(queryWithoutGit(f).repos).toMatchObject([{ head_sha: head, live_head_sha: null }]);
      writeFileSync(looseRef, next + "\n");

      app.git("switch", "--detach", next);
      expect(app.branchHead(branch)).toBe(next);
      expect(queryWithoutGit(f).repos).toMatchObject([{ head_sha: head, live_head_sha: null }]);
    }),
  timeout,
);

test(
  "memory follows the registered linked worktree and degrades when its checkout is unavailable",
  () =>
    withParentFixture((f) => {
      const app = f.repo("app");
      const checkout = join(f.s.root, "linked checkout");
      const moved = join(f.s.root, "moved checkout");
      app.git("worktree", "add", "-b", branch, checkout, "main");
      f.s.git(checkout, "commit", "--allow-empty", "-m", "Bound linked head");
      const head = app.branchHead(branch);
      attach(f, app.base, head, "--worktree", checkout);
      f.ledger(parentSession, "relay", id, "--summary", "Linked checkout relay", "--next", "Continue work");
      app.git("pack-refs", "--all", "--prune");
      const initial = queryWithoutGit(f);
      expect(initial.repos).toMatchObject([{ head_sha: head, live_head_sha: head }]);
      expect(initial.relay).toMatchObject({ stale: false, stale_reasons: [] });

      app.git("worktree", "move", checkout, moved);
      f.s.git(moved, "commit", "--allow-empty", "-m", "Advanced linked head");
      const next = app.branchHead(branch);
      const advanced = queryWithoutGit(f);
      expect(advanced.repos).toMatchObject([{ head_sha: head, live_head_sha: next }]);
      expect(advanced.relay.stale).toBe(true);
      expect(advanced.markdown).toContain("[STALE]");

      app.git("worktree", "remove", moved);
      expect(app.branchHead(branch)).toBe(next);
      const unavailable = queryWithoutGit(f);
      expect(unavailable.repos).toMatchObject([{ head_sha: head, live_head_sha: null }]);
      expect(unavailable.relay).toMatchObject({ stale: false, stale_reasons: [] });
    }),
  timeout,
);
