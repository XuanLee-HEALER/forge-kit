import { confirmFixtureSpec } from "../helpers/spec-confirmation";
import { expect, test } from "bun:test";
import { stringify } from "yaml";
import { releaseCLI } from "../helpers/historical-kit";
import { sandbox, type Sandbox } from "../helpers/sandbox";

const task = "frozen-copy-fixture";
const previousTest = "tests/previous.test.ts";
const backslashTest = String.raw`tests/a\b.test.ts`;

function prepareFrozenTests(s: Sandbox) {
  s.ok([releaseCLI(s), "init", s.work]);
  s.git(s.work, "init", "-b", "main");
  s.git(s.work, "config", "user.name", "Guard Fixture");
  s.git(s.work, "config", "user.email", "fixture@example.invalid");
  for (const path of [previousTest, backslashTest]) s.privateFile(path, "frozen\n");
  s.git(s.work, "add", "--", previousTest, backslashTest);
  s.git(s.work, "commit", "-m", "Frozen test baseline", "--", previousTest, backslashTest);
  s.privateFile(".workbench/workbench.yaml", stringify({ repos: ["."], ledger: { enabled: true } }));

  const ledger = (...args: string[]) => s.ok([s.forge, "ledger", ...args]);
  ledger(
    "open",
    task,
    "--title",
    "Frozen copy fixture",
    "--repo",
    ".",
    "--branch",
    "main",
    "--endpoint",
    "local",
    "--depth",
    "full",
  );
  for (const file of ["ssot.md", "tech-spec.md", "test-spec.md"]) {
    s.privateFile(
      `.workbench/specs/${task}/${file}`,
      "Frozen fixture\n\n## Assumptions & Missing Inputs\n- NONE\n",
    );
  }
  confirmFixtureSpec(s.work, task);
  ledger("freeze", task, "--lock-tests", "tests/**.test.ts");
  const frozen = JSON.parse(ledger("spec-status", task)).locked_test_files;
  expect(frozen[`./${previousTest}`]).toBeDefined();
  expect(frozen[`./${backslashTest}`]).toBeDefined();
}

function guard(s: Sandbox, command: string) {
  const result = Bun.spawnSync([s.forge, "guard"], {
    cwd: s.work,
    env: s.env,
    stdin: Buffer.from(
      JSON.stringify({
        hook_event_name: "PreToolUse",
        cwd: s.work,
        tool_name: "Bash",
        tool_input: { command },
      }),
    ),
    timeout: 12_000,
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  const stdout = result.stdout.toString().trim();
  return stdout ? JSON.parse(stdout).hookSpecificOutput : undefined;
}

test("S2 installed Guard protects frozen descendants of directory copies and literal POSIX basenames", () => {
  const s = sandbox();
  try {
    prepareFrozenTests(s);
    s.privateFile("src/previous.test.ts", "replacement\n");
    s.privateFile("incoming/previous.test.ts", "incoming\n");
    const overwrites = [
      "rsync -a src/ tests/",
      "cp -RT src tests",
      ...(process.platform === "darwin" ? ["cp -R incoming/ tests/"] : []),
      `printf altered > '${backslashTest}'`,
    ];
    expect(overwrites.map((command) => ({ command, outcome: guard(s, command) }))).toEqual(
      overwrites.map((command) => ({
        command,
        outcome: expect.objectContaining({
          permissionDecision: "deny",
          permissionDecisionReason: expect.stringMatching(/冻结.*测试/),
        }),
      })),
    );

    for (const command of ["cp -R src tests/", "cp -R incoming tests/"]) {
      expect(guard(s, command), command).toBeUndefined();
      s.ok(["bash", "-c", command]);
    }
    expect(s.read("tests/src/previous.test.ts")).toBe("replacement\n");
    expect(s.read("tests/incoming/previous.test.ts")).toBe("incoming\n");
    expect(s.read(previousTest)).toBe("frozen\n");
    expect(s.read(backslashTest)).toBe("frozen\n");
  } finally {
    s.cleanup();
  }
}, 30_000);
