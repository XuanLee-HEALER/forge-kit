import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stringify } from "yaml";
import { snapshot } from "../helpers/ledger-snapshot";
import type { Sandbox } from "../helpers/sandbox";
import { refusal, success } from "../helpers/lifecycle-fixture";
import { candidateCli, childSession, parentSession, withParentFixture } from "../ledger/parent-fixture";

function hook(s: Sandbox, commandName: string, input: Record<string, unknown>, cwd = s.work) {
  const result = Bun.spawnSync([process.execPath, candidateCli, commandName], {
    cwd,
    env: s.env,
    stdin: Buffer.from(JSON.stringify({ cwd, ...input })),
    timeout: 12_000,
  });
  expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(0);
  return result.stdout.toString().trim();
}

function decision(s: Sandbox, cwd: string, session: string, command: string) {
  const output = hook(
    s,
    "guard",
    {
      hook_event_name: "PreToolUse",
      session_id: session,
      tool_name: "Bash",
      tool_input: { command },
    },
    cwd,
  );
  return output ? JSON.parse(output).hookSpecificOutput : undefined;
}

test(
  "T05 PreToolUse denies child main-branch and production writes before they execute",
  () =>
    withParentFixture((f) => {
      f.config.extensions.delivery.endpoint = "push";
      f.configure();
      const app = f.repo("app", "trunk");
      app.git("branch", "main", app.base);
      app.git("branch", "fix/guard", app.base);
      const head = app.commit("fix/guard", "short-guarded-progress");
      f.open(parentSession, "parent", "local");
      f.open(
        childSession,
        "child",
        "push",
        "--parent",
        "parent",
        "--repo",
        "app",
        "--branch",
        "fix/guard",
        "--base",
        app.base,
      );
      app.git("config", "push.default", "upstream");
      app.git("config", "branch.fix/guard.remote", "origin");
      app.git("config", "branch.fix/guard.merge", "refs/heads/trunk");
      const fakeWrites = join(f.s.root, "written");
      writeFileSync(
        join(f.s.bin, "gh"),
        `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
const [group, command] = process.argv.slice(2);
if (group === "repo" && command === "view") console.log('{"defaultBranchRef":{"name":"trunk"}}');
else appendFileSync(${JSON.stringify(fakeWrites)}, "gh "+command+"\\n");
`,
        { mode: 0o755 },
      );
      writeFileSync(
        join(f.s.bin, "kubectl"),
        `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(fakeWrites)}, process.argv.slice(2).join(" ")+"\\n");
`,
        { mode: 0o755 },
      );
      function deny(command: string, reason: RegExp, session = childSession) {
        const result = decision(f.s, app.dir, session, command);
        expect(result, command).toMatchObject({
          permissionDecision: "deny",
          permissionDecisionReason: expect.stringMatching(reason),
        });
      }
      const refs = ["for-each-ref", "--format=%(refname) %(objectname)"];
      function sideEffects() {
        return {
          local: app.git(...refs),
          remote: f.s.git(app.bare, ...refs),
          deployed: existsSync(fakeWrites) ? readFileSync(fakeWrites, "utf8") : null,
        };
      }
      const before = sideEffects();
      deny("git push origin HEAD:refs/heads/trunk", /子任务.*trunk/);
      deny("git push", /子任务.*trunk/);
      deny("gh pr create --base trunk --title Fix --body fixture", /子任务.*trunk/);
      deny("gh pr create --title Fix --body fixture", /子任务.*trunk/);
      deny("kubectl --context prod apply -f release.yaml", /子任务.*生产/);
      app.git("switch", "trunk");
      deny("git merge fix/guard", /子任务.*trunk/);
      deny("git push origin fix/guard:main", /保险丝.*受保护/, parentSession);
      expect(
        decision(f.s, app.dir, parentSession, "gh pr create --base trunk --title Fix --body fixture"),
      ).toBeUndefined();
      expect(sideEffects()).toEqual(before);

      app.git("switch", "fix/guard");
      f.completeEvidence(childSession, "child", app, "fix/guard");
      const book = ["runbook", "create", "--task", "child", "--title", "Fixture authorization"];
      f.reject(/child.*protected.*trunk/i, childSession, ...book, "--exact", "--push", "app:trunk");
      f.reject(
        /child.*production|production tags require endpoint prod/i,
        childSession,
        ...book,
        "--tag",
        "app:v1.2.3:" + head,
      );
      expect(sideEffects()).toEqual(before);

      const push = "git push origin fix/guard:refs/heads/fix/guard";
      expect(decision(f.s, app.dir, childSession, push)).toBeUndefined();
      f.s.ok(["bash", "-c", push], app.dir);
      expect(f.s.git(app.bare, "rev-parse", "refs/heads/fix/guard").trim()).toBe(head);
      expect(f.ledger(childSession, "push-sync", "child", "--repo", "app")).toMatchObject({
        kind: "push",
        status: "pass",
        meta: { pushed_head: head },
      });
      expect(f.s.git(app.bare, "rev-parse", "refs/heads/trunk").trim()).toBe(app.base);
      expect(existsSync(fakeWrites)).toBe(false);
    }),
  30_000,
);

