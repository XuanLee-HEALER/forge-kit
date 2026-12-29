import { afterAll, beforeAll, expect, test } from "bun:test";
import { parse, stringify } from "yaml";
import { releaseCLI } from "../helpers/historical-kit";
import { sandbox, type Sandbox } from "../helpers/sandbox";
import { withLifecycle } from "../helpers/lifecycle-fixture";
import { installedHook } from "./installed-hook-fixture";

const release = sandbox();
let candidate: string;
beforeAll(() => {
  candidate = releaseCLI(release);
}, 30_000);
afterAll(() => release.cleanup());

const session = "fixture-main";

function activate(s: Sandbox) {
  const args = [s.forge, "guard", "break-glass"];
  s.ok([...args, "prepare", "--reason", "Fixture recovery"]);
  const id = JSON.parse(s.ok([...args, "status", "--json"])).current.break_glass_id as string;
  expect(
    installedHook(s, "UserPromptSubmit", { session_id: session, prompt: "进入应急模式 " + id }),
  ).toMatchObject({ hookSpecificOutput: { additionalContext: expect.stringContaining(id) } });
  return {
    id,
    exit: () => s.ok([...args, "exit", id, "--summary", "Fixture restored"]),
    record: () =>
      JSON.parse(s.ok([...args, "list", "--json"])).records.find(
        ({ break_glass_id }: { break_glass_id: string }) => break_glass_id === id,
      ),
  };
}

function shell(cwd: string, command: string, sessionId = session) {
  return { cwd, session_id: sessionId, tool_name: "Bash", tool_input: { command } };
}

test(
  "emergency lock accepts variable values for read and exit commands and checks actual chmod targets",
  () =>
    withLifecycle(candidate, ({ s, initRepo }) => {
      const root = initRepo(".");
      const service = initRepo("service");
      const configPath = ".workbench/workbench.yaml";
      const config = parse(s.read(configPath));
      s.privateFile(configPath, stringify({ ...config, repos: [".", ...config.repos] }));
      const script = s.privateFile(".workbench/runs/fixture/emergency.sh", "#!/bin/sh\ntrue\n");
      const scratch = s.privateFile("../emergency.sh", "#!/bin/sh\ntrue\n");
      const bg = activate(s);
      const guard = (cwd: string, command: string, sessionId = session) =>
        installedHook(s, "PreToolUse", shell(cwd, command, sessionId))?.hookSpecificOutput;

      for (const sessionId of [session, "fixture-other"]) {
        for (const command of [
          'forge ledger memory "$TASK" --json',
          'forge ledger show "$TASK" --json',
          'forge ledger readiness "$TASK" --repo . --json',
          `forge guard break-glass exit ${bg.id} --summary "$SUMMARY"`,
        ]) {
          expect(guard(root.dir, command, sessionId), command).toBeUndefined();
        }
        for (const command of [
          'forge ledger "$OPERATION" "$TASK" --json',
          'forge ledger record "$TASK"',
          'forge ledger memory "$TASK" --refresh',
          'forge git sweep "$APPLY"',
        ]) {
          expect(guard(root.dir, command, sessionId), command).toMatchObject({
            permissionDecision: "deny",
            permissionDecisionReason: expect.stringContaining(bg.id),
          });
        }
      }

      for (const [cwd, command] of [
        [root.dir, "chmod 700 .workbench/runs/fixture/emergency.sh"],
        [service.dir, `chmod u+x "${script}"`],
        [service.dir, `chmod +x "${scratch}"`],
      ]) {
        expect(guard(cwd, command), command).toBeUndefined();
      }
      for (const [cwd, command] of [
        [root.dir, "chmod 700 contract.txt"],
        [service.dir, `chmod +x "${scratch}" contract.txt`],
      ]) {
        expect(guard(cwd, command), command).toMatchObject({
          permissionDecision: "deny",
          permissionDecisionReason: expect.stringContaining(bg.id),
        });
      }
      expect(bg.record().status).toBe("ACTIVE");
      bg.exit();
    }),
  30_000,
);

test(
  "an interrupted no-ID emergency command retains its late outcome while ordinary evidence resumes",
  () =>
    withLifecycle(candidate, ({ s, initRepo, checkout, open, bump }) => {
      const service = initRepo("service");
      const repo = checkout(service, "fixture-work", service.head());
      const task = open(repo, "fixture-recovery");
      const bg = activate(s);
      const interrupted = shell(repo.dir, "printf interrupted");
      const standalone = {
        ...shell(repo.dir, "printf standalone"),
        tool_use_id: "standalone-event",
      };
      const post = (fields: ReturnType<typeof shell> & { tool_use_id?: string }, exit_code: number) =>
        installedHook(s, "PostToolUse", { ...fields, tool_response: { exit_code } });

      expect(installedHook(s, "PreToolUse", interrupted)).toBeUndefined();
      post(standalone, 23);
      post(standalone, 0);
      expect(bg.record().commands).toEqual([
        expect.objectContaining({ command: "printf interrupted", returned_at: null, exit_code: null }),
        expect.objectContaining({
          command: "printf standalone",
          returned_at: expect.any(String),
          exit_code: 23,
        }),
      ]);
      bg.exit();

      const before = task.events();
      const message = "Resume development";
      const command = `git commit --allow-empty -m "${message}"`;
      const fields = { ...shell(repo.dir, command), tool_use_id: "normal-commit" };
      expect(installedHook(s, "PreToolUse", fields)).toBeUndefined();
      const head = bump(repo, message);
      post(fields, 0);
      expect(task.events().slice(before.length)).toMatchObject([
        { event_type: "COMMIT_RECORDED", sha: head, repo: repo.name, branch: repo.branch },
      ]);
      expect(task.status().repos).toMatchObject([{ head_sha: head }]);
      expect(bg.record()).toMatchObject({
        status: "CLOSED",
        commands: [
          { command: "printf interrupted", returned_at: null, exit_code: null },
          { command: "printf standalone", returned_at: expect.any(String), exit_code: 23 },
        ],
      });

      post(interrupted, 7);
      expect(bg.record().commands).toMatchObject([
        { command: "printf interrupted", cwd: repo.dir, returned_at: expect.any(String), exit_code: 7 },
        { command: "printf standalone", exit_code: 23 },
      ]);
      expect(task.events()).toHaveLength(before.length + 1);
    }),
  30_000,
);
