import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { runInstanceStage } from "../../src/verify/execution/instance-stage-runner";
import { assertInstalledTriage, playbookPath } from "../helpers/pr-triage-installation";
import { bootstrap, kit, sandbox, type Sandbox } from "../helpers/sandbox";

let s: Sandbox;
beforeEach(() => {
  s = sandbox();
});
afterEach(() => s.cleanup());

function configure(extensions: object) {
  const path = join(s.work, ".workbench/workbench.yaml");
  writeFileSync(path, stringify({ ...parse(s.read(".workbench/workbench.yaml")), extensions }));
  return path;
}

test("T04/T05/T12 clean installation discovers exactly the core catalog under Bun", () => {
  s.fresh();
  const skills = [
    "apply",
    "bugfix",
    "feature",
    "grill",
    "pr-triage",
    "ready",
    "review",
    "ship",
    "subtask",
    "triage",
    "verify",
  ];
  expect(readdirSync(join(s.work, ".agents/skills")).sort()).toEqual(skills);
  expect(readdirSync(join(s.work, ".codex/agents")).sort()).toEqual(
    [
      "analyst",
      "executor",
      "implementer",
      "review-controller",
      "reviewer",
      "reviewer-business",
      "reviewer-quality",
      "reviewer-security",
      "reviewer-simplify",
      "reviewer-comments",
      "scanner",
    ]
      .map((name) => name + ".toml")
      .sort(),
  );
  const duties = {
    business: /承诺|业务|requirements/i,
    quality: /正确性|失败|correctness/i,
    simplify: /性能|performance/i,
    comments: /注释|文档|comments/i,
  };
  for (const [role, responsibility] of Object.entries(duties)) {
    const agent = Bun.TOML.parse(s.read(`.codex/agents/reviewer-${role}.toml`));
    expect(agent).toMatchObject({ name: "reviewer-" + role, sandbox_mode: "read-only" });
    const instructions = String(Reflect.get(agent, "developer_instructions"));
    for (const criterion of [responsibility, /base/i, /head/i, /调用方|callers/i, /测试|tests/i])
      expect(instructions).toMatch(criterion);
  }
  expect(Bun.TOML.parse(s.read(".codex/agents/reviewer.toml"))).toMatchObject({
    name: "reviewer",
    sandbox_mode: "read-only",
  });
  expect(statSync(join(s.work, "AGENTS.md")).size).toBeLessThan(8000);
  const list = JSON.parse(s.ok([s.forge, "instance", "list", "--json"]));
  for (const id of skills) expect(JSON.stringify(list)).toContain(id);
  const skill = (id: string) => JSON.parse(s.ok([s.forge, "instance", "show", "skill", id, "--json"]));
  const grill = skill("grill");
  expect(grill.source).toBe("core");
  expect(grill.value.body).toMatch(/背景[^。]*举例[^。]*正式承诺/);
  expect(grill.value.body).toMatch(/新增限制[^。]*用例[^。]*真实入口[^。]*具体损失[^。]*机制/);
  const ready = skill("ready");
  expect(ready.source).toBe("core");
  expect(ready.value.body).toMatch(/覆写[^。]*实例[^。]*维护[^。]*升级[^。]*对照[^。]*更新或移除/);
  for (const command of ["ledger", "wb-git", "wb-verify", "forge-ship", "forge-review"])
    expect(existsSync(join(s.work, ".workbench/bin", command))).toBe(false);
  s.ok([s.forge, "doctor", s.work, "--json"]);
  expect(existsSync(s.probeLog)).toBe(false);
}, 60_000);

