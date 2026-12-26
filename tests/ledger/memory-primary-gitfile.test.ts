import { expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { snapshot } from "../helpers/ledger-snapshot";
import { memoryFixture } from "./memory-fixture";
import { parentSession, type parentFixture, withParentFixture } from "./parent-fixture";

const id = "gitfile-live-head";
const branch = "topic/gitfile";
const summary = "Previous checkout summary";
const next = "Previous checkout action";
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

for (const kind of ["initialized submodule", "separate Git directory"] as const) {
  test(
    `memory resolves a primary gitfile checkout (${kind}) without invoking Git`,
    () =>
      withParentFixture((f) => {
        const { s } = f;
        const app = join(s.work, "app");
        if (kind === "initialized submodule") {
          const source = f.repo("other");
          s.git(s.work, "init", "-b", "main");
          s.git(s.work, "-c", "protocol.file.allow=always", "submodule", "add", source.bare, "app");
        } else {
          f.repo("app");
          s.git(app, "init", "--separate-git-dir", join(s.root, "separate metadata"));
        }
        const marker = join(app, ".git");
        expect(lstatSync(marker).isFile()).toBe(true);
        const git = (...args: string[]) => s.git(app, ...args).trim();
        git("config", "user.name", "Gitfile fixture");
        git("config", "user.email", "fixture@example.invalid");
        const base = git("rev-parse", "HEAD");
        git("switch", "-c", branch);
        git("commit", "--allow-empty", "-m", "Bound head");
        const head = git("rev-parse", "HEAD");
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
        );
        f.ledger(parentSession, "relay", id, "--summary", summary, "--next", next);

        const initial = queryWithoutGit(f);
        expect(initial.repos).toMatchObject([{ head_sha: head, live_head_sha: head }]);
        expect(initial.relay).toMatchObject({
          repos: [{ repo: "app", branch, head }],
          stale: false,
          stale_reasons: [],
        });
        expect(initial.markdown).toContain(summary);
        expect(initial.markdown).toContain(next);

        git("commit", "--allow-empty", "-m", "Unregistered head");
        const advancedHead = git("rev-parse", "HEAD");
        expect(advancedHead).not.toBe(head);
        const advanced = queryWithoutGit(f);
        expect(advanced.repos).toMatchObject([{ head_sha: head, live_head_sha: advancedHead }]);
        const { stale, stale_reasons, ...recorded } = advanced.relay;
        expect(stale).toBe(true);
        expect(stale_reasons).toHaveLength(1);
        expect(stale_reasons[0]).toMatch(/live.*head/i);
        expect({ ...recorded, stale: false, stale_reasons: [] }).toEqual(initial.relay);
        expect(advanced.markdown).toContain(advancedHead);
        expect(advanced.markdown).toContain("[STALE]");
        expect(advanced.markdown).not.toContain(summary);
        expect(advanced.markdown).not.toContain(next);

        // The recorded binding alone still agrees with the Relay when the gitfile is unavailable.
        const missing = marker + ".missing";
        renameSync(marker, missing);
        try {
          const assertUnavailable = () => {
            const unavailable = queryWithoutGit(f);
            expect(unavailable.repos).toMatchObject([{ head_sha: head, live_head_sha: null }]);
            expect(unavailable.relay).toEqual(initial.relay);
          };
          assertUnavailable();
          writeFileSync(marker, "invalid gitfile\n");
          assertUnavailable();
          rmSync(marker);
          const directory = resolve(app, readFileSync(missing, "utf8").trimEnd().slice("gitdir: ".length));
          const alias = join(realpathSync(s.root), "metadata alias");
          symlinkSync(realpathSync(directory), alias);
          writeFileSync(marker, `gitdir: ${alias}\n`);
          assertUnavailable();
        } finally {
          rmSync(marker, { force: true });
          renameSync(missing, marker);
        }
        expect(queryWithoutGit(f)).toEqual(advanced);
      }),
    45_000,
  );
}

test(
  "memory follows a registered linked checkout with a separate common Git directory",
  () =>
    withParentFixture((f) => {
      const app = f.repo("app");
      app.git("init", "--separate-git-dir", join(f.s.root, "separate metadata"));
      const checkout = join(f.s.root, "linked checkout");
      const moved = join(f.s.root, "moved checkout");
      app.git("worktree", "add", "-b", branch, checkout, "main");
      f.s.git(checkout, "commit", "--allow-empty", "-m", "Bound linked head");
      const head = app.branchHead(branch);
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
        app.base,
        "--head",
        head,
        "--worktree",
        checkout,
      );
      f.ledger(parentSession, "relay", id, "--summary", summary, "--next", next);
      const initial = queryWithoutGit(f);
      expect(initial.repos).toMatchObject([{ head_sha: head, live_head_sha: head }]);
      expect(initial.relay).toMatchObject({ stale: false, stale_reasons: [] });

      app.git("worktree", "move", checkout, moved);
      f.s.git(moved, "commit", "--allow-empty", "-m", "Advanced linked head");
      const advancedHead = app.branchHead(branch);
      const advanced = queryWithoutGit(f);
      expect(advanced.repos).toMatchObject([{ head_sha: head, live_head_sha: advancedHead }]);
      expect(advanced.relay.stale).toBe(true);
      expect(advanced.markdown).toContain("[STALE]");
      expect(advanced.markdown).not.toContain(next);

      app.git("worktree", "remove", moved);
      const unavailable = queryWithoutGit(f);
      expect(unavailable.repos).toMatchObject([{ head_sha: head, live_head_sha: null }]);
      expect(unavailable.relay).toEqual(initial.relay);
    }),
  45_000,
);
