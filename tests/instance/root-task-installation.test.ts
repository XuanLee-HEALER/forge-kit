import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { sandbox, type Sandbox } from "../helpers/sandbox";

let s: Sandbox;
beforeEach(() => {
  s = sandbox();
});
afterEach(() => s.cleanup());

test("self-hosted root task routes commit, review and isolated verification evidence from a linked checkout", () => {
  s.git(s.work, "init", "-b", "main");
  s.git(s.work, "config", "user.name", "Fixture");
  s.git(s.work, "config", "user.email", "fixture@example.invalid");
  s.git(s.work, "commit", "--allow-empty", "-m", "base");
  const base = s.git(s.work, "rev-parse", "HEAD").trim();
  s.fresh();
  s.ok([s.forge, "add-repo", ".", "--workbench", "."]);
  const linked = join(s.root, "worktree");
  s.git(s.work, "worktree", "add", "-b", "root-task", linked, base);
  const ledger = (...args: string[]) => s.ok([s.forge, "ledger", ...args]);
  ledger(
    "open",
    "--id",
    "root-task",
    "--title",
    "Root task",
    "--repo",
    ".",
    "--branch",
    "root-task",
    "--base",
    base,
    "--worktree",
    linked,
    "--depth",
    "targeted",
    "--endpoint",
    "local",
  );
  s.privateFile(
    ".workbench/specs/root-task/scope.md",
    "Exercise the registered root repository.\n\n## Assumptions & Missing Inputs\n- NONE\n",
  );
  ledger("freeze", "root-task");
  writeFileSync(
    join(linked, "root.test.ts"),
    'import { test, expect } from "bun:test"; test("root", () => expect(2+2).toBe(4));',
  );
  s.git(linked, "add", "--", "root.test.ts");
  const args = ["git", "-C", linked, "commit", "-m", "root-test", "--", "root.test.ts"];
  const output = s.ok(args);
  const head = s.git(linked, "rev-parse", "HEAD").trim();
  const hook = s.hook("PostToolUse", {
    cwd: linked,
    session_id: "test",
    tool_use_id: "root-commit",
    tool_name: "Bash",
    tool_input: { command: args.join(" ") },
    tool_response: { exit_code: 0, output },
  });
  for (const reply of hook) expect(reply.code, reply.text).toBe(0);
  const commits = JSON.parse(ledger("query", "--q", "commit", "--repo", ".", "--json")).events;
  expect(commits).toContainEqual(
    expect.objectContaining({ task_id: "root-task", repo: ".", branch: "root-task", sha: head }),
  );
  const verified = JSON.parse(
    s.ok(
      [
        s.forge,
        "verify",
        "--task",
        "root-task",
        "--repo",
        ".",
        "--isolated",
        "--kind",
        "test",
        "--",
        "bun",
        "test",
        "./root.test.ts",
      ],
      linked,
    ),
  );
  expect(verified).toMatchObject({
    ok: true,
    task_id: "root-task",
    head,
    results: [{ kind: "test", exit_code: 0 }],
  });
  const report = s.privateFile(
    ".workbench/runs/root-task/quality.md",
    "Reviewed the linked checkout and its root test.\n",
  );
  s.ok(
    [
      s.forge,
      "ledger",
      "review-record",
      "root-task",
      "--repo",
      ".",
      "--role",
      "quality",
      "--base",
      base,
      "--head",
      head,
      "--report",
      report,
      "--status",
      "pass",
      "--summary",
      "Checked the linked checkout",
    ],
    linked,
  );
  expect(JSON.parse(ledger("reviews", "root-task"))).toContainEqual(
    expect.objectContaining({
      role: "quality",
      status: "pass",
      source: "subagent",
      repo: ".",
      branch: "root-task",
      base,
      head,
    }),
  );
}, 60_000);
