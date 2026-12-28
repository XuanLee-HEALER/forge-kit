import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Ledger } from "../../src/ledger/store";
import { canonicalRepoPath } from "../../src/workbench/config";
import { candidateCli, childSession, parentSession, withParentFixture } from "./parent-fixture";

test(
  "A3 original v8 schema migrates through public abandon preserving parent, events, attachments and remaining locks",
  () =>
    withParentFixture((f) => {
      const { s } = f;
      const app = f.repo("app");
      const other = f.repo("other");
      app.git("switch", "-c", "feature/child");
      const path = join(s.work, ".workbench/ledger/ledger.sqlite");
      mkdirSync(dirname(path), { recursive: true });
      const db = new Database(path);
      db.run(readFileSync(join(import.meta.dir, "../fixtures/ledger-v8.sql"), "utf8"));
      db.run("PRAGMA foreign_keys=ON");
      db.function("canonical_repo", (repo) =>
        typeof repo === "string" ? canonicalRepoPath(s.work, repo) : null,
      );
      // Use the real transaction entry points against the original v8 schema.
      // Skip only the constructor's automatic migration, so all writes use v8's CHECK.
      const old: Ledger = Object.assign(Object.create(Ledger.prototype), {
        db,
        dbPath: path,
        workbenchRoot: s.work,
      });
      try {
        const open = (
          task_id: string,
          session_id: string,
          opts: Partial<Parameters<Ledger["openTask"]>[0]> = {},
        ) =>
          old.openTask({
            task_id,
            title: task_id,
            session_id,
            endpoint: "local",
            depth: "targeted",
            ...opts,
          });
        open("parent", parentSession);
        open("child", childSession, {
          parent_task_id: "parent",
          repo: "app",
          branch: "feature/child",
          base_sha: app.base,
          head_sha: app.base,
        });
        open("other-task", "other-session", {
          repo: "other",
          branch: "main",
          base_sha: other.base,
          head_sha: other.base,
        });
        open("closed-task", "closed-session", { endpoint: "investigation" });
        old.closeTask({ task_id: "closed-task", archive: false });
        for (const id of ["child", "other-task"]) {
          s.privateFile(
            ".workbench/specs/" + id + "/scope.md",
            "Original v8 scope\n\n## Assumptions & Missing Inputs\n- NONE\n",
          );
          old.freezeSpec({ task_id: id, locked_test_globs: ["contract.ts"] });
        }
        expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 8 });
        expect(
          db.query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE name='tasks'").get()!.sql,
        ).not.toContain("ABANDONED");
        expect(() => db.run("UPDATE tasks SET status='ABANDONED' WHERE task_id='child'")).toThrow(
          /CHECK constraint/i,
        );
      } finally {
        old.closeDb();
      }

      const check = (file: string) => {
        const result = Bun.spawnSync([process.execPath, candidateCli, "guard"], {
          cwd: s.work,
          env: s.env,
          stdin: Buffer.from(
            JSON.stringify({
              hook_event_name: "PreToolUse",
              cwd: s.work,
              tool_name: "Bash",
              tool_input: { command: "printf replacement > " + file },
            }),
          ),
        });
        expect(result.exitCode).toBe(0);
        return result.stdout.toString().trim()
          ? JSON.parse(result.stdout.toString()).hookSpecificOutput
          : undefined;
      };
      const childFiles = [".workbench/specs/child/scope.md", "app/contract.ts"];
      const otherFiles = [".workbench/specs/other-task/scope.md", "other/contract.ts"];
      for (const [owner, files] of [
        ["child", childFiles],
        ["other-task", otherFiles],
      ] as const)
        for (const file of files)
          expect(check(file)).toMatchObject({
            permissionDecision: "deny",
            permissionDecisionReason: expect.stringContaining(owner),
          });
      const ids = ["parent", "child", "other-task", "closed-task"];
      const before = ids.map((id) => f.status(id));
      const reader = new Database(path, { readonly: true });
      expect(reader.query("PRAGMA user_version").get()).toEqual({ user_version: 8 });
      reader.close();
      expect(f.ledger(childSession, "abandon", "child", "--reason", "Superseded", "--json")).toMatchObject({
        task_id: "child",
        status: "ABANDONED",
      });
      const migrated = new Database(path, { readonly: true });
      expect(migrated.query("PRAGMA user_version").get()).toEqual({ user_version: 9 });
      expect(migrated.query("PRAGMA foreign_key_check").all()).toEqual([]);
      migrated.close();
      const after = ids.map((id) => f.status(id));
      expect(after[1].task).toMatchObject({ status: "ABANDONED", parent_task_id: "parent" });
      expect(after[1].events.slice(0, -1)).toEqual(before[1].events);
      expect(after[1].events.at(-1)).toMatchObject({
        event_type: "TASK_ABANDONED",
        prev_hash: before[1].task.tip_hash,
        entry_hash: after[1].task.tip_hash,
      });
      expect(after[0].task.children).toContainEqual({
        task_id: "child",
        status: "ABANDONED",
        absorbed: [],
        discarded: [],
        pending: [],
      });
      expect(after[0].events).toEqual(before[0].events);
      const { children: previousChildren, ...oldParent } = before[0].task;
      expect(previousChildren).toContainEqual(expect.objectContaining({ task_id: "child", status: "OPEN" }));
      const { children: currentChildren, ...newParent } = after[0].task;
      expect(currentChildren).toHaveLength(previousChildren.length);
      expect(newParent).toEqual(oldParent);
      expect(after.map((entry) => entry.repos)).toEqual(before.map((entry) => entry.repos));
      expect(after.slice(2)).toEqual(before.slice(2));
      expect(f.ledger(parentSession, "verify", "--json").ok).toBe(true);
      for (const file of childFiles) expect(check(file)).toBeUndefined();
      for (const file of otherFiles)
        expect(check(file)).toMatchObject({
          permissionDecision: "deny",
          permissionDecisionReason: expect.stringContaining("other-task"),
        });
      expect(f.ledger(parentSession, "abandon", "parent", "--reason", "Superseded", "--json").status).toBe(
        "ABANDONED",
      );
    }),
  30_000,
);
