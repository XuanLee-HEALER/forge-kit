import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse, stringify } from "yaml";
import { digest, historicalKit, releaseCLI } from "./helpers/historical-kit";
import { sandbox, type Sandbox } from "./v05-sandbox";

const lockPath = ".workbench/kit-lock.json";
const configPath = ".workbench/workbench.yaml";
const id = "ready";
const skillDir = `.agents/skills/${id}`;
const skillPath = `${skillDir}/SKILL.md`;
const sourceDir = ".workbench/local-skills";
const appendPath = `${sourceDir}/ready.md`;
const overrideDir = `${sourceDir}/ready`;
const separator = "\n\n## 工作台本地补充规则\n\n";
const override = "---\nname: ready\ndescription: Private override fixture\n---\n\nPrivate override body.\n";
const suiteTimeout = 45_000;

function configure(s: Sandbox, extensions: Record<string, unknown>, repos?: string[]) {
  const cfg = parse(s.read(configPath));
  s.privateFile(configPath, stringify({ ...cfg, ...(repos && { repos }), extensions }));
}

function skill(s: Sandbox, name = id) {
  return JSON.parse(s.ok([s.forge, "instance", "show", "skill", name, "--json"]));
}

function doctor(s: Sandbox) {
  const result = s.run([s.forge, "doctor", s.work, "--json"]);
  return { ...result, report: JSON.parse(result.out) };
}

function install(s: Sandbox) {
  const release = releaseCLI(s);
  s.ok([release, "init", s.work]);
  return {
    release,
    sync: () => s.ok([release, "sync", s.work]),
    core: join(dirname(dirname(release)), "core", skillPath),
  };
}

function assertSkillDigests(s: Sandbox, paths: string[]) {
  const lock = JSON.parse(s.read(lockPath));
  for (const path of paths) expect(lock.managed_files[path]).toBe(digest(join(s.work, path)));
  return lock;
}

function registerRepos(s: Sandbox, repos: string[]) {
  for (const repo of repos) {
    s.privateFile(`${repo}/check.sh`, "#!/bin/sh\nexit 0\n");
    chmodSync(join(s.work, repo, "check.sh"), 0o755);
    s.git(join(s.work, repo), "init", "-b", "main");
  }
}

test("S01 old and object overrides work and append preserves exact bytes and core identity", () => {
  const s = sandbox();
  try {
    const { sync, core } = install(s);
    const original = readFileSync(core, "utf8");
    const coreSkill = skill(s);
    s.privateFile(`${overrideDir}/SKILL.md`, override);
    for (const entry of [overrideDir, { override: overrideDir }]) {
      configure(s, { skills: { [id]: entry } });
      sync();
      expect(s.read(skillPath)).toBe(override);
      expect(skill(s)).toMatchObject({
        id, value: { description: "Private override fixture", body: expect.stringContaining("Private override body.") },
      });
    }
    const text = "A local instruction.";
    for (const prefix of ["", "---\nname: different-id\ndescription: ignored local description\n---\n"]) {
      s.privateFile(appendPath, prefix + "\n  " + text + " \n\n");
      configure(s, { skills: { [id]: { append: appendPath } } });
      sync();
      expect(s.read(skillPath)).toBe(original + separator + text);
      expect(skill(s)).toMatchObject({ id, value: { description: coreSkill.value.description } });
      expect(skill(s).value.body.trimEnd()).toEndWith(text);
    }
  } finally {
    s.cleanup();
  }
}, suiteTimeout);