test(
  "T05 a configured FAT action requires its ordinary approval and records the observed sandbox deployment",
  () =>
    withParentFixture((f) => {
      const app = f.repo("app");
      app.git("branch", "fix/fat", app.base);
      const head = app.commit("fix/fat", "fat-progress");
      f.open(parentSession, "parent", "local");
      f.open(
        childSession,
        "child",
        "fat",
        "--parent",
        "parent",
        "--repo",
        "app",
        "--branch",
        "fix/fat",
        "--base",
        app.base,
      );
      f.completeEvidence(childSession, "child", app, "fix/fat");
      const prepare = [
        "ledger",
        "fast-track",
        "prepare",
        "child",
        "--to",
        "fat",
        "--paths",
        "fat-progress.txt",
      ];
      const invoke = (...args: string[]) => f.invoke(candidateCli, childSession, args, app.dir);
      const initial = snapshot(f.s.work);
      refusal(invoke(...prepare), /fat|endpoint|configuration/i);
      expect(snapshot(f.s.work)).toEqual(initial);
      const deployment = join(f.s.root, "deployed.json");
      const observe = `
const target = Bun.file(${JSON.stringify(deployment)});
const observation = {action_id:process.env.FORGE_ACTION_ID, endpoint:process.env.FORGE_ENDPOINT,
  versions:JSON.parse(process.env.FORGE_APPROVED_HEADS ?? "[]")};
`;
      f.s.privateFile(
        "deliver-test.ts",
        observe + 'await Bun.write(target, JSON.stringify({...observation, state:"completed"}));\n',
      );
      f.s.privateFile(
        "observe-test.ts",
        observe +
          'console.log(JSON.stringify(await target.exists() ? await target.json() : {...observation, state:"absent"}));\n',
      );
      const ext = f.config.extensions;
      f.s.privateFile(
        ".workbench/workbench.yaml",
        stringify({
          ...f.config,
          extensions: {
            ...ext,
            delivery: { endpoint: "fat", stages: ["testDeployment"] },
            stages: { ...ext.stages, testDeployment: { action: "testWrite", observe: "testRead" } },
            actions: {
              ...ext.actions,
              testWrite: { purpose: "deliver", cwd: ".", argv: ["bun", "deliver-test.ts"], inputs: [] },
              testRead: { purpose: "observe", cwd: ".", argv: ["bun", "observe-test.ts"], inputs: [] },
            },
          },
        }),
      );
      const pending = success(invoke(...prepare));
      const ship = ["ship", "run", "--envelope", pending.envelope_id, "--json"];
      refusal(invoke(...ship), /PENDING|approve|批准|authoriz/i);
      expect(existsSync(deployment)).toBe(false);
      const approved = hook(f.s, "ledger-hook", {
        hook_event_name: "UserPromptSubmit",
        session_id: childSession,
        prompt: "快轨批准 " + pending.envelope_id,
      });
      expect(approved).toContain("ACTIVE");
      const result = success(invoke(...ship));
      expect(result.ok).toBe(true);
      expect(JSON.parse(readFileSync(deployment, "utf8"))).toMatchObject({
        state: "completed",
        endpoint: "fat",
        versions: [{ repo: "app", head }],
      });
      expect(f.s.git(app.bare, "rev-parse", "refs/heads/main").trim()).toBe(app.base);
    }),
  30_000,
);
