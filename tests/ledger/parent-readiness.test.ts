import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { childSession, parentSession, withParentFixture } from "./parent-fixture";

test(
  "T06 every unresolved direct child blocks parent readiness, cancellation and closure",
  () =>
    withParentFixture((f) => {
      const { open, ledger, reject, status, call } = f;
      const app = f.repo("app");
      app.git("branch", "feature/parent", app.base);
      const parentHead = app.commit("feature/parent", "ready-parent");
      open(
        parentSession,
        "parent",
        "local",
        "--repo",
        "app",
        "--branch",
        "feature/parent",
        "--base",
        app.base,
        "--head",
        parentHead,
      );
      f.completeEvidence(parentSession, "parent", app, "feature/parent");
      const readiness = (...args: string[]) => {
        const result = call(parentSession, "readiness", "parent", "--json", ...args);
        const view = JSON.parse(result.out) as { ready: boolean; missing: string[] };
        expect(result.code, result.err + result.out).toBe(view.ready ? 0 : 1);
        return view;
      };
      expect(readiness().ready).toBe(true);

      const other = f.repo("other");
      other.git("branch", "fix/open", other.base);
      other.commit("fix/open", "open-progress");
      open(
        childSession,
        "child-open",
        "local",
        "--parent",
        "parent",
        "--repo",
        "other",
        "--branch",
        "fix/open",
        "--base",
        other.base,
      );
      open(childSession, "child-handoff", "fat", "--parent", "parent");
      open(childSession, "child-closed", "local", "--parent", "parent");
      ledger(
        childSession,
        "close",
        "child-closed",
        "--force-incomplete",
        "--reason",
        "Historic incomplete work",
        "--no-archive",
      );
      const fresh = f.repo("fresh");
      fresh.git("branch", "fix/fresh", fresh.base);
      const freshHead = fresh.commit("fix/fresh", "fresh-progress");
      open(
        childSession,
        "child-absorb",
        "local",
        "--parent",
        "parent",
        "--repo",
        "fresh",
        "--branch",
        "fix/fresh",
        "--base",
        fresh.base,
        "--head",
        freshHead,
      );
      f.completeEvidence(childSession, "child-absorb", fresh, "fix/fresh");
      ledger(childSession, "close", "child-absorb", "--no-archive");
      // A historical FAT handoff can remain active while the parent checks readiness.
      const path = join(f.s.work, ".workbench/ledger/ledger.sqlite");
      const db = new Database(path);
      try {
        db.query("UPDATE tasks SET status='HANDED_OFF' WHERE task_id=?").run("child-handoff");
      } finally {
        db.close();
      }

      function expectChildReasons(text: string) {
        expect(text).toMatch(/child-open.*OPEN.*(?:close|cancel).*other/);
        expect(text).toMatch(/child-handoff.*HANDED_OFF.*(?:close|cancel).*task-level/);
        expect(text).toMatch(/child-closed.*CLOSED.*undisposed.*task-level/);
        expect(text).toMatch(/child-absorb.*CLOSED.*undisposed.*fresh/);
      }
      for (const args of [[], ["--repo", "app"]]) {
        const result = readiness(...args);
        expect(result.ready).toBe(false);
        expectChildReasons(result.missing.join("\n"));
      }
      const moved = app.dir + ".unavailable";
      renameSync(app.dir, moved);
      try {
        expectChildReasons(readiness("--repo", "app").missing.join("\n"));
      } finally {
        renameSync(moved, app.dir);
      }
      for (const args of [[], ["--force-incomplete", "--reason", "Test the force gate"]]) {
        expectChildReasons(
          reject(/unresolved child/i, parentSession, "close", "parent", "--no-archive", ...args),
        );
      }
      expectChildReasons(
        reject(/unresolved child/i, parentSession, "cancel", "parent", "--reason", "Test the cancel gate"),
      );
      expect(status("parent").task.status).toBe("OPEN");
      ledger(
        parentSession,
        "blocker",
        "parent",
        "open",
        "--id",
        "parent-hold",
        "--summary",
        "Independent parent hold",
      );
      ledger(childSession, "cancel", "child-open", "--reason", "Superseded");
      ledger(childSession, "resume", "child-handoff");
      ledger(childSession, "cancel", "child-handoff", "--reason", "Superseded");
      ledger(
        parentSession,
        "absorb",
        "parent",
        "--child",
        "child-closed",
        "--discard",
        "--reason",
        "Scope retired",
        "--json",
      );
      ledger(parentSession, "absorb", "parent", "--child", "child-absorb", "--json");
      const independent = readiness();
      expect(independent.ready).toBe(false);
      expect(independent.missing).toEqual([
        expect.stringMatching(/app:feature\/parent.*parent-hold/),
        expect.stringMatching(/fresh:fix\/fresh.*parent-hold/),
      ]);
      ledger(parentSession, "blocker", "parent", "close", "--id", "parent-hold", "--summary", "Resolved");
      expect(readiness().ready).toBe(true);
      expect(ledger(parentSession, "close", "parent", "--no-archive").task.status).toBe("CLOSED");
    }),
  30_000,
);

