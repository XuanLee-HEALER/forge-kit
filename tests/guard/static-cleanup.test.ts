import { confirmSpecFromPrompt } from "../../src/ledger/spec/spec";
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readlinkSync, realpathSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { writeTargets } from "../../src/guard/write-targets";
import { Ledger } from "../../src/ledger/ledger";
import { kit, sandbox } from "../helpers/sandbox";

const cli = join(kit, "src/bin/cli.ts");
const scratch = ".workbench/runs/cleanup/scratch";
const marker = "PRIVATE_CLEANUP_ARGUMENT";
const environmentValue = "PRIVATE_CLEANUP_ENVIRONMENT";
const shellLiteral = (path: string) => "'" + path.replaceAll("'", "'\\''") + "'";

function cleanupFixture() {
  const s = sandbox();
  s.privateFile(".workbench/workbench.yaml", "name: Cleanup test\nrepos: []\n");
  s.privateFile(join(scratch, "keep"), "scratch remains");
  const payload = (command: string) => ({
    hook_event_name: "PreToolUse",
    cwd: s.work,
    tool_name: "exec_command",
    tool_input: { command },
  });
  function check(command: string) {
    const result = Bun.spawnSync([process.execPath, cli, "guard"], {
      cwd: s.work,
      stdin: Buffer.from(JSON.stringify(payload(command))),
      env: { ...s.env, FIXTURE_CLEANUP_DIR: environmentValue },
      timeout: 5_000,
    });
    const stdout = result.stdout.toString();
    const stderr = result.stderr.toString();
    expect(result.exitCode, stderr).toBe(0);
    expect(stderr).toBe("");
    const log = join(s.work, ".workbench/ledger/hook-errors.log");
    const diagnostics = stdout + stderr + (existsSync(log) ? readFileSync(log, "utf8") : "");
    expect(diagnostics).not.toContain(command);
    expect(diagnostics).not.toContain(marker);
    expect(diagnostics).not.toContain(environmentValue);
    expect(diagnostics).not.toContain("FIXTURE_CLEANUP_DIR");
    expect(diagnostics).not.toMatch(/\bat (?:\S+ \()?[^\s"]+\.ts:\d+|Error:\s/);
    expect(s.read(join(scratch, "keep"))).toBe("scratch remains");

    if (!stdout) return null;
    const output = JSON.parse(stdout).hookSpecificOutput;
    expect(output).toMatchObject({ hookEventName: "PreToolUse", permissionDecision: "deny" });
    return output.permissionDecisionReason as string;
  }
  return { ...s, payload, check };
}

test("G01 Guard permits static scratch cleanup and extracts the same relative and absolute target", () => {
  const s = cleanupFixture();
  try {
    const target = realpathSync(join(s.work, scratch));
    for (const operand of [scratch, shellLiteral(target)]) {
      const command = `rm -rf ${operand}`;
      expect(writeTargets(s.payload(command))).toEqual([target]);
      expect(s.check(command)).toBeNull();
    }
  } finally {
    s.cleanup();
  }
});

test("G02 Guard preserves distinct ledger, specification and test locks during static cleanup", () => {
  const s = cleanupFixture();
  try {
    s.privateFile(".workbench/workbench.yaml", "name: Cleanup test\nrepos: [app]\n");
    const repo = join(s.work, "app");
    mkdirSync(repo);
    s.git(repo, "init", "-b", "feature");
    s.git(
      repo,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "--allow-empty",
      "-m",
      "fixture",
    );
    const head = s.git(repo, "rev-parse", "HEAD").trim();
    const spec = ".workbench/specs/cleanup";
    const ssot = "## Assumptions & Missing Inputs\n- NONE\n";
    s.privateFile(join(spec, "ssot.md"), ssot);
    s.privateFile(join(spec, "tech-spec.md"), "technical fixture\n");
    s.privateFile(join(spec, "test-spec.md"), "test fixture\n");
    const contract = "app/tests/contract.txt";
    s.privateFile(contract, "locked");
    const database = ".workbench/ledger/ledger.sqlite";
    const ledger = new Ledger(s.work);
    try {
      ledger.openTask({
        workflow_version: "0.4",
        task_id: "cleanup",
        title: "Cleanup guard fixture",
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

    const expectedFiles = [database, join(spec, "ssot.md"), contract].map((path) =>
      readFileSync(join(s.work, path)),
    );
    const cases = [
      [[database], /禁止直接修改.*账本/],
      [[".workbench/ledger"], /禁止直接修改.*账本/],
      [[join(spec, "ssot.md")], /冻结 Spec 保护/],
      [[spec], /冻结 Spec 保护/],
      [[contract], /冻结测试防篡改/],
      [["app/tests"], /冻结测试防篡改/],
      [[scratch, contract], /冻结测试防篡改/],
    ] as const;
    const root = realpathSync(s.work);
    for (const [paths, reason] of cases) {
      const command = `rm -rf ${paths.join(" ")} # ${marker}`;
      expect(writeTargets(s.payload(command))).toEqual(paths.map((path) => join(root, path)));
      expect(s.check(command), paths.join(" ")).toMatch(reason);
    }

    expect(
      [database, join(spec, "ssot.md"), contract].map((path) => readFileSync(join(s.work, path))),
    ).toEqual(expectedFiles);
  } finally {
    s.cleanup();
  }
});

test("G03 Guard rejects dynamic cleanup with a literal-path hint without resolving shell operands", () => {
  const s = cleanupFixture();
  try {
    const seen = join(s.root, "unexpected-shell-execution");
    for (const operand of [
      '"$FIXTURE_CLEANUP_DIR"',
      `$(touch ${shellLiteral(seen)}; printf %s ${marker})/scratch`,
      `.workbench/runs/${marker}*/scratch`,
    ]) {
      const denial = s.check(`rm -rf ${operand}`);
      expect(denial).toMatch(/动态|展开|通配|无法确定.*(?:目标|路径)/);
      expect(denial).toMatch(/静态|字面/);
    }
    expect(existsSync(seen)).toBe(false);
    expect(s.check(`rm -rf ${scratch}`)).toBeNull();
  } finally {
    s.cleanup();
  }
});

test("G04 Guard distinguishes parser, directory and symlink failures and denies unknown errors", () => {
  const s = cleanupFixture();
  try {
    const loop = join(s.work, marker);
    symlinkSync(loop, loop);
    const cases = [
      [`rm -rf '${marker}`, /解析|语法/],
      [`cd "$FIXTURE_CLEANUP_DIR" && rm -rf ${marker}`, /工作目录|写入目录|cwd/i],
      [`rm -rf ${shellLiteral(loop)}`, /符号链接|链接循环|symlink/i],
    ] as const;
    for (const [command, reason] of cases) {
      const denial = s.check(command);
      expect(denial).toMatch(reason);
      expect(denial).toMatch(/静态|字面|改写/);
    }

    const unknownDestination = marker.repeat(32);
    const command = `cp ${scratch}/keep ${unknownDestination}`;
    expect(() => writeTargets(s.payload(command))).toThrow();
    expect(s.check(command)).toMatch(/fail-closed|无法确定/);
    expect(readlinkSync(loop)).toBe(loop);
    expect(readFileSync(join(s.work, scratch, "keep"), "utf8")).toBe("scratch remains");
  } finally {
    s.cleanup();
  }
});
