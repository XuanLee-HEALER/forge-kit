import { currentVersion } from "../helpers/current-version";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { releaseCLI } from "../helpers/historical-kit";
import { sandbox, type Sandbox } from "../helpers/sandbox";

let s: Sandbox;
let forge: string;

beforeAll(() => {
  s = sandbox();
  forge = releaseCLI(s);
}, 120_000);
afterAll(() => s?.cleanup());

function file(root: string, path: string, value: string, mode = 0o644) {
  writeFileSync(join(root, path), value, { mode });
}

function checkout(root: string, task: string) {
  mkdirSync(root, { recursive: true });
  s.git(root, "init", "-b", "main");
  s.git(root, "config", "user.name", "Fixture");
  s.git(root, "config", "user.email", "fixture@example.invalid");
  file(root, "Makefile", `${task}:\n\t/bin/sh check.sh\n`);
  file(root, "check.sh", "#!/bin/sh\nset -eu\ntest -f Makefile\n", 0o755);
  file(root, "package.json", JSON.stringify({ name: "fixture", scripts: { [task]: "sh check.sh" } }));
  file(root, "CONTRIBUTING.md", "Run the project's Makefile from this Git root.\n");
  mkdirSync(join(root, ".github/workflows"), { recursive: true });
  file(root, ".github/workflows/check.yml", `jobs:\n  check:\n    steps:\n      - run: make ${task}\n`);
  s.git(root, "add", "--", "Makefile", "check.sh", "package.json", "CONTRIBUTING.md", ".github");
  s.git(root, "commit", "-m", "fixture");
  s.ok(["make", task], root);
}

function read(root: string, path: string) {
  return readFileSync(join(root, path), "utf8");
}

function init(root: string, repos: string[]) {
  s.ok([forge, "init", root], s.root);
  for (const repo of repos) {
    s.ok([forge, "add-repo", join(root, repo), "--workbench", root], s.root);
  }
  expect(parse(read(root, ".workbench/workbench.yaml")).repos).toEqual(repos);
  for (const repo of repos) {
    const card = repo === "." ? ".workbench/root-repo.md" : `.workbench/repos/${repo}.md`;
    expect(existsSync(join(root, card))).toBe(true);
  }
}

test("C01 installed CLI initializes and registers primary Git checkouts from a plain directory", () => {
  expect(s.ok([forge, "--version"], s.root).trim()).toMatch(
    new RegExp(`${currentVersion.replaceAll(".", "\\.")}\\b`),
  );
  const help = s.ok([forge, "--help"], s.root);
  for (const cmd of ["init", "add-repo", "doctor", "apply", "ui"]) expect(help).toContain(cmd);

  const single = join(s.root, "single");
  checkout(single, "test");
  init(single, ["."]);
  expect(existsSync(join(single, ".workbench/repos/single.md"))).toBe(false);

  const multi = join(s.root, "multi");
  checkout(join(multi, "first"), "check");
  checkout(join(multi, "second"), "test");
  init(multi, ["first", "second"]);
  expect(existsSync(join(multi, ".workbench/root-repo.md"))).toBe(false);

  const linked = join(multi, "linked");
  s.git(join(multi, "first"), "worktree", "add", "-b", "linked", linked);
  const plain = join(multi, "plain");
  mkdirSync(plain);
  for (const [path, diagnostic] of [
    [linked, /linked git worktree|primary repository/i],
    [plain, /not a git repository/i],
  ] as const) {
    const result = s.run([forge, "add-repo", path, "--workbench", multi], s.root);
    expect(result.code).not.toBe(0);
    expect(result.err + result.out).toMatch(diagnostic);
  }
  expect(parse(read(multi, ".workbench/workbench.yaml")).repos).toEqual(["first", "second"]);
}, 120_000);