test("S02 invalid append declarations fail and preserve the last good projection", () => {
  const s = sandbox();
  try {
    const { release, sync } = install(s);
    s.privateFile(appendPath, "Private instruction.\n");
    configure(s, { skills: { [id]: { append: appendPath } } });
    sync();
    const before = [s.read(skillPath), s.read(lockPath)];
    s.privateFile(`${overrideDir}/SKILL.md`, override);
    s.privateFile(".agents/fixture.md", "source\n");
    s.privateFile(".codex/fixture.md", "source\n");
    writeFileSync(join(s.root, "external.md"), "outside\n");
    symlinkSync(join(s.work, appendPath), join(s.work, sourceDir, "linked.md"));
    const unreadable = s.privateFile(`${sourceDir}/unreadable.md`, "locked\n");
    chmodSync(unreadable, 0);
    const cases = [
      { name: "noncore-fixture", entry: { append: appendPath } },
      { name: id, entry: { append: appendPath, override: overrideDir } },
      { name: id, entry: { append: overrideDir } },
      { name: id, entry: { append: ".agents/fixture.md" } },
      { name: id, entry: { append: ".codex/fixture.md" } },
      { name: id, entry: { append: `${sourceDir}/../../../../external.md` } },
      { name: id, entry: { append: `${sourceDir}/linked.md` } },
    ];
    // The supported developer/CI environment is unprivileged. Check access
    // through the same user that will execute the candidate CLI.
    if (process.getuid?.() !== 0) cases.push({ name: id, entry: { append: `${sourceDir}/unreadable.md` } });
    for (const { name, entry } of cases) {
      configure(s, { skills: { [name]: entry } });
      const failed = s.run([release, "sync", s.work]);
      expect(failed.code, JSON.stringify(entry)).not.toBe(0);
      expect(failed.err + failed.out).toMatch(/ready|noncore-fixture|fixture\.md|external\.md|linked\.md|unreadable\.md/);
      expect([s.read(skillPath), s.read(lockPath)]).toEqual(before);
    }
    configure(s, { skills: { [id]: { append: appendPath } } });
    expect(skill(s).value.body).toContain("Private instruction.");
    expect([s.read(skillPath), s.read(lockPath)]).toEqual(before);
  } finally {
    s.cleanup();
  }
}, suiteTimeout);

test("S03 independent resource, installed file and locked digest drift is diagnosed and repaired", () => {
  const s = sandbox();
  try {
    const { sync, core, release } = install(s);
    const coreBytes = readFileSync(core, "utf8");
    const relativeDirs = ["references", "assets", "scripts"];
    const coreFiles: string[] = [];
    const localFiles: string[] = [];
    for (const directory of relativeDirs) {
      const coreResource = `${directory}/core.md`;
      const localResource = `${directory}/local.md`;
      coreFiles.push(coreResource);
      localFiles.push(localResource);
      s.privateFile(`${sourceDir}/${localResource}`, `custom ${directory}\n`);
      const coreResourcePath = join(dirname(core), coreResource);
      // Install resources in the candidate's private release copy.
      mkdirSync(dirname(coreResourcePath), { recursive: true });
      writeFileSync(coreResourcePath, `core ${directory}\n`);
    }
    const links = (paths: string[]) => paths.map(path => `[fixture](${path})`).join("\n");
    const initialCore = coreBytes + "\n" + links(coreFiles);
    writeFileSync(core, initialCore);
    const localBody = links(localFiles);
    s.privateFile(appendPath, localBody);
    configure(s, { skills: { [id]: { append: appendPath } } });
    sync();
    const managed = [skillPath, ...[...coreFiles, ...localFiles].map(path => `${skillDir}/${path}`)];
    expect(s.read(skillPath)).toBe(initialCore + separator + localBody);
    for (const directory of relativeDirs) {
      expect(s.read(`${skillDir}/${directory}/core.md`)).toBe(`core ${directory}\n`);
      expect(s.read(`${skillDir}/${directory}/local.md`)).toBe(`custom ${directory}\n`);
    }
    const firstLock = assertSkillDigests(s, managed);
    expect(firstLock.skill_customizations[id]).toMatchObject({
      mode: "append",
      source: appendPath,
      rendered_sha256: digest(join(s.work, skillPath)),
      resources: Object.fromEntries([...coreFiles, ...localFiles].map(path => [
        path, digest(join(s.work, skillDir, path)),
      ])),
    });
    const diagnostics = (path: string, reason?: RegExp) => {
      const result = doctor(s);
      expect(result.out + result.err).toContain(path);
      expect(result.out + result.err).toMatch(/forge sync|\bsync\b/i);
      if (reason) expect(result.out + result.err).toMatch(reason);
    };

    s.privateFile(appendPath, `Local edit\n${localBody}`);
    diagnostics(id);
    sync();
    expect(s.read(skillPath)).toBe(initialCore + separator + "Local edit\n" + localBody);
    expect(doctor(s).report.ok).toBe(true);

    s.privateFile(`${sourceDir}/scripts/local.md`, "updated resource\n");
    diagnostics(id);
    sync();
    expect(s.read(`${skillDir}/scripts/local.md`)).toBe("updated resource\n");
    expect(doctor(s).report.ok).toBe(true);

    const newCore = initialCore + "\nNew core release instruction.";
    writeFileSync(core, newCore);
    sync();
    expect(s.read(skillPath)).toBe(newCore + separator + "Local edit\n" + localBody);
    const installed = `${skillDir}/references/core.md`;
    expect(s.read(installed)).toBe("core references\n");
    expect(s.read(`${skillDir}/scripts/local.md`)).toBe("updated resource\n");
    assertSkillDigests(s, managed);

    s.privateFile(installed, "damaged installed file\n");
    diagnostics(installed, /move.*aside|移开/i);
    const conflict = s.run([release, "sync", s.work]);
    expect(conflict.code).not.toBe(0);
    expect(conflict.out + conflict.err).toMatch(/conflict|冲突/i);
    expect(s.read(installed)).toBe("damaged installed file\n");
    const saved = ".workbench/local-skills/edited-projection.md";
    renameSync(join(s.work, installed), join(s.work, saved));
    sync();
    expect(s.read(saved)).toBe("damaged installed file\n");
    expect(s.read(installed)).toBe("core references\n");
    expect(doctor(s).report.ok).toBe(true);

    const inputs = [core, ...coreFiles.map(path => join(dirname(core), path)), join(s.work, appendPath),
      ...localFiles.map(path => join(s.work, sourceDir, path))];
    const snapshot = () => [...inputs, ...managed.map(path => join(s.work, path))].map(digest);
    const prior = snapshot();
    const lock = assertSkillDigests(s, managed);
    lock.managed_files[skillPath] = "a".repeat(64);
    s.privateFile(lockPath, JSON.stringify(lock, null, 2) + "\n");
    expect(snapshot()).toEqual(prior);
    diagnostics(id, /manifest|锁|摘要/);
    sync();
    expect(snapshot()).toEqual(prior);
    assertSkillDigests(s, managed);
    expect(doctor(s).report.ok).toBe(true);
  } finally {
    s.cleanup();
  }
}, suiteTimeout);