test(
  "T06 a historical investigation parent with no mounts cannot skip unresolved children",
  () =>
    withParentFixture((f) => {
      f.open(parentSession, "parent", "investigation");
      f.open(childSession, "child-open", "local", "--parent", "parent");
      const result = f.call(parentSession, "readiness", "parent", "--json");
      expect(result.code, result.err + result.out).toBe(1);
      expect(JSON.parse(result.out).missing).toContainEqual(
        expect.stringMatching(/child-open.*OPEN.*task-level/),
      );
      f.reject(/child-open.*OPEN/, parentSession, "close", "parent", "--no-archive");
      f.ledger(childSession, "cancel", "child-open", "--reason", "Resolve investigation dependency");
      expect(f.ledger(parentSession, "close", "parent", "--no-archive").task.status).toBe("CLOSED");
    }),
  30_000,
);

test(
  "T06 a releasable handed-off parent cannot close through release complete while a child is open",
  () =>
    withParentFixture((f) => {
      f.config.extensions.delivery.endpoint = "pr";
      f.configure();
      const app = f.repo("app");
      app.git("branch", "feature/parent", app.base);
      const head = app.commit("feature/parent", "release-parent");
      app.git("remote", "set-url", "origin", "https://github.com/fixture/app.git");
      app.git("remote", "set-url", "--push", "origin", app.bare);
      const live = {
        url: "https://github.com/fixture/app/pull/1",
        state: "OPEN",
        headRefName: "feature/parent",
        baseRefName: "main",
        headRefOid: head,
        isCrossRepository: false,
        headRepository: { name: "app" },
        headRepositoryOwner: { login: "fixture" },
      };
      const pr = join(f.s.root, "pr.json");
      writeFileSync(pr, JSON.stringify(live));
      writeFileSync(
        join(f.s.bin, "gh"),
        `#!/usr/bin/env bun
const [group, subcommand] = process.argv.slice(2);
if (group === "pr" && subcommand === "view") console.log(await Bun.file(${JSON.stringify(pr)}).text());
else if (group === "pr" && subcommand === "checks") console.log('[{"name":"fixture-ci","bucket":"pass"}]');
else if (group === "pr" && subcommand === "list") console.log("[]");
else process.exit(2);
`,
        { mode: 0o755 },
      );
      f.open(
        parentSession,
        "parent",
        "pr",
        "--repo",
        "app",
        "--branch",
        "feature/parent",
        "--base",
        app.base,
        "--head",
        head,
      );
      f.completeEvidence(parentSession, "parent", app, "feature/parent");
      f.ledger(
        parentSession,
        "pr-sync",
        "parent",
        "--repo",
        "app",
        "--branch",
        "feature/parent",
        "--pr",
        "1",
      );
      f.ledger(parentSession, "handoff", "parent");
      const { release_id } = f.ledger(
        parentSession,
        "release",
        "create",
        "--tasks",
        "parent",
        "--title",
        "Fixture release",
      );
      app.git("switch", "main");
      app.git("merge", "--ff-only", "feature/parent");
      app.git("push", "origin", "main");
      writeFileSync(pr, JSON.stringify({ ...live, state: "MERGED" }));
      expect(f.ledger(parentSession, "release", "verify", release_id)).toMatchObject({ ok: true });
      f.open(childSession, "child-open", "local", "--parent", "parent");
      f.reject(/child-open.*OPEN/, parentSession, "release", "complete", release_id);
      expect(f.status("parent").task.status).toBe("HANDED_OFF");
      const readiness = f.call(parentSession, "readiness", "parent", "--repo", "app", "--json");
      expect(readiness.code, readiness.err + readiness.out).toBe(1);
      expect(JSON.parse(readiness.out).missing).toContainEqual(expect.stringMatching(/child-open.*OPEN/));
      f.ledger(childSession, "cancel", "child-open", "--reason", "Cancelled before release");
      expect(f.ledger(parentSession, "release", "complete", release_id)).toMatchObject({
        ok: true,
        status: "COMPLETED",
      });
      expect(f.status("parent").task.status).toBe("CLOSED");
    }),
  30_000,
);
