import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse, stringify } from "yaml";
import { historicalKit, releaseCLI } from "./helpers/historical-kit";
import { refusal, success } from "./helpers/v070-lifecycle";
import { sandbox, type Sandbox } from "./v05-sandbox";

const id = "ready";
const skillDir = ".agents/skills/" + id;
const skillPath = skillDir + "/SKILL.md";
const config = ".workbench/workbench.yaml";
const lockPath = ".workbench/kit-lock.json";
const source = ".workbench/local-skills";
const prepend = source + "/prepend.md";
const description = "Core fixture description";
const marker = "（含工作台本地补充规则）";
const coreBody = ["Core first line", ...Array.from({length: 65}, (_, index) => `Core rule ${index + 1}`), "Core final line"].join("\n");
const bundle = sandbox();
let candidate: string;

beforeAll(() => { candidate = releaseCLI(bundle); });
afterAll(() => bundle.cleanup());

function fixture(run: (s: Sandbox) => void) {
  const s = sandbox();
  try {
    run(s);
  } finally {
    s.cleanup();
    expect(existsSync(s.root)).toBe(false);
  }
}

function configure(s: Sandbox, entry?: unknown) {
  const yaml = parse(s.read(config));
  s.privateFile(config, stringify({...yaml, extensions: entry === undefined ? {} : {skills: {[id]: entry}}}));
}

function diskSkill(s: Sandbox) {
  const [, metadata, body] = s.read(skillPath).match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/)!;
  return {...parse(metadata), body: body.trim()};
}

const show = (s: Sandbox) => success(s.run([s.forge, "instance", "show", "skill", id, "--json"])).value;
function doctor(s: Sandbox) {
  const result = s.run([s.forge, "doctor", s.work, "--json"]);
  return {...result, report: JSON.parse(result.out)};
}

const runSync = (s: Sandbox) => s.ok([candidate, "sync", s.work]);

test("S01 v0.7.2 skill modes and their resources survive upgrade, and invalid modes preserve installation", () => fixture(s => {
  const old = join(historicalKit(s, "0.7.2"), "bin/forge");
  s.ok([old, "init", s.work]);
  const baselineCore = diskSkill(s);
  expect(show(s).body.trim()).toBe(baselineCore.body);
  const override = source + "/ready";
  const append = source + "/append.md";
  const resource = "references/local.md";
  s.privateFile(override + "/SKILL.md",
    "---\nname: ready\ndescription: Override fixture description\n---\n\nOverride fixture body.\n[Local resource](" + resource + ")\n");
  s.privateFile(override + "/" + resource, "override resource\n");
  s.privateFile(append, "---\nname: ignored\ndescription: Ignored append description\n---\n\nAppend fixture body.\n[Local resource](" + resource + ")\n");
  s.privateFile(source + "/" + resource, "append resource\n");

  for (const entry of [undefined, override, {override}, {append}]) {
    configure(s, entry);
    s.ok([old, "sync", s.work]);
    expect(JSON.parse(s.read(lockPath)).kit_version).toBe("0.7.2");
    const bytes = s.read(skillPath);
    const installed = diskSkill(s);
    const queried = show(s);
    const resourceBytes = entry === undefined ? undefined : s.read(skillDir + "/" + resource);
    if (entry && typeof entry === "object" && "append" in entry) {
      expect(installed.description).toBe(baselineCore.description);
      expect(installed.body).toStartWith(baselineCore.body);
      expect(installed.body).toEndWith("Append fixture body.\n[Local resource](" + resource + ")");
      expect(resourceBytes).toBe("append resource\n");
    } else if (entry) {
      expect(installed.description).toBe("Override fixture description");
      expect(installed.body).toStartWith("Override fixture body.");
      expect(resourceBytes).toBe("override resource\n");
    }
    runSync(s);
    expect(JSON.parse(s.read(lockPath)).kit_version).toBe("0.7.3");
    expect(s.read(skillPath)).toBe(bytes);
    expect(show(s).description).toBe(queried.description);
    expect(show(s).body).toBe(queried.body);
    expect(show(s).description).not.toContain(marker);
    if (resourceBytes !== undefined) expect(s.read(skillDir + "/" + resource)).toBe(resourceBytes);
    expect(doctor(s).report.ok).toBe(true);
  }

  const protectedPaths = [lockPath, skillPath, skillDir + "/" + resource];
  const before = protectedPaths.map(s.read);
  for (const invalid of [{}, {override, append}, {append, prepend}, {unknown: append}, {append, unknown: append}]) {
    configure(s, invalid);
    refusal(s.run([candidate, "sync", s.work]), /skills.*ready|ready.*(?:mode|append|prepend|override)|工作台.*ready/i);
    expect(protectedPaths.map(s.read)).toEqual(before);
  }
}), 90_000);