test("S04 missing, escaping and colliding resources leave installed bytes and lock intact", () => {
  const s = sandbox();
  try {
    const { core, release, sync } = install(s);
    const corePath = "references/core-data.md";
    const goodPath = "references/good.md";
    mkdirSync(join(dirname(core), "references"), { recursive: true });
    writeFileSync(join(dirname(core), corePath), "Core data\n");
    writeFileSync(core, readFileSync(core, "utf8") + `\n[core](${corePath})\n`);
    s.privateFile(`${sourceDir}/${goodPath}`, "Private data\n");
    s.privateFile(`${sourceDir}/${corePath}`, "Different private data\n");
    s.privateFile(`${sourceDir}/outside.md`, "Outside resource directory\n");
    configure(s, { skills: { [id]: { append: appendPath } } });
    const good = `[good](${goodPath})\n`;
    s.privateFile(appendPath, good);
    sync();
    const paths = [lockPath, skillPath, `${skillDir}/${corePath}`, `${skillDir}/${goodPath}`];
    const before = paths.map(s.read);
    for (const [path, error] of [
      ["references/missing.md", /missing|not found|不存在|缺失/i],
      ["references/../outside.md", /escap|outside|travers|invalid|越界|路径/i],
      [corePath, /conflict|collision|duplicate|冲突|争用/i],
    ] as const) {
      s.privateFile(appendPath, `[bad](${path})\n`);
      const failed = s.run([release, "sync", s.work]);
      expect(failed.code, path).not.toBe(0);
      expect(failed.out + failed.err, path).toMatch(error);
      expect(paths.map(s.read)).toEqual(before);
    }
    s.privateFile(appendPath, good);
    sync();
    expect(paths.slice(1).map(s.read)).toEqual(before.slice(1));
    assertSkillDigests(s, paths.slice(1));
  } finally {
    s.cleanup();
  }
}, suiteTimeout);

test("S05 upgrading a v0.6.4 override establishes the core baseline and reports a subsequent change", () => {
  const s = sandbox();
  try {
    const old = join(historicalKit(s, "0.6.4"), "bin/forge");
    s.ok([old, "init", s.work]);
    configure(s, { skills: { [id]: overrideDir } });
    s.privateFile(`${overrideDir}/SKILL.md`, override);
    s.ok([old, "sync", s.work]);
    expect(s.read(lockPath)).not.toContain("core_base_sha256");
    const release = releaseCLI(s);
    const core = join(dirname(dirname(release)), "core", skillPath);
    s.ok([release, "sync", s.work]);
    expect(s.read(lockPath)).toMatch(new RegExp(`"core_base_sha256"\\s*:\\s*"${digest(core)}"`));
    expect(s.read(skillPath)).toBe(override);

    const oldDigest = digest(core);
    writeFileSync(core, readFileSync(core, "utf8") + "\nChanged core instruction.\n");
    const changed = s.run([release, "sync", s.work]);
    expect(changed.code, changed.err).toBe(0);
    const output = changed.out + changed.err;
    expect(output.split("\n").some(line => /ready/.test(line) && /core|核心|base|override|覆写/i.test(line))).toBe(true);
    expect(s.read(lockPath)).not.toContain(oldDigest);
    expect(s.read(lockPath)).toMatch(new RegExp(`"core_base_sha256"\\s*:\\s*"${digest(core)}"`));
    expect(s.read(skillPath)).toBe(override);
    expect(skill(s).value.body.trim()).toBe("Private override body.");
  } finally {
    s.cleanup();
  }
}, suiteTimeout);

