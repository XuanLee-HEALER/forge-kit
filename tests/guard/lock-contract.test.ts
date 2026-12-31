import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  readFileSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { GUARD_BUDGET_MS } from "../../src/guard/budget";
import { checkSpecAndTestLocks } from "../../src/guard/spec-lock";
import type { CodexHookInput } from "../../src/hook-protocol/hook-io";
import { confirmSpecFromPrompt } from "../../src/ledger/spec/spec";
import { Ledger } from "../../src/ledger/store";
import { loadWorkbenchConfig } from "../../src/workbench/config";
import { kit, sandbox, type Sandbox } from "../helpers/sandbox";
import { lockedPath, lockTask, openFrozen, prepareRepo, runsPath, shellInput } from "./lock-load-fixture";

function publicGuard(s: Sandbox, input: CodexHookInput) {
  const result = Bun.spawnSync([process.execPath, join(kit, "src/bin/cli.ts"), "guard"], {
    cwd: s.work,
    env: s.env,
    stdin: Buffer.from(JSON.stringify(input)),
    timeout: 12_000,
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  const output = result.stdout.toString().trim();
  return output ? JSON.parse(output).hookSpecificOutput : undefined;
}

function refused(s: Sandbox, command: string, reason: string) {
  expect(publicGuard(s, shellInput(s, command)), command).toMatchObject({
    permissionDecision: "deny",
    permissionDecisionReason: expect.stringContaining(reason),
  });
}

function allowed(s: Sandbox, command: string) {
  expect(publicGuard(s, shellInput(s, command))).toBeUndefined();
  s.ok(["bash", "-c", command]);
}

function specPath(name: string, task = lockTask) {
  return ".workbench/specs/" + task + "/" + name + ".md";
}

test("G1 multiple tasks, exact runs targets, multi-target writes and abandonment", () => {
  const s = sandbox();
  try {
    const repo = prepareRepo(s, 3);
    const other = "other-fixture";
    const otherOnly = "app/tests/case-002.txt";
    const ledger = new Ledger(s.work);
    try {
      openFrozen(s, ledger, lockTask, "fixture", ["tests/case-000.txt", "tests/case-001.txt"]);
      s.git(repo, "switch", "-c", "sibling");
      openFrozen(s, ledger, other, "sibling", ["tests/case-001.txt", "tests/case-002.txt"], null);
    } finally {
      ledger.closeDb();
    }
    const snapshot = () => {
      using db = new Database(join(s.work, ".workbench/ledger/ledger.sqlite"), { readonly: true });
      return {
        task: db.query("SELECT * FROM tasks WHERE task_id=?").get(other),
        events: db.query("SELECT * FROM events WHERE task_id=? ORDER BY seq").all(other),
      };
    };
    const before = snapshot();
    expect(
      publicGuard(s, {
        hook_event_name: "PreToolUse",
        cwd: s.work,
        tool_name: "apply_patch",
        tool_input: {
          patch:
            "*** Begin Patch\n*** Update File: " +
            specPath("ssot") +
            "\n@@\n-Fixture\n+changed\n*** End Patch",
        },
      }),
    ).toMatchObject({
      permissionDecision: "deny",
      permissionDecisionReason: expect.stringContaining(lockTask),
    });
    refused(s, "printf changed > " + lockedPath, lockTask);
    refused(s, "rm -rf app/tests", lockTask);
    refused(s, "rm -rf .workbench/specs/" + lockTask, lockTask);
    refused(s, "printf changed > " + runsPath + "; printf changed > " + lockedPath, lockTask);
    expect(s.read(runsPath)).toBe("original");
    expect(s.read(lockedPath)).toBe("original");
    symlinkSync(join(s.work, lockedPath), join(s.work, ".workbench/runs/fixture/alias"));
    refused(s, "printf changed > .workbench/runs/fixture/alias", lockTask);
    const runsCheckout = ".workbench/runs/fixture/checkout";
    s.git(repo, "worktree", "add", "-b", "runs-branch", join(s.work, runsCheckout));
    const runsLedger = new Ledger(s.work);
    try {
      openFrozen(
        s,
        runsLedger,
        "runs-fixture",
        "runs-branch",
        ["tests/case-002.txt"],
        join(s.work, runsCheckout),
      );
    } finally {
      runsLedger.closeDb();
    }
    refused(s, "printf changed > " + runsCheckout + "/tests/case-002.txt", "runs-fixture");
    refused(s, "rm -rf " + runsCheckout + "/tests", "runs-fixture");
    for (const path of [runsPath, "app/source.ts", ".workbench/specs/" + lockTask + "/notes.txt"]) {
      allowed(s, "printf changed > " + path);
      expect(s.read(path)).toBe("changed");
    }
    allowed(s, "rm app/source.ts");
    const outcome = s.run([
      process.execPath,
      join(kit, "src/bin/cli.ts"),
      "ledger",
      "abandon",
      lockTask,
      "--reason",
      "fixture",
    ]);
    expect(outcome.code, outcome.err).toBe(0);
    allowed(s, "printf changed > " + lockedPath);
    allowed(s, "printf changed > " + specPath("ssot"));
    refused(s, "printf changed > app/tests/case-001.txt", other);
    refused(s, "printf changed > " + otherOnly, other);
    refused(s, "printf changed > " + runsCheckout + "/tests/case-002.txt", "runs-fixture");
    expect(snapshot()).toEqual(before);
  } finally {
    s.cleanup();
  }
}, 30_000);

test("G2 all amendment scopes and latest freeze have the original physical lock semantics", () => {
  const s = sandbox();
  try {
    prepareRepo(s, 1);
    const ledger = new Ledger(s.work);
    try {
      openFrozen(s, ledger);
      const cfg = loadWorkbenchConfig(s.work);
      const targets = [
        specPath("ssot"),
        specPath("tech-spec"),
        specPath("test-spec"),
        specPath("addendum"),
        lockedPath,
      ];
      const check = (expected: boolean[]) =>
        expect(
          targets.map(
            (path) =>
              checkSpecAndTestLocks(s.work, shellInput(s, "printf changed > " + path), cfg)?.includes(
                lockTask,
              ) ?? false,
          ),
        ).toEqual(expected);
      const all = [true, true, true, true, true];
      check(all);
      const cases = [
        ["tech_spec", [true, false, true, true, true]],
        ["addendum", [true, false, false, false, true]],
        ["test_spec", [true, true, false, true, false]],
        ["requirement", [false, false, false, true, true]],
        ["invariant", [false, false, false, true, false]],
      ] as const;
      for (const [scope, expected] of cases) {
        ledger.amendSpec({ task_id: lockTask, scope, reason: "fixture" });
        check([...expected]);
        if (scope === "requirement" || scope === "invariant")
          confirmSpecFromPrompt(ledger, lockTask, "fixture");
        ledger.freezeSpec({ task_id: lockTask });
        check(all);
      }
      ledger.amendSpec({ task_id: lockTask, scope: "test_spec", reason: "fixture" });
      ledger.amendSpec({ task_id: lockTask, scope: "tech_spec", reason: "fixture" });
      check([true, false, false, true, false]);
    } finally {
      ledger.closeDb();
    }
  } finally {
    s.cleanup();
  }
});

test("G3 real committed WAL, read-only connections and corrupt-ledger fail-closed recovery", () => {
  const s = sandbox();
  try {
    prepareRepo(s, 1);
    const ledger = new Ledger(s.work);
    const path = ledger.dbPath;
    const cfg = loadWorkbenchConfig(s.work);
    const check = (target: string) =>
      checkSpecAndTestLocks(s.work, shellInput(s, "printf changed > " + target), cfg);
    try {
      ledger.db.run("PRAGMA wal_autocheckpoint=0");
      ledger.db.run("PRAGMA wal_checkpoint(TRUNCATE)");
      openFrozen(s, ledger);
      expect(readFileSync(path + "-wal").byteLength).toBeGreaterThan(0);
      const originalClose = Database.prototype.close;
      const readonly: boolean[] = [];
      const probe = spyOn(Database.prototype, "close").mockImplementation(function (this: Database) {
        try {
          if (this.filename === path) {
            let isReadonly = false;
            try {
              this.query("UPDATE tasks SET title=title WHERE 0").run();
            } catch (error) {
              isReadonly = (error as { code?: string }).code?.startsWith("SQLITE_READONLY") ?? false;
            }
            readonly.push(isReadonly);
            expect(this.inTransaction).toBe(false);
          }
        } finally {
          originalClose.call(this);
        }
      });
      const rows = () => ledger.db.query("SELECT * FROM events ORDER BY task_id,seq").all();
      const before = rows();
      const schema = ledger.db.query("PRAGMA user_version").get();
      try {
        expect(check(lockedPath)).toContain(lockTask);
        expect(check(runsPath)).toBeNull();
        expect(readonly.length).toBeGreaterThan(0);
        expect(readonly.every(Boolean)).toBe(true);
        expect(rows()).toEqual(before);
        expect(ledger.db.query("PRAGMA user_version").get()).toEqual(schema);
      } finally {
        probe.mockRestore();
      }
      ledger.amendSpec({ task_id: lockTask, scope: "test_spec", reason: "fixture" });
      expect(check(lockedPath)).toBeNull();
      ledger.freezeSpec({ task_id: lockTask });
      expect(check(lockedPath)).toContain(lockTask);
    } finally {
      ledger.closeDb();
    }
    expect(!existsSync(path + "-wal") || readFileSync(path + "-wal").byteLength === 0).toBe(true);
    chmodSync(path, 0o400);
    try {
      expect(check(lockedPath)).toContain(lockTask);
    } finally {
      chmodSync(path, 0o600);
    }
    refused(s, "printf changed > " + lockedPath, lockTask);
    renameSync(path, path + ".saved");
    try {
      writeFileSync(path, "broken ledger");
      refused(s, "printf changed > " + lockedPath, "fail-closed");
    } finally {
      renameSync(path + ".saved", path);
    }
    allowed(s, "printf recovered > " + runsPath);
    refused(s, "printf changed > " + lockedPath, lockTask);
    expect(GUARD_BUDGET_MS).toBe(7000);
  } finally {
    s.cleanup();
  }
});

test("G2 unbound registered branch lock, independent bound checkout and registry failure", () => {
  const s = sandbox();
  try {
    // Open before the repository exists to exercise a genuine unbound attachment.
    const ledger = new Ledger(s.work);
    let repo: string;
    try {
      ledger.openTask({
        task_id: lockTask,
        title: lockTask,
        workflow_version: "0.4",
        endpoint: "local",
        depth: "full",
        repo: "app",
        branch: "fixture",
      });
      expect(ledger.getTaskRepos(lockTask)[0].worktree).toBeNull();
      repo = prepareRepo(s, 2);
      for (const name of ["ssot", "tech-spec", "test-spec"])
        s.privateFile(specPath(name), "Fixture\n\n## Assumptions & Missing Inputs\n- NONE\n");
      confirmSpecFromPrompt(ledger, lockTask, "fixture");
      ledger.freezeSpec({ task_id: lockTask, locked_test_globs: ["tests/case-000.txt"] });
    } finally {
      ledger.closeDb();
    }
    s.git(repo, "switch", "-c", "sibling");
    const linked = "app.worktrees/linked";
    const different = "app.worktrees/different";
    s.git(repo, "worktree", "add", join(s.work, linked), "fixture");
    s.git(repo, "worktree", "add", "-b", "different", join(s.work, different), "sibling");
    const same = linked + "/tests/case-000.txt";
    const other = different + "/tests/case-000.txt";
    refused(s, "printf changed > " + same, lockTask);
    refused(s, "rm -rf " + linked + "/tests", lockTask);
    allowed(s, "printf changed > " + other);
    expect(s.read(other)).toBe("changed");
    const second = new Ledger(s.work);
    try {
      openFrozen(s, second, "bound-other", "different", ["tests/case-001.txt"], join(s.work, different));
    } finally {
      second.closeDb();
    }
    allowed(s, "printf independent > " + other);
    refused(s, "printf changed > " + different + "/tests/case-001.txt", "bound-other");

    const moved = "registered-checkout";
    s.git(repo, "worktree", "move", join(s.work, linked), join(s.work, moved));
    refused(s, "rm -rf " + moved + "/tests", lockTask);
    const git = s.ok(["sh", "-c", "command -v git"]).trim();
    const stub = join(s.bin, "git");
    writeFileSync(
      stub,
      '#!/bin/sh\nfor arg do\n  [ "$arg" = worktree ] && exit 2\ndone\nexec ' +
        JSON.stringify(git) +
        ' "$@"\n',
    );
    chmodSync(stub, 0o755);
    try {
      refused(s, "rm -rf " + moved + "/tests", "fail-closed");
    } finally {
      unlinkSync(stub);
    }
    refused(s, "rm -rf " + moved + "/tests", lockTask);
  } finally {
    s.cleanup();
  }
});

test("G2 lightweight scope, absent freeze and historical handed-off lock states", () => {
  const s = sandbox();
  try {
    const repo = prepareRepo(s, 1);
    const cfg = loadWorkbenchConfig(s.work);
    expect(checkSpecAndTestLocks(s.work, shellInput(s, "printf changed > " + lockedPath), cfg)).toBeNull();
    const ledger = new Ledger(s.work);
    const check = (target: string) =>
      checkSpecAndTestLocks(s.work, shellInput(s, "printf changed > " + target), cfg);
    try {
      ledger.openTask({
        task_id: lockTask,
        title: lockTask,
        workflow_version: "0.5",
        endpoint: "local",
        depth: "targeted",
        repo: "app",
        branch: "fixture",
        worktree: repo,
      });
      s.privateFile(specPath("scope"), "Fixture\n\n## Assumptions & Missing Inputs\n- NONE\n");
      expect(check(specPath("scope"))).toBeNull();
      expect(check(lockedPath)).toBeNull();
      ledger.freezeSpec({ task_id: lockTask, locked_test_globs: ["tests/*.txt"] });
      expect(check(specPath("scope"))).toContain(lockTask);
      expect(check(lockedPath)).toContain(lockTask);
      // Reproduce historical handed-off metadata as in the parent-task compatibility fixture.
      ledger.db.query("UPDATE tasks SET status='HANDED_OFF' WHERE task_id=?").run(lockTask);
      expect(check(specPath("scope"))).toContain(lockTask);
      expect(check(lockedPath)).toContain(lockTask);
      ledger.db.query("UPDATE tasks SET status='OPEN' WHERE task_id=?").run(lockTask);
      ledger.amendSpec({ task_id: lockTask, scope: "requirement", reason: "fixture" });
      expect(check(specPath("scope"))).toBeNull();
      expect(check(lockedPath)).toContain(lockTask);
      ledger.db.query("UPDATE tasks SET status='HANDED_OFF' WHERE task_id=?").run(lockTask);
      expect(check(specPath("scope"))).toBeNull();
      expect(check(lockedPath)).toContain(lockTask);
      ledger.db.query("UPDATE tasks SET status='OPEN' WHERE task_id=?").run(lockTask);
      ledger.freezeSpec({ task_id: lockTask });
      ledger.amendSpec({ task_id: lockTask, scope: "invariant", reason: "fixture" });
      expect(check(specPath("scope"))).toBeNull();
      expect(check(lockedPath)).toBeNull();
    } finally {
      ledger.closeDb();
    }
  } finally {
    s.cleanup();
  }
});
