import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { childSession, parentSession, withParentFixture } from "./parent-fixture";

test(
  "T03 direct child lifecycle, views and endpoint writers",
  () =>
    withParentFixture((f) => {
      const { open, ledger, call, reject, status } = f;
      open(parentSession, "parent");
      open(parentSession, "handed-off");
      open(parentSession, "closed-parent", "investigation");
      ledger(parentSession, "close", "closed-parent", "--no-archive");
      open(parentSession, "cancelled-parent");
      ledger(parentSession, "cancel", "cancelled-parent", "--reason", "Fixture retirement");
      open("", "unowned-parent");
      // Reproduce a pre-existing handoff independent of the PR and release pipeline.
      const db = new Database(join(f.s.work, ".workbench/ledger/ledger.sqlite"));
      try {
        db.query("UPDATE tasks SET status='HANDED_OFF' WHERE task_id=?").run("handed-off");
      } finally {
        db.close();
      }

      open(childSession, "local-child", "local", "--parent", "parent");
      open(childSession, "push-child", "push", "--parent", "parent");
      ledger(
        childSession,
        "open",
        "--id",
        "fat-child",
        "--title",
        "fat-child",
        "--endpoint",
        "fat",
        "--parent",
        "handed-off",
      );

      for (const [id, parent, endpoint] of [
        ["local-child", "parent", "local"],
        ["push-child", "parent", "push"],
        ["fat-child", "handed-off", "fat"],
      ]) {
        expect(status(id).task).toMatchObject({ parent_task_id: parent, endpoint, children: [] });
      }
      expect(status("parent").task).toMatchObject({
        parent_task_id: null,
        children: expect.arrayContaining([
          { task_id: "local-child", status: "OPEN", absorbed: [], discarded: [], pending: [] },
          { task_id: "push-child", status: "OPEN", absorbed: [], discarded: [], pending: [] },
        ]),
      });
      expect(status("parent").task.children).toHaveLength(2);
      expect(status("handed-off").task.children.map((c: { task_id: string }) => c.task_id)).toEqual([
        "fat-child",
      ]);
      expect(status("closed-parent").task).toMatchObject({ parent_task_id: null, children: [] });
      expect(ledger(parentSession, "show", "parent", "--json")).toEqual(status("parent"));
      const listed = ledger(parentSession, "list", "--json");
      expect(listed).toContainEqual(status("local-child").task);
      expect(listed).toContainEqual(status("parent").task);
      expect(ledger(parentSession, "status", "--json")).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ task_id: "local-child", parent_task_id: "parent" }),
        ]),
      );
      for (const args of [["list"], ["status"], ["status", "--task", "parent"], ["show", "parent"]]) {
        const result = call(parentSession, ...args);
        expect(result.code, result.err).toBe(0);
        expect(result.out).toMatch(/local-child/);
        expect(result.out).toMatch(/parent/);
      }
      ledger(
        parentSession,
        "decide",
        "parent",
        "--key",
        "compatibility",
        "--summary",
        "quicksilver decision",
      );
      expect(ledger(parentSession, "query", "--q", "quicksilver", "--json").events).toEqual([
        expect.objectContaining({ task_id: "parent" }),
      ]);

      for (const [id, parent, reason] of [
        ["self", "self", /self/i],
        ["no-parent", "missing-parent", /missing-parent/i],
        ["grandchild", "local-child", /local-child/i],
        ["late-child", "closed-parent", /closed-parent/i],
        ["cancelled-child", "cancelled-parent", /cancelled-parent/i],
        ["no-owner", "unowned-parent", /session/i],
        ["local-child", "handed-off", /local-child/i],
      ] as const) {
        reject(reason, childSession, "open", id, "--title", id, "--endpoint", "local", "--parent", parent);
      }
      expect(status("local-child").task.parent_task_id).toBe("parent");
      for (const endpoint of ["pr", "prod", "investigation", "unrecognized"]) {
        reject(
          /endpoint/i,
          childSession,
          "open",
          "denied",
          "--title",
          "denied",
          "--parent",
          "parent",
          "--endpoint",
          endpoint,
        );
      }

      for (const [entry, denied, allowed] of [
        ["set-endpoint", "pr", "push"],
        ["retarget", "prod", "fat"],
        ["reopen", "investigation", "local"],
      ]) {
        if (entry === "reopen")
          ledger(
            childSession,
            "close",
            "local-child",
            "--force-incomplete",
            "--reason",
            "Exercise reopening",
            "--no-archive",
          );
        reject(
          /endpoint/i,
          childSession,
          entry,
          "local-child",
          "--endpoint",
          denied,
          "--reason",
          "fixture test",
        );
        ledger(childSession, entry, "local-child", "--endpoint", allowed, "--reason", "fixture test");
        expect(status("local-child").task).toMatchObject({
          status: "OPEN",
          endpoint: allowed,
          parent_task_id: "parent",
        });
      }
      expect(ledger(parentSession, "verify", "--json").ok).toBe(true);
    }),
  30_000,
);