function configureAndCheck(root: string, repos: { repo: string; task: string }[]) {
  const privatePath = ".workbench/models.toml";
  const original = read(root, privatePath) + "\n# private fixture sentinel\n";
  file(root, privatePath, original);
  const scan = JSON.parse(s.ok([forge, "apply", "--json"], root));
  const config = parse(read(root, ".workbench/workbench.yaml"));
  const ledger = structuredClone(config.ledger);
  const guard = structuredClone(config.guard);
  const actions: Record<string, object> = {};
  const stages: Record<string, object> = {};
  const perRepo: Record<string, object> = {};
  const stack: Record<string, object[]> = {};
  for (const { repo, task } of repos) {
    const evidence = scan.repos.find((item: { repo: string }) => item.repo === repo);
    expect(evidence).toBeDefined();
    expect(evidence.entrypoints).toContainEqual(
      expect.objectContaining({ source: "Makefile", cwd: repo, argv: ["make", task] }),
    );
    expect(evidence.tree).toContainEqual(expect.objectContaining({ path: "package.json" }));
    expect(evidence.convention_files).toContainEqual(expect.objectContaining({ path: "CONTRIBUTING.md" }));
    expect(evidence.workflows).toContainEqual(
      expect.objectContaining({ path: ".github/workflows/check.yml" }),
    );

    // After simulated user confirmation, use the observed task and cwd, not sample template commands.
    const id = repo === "." ? "root" : repo;
    actions[`prepare-${id}`] = {
      argv: ["/bin/sh", "-n", "check.sh"],
      cwd: repo,
      inputs: ["check.sh"],
      purpose: "prepare",
    };
    actions[`verify-${id}`] = {
      argv: ["make", task],
      cwd: repo,
      inputs: ["Makefile", "check.sh"],
      purpose: "verify",
    };
    stages[id] = { action: `verify-${id}` };
    perRepo[repo] = { prepare: [`prepare-${id}`], stages: [id] };
    stack[repo] = [{ id: "check-script", when: "Choose project verification", prefer: `make ${task}` }];
    const card = repo === "." ? ".workbench/root-repo.md" : `.workbench/repos/${repo}.md`;
    file(
      root,
      card,
      read(root, card) + `\n## Fixture verification\n\nRun \`make ${task}\` in \`${repo}\`.\n`,
    );
    const cwd = join(root, repo);
    s.ok(["/bin/sh", "-n", "check.sh"], cwd);
    s.ok(["make", task], cwd);
  }
  config.extensions = {
    ...config.extensions,
    actions,
    stages,
    verification: { environment: "isolated", repos: perRepo },
    review: { required_roles: { targeted: ["quality"], full: ["business", "quality"] } },
    tech_stack: { repos: stack },
  };
  file(root, ".workbench/workbench.yaml", stringify(config));
  file(
    root,
    "AGENTS.local.md",
    "# Fixture conventions\n\nRun the registered check in its declared repository.\n",
  );

  // Doctor must distinguish hooks trust from its top-level installation result.
  const codexHome = join(s.home, ".codex");
  mkdirSync(codexHome, { recursive: true });
  const codexConfig = 'model = "fixture"\n';
  file(codexHome, "config.toml", codexConfig);
  const hooks = read(root, ".codex/hooks.json");
  const total = Object.values(JSON.parse(hooks).hooks).flatMap((groups) =>
    (groups as { hooks: unknown[] }[]).flatMap((group) => group.hooks),
  ).length;
  expect(total).toBeGreaterThan(0);
  const untrusted = JSON.parse(s.ok([forge, "doctor", "--json"], root));
  expect(untrusted.ok).toBe(true);
  expect(untrusted.hooks_trust).toMatchObject({
    checked: true,
    trustedCount: 0,
    totalCount: total,
    hooksPath: realpathSync(join(root, ".codex/hooks.json")),
  });
  expect(untrusted.hooks_trust.hint).toMatch(/Codex.*(?:\/hooks|Settings.*Hooks)/i);

  // An unreadable/invalid trust state cannot count as trusted, even with an intact hook set.
  file(codexHome, "config.toml", "invalid = [\n");
  const unknown = JSON.parse(s.ok([forge, "doctor", "--json"], root));
  expect(unknown.hooks_trust.checked).toBe(false);
  expect(read(codexHome, "config.toml")).toBe("invalid = [\n");
  file(codexHome, "config.toml", codexConfig);

  const launcher = join(root, ".workbench/bin/forge");
  chmodSync(launcher, 0o644);
  const broken = s.run([forge, "doctor", "--json"], root);
  expect(broken.code).not.toBe(0);
  const report = JSON.parse(broken.out);
  expect(report.ok).toBe(false);
  expect(report.issues).toContainEqual(
    expect.objectContaining({ check: "bins", message: expect.stringMatching(/forge.*sync|sync.*forge/i) }),
  );
  s.ok([forge, "sync", root], s.root);
  expect(JSON.parse(s.ok([forge, "doctor", "--json"], root)).ok).toBe(true);
  expect(read(root, privatePath)).toBe(original);
  expect(read(root, ".codex/hooks.json")).toBe(hooks);
  expect(read(codexHome, "config.toml")).toBe(codexConfig);
  const updated = parse(read(root, ".workbench/workbench.yaml"));
  expect(updated.ledger).toEqual(ledger);
  expect(updated.guard).toEqual(guard);
  expect(updated.extensions).toEqual(config.extensions);
}

test("C02 evidence-driven configuration and doctor JSON in single and sibling checkouts", () => {
  const single = join(s.root, "configured-single");
  checkout(single, "test");
  init(single, ["."]);
  configureAndCheck(single, [{ repo: ".", task: "test" }]);
  const multi = join(s.root, "configured-multi");
  checkout(join(multi, "first"), "check");
  checkout(join(multi, "second"), "test");
  init(multi, ["first", "second"]);
  configureAndCheck(multi, [
    { repo: "first", task: "check" },
    { repo: "second", task: "test" },
  ]);
}, 120_000);
