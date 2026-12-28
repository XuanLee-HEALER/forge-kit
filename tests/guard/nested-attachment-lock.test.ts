import { expect, test } from "bun:test";
import { renameSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { confirmSpecFromPrompt } from "../../src/ledger/spec/spec";
import { Ledger } from "../../src/ledger/store";
import { kit, sandbox, type Sandbox } from "../helpers/sandbox";
import { lockTask, prepareRepo, runsPath, shellInput } from "./lock-load-fixture";

const nested = "app/contracts";
const member = nested + "/check.ts";
const spec = ".workbench/specs/" + lockTask + "/test-spec.md";

function guard(s: Sandbox, command: string) {
  const result = Bun.spawnSync([process.execPath, join(kit, "src/bin/cli.ts"), "guard"], {
    cwd: s.work,
    env: s.env,
    stdin: Buffer.from(JSON.stringify(shellInput(s, command))),
    timeout: 12_000,
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  const output = result.stdout.toString().trim();
  return output ? JSON.parse(output).hookSpecificOutput : undefined;
}

function denied(s: Sandbox, command: string, reason: string) {
  expect(guard(s, command)).toMatchObject({
    permissionDecision: "deny",
    permissionDecisionReason: expect.stringContaining(reason),
  });
}

function allowed(s: Sandbox, command: string) {
  expect(guard(s, command)).toBeUndefined();
  s.ok(["bash", "-c", command]);
}

test("G2 parent repository refreeze preserves physical locks after nested attachment removal", () => {
  const s = sandbox();
  try {
    const parent = prepareRepo(s, 1);
    const child = join(s.work, nested);
    const configPath = ".workbench/workbench.yaml";
    const config = parse(s.read(configPath));
    s.privateFile(configPath, stringify({ ...config, repos: ["app", nested] }));
    s.privateFile(member, "original");
    s.git(child, "init", "-b", "fixture");
    s.git(child, "add", "check.ts");
    s.git(
      child,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-m",
      "Fixture",
    );

    const ledger = new Ledger(s.work);
    try {
      ledger.openTask({
        task_id: lockTask,
        title: lockTask,
        workflow_version: "0.4",
        endpoint: "local",
        depth: "full",
        repo: nested,
        branch: "fixture",
        worktree: child,
        head_sha: s.git(child, "rev-parse", "HEAD").trim(),
        base_sha: s.git(child, "rev-parse", "HEAD").trim(),
      });
      for (const name of ["ssot", "tech-spec", "test-spec"]) {
        s.privateFile(
          ".workbench/specs/" + lockTask + "/" + name + ".md",
          "Fixture\n\n## Assumptions & Missing Inputs\n- NONE\n",
        );
      }
      confirmSpecFromPrompt(ledger, lockTask, "fixture");
      ledger.freezeSpec({ task_id: lockTask, locked_test_globs: ["check.ts"] });
      denied(s, "printf changed > " + member, lockTask);
      denied(s, "printf changed > " + spec, lockTask);

      ledger.amendSpec({ task_id: lockTask, scope: "test_spec", reason: "fixture ownership change" });
      ledger.detachRepo({ task_id: lockTask, repo: nested, branch: "fixture" });
      // The same path is now tracked by the parent checkout, while nested history survives.
      renameSync(join(child, ".git"), join(s.root, "old-nested.git"));
      s.git(parent, "add", "contracts/check.ts");
      s.git(
        parent,
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "-m",
        "Adopt contract",
      );
      ledger.attachRepo({ task_id: lockTask, repo: "app", branch: "fixture", worktree: parent });
      expect(ledger.getTaskRepos(lockTask).map((r) => r.repo)).toEqual(["app"]);
      allowed(s, "printf amended > " + spec);
      const { event, spec: state } = ledger.freezeSpec({
        task_id: lockTask,
        locked_test_globs: ["contracts/*.ts"],
      });
      const payload = JSON.parse(event.payload_json);
      expect(Object.keys(payload.locked_test_revisions).sort()).toEqual(["app", nested]);
      expect(state.state).toBe("FROZEN");
      expect(Object.keys(state.locked_test_files)).toEqual([member]);
      expect(state.drifted_locked_tests).toEqual([]);
      denied(s, "printf changed > " + member, lockTask);
      denied(s, "rm -rf " + nested, lockTask);
      denied(s, "printf changed > " + spec, lockTask);
      allowed(s, "printf unrelated > " + nested + "/notes.txt");
      allowed(s, "printf unrelated > " + runsPath);
      expect(s.read(nested + "/notes.txt")).toBe("unrelated");
      expect(s.read(runsPath)).toBe("unrelated");
      expect(s.read(member)).toBe("original");

      // Nobody owns this glob relative to either repository. A damaged physical
      // snapshot must be rejected even though the historical projection is readable.
      const trigger = ledger.db
        .query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE name='trg_events_no_update'")
        .get()!.sql;
      const replacePayload = (value: string) => {
        ledger.db.transaction(() => {
          ledger.db.run("DROP TRIGGER trg_events_no_update");
          ledger.db.run("UPDATE events SET payload_json=? WHERE task_id=? AND seq=?", [
            value,
            lockTask,
            event.seq,
          ]);
          ledger.db.run(trigger);
        })();
      };
      try {
        replacePayload(JSON.stringify({ ...payload, locked_test_globs: ["unknown/*.ts"] }));
        denied(s, "printf changed > " + member, "fail-closed");
        denied(s, "printf changed > " + spec, "fail-closed");
        expect(s.read(member)).toBe("original");
        expect(s.read(spec)).toBe("amended");
      } finally {
        replacePayload(event.payload_json);
      }
      denied(s, "printf changed > " + member, lockTask);
      allowed(s, "printf restored > " + runsPath);
      expect(s.read(runsPath)).toBe("restored");
      ledger.amendSpec({ task_id: lockTask, scope: "test_spec", reason: "fixture next revision" });
      allowed(s, "printf unlocked > " + member);
      expect(s.read(member)).toBe("unlocked");
    } finally {
      ledger.closeDb();
    }
  } finally {
    s.cleanup();
  }
}, 30_000);
