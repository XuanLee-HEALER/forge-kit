import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { releaseCLI } from "../helpers/historical-kit";
import { sandbox } from "../helpers/sandbox";

test("installed Guard preserves write protection when shell HOME changes before cd", () => {
  const s = sandbox();
  const home = mkdtempSync("/tmp/forge-home-guard-");
  try {
    s.env.HOME = home;
    const work = join(home, "workspace");
    const runs = join(work, ".workbench/runs/task");
    const similar = join(work, ".workbench/runs-similar/task");
    s.ok([releaseCLI(s), "init", work]);
    s.git(work, "init", "-b", "fixture");
    s.git(
      work,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "--allow-empty",
      "-m",
      "Fixture",
    );
    for (const dir of [runs, similar]) mkdirSync(dir, { recursive: true });
    const policy = join(work, ".workbench/ship-policy.yaml");
    const originalPolicy = readFileSync(policy, "utf8");
    const ledgerFile = join(work, ".workbench/ledger/home-write");
    s.env.FORGE_TEST_HOME = work;

    const probe = (command: string) => {
      const result = Bun.spawnSync([join(work, ".workbench/bin/forge"), "guard"], {
        cwd: work,
        env: s.env,
        stdin: Buffer.from(
          JSON.stringify({
            hook_event_name: "PreToolUse",
            cwd: work,
            tool_name: "exec_command",
            session_id: "home-write-fixture",
            tool_input: { command },
          }),
        ),
      });
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      const stdout = result.stdout.toString().trim();
      return stdout ? JSON.parse(stdout).hookSpecificOutput : undefined;
    };

    // The host HOME is outside the workbench, so resolving a shell-modified HOME
    // against the host would miss these protected relative targets.
    const uncertainWrites = [
      `HOME="${work}"; cd ~ && printf changed > .workbench/ship-policy.yaml`,
      `export HOME="${work}"; cd ~ && touch .workbench/ledger/home-write`,
      'HOME="$FORGE_TEST_HOME"; cd ~ && printf changed > .workbench/ship-policy.yaml',
    ];
    for (const command of uncertainWrites) {
      const hook = probe(command);
      expect(hook?.permissionDecision, command).toBe("deny");
      expect(hook.permissionDecisionReason).toMatch(/fail-closed.*相对路径缺少确定的工作目录/);
    }
    expect(readFileSync(policy, "utf8")).toBe(originalPolicy);
    expect(existsSync(ledgerFile)).toBe(false);

    const staticRuns = probe("cd ~/workspace/.workbench/runs/task && git clone ../../.. copy");
    expect(staticRuns?.permissionDecision).toBe("deny");
    expect(staticRuns.permissionDecisionReason).toMatch(/\/tmp|forge verify --isolated/);
    expect(staticRuns.permissionDecisionReason).toMatch(/日志.*报告|报告.*日志/);
    expect(existsSync(join(runs, "copy"))).toBe(false);

    const legalClone = `cd ~/workspace/.workbench/runs-similar/task && git clone "${work}" copy`;
    expect(probe(legalClone)?.permissionDecision).not.toBe("deny");
    s.ok(["bash", "-c", legalClone], work);
    expect(existsSync(join(similar, "copy", ".git"))).toBe(true);

    const report = "cd .workbench/runs/task && printf report > report.md";
    expect(probe(report)?.permissionDecision).not.toBe("deny");
    s.ok(["bash", "-c", report], work);
    expect(readFileSync(join(runs, "report.md"), "utf8")).toBe("report");
  } finally {
    rmSync(home, { force: true, recursive: true });
    s.cleanup();
  }
}, 30_000);
