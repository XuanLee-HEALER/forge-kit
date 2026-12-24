import { expect } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { parse, stringify } from "yaml";
import { GUARD_BUDGET_MS } from "../../src/guard/budget";
import { releaseCLI } from "./historical-kit";
import { kit, sandbox } from "./sandbox";

const configPath = ".workbench/workbench.yaml";
export const subjectPattern = "^(feat|fix): [A-Za-z][ -~]*$";
export const guidance = "Fixture convention: start with feat or fix and use an English subject.";
export const goodSubject = "feat: Add search";
export const goodCommit = "git commit -m " + quote(goodSubject);
export const sharedWorktreeFuse = "物理保险丝（共享工作树）：禁止 `git commit --amend`。";
export const dynamicGitFuse = "物理保险丝：无法确定 Git 写入参数。";
export const rules = {
  repos: ["app"],
  subject_pattern: subjectPattern,
  max_subject_length: 32,
  guidance,
};

export function quote(value: string) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

type Probe = { targets: string[]; log: string; fault?: "swap" | "open" | "read" };
type HookOptions = {
  cwd?: string;
  workdir?: string;
  agent?: string;
  env?: Record<string, string>;
  probe?: Probe;
};

/** An installed candidate and synthetic repositories whose branch and permissions allow normal commits. */
export function commitPolicyFixture() {
  const s = sandbox();
  const app = join(s.work, "app");
  const tools = join(s.work, "tools");
  const unregistered = join(s.root, "unregistered");
  const unrelated = join(s.work, "unrelated");
  const noGit = join(s.root, "no-git");
  const linked = join(s.root, "linked-app");
  let candidate: string;
  let config: Record<string, unknown>;

  function init(release = releaseCLI(s)) {
    candidate = release;
    s.ok([candidate, "init", s.work], s.root);
    config = parse(s.read(configPath));
    s.git(s.work, "init", "-b", "fixture");
    for (const repo of [app, tools, unregistered]) addRepo(repo);
    mkdirSync(unrelated);
    mkdirSync(noGit);
    s.git(app, "worktree", "add", "-b", "fixture-linked", linked);
  }

  function addRepo(repo: string, { initialCommit = true } = {}) {
    mkdirSync(repo, { recursive: true });
    s.git(repo, "init", "-b", "fixture");
    s.git(repo, "config", "user.name", "Fixture");
    s.git(repo, "config", "user.email", "fixture@example.invalid");
    s.git(repo, "remote", "add", "origin", "https://git.example.invalid/team/" + basename(repo) + ".git");
    writeFileSync(join(repo, "fixture.txt"), "Initial fixture\n");
    s.git(repo, "add", "--", "fixture.txt");
    if (initialCommit) s.git(repo, "commit", "-m", "Initial fixture", "--", "fixture.txt");
  }

  function configure(extensions?: Record<string, unknown>, repos = ["app", "tools"]) {
    for (const repo of repos) {
      if (repo !== ".") s.privateFile(".workbench/repos/" + repo + ".md", "# Fixture repository\n");
    }
    const base = { ...config };
    delete base.extensions;
    s.privateFile(configPath, stringify({ ...base, repos, ...(extensions ? { extensions } : {}) }));
  }

  function configurePolicy(policy: unknown = rules) {
    configure({ commit_policy: policy });
  }

  /** The command is sent as hook input. Only the Guard runs, even when the command contains expansions. */
  function hook(command: string, { cwd = app, workdir, agent, env, probe }: HookOptions = {}) {
    // The public Guard launches a separate evaluation child. Inherit the preload
    // through its environment so the observer runs where the message file is read.
    const argv = probe ? [process.execPath, join(kit, "src/bin/cli.ts")] : [s.forge];
    const probeEnv = probe
      ? {
          BUN_OPTIONS: "--preload=" + join(kit, "tests/helpers/commit-policy-io-preload.ts"),
          COMMIT_POLICY_FIXTURE_IO: JSON.stringify(probe),
        }
      : {};
    const result = Bun.spawnSync([...argv, "guard"], {
      cwd: s.work,
      env: { ...s.env, ...env, ...probeEnv },
      stdin: Buffer.from(
        JSON.stringify({
          hook_event_name: "PreToolUse",
          cwd,
          session_id: "commit-policy-fixture",
          tool_name: "Bash",
          tool_input: { command, ...(workdir ? { workdir } : {}) },
          ...(agent ? { agent_id: "fixture-" + agent, agent_type: agent } : {}),
        }),
      ),
      timeout: GUARD_BUDGET_MS + 5_000,
    });
    const out = result.stdout.toString();
    const err = result.stderr.toString();
    expect(result.exitCode, command + "\n" + out + err).toBe(0);
    expect(err, command).toBe("");
    if (!out) return undefined;
    const decision = JSON.parse(out).hookSpecificOutput;
    expect(decision?.permissionDecision, command).toBe("deny");
    if (typeof decision.permissionDecisionReason !== "string") throw new Error("Missing Guard denial reason");
    return decision.permissionDecisionReason as string;
  }

  function allow(command: string, options?: HookOptions) {
    expect(hook(command, options), command).toBeUndefined();
  }

  function deny(command: string, detail: RegExp, options?: HookOptions) {
    const reason = hook(command, options);
    expect(reason ?? "", command).toMatch(detail);
    return reason!;
  }

  return {
    s,
    app,
    tools,
    linked,
    unregistered,
    unrelated,
    noGit,
    init,
    addRepo,
    configure,
    configurePolicy,
    allow,
    deny,
    hook,
    candidate: () => candidate,
  };
}
