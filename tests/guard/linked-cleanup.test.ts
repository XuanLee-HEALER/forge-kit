import { confirmSpecFromPrompt } from "../../src/ledger/spec/spec";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { Ledger } from "../../src/ledger/ledger";
import { kit, sandbox, type Sandbox } from "../helpers/sandbox";

function cleanupDecision(s: Sandbox, target: string) {
  // Send the command only to the PreToolUse hook for a decision.
  const command = `rm -rf ${target}`;
  const result = Bun.spawnSync([process.execPath, join(kit, "src/bin/cli.ts"), "guard"], {
    cwd: s.work,
    env: s.env,
    stdin: Buffer.from(
      JSON.stringify({
        hook_event_name: "PreToolUse",
        cwd: s.work,
        tool_name: "exec_command",
        tool_input: { command },
      }),
    ),
    timeout: 5_000,
  });
  expect(result.exitCode).toBe(0);
  expect(result.stderr.byteLength).toBe(0);
  const stdout = result.stdout.toString().trim();
  expect(stdout.includes(command)).toBe(false);
  return stdout ? JSON.parse(stdout).hookSpecificOutput : undefined;
}

test("Guard follows a frozen test lock when its branch moves to a registered linked worktree", () => {
  const s = sandbox();
  try {
    s.privateFile(".workbench/workbench.yaml", "name: Linked cleanup regression\nrepos: [app]\n");
    const repo = join(s.work, "app");
    const contract = "tests/contract.txt";
    const primaryTest = join("app", contract);
    s.privateFile(primaryTest, "frozen test remains\n");
    s.git(repo, "init", "-b", "feature");
    s.git(repo, "add", "--", contract);
    s.git(
      repo,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-m",
      "fixture",
    );
    const head = s.git(repo, "rev-parse", "HEAD").trim();
    const spec = ".workbench/specs/cleanup";
    s.privateFile(join(spec, "ssot.md"), "## Assumptions & Missing Inputs\n- NONE\n");
    s.privateFile(join(spec, "tech-spec.md"), "technical fixture\n");
    s.privateFile(join(spec, "test-spec.md"), "test fixture\n");
    const ledger = new Ledger(s.work);
    try {
      ledger.openTask({
        workflow_version: "0.4",
        task_id: "cleanup",
        title: "Linked cleanup regression",
        endpoint: "local",
        depth: "full",
        repo: "app",
        branch: "feature",
        worktree: repo,
        base_sha: head,
        head_sha: head,
      });
      confirmSpecFromPrompt(ledger, "cleanup", "fixture");
      ledger.freezeSpec({ task_id: "cleanup", locked_test_globs: [contract] });
    } finally {
      ledger.closeDb();
    }

    const denied = expect.objectContaining({
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: expect.stringContaining("冻结测试防篡改"),
    });
    expect(cleanupDecision(s, primaryTest)).toEqual(denied);

    s.git(repo, "switch", "-c", "sibling");
    const container = "linked-checkouts";
    const linked = join(container, "feature");
    const unbound = join(container, "unbound");
    s.git(repo, "worktree", "add", join(s.work, linked), "feature");
    s.git(repo, "worktree", "add", "-b", "unbound", join(s.work, unbound), "sibling");
    const linkedTest = join(linked, contract);
    const unboundTest = join(unbound, contract);
    const protectedTargets = [linkedTest, join(linked, "tests"), linked, container, primaryTest];
    const decisions = [...protectedTargets, unboundTest].map((target) => cleanupDecision(s, target));
    expect(decisions).toEqual([...protectedTargets.map(() => denied), undefined]);
    for (const path of [primaryTest, linkedTest, unboundTest]) {
      expect(s.read(path)).toBe("frozen test remains\n");
    }
  } finally {
    s.cleanup();
  }
});
