import { expect, test } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { releaseCLI } from "../helpers/historical-kit";
import { sandbox } from "../helpers/sandbox";

test("installed Guard tracks static home paths in shell cd before Git creation", () => {
  const s = sandbox();
  try {
    const work = join(s.home, "workspace");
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
    const runs = ".workbench/runs";
    const similar = ".workbench/runs-similar";
    const literal = join(work, "~", "workspace", runs);
    for (const dir of [join(work, runs), join(work, similar), literal]) mkdirSync(dir, { recursive: true });
    s.env.FORGE_TEST_CD = "../runs-similar";

    const probe = (command: string) => {
      const result = Bun.spawnSync([join(work, ".workbench/bin/forge"), "guard"], {
        cwd: work,
        env: s.env,
        stdin: Buffer.from(
          JSON.stringify({
            hook_event_name: "PreToolUse",
            cwd: work,
            tool_name: "exec_command",
            session_id: "git-fixture",
            tool_input: { command },
          }),
        ),
      });
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      const stdout = result.stdout.toString().trim();
      return stdout ? JSON.parse(stdout).hookSpecificOutput : undefined;
    };

    const rejected: [string, string][] = [
      [`cd ~/workspace/${runs} && git clone ../.. copy`, join(work, runs, "copy")],
      [`cd ~/workspace/${runs} && git worktree add --detach tree HEAD`, join(work, runs, "tree")],
      [`cd ~/workspace/"${runs}" && git clone ../.. partial-quote`, join(work, runs, "partial-quote")],
    ];
    for (const [command, path] of rejected) {
      const hook = probe(command);
      expect(hook?.permissionDecision, command).toBe("deny");
      expect(hook.permissionDecisionReason).toMatch(/\/tmp|forge verify --isolated/);
      expect(hook.permissionDecisionReason).toMatch(/日志.*报告|报告.*日志/);
      expect(existsSync(path)).toBe(false);
    }

    const allowed: [string, string][] = [
      [`cd ~/workspace/${similar} && git clone ../.. copy`, join(work, similar, "copy")],
      [`cd ~/workspace/${similar} && git worktree add --detach tree HEAD`, join(work, similar, "tree")],
      [`cd "~/workspace/${runs}" && git clone "${work}" quoted`, join(literal, "quoted")],
      [`cd \\~/workspace/${runs} && git clone "${work}" escaped`, join(literal, "escaped")],
      [`cd ~/workspace/${runs}/$FORGE_TEST_CD && git clone ../.. dynamic`, join(work, similar, "dynamic")],
    ];
    for (const [command, path] of allowed) {
      expect(probe(command)?.permissionDecision, command).not.toBe("deny");
      s.ok(["bash", "-c", command], work);
      expect(existsSync(join(path, ".git"))).toBe(true);
    }
    s.git(work, "worktree", "remove", join(work, similar, "tree"));
  } finally {
    s.cleanup();
  }
}, 30_000);