test("S06 instance catalog discovers installed non-core skill files with metadata", () => {
  const s = sandbox();
  try {
    const { sync } = install(s);
    const custom = "fixture-catalog";
    s.privateFile(`.agents/skills/${custom}/SKILL.md`,
      `---\nname: ${custom}\ndescription: Installed fixture catalog\n---\n\nA local catalog body.\n`);
    s.privateFile(".agents/skills/no-manifest/readme.md", "No manifest\n");
    s.privateFile(".agents/skills/malformed-entry/SKILL.md", "---\n[unclosed:\n---\nBroken\n");
    const list = () => JSON.parse(s.ok([s.forge, "instance", "list", "--json"])) as { id: string; source: string }[];
    expect(list()).toContainEqual(expect.objectContaining({ id: custom, source: "instance-installed" }));
    expect(list().map(row => row.id)).not.toContain("no-manifest");
    expect(list().map(row => row.id)).not.toContain("malformed-entry");
    const installed = skill(s, custom);
    expect(installed).toMatchObject({
      id: custom, source: "instance-installed",
      value: { description: "Installed fixture catalog", body: expect.stringContaining("A local catalog body.") },
    });
    expect(realpathSync(installed.path ?? installed.value.path))
      .toBe(realpathSync(join(s.work, `.agents/skills/${custom}/SKILL.md`)));
    expect(s.run([s.forge, "instance", "show", "skill", "malformed-entry", "--json"]).code).not.toBe(0);
    expect(skill(s).source).toBe("core");
    s.privateFile(`${overrideDir}/SKILL.md`, override);
    configure(s, { skills: { [id]: overrideDir } });
    sync();
    expect(skill(s)).toMatchObject({
      id, value: { description: "Private override fixture", body: expect.stringContaining("Private override body.") },
    });
    expect(skill(s).source).not.toBe("instance-installed");
  } finally {
    s.cleanup();
  }
}, suiteTimeout);

test("S07 doctor checks isolation by actual action use across repositories", () => {
  const s = sandbox();
  try {
    install(s);
    const repos = ["live-app", "isolated-app"];
    registerRepos(s, repos);
    const actions = Object.fromEntries(["worktreeOnly", "isolatedOnly", "sharedCheck"].map(name => [
      name, { argv: ["./check.sh"], cwd: ".", purpose: "verify", inputs: ["check.sh"] },
    ]));
    const stages = Object.fromEntries(Object.keys(actions).map(name => [name, { action: name }]));
    function run(live: string[], isolated: string[], environment: "worktree" | "isolated") {
      configure(s, { actions, stages, verification: {
        environment: "worktree",
        repos: {
          "live-app": { environment: "worktree", stages: live },
          "isolated-app": { environment, stages: isolated },
        },
      } }, repos);
      const result = doctor(s);
      expect(result.report.ok, result.out).toBe(true);
      return (result.report.issues as { message: string }[]).map(issue => issue.message)
        .filter(message => /checkout|检出|commit|提交/i.test(message)).join("\n");
    }
    const ordinary = run(["worktreeOnly", "sharedCheck"], ["isolatedOnly"], "worktree");
    for (const name of Object.keys(actions)) expect(ordinary).not.toContain(name);
    const isolated = run(["worktreeOnly"], ["isolatedOnly"], "isolated");
    expect(isolated).toContain("isolatedOnly");
    expect(isolated).not.toContain("worktreeOnly");
    expect(isolated).not.toContain("sharedCheck");
    const mixed = run(["worktreeOnly", "sharedCheck"], ["isolatedOnly", "sharedCheck"], "isolated");
    expect(mixed).toContain("isolatedOnly");
    expect(mixed).toContain("sharedCheck");
    expect(mixed).not.toContain("worktreeOnly");
  } finally {
    s.cleanup();
  }
}, suiteTimeout);