test("T02 discovery, invocation and repeated sync preserve one effective skill", () => {
  s.fresh();
  const marker = "local-stage-receipt";
  configure({
    actions: {
      smokeCheck: {
        argv: ["bun", "-e", `await Bun.write('${marker}', 'complete')`],
        cwd: ".",
        purpose: "verify",
      },
    },
    stages: { smoke: { action: "smokeCheck" } },
    verification: { environment: "isolated", stages: ["smoke"] },
    skills: { ready: ".workbench/overrides/ready" },
  });
  for (const revision of ["first", "second"]) {
    const description = `Synthetic discovery ${revision}`;
    const body = `Synthetic instruction ${revision}`;
    const bytes = `---\nname: ready\ndescription: ${description}\n---\n\n${body}\n`;
    const source = s.privateFile(".workbench/overrides/ready/SKILL.md", bytes);
    for (let iteration = 0; iteration < 2; iteration++) {
      s.ok([s.forge, "sync", s.work]);
      expect(readFileSync(source, "utf8")).toBe(bytes);
      const show = s.ok([s.forge, "instance", "show", "skill", "ready", "--json"]);
      expect(show).toContain(description);
      expect(s.read(".agents/skills/ready/SKILL.md")).toContain(body);
      expect(s.ok([s.forge, "instance", "list", "--json"])).toContain(description);
    }
  }
  s.ok([s.forge, "instance", "run", "smoke"]);
  expect(s.read(marker)).toBe("complete");

  const repo = join(s.work, "app");
  mkdirSync(repo);
  s.git(repo, "init", "-b", "feature");
  s.git(repo, "config", "user.name", "Fixture");
  s.git(repo, "config", "user.email", "fixture@example.invalid");
  const configFile = join(s.work, ".workbench/workbench.yaml");
  const config = parse(s.read(".workbench/workbench.yaml"));
  writeFileSync(configFile, stringify({ ...config, repos: ["app"] }));
  const ledger = (...args: string[]) => s.ok([s.forge, "ledger", ...args]);
  for (const branch of ["feature", "sibling"])
    ledger(
      "open",
      "--id",
      branch,
      "--title",
      branch,
      "--repo",
      "app",
      "--branch",
      branch,
      "--endpoint",
      "local",
      "--depth",
      "targeted",
    );
  writeFileSync(join(repo, "note.md"), "one isolated change");
  s.git(repo, "add", "--", "note.md");
  const args = ["git", "-C", repo, "commit", "-m", "fixture", "--", "note.md"];
  const output = s.ok(args);
  const sha = s.git(repo, "rev-parse", "HEAD").trim();
  const hook = s.hook("PostToolUse", {
    cwd: repo,
    session_id: "test",
    tool_use_id: "ordinary-commit",
    tool_name: "Bash",
    tool_input: { command: args.join(" ") },
    tool_response: { exit_code: 0, output },
  });
  for (const reply of hook) expect(reply.code, reply.text).toBe(0);
  const events = JSON.parse(ledger("query", "--q", "commit", "--repo", "app", "--json")).events;
  const commit = events.filter((e: { sha: string }) => e.sha === sha);
  expect(commit, JSON.stringify({ hook, events })).toHaveLength(1);
  expect(commit[0]).toMatchObject({ task_id: "feature", repo: "app", branch: "feature", sha });
  expect(JSON.parse(commit[0].payload_json)).toMatchObject({ kind: "commit", source: "hook" });
  const decision = s.hook("PreToolUse", {
    cwd: repo,
    tool_name: "Bash",
    session_id: "test",
    tool_input: { command: "git push --force origin main" },
  });
  expect(
    decision.some((reply) => reply.code === 2 || /"permissionDecision"\s*:\s*"deny"/.test(reply.text)),
  ).toBe(true);
}, 90_000);

