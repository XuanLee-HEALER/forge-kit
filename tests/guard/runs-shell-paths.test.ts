import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { releaseCLI } from "../helpers/historical-kit";
import { sandbox } from "../helpers/sandbox";

test("installed Guard resolves new Git -C directories and shell home paths", () => {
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
    const runs = ".workbench/runs/git-fixture";
    const similar = ".workbench/runs-similar/git-fixture";
    s.ok(["mkdir", "-p", join(work, runs)]);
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

    // S1: Git can enter a directory created earlier in the same static shell command.
    const rejected: [string, string][] = [
      [
        `mkdir -p "${runs}/new-default" && git -C "${runs}/new-default" clone "${work}"`,
        join(work, runs, "new-default"),
      ],
      [
        `mkdir -p "${runs}/new-explicit" && git -C "${runs}" -C new-explicit clone "${work}" copy`,
        join(work, runs, "new-explicit"),
      ],
      [
        `mkdir -p "${runs}/new-tree" && git -C "${runs}/new-tree" worktree add --detach copy HEAD`,
        join(work, runs, "new-tree"),
      ],
      // S2: unquoted ~/ expands before Git processes the destination or -C argument.
      [`git clone . ~/workspace/${runs}/home-clone`, join(work, runs, "home-clone")],
      [`git worktree add --detach ~/workspace/${runs}/home-tree HEAD`, join(work, runs, "home-tree")],
      [`git -C ~/workspace/${runs} clone "${work}" home-c`, join(work, runs, "home-c")],
      [`git -C "${runs}" clone "${work}" "~/literal"`, join(work, runs, "~", "literal")],
      [`git -C "${runs}" clone "${work}" \\~/escaped`, join(work, runs, "~", "escaped")],
    ];
    for (const [command, path] of rejected) {
      const hook = probe(command);
      expect(hook?.permissionDecision, command).toBe("deny");
      expect(hook.permissionDecisionReason).toMatch(/\/tmp|forge verify --isolated/);
      expect(hook.permissionDecisionReason).toMatch(/日志.*报告|报告.*日志/);
      expect(existsSync(path)).toBe(false);
    }

    // Exercise the allowed commands in the isolated filesystem, including literal tilde paths.
    const allowed: [string, string][] = [
      [
        `mkdir -p "${similar}/new" && git -C "${similar}/new" clone "${work}"`,
        join(work, similar, "new", "workspace"),
      ],
      [
        `mkdir -p "${similar}/tree" && git -C "${similar}/tree" worktree add --detach copy HEAD`,
        join(work, similar, "tree", "copy"),
      ],
      [`git -C "${runs}" clone "${work}" ~/external-clone`, join(s.home, "external-clone")],
      [`git -C "${runs}" worktree add --detach ~/external-tree HEAD`, join(s.home, "external-tree")],
      [`git -C ~ clone "${work}" external-c`, join(s.home, "external-c")],
      [`git clone . "~/workspace/${runs}/quoted"`, join(work, "~", "workspace", runs, "quoted")],
      [`git clone . \\~/workspace/${runs}/escaped`, join(work, "~", "workspace", runs, "escaped")],
      [
        `mkdir -p "~/workspace/${runs}" && git -C "~/workspace/${runs}" clone "${work}" literal-c`,
        join(work, "~", "workspace", runs, "literal-c"),
      ],
    ];
    for (const [command, path] of allowed) {
      expect(probe(command)?.permissionDecision, command).not.toBe("deny");
      s.ok(["bash", "-c", command], work);
      expect(existsSync(join(path, ".git"))).toBe(true);
    }
    s.git(work, "worktree", "remove", join(work, similar, "tree", "copy"));
    s.git(work, "worktree", "remove", join(s.home, "external-tree"));
  } finally {
    s.cleanup();
  }
}, 30_000);