test("S02 prepend is discoverable from metadata and the first 30 lines, and sync is reproducible", () => fixture(s => {
  // Copy the release so that changing this Core manifest cannot affect another fixture.
  const copied = join(s.root, "candidate");
  s.ok(["cp", "-R", dirname(dirname(candidate)), copied]);
  const cli = join(copied, "bin/forge");
  writeFileSync(join(copied, "core", skillPath), `---\nname: ready\ndescription: ${description}\n---\n\n${coreBody}\n`);
  s.ok([cli, "init", s.work]);
  const local = "Fixture local rules begin here.\nUse this local workflow first.";
  s.privateFile(prepend, "---\nname: ignored\ndescription: Ignored local metadata\n---\n\n" + local + "\n");
  configure(s, {prepend});
  const sync = () => s.ok([cli, "sync", s.work]);
  sync();
  const installed = s.read(skillPath);
  const header = installed.split("\n---\n", 1)[0];
  expect(header).toContain(description + marker);
  expect(header).not.toContain(local.split("\n")[0]);
  const onDisk = diskSkill(s);
  expect(onDisk.name).toBe(id);
  expect(onDisk.description).toBe(description + marker);
  expect(onDisk.body.split(/\n[ \t]*\n---\n[ \t]*\n/)).toEqual([
    "## 工作台本地补充规则\n\n" + local, coreBody,
  ]);
  const firstScreen = s.ok(["head", "-30", join(s.work, skillPath)]);
  expect(firstScreen).toContain(local.split("\n")[0]);
  expect(firstScreen).not.toContain("Core final line");
  expect(show(s).description).toBe(onDisk.description);
  expect(show(s).body.trim()).toBe(onDisk.body);
  sync();
  expect(s.read(skillPath)).toBe(installed);
  expect(show(s).description).toBe(description + marker);
  expect(show(s).body.trim()).toBe(onDisk.body);
}), 30_000);