test("instance run requires declared verify stages and protects the core ship stage", () => {
  s.fresh();
  const actions = Object.fromEntries(
    ["verify", "ship"].map((id) => [
      id,
      {
        purpose: "diagnose",
        argv: ["bun", "-e", "await Bun.write('" + id + "-ran', 'yes')"],
      },
    ]),
  );
  configure({ actions });
  const direct = s.run([s.forge, "verify"]);
  const builtin = s.run([s.forge, "instance", "run", "verify"]);
  expect(builtin.code).not.toBe(0);
  expect(direct.code).not.toBe(0);
  expect(builtin.err).toContain("Unknown stage verify");
  expect(() => runInstanceStage(s.work, "verify")).toThrow("Unknown stage verify");
  expect(() => runInstanceStage(s.work, "ship")).toThrow("authorized forge ship");
  const ship = s.run([s.forge, "instance", "run", "ship"]);
  expect(ship.code).not.toBe(0);
  expect(ship.err).toContain("authorized forge ship");
  expect(existsSync(join(s.work, "ship-ran"))).toBe(false);
  expect(existsSync(join(s.work, "verify-ran"))).toBe(false);
  configure({ actions, stages: { inspect: { action: "verify" } } });
  s.ok([s.forge, "instance", "run", "inspect"]);
  expect(s.read("verify-ran")).toBe("yes");
  unlinkSync(join(s.work, "verify-ran"));
  configure({
    actions: { ...actions, verify: { ...actions.verify, purpose: "verify" } },
    stages: { verify: { action: "verify" } },
  });
  s.ok([s.forge, "instance", "run", "verify"]);
  expect(s.read("verify-ran")).toBe("yes");
});

test("sync projects referenced Unicode resources while enforcing the skill directory boundary", () => {
  s.fresh();
  const dir = ".workbench/overrides/ready";
  const resource = "references/验收（草案）.md";
  const header = "---\nname: ready\ndescription: 本地技能\n---\n";
  const skill = s.privateFile(
    dir + "/SKILL.md",
    header +
      [
        "[验收](" + resource + '#section "Usage")',
        "[Steps][guide]",
        "",
        "[guide]: <references/操作 指南.md> 'Guide'",
        "",
        "![示例](assets/流程%20图.png)",
        "[version](references/版本\\(1\\).md)",
        "`scripts/check.ts`",
        "`[Example](references/private.md)`",
      ].join("\n"),
  );
  const source = s.privateFile(dir + "/" + resource, "验收内容");
  const supporting = [
    "references/操作 指南.md",
    "assets/流程 图.png",
    "references/版本(1).md",
    "scripts/check.ts",
  ];
  for (const file of supporting) s.privateFile(dir + "/" + file, file);
  configure({ skills: { ready: dir } });
  const sync = [s.forge, "sync", s.work];
  const projected = ".agents/skills/ready/" + resource;
  s.ok(sync);
  expect(s.read(projected)).toBe("验收内容");
  for (const file of supporting) expect(s.read(".agents/skills/ready/" + file)).toBe(file);
  expect(existsSync(join(s.work, ".agents/skills/ready/references/private.md"))).toBe(false);
  s.ok([s.forge, "doctor", s.work, "--json"]);
  writeFileSync(source, "修订");
  s.ok(sync);
  expect(s.read(projected)).toBe("修订");
  const external = s.privateFile(".workbench/验收.md", "private");
  const linked = join(s.work, dir, "references/链接.md");
  symlinkSync(external, linked);
  for (const [reference, reason] of [
    ["references/链接.md", "Symlink in managed path"],
    ["../../验收.md", "Expected a relative path"],
    ["%2e%2e/%2e%2e/验收.md", "Expected a relative path"],
    ["references", "Unreadable file"],
  ]) {
    writeFileSync(skill, header + "[验收][guide]\n\n[guide]: <" + reference + '> "Usage"');
    const result = s.run(sync);
    expect(result.code).not.toBe(0);
    expect(result.err + result.out).toContain(reason);
    expect(s.read(projected)).toBe("修订");
  }
  configure({});
  s.ok(sync);
  expect(existsSync(join(s.work, projected))).toBe(false);
  expect(readFileSync(source, "utf8")).toBe("修订");
}, 60_000);