test(
  "T04 children use a real short branch with a base shared by its parent history",
  () =>
    withParentFixture((f) => {
      const { open, ledger, reject, status } = f;
      const a = f.repo("app", "trunk");
      const n = f.repo("fresh");
      a.git("branch", "main", a.base);
      a.git("branch", "master", a.base);
      a.git("branch", "feature/parent", a.base);
      const parentHead = a.commit("feature/parent", "parent-progress");
      a.git("branch", "fix/short", parentHead);
      const childHead = a.commit("fix/short", "short-progress");
      a.git("branch", "fix/diverged", a.base);
      const diverged = a.commit("fix/diverged", "diverged-progress");
      n.git("branch", "fix/short", n.base);

      open(
        parentSession,
        "parent",
        "local",
        "--repo",
        "app",
        "--branch",
        "feature/parent",
        "--base",
        a.base,
        "--head",
        parentHead,
      );
      for (const branch of ["trunk", "main", "master", "feature/parent"]) {
        reject(
          /branch/i,
          childSession,
          "open",
          "refused",
          "--title",
          "refused",
          "--endpoint",
          "local",
          "--parent",
          "parent",
          "--repo",
          "app",
          "--branch",
          branch,
        );
      }
      a.git("switch", "fix/short");
      open(childSession, "child", "local", "--parent", "parent", "--repo", "app", "--branch", "fix/short");
      expect(status("child").repos).toMatchObject([
        { repo: "app", branch: "fix/short", base_sha: parentHead, head_sha: childHead },
      ]);
      n.git("switch", "fix/short");
      ledger(childSession, "attach", "child", "--repo", "fresh", "--branch", "fix/short");
      expect(status("child").repos).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ repo: "fresh", branch: "fix/short", base_sha: n.base, head_sha: n.base }),
        ]),
      );
      reject(
        /app:fix\/short|child/i,
        parentSession,
        "attach",
        "parent",
        "--repo",
        "app",
        "--branch",
        "fix/short",
      );
      reject(
        /fresh:fix\/short|child/i,
        parentSession,
        "attach",
        "parent",
        "--repo",
        "fresh",
        "--branch",
        "fix/short",
      );
      n.git("branch", "feature/parent", n.base);
      n.git("switch", "feature/parent");
      ledger(parentSession, "attach", "parent", "--repo", "fresh", "--branch", "feature/parent");

      for (const base of ["0".repeat(40), childHead, diverged]) {
        reject(
          /base/i,
          childSession,
          "attach",
          "child",
          "--repo",
          "app",
          "--branch",
          "fix/short",
          "--base",
          base,
        );
      }
      ledger(childSession, "attach", "child", "--repo", "app", "--branch", "fix/short", "--base", parentHead);
      expect(status("child").repos.find((r: { repo: string }) => r.repo === "app")).toMatchObject({
        base_sha: parentHead,
        head_sha: childHead,
      });

      // A base on the parent's branch may still be unavailable to a different short branch.
      a.git("switch", "fix/diverged");
      reject(
        /base/i,
        childSession,
        "attach",
        "child",
        "--repo",
        "app",
        "--branch",
        "fix/diverged",
        "--base",
        parentHead,
      );
      ledger(childSession, "attach", "child", "--repo", "app", "--branch", "fix/diverged", "--base", a.base);
      expect(status("child").repos).toContainEqual(
        expect.objectContaining({
          repo: "app",
          branch: "fix/diverged",
          base_sha: a.base,
          head_sha: diverged,
        }),
      );

      // The same branch name is independently available in another Git repository.
      const other = f.repo("other");
      other.git("branch", "fix/short", other.base);
      other.git("switch", "fix/short");
      ledger(parentSession, "attach", "parent", "--repo", "other", "--branch", "fix/short");
      expect(status("parent").repos).toContainEqual(
        expect.objectContaining({ repo: "other", branch: "fix/short" }),
      );
    }),
  30_000,
);

test("S3-02 child attachment resolves local refs and rejects missing objects without remote reads", async () => {
  await withParentFixture((f) => {
    const app = f.repo("app");
    const { open, ledger, reject, status } = f;
    app.git("branch", "feature/parent", app.base);
    const parentHead = app.commit("feature/parent", "parent-progress");
    app.git("branch", "fix/short", parentHead);
    const childHead = app.commit("fix/short", "short-progress");
    open(parentSession, "parent", "local", "--repo", "app", "--branch", "feature/parent");
    open(childSession, "child", "local", "--parent", "parent");
    writeFileSync(join(f.s.bin, "git-remote-offline"), '#!/bin/sh\n: > "$PROBE_LOG"\nexit 98\n', {
      mode: 0o755,
    });
    f.s.env.GIT_ALLOW_PROTOCOL = "file:offline";
    app.git("remote", "set-url", "origin", "offline::sentinel");
    app.git("config", "remote.origin.promisor", "true");
    app.git("config", "remote.origin.partialclonefilter", "blob:none");
    const attach = ["attach", "child", "--repo", "app", "--branch", "fix/short", "--base"];
    reject(/base/i, childSession, ...attach, "0".repeat(40));
    expect(existsSync(f.s.env.PROBE_LOG)).toBe(false);
    ledger(childSession, ...attach, "refs/heads/feature/parent");
    expect(status("child").repos).toMatchObject([
      { repo: "app", branch: "fix/short", base_sha: parentHead, head_sha: childHead },
    ]);
    ledger(childSession, ...attach, app.git("rev-parse", "--short=4", parentHead));
    expect(status("child").repos).toMatchObject([
      { repo: "app", branch: "fix/short", base_sha: parentHead, head_sha: childHead },
    ]);
    expect(existsSync(f.s.env.PROBE_LOG)).toBe(false);
  });
}, 20_000);