test("S03 prepend resources track drift and failure preserves the installed files and lock", () => fixture(s => {
  const copied = join(s.root, "candidate");
  s.ok(["cp", "-R", dirname(dirname(candidate)), copied]);
  const cli = join(copied, "bin/forge");
  const directories = ["references", "assets", "scripts"];
  const core = join(copied, "core", skillDir);
  const links = (name: string) => directories.map(dir => `[${dir}](${dir}/${name}.md)`).join("\n");
  for (const dir of directories) {
    mkdirSync(join(core, dir), {recursive: true});
    writeFileSync(join(core, dir, "core.md"), `Core ${dir}\n`);
    s.privateFile(`${source}/${dir}/local.md`, `Local ${dir}\n`);
  }
  writeFileSync(join(core, "SKILL.md"), readFileSync(join(core, "SKILL.md"), "utf8") + "\n" + links("core") + "\n");
  s.ok([cli, "init", s.work]);
  configure(s, {prepend});
  s.privateFile(prepend, links("local"));
  const sync = () => s.ok([cli, "sync", s.work]);
  sync();
  expect(diskSkill(s).body).toContain(links("local"));
  for (const dir of directories) {
    expect(s.read(`${skillDir}/${dir}/local.md`)).toBe(`Local ${dir}\n`);
    expect(s.read(`${skillDir}/${dir}/core.md`)).toBe(`Core ${dir}\n`);
  }
  expect(JSON.parse(s.read(lockPath)).skill_customizations[id]).toMatchObject({mode: "prepend", source: prepend});
  expect(doctor(s).report.ok).toBe(true);

  const editedBody = "Local body edit\n" + links("local");
  s.privateFile(prepend, editedBody);
  expect(doctor(s).out).toMatch(/ready.*(?:sync|漂移)|(?:sync|漂移).*ready/i);
  sync();
  expect(diskSkill(s).body).toContain(editedBody);
  expect(doctor(s).report.ok).toBe(true);
  s.privateFile(source + "/scripts/local.md", "Updated script resource\n");
  expect(doctor(s).out).toMatch(/ready.*(?:sync|漂移)|(?:sync|漂移).*ready/i);
  sync();
  expect(s.read(skillDir + "/scripts/local.md")).toBe("Updated script resource\n");
  expect(doctor(s).report.ok).toBe(true);

  s.privateFile(source + "/outside.md", "Outside allowed resource path\n");
  s.privateFile(source + "/references/core.md", "Conflicting local resource bytes\n");
  const installedPaths = [skillPath, ...directories.flatMap(dir => [`${skillDir}/${dir}/core.md`, `${skillDir}/${dir}/local.md`])];
  const preserved = [...installedPaths, lockPath];
  const before = preserved.map(s.read);
  for (const [link, diagnostic] of [
    ["references/../outside.md", /escap|outside|travers|invalid|越界|路径/i],
    ["references/core.md", /conflict|collision|duplicate|冲突|争用/i],
  ] as const) {
    s.privateFile(prepend, `[Rejected resource](${link})\n`);
    refusal(s.run([cli, "sync", s.work]), diagnostic);
    expect(preserved.map(s.read)).toEqual(before);
  }
  s.privateFile(prepend, editedBody);
  sync();
  expect(installedPaths.map(s.read)).toEqual(before.slice(0, -1));
  expect(doctor(s).report.ok).toBe(true);
}), 30_000);

test("P02 a missing environment acceptance item preserves the v0.7.2 Guard decision for gh pr create", () => fixture(s => {
  const old = join(historicalKit(s, "0.7.2"), "bin/forge");
  const repo = join(s.work, "service");
  const runGuard = () => s.hook("PreToolUse", {
    cwd: repo,
    session_id: "fixture-main",
    tool_name: "Bash",
    tool_input: {command: 'gh pr create --title "Fixture PR" --body "Review fixture candidate"'},
  });
  s.ok([old, "init", s.work]);
  const configPath = ".workbench/workbench.yaml";
  const yaml = parse(s.read(configPath));
  yaml.repos = ["service"];
  mkdirSync(repo);
  s.git(repo, "init", "-b", "feature");
  s.git(repo, "-c", "user.email=fixture@example.invalid", "-c", "user.name=Fixture", "commit", "--allow-empty", "-m", "Initial fixture");
  const head = s.git(repo, "rev-parse", "HEAD").trim();
  yaml.extensions = {delivery: {endpoint: "pr"}};
  s.privateFile(configPath, stringify(yaml));
  s.ok([old, "sync", s.work]);
  s.ok([s.forge, "ledger", "open", "--id", "guard-contract", "--title", "Guard contract",
    "--repo", "service", "--branch", "feature", "--head", head, "--base", head, "--depth", "targeted"]);
  const baseline = runGuard();
  expect(baseline.length).toBeGreaterThan(0);
  expect(baseline.every(result => result.code === 0)).toBe(true);

  runSync(s);
  yaml.extensions.verification = {required_evidence: ["staging"]};
  s.privateFile(configPath, stringify(yaml));
  const readiness = s.run([s.forge, "ledger", "readiness", "guard-contract", "--json"]);
  refusal(readiness, /--kind\s+staging/);
  expect(runGuard()).toEqual(baseline);
}), 90_000);