for (const error of ["yaml", "reference", "permissions"]) {
  test(`T03 doctor and sync diagnose ${error} and recover after repair`, () => {
    s.fresh();
    const file = join(s.work, ".workbench/workbench.yaml");
    const good = readFileSync(file);
    if (error === "reference") configure({ skills: { ready: ".workbench/no-such-override" } });
    if (error === "yaml") writeFileSync(file, "extensions: [\n");
    let run = (args: string[]) => s.run(args);
    if (error === "permissions") {
      // A root-owned CI process can read mode 000. Run the failure probes as the local nobody account.
      if (process.getuid?.() === 0) {
        const uid = Number(s.ok(["id", "-u", "nobody"]).trim());
        const gid = Number(s.ok(["id", "-g", "nobody"]).trim());
        const runtime = join(s.bin, "bun");
        unlinkSync(runtime);
        copyFileSync(process.execPath, runtime);
        chmodSync(s.root, 0o755);
        run = (args: string[]) => {
          const r = spawnSync(args[0]!, args.slice(1), {
            cwd: s.work,
            env: s.env,
            uid,
            gid,
            encoding: "utf8",
          });
          if (r.error || r.status === null)
            throw r.error ?? new Error("Unprivileged command failed to launch");
          return { code: r.status, out: r.stdout, err: r.stderr };
        };
      }
      chmodSync(file, 0);
    }
    try {
      if (error === "permissions") {
        const probe = run(["/bin/cat", file]);
        expect(probe.code).not.toBe(0);
        expect(probe.err).toMatch(/permission denied/i);
      }
      for (const args of [
        ["doctor", s.work, "--json"],
        ["sync", s.work],
      ]) {
        const result = run([s.forge, ...args]);
        expect(result.code).not.toBe(0);
        expect(result.out + result.err).toMatch(
          error === "reference" ? /no-such-override|skills\.ready/ : /workbench\.yaml/,
        );
      }
    } finally {
      chmodSync(file, 0o600);
      writeFileSync(file, good);
    }
    s.ok([s.forge, "sync", s.work]);
    s.ok([s.forge, "doctor", s.work, "--json"]);
  }, 60_000);
}

test("T09/T10 fresh pr-triage installation, repeat sync and resource drift recovery", () => {
  s.fresh();
  const sync = [bootstrap, "sync", s.work];
  const doctor = [bootstrap, "doctor", s.work, "--json"];
  const initial = assertInstalledTriage(s, kit, bootstrap);
  s.ok(sync);
  expect(assertInstalledTriage(s, kit, bootstrap)).toEqual(initial);
  s.ok(sync);
  expect(assertInstalledTriage(s, kit, bootstrap)).toEqual(initial);

  const edited = "Locally edited triage guidance.\n";
  s.privateFile(playbookPath, edited);
  const drift = s.run(doctor);
  expect(drift.code).not.toBe(0);
  expect(JSON.parse(drift.out)).toMatchObject({
    ok: false,
    issues: expect.arrayContaining([
      expect.objectContaining({
        level: "error",
        check: "projection",
        message: expect.stringContaining(playbookPath),
      }),
    ]),
  });
  expect(drift.out).toMatch(/move the edited file aside.*forge sync/i);
  const conflict = s.run(sync);
  expect(conflict.code).not.toBe(0);
  expect(conflict.out + conflict.err).toContain("Ownership conflict");
  expect(conflict.out + conflict.err).toContain(playbookPath);
  expect(s.read(playbookPath)).toBe(edited);
  expect(JSON.parse(s.read(".workbench/kit-lock.json")).managed_files).toEqual(initial);

  const backup = join(s.work, ".workbench/edited-triage-playbook.md");
  renameSync(join(s.work, playbookPath), backup);
  s.ok(sync);
  expect(readFileSync(backup, "utf8")).toBe(edited);
  expect(assertInstalledTriage(s, kit, bootstrap)).toEqual(initial);
}, 60_000);
