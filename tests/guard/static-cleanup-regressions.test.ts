import { confirmSpecFromPrompt } from "../../src/ledger/spec/spec";
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Ledger } from "../../src/ledger/ledger";
import { kit, sandbox, type Sandbox } from "../helpers/sandbox";

function guard(s: Sandbox, command: string, cwd?: string) {
  // Only the Guard CLI receives the shell text. The test never executes it.
  const result = Bun.spawnSync([process.execPath, join(kit, "src/bin/cli.ts"), "guard"], {
    cwd: s.work,
    env: s.env,
    stdin: Buffer.from(
      JSON.stringify({
        hook_event_name: "PreToolUse",
        cwd,
        tool_name: "exec_command",
        tool_input: { command },
      }),
    ),
    timeout: 5_000,
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(result.stderr.toString()).toBe("");
  const stdout = result.stdout.toString().trim();
  if (!stdout) return undefined;
  const outcome = JSON.parse(stdout).hookSpecificOutput;
  expect(outcome?.hookEventName).toBe("PreToolUse");
  expect(outcome?.permissionDecision).toBe("deny");
  expect(typeof outcome?.permissionDecisionReason).toBe("string");
  return outcome.permissionDecisionReason as string;
}

test("Guard requires a known workdir to resolve relative cd before cleanup", () => {
  const s = sandbox();
  try {
    s.privateFile(".workbench/workbench.yaml", "name: Cleanup regression\nrepos: []\n");
    const marker = ".workbench/ledger/keep";
    s.privateFile(marker, "ledger fixture remains");
    const command = "cd . && rm -rf .workbench/ledger";
    const reason = guard(s, command);
    expect(reason).toMatch(/工作目录|workdir|cwd/i);
    expect(reason).toMatch(/静态|字面|改写/);
    expect(reason).not.toContain(command);
    expect(s.read(marker)).toBe("ledger fixture remains");
  } finally {
    s.cleanup();
  }
});

test("Guard permits an unrelated copy into a locked test's directory and still denies its removal", () => {
  const s = sandbox();
  try {
    s.privateFile(".workbench/workbench.yaml", "name: Cleanup regression\nrepos: [app]\n");
    const contract = "app/tests/contract.txt";
    s.privateFile(contract, "frozen test remains");
    s.privateFile("note.txt", "unrelated source remains");
    const repo = join(s.work, "app");
    s.git(repo, "init", "-b", "feature");
    s.git(repo, "add", "--", "tests/contract.txt");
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
        title: "Cleanup guard regression",
        endpoint: "local",
        depth: "full",
        repo: "app",
        branch: "feature",
        base_sha: head,
        head_sha: head,
      });
      confirmSpecFromPrompt(ledger, "cleanup", "fixture");
      ledger.freezeSpec({ task_id: "cleanup", locked_test_globs: ["tests/contract.txt"] });
    } finally {
      ledger.closeDb();
    }

    expect(guard(s, "rm -rf app/tests", s.work)).toMatch(/冻结测试防篡改/);
    expect(guard(s, "cp note.txt app/tests", s.work)).toBeUndefined();
    expect(s.read(contract)).toBe("frozen test remains");
    expect(s.read("note.txt")).toBe("unrelated source remains");
    expect(existsSync(join(s.work, "app/tests/note.txt"))).toBe(false);
  } finally {
    s.cleanup();
  }
});
