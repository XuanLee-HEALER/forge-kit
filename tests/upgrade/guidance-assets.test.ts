import { currentVersion } from "../helpers/current-version";
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { digest, historicalKit, releaseCLI } from "../helpers/historical-kit";
import { assertInstalledTriage, playbookPath } from "../helpers/pr-triage-installation";
import { sandbox } from "../helpers/sandbox";

test("sync upgrades the six v0.7.7 guidance assets and installs long verification delegation", () => {
  const s = sandbox();
  const roles = ["implementer", "reviewer-business", "reviewer-quality"];
  const skills = ["bugfix", "pr-triage"];
  const rubric = "references/risk-rubric.md";
  const rubricPath = `.agents/skills/review/${rubric}`;
  const rolePath = (name: string) => `.codex/agents/${name}.toml`;
  const skillPath = (id: string) => `.agents/skills/${id}/SKILL.md`;
  const paths = [...roles.map(rolePath), ...skills.map(skillPath), rubricPath];
  const delegationPaths = ["AGENTS.md", skillPath("verify")];
  const lockPath = ".workbench/kit-lock.json";
  const instructions = (body: string) =>
    (Bun.TOML.parse(body) as { developer_instructions: string }).developer_instructions;

  try {
    const previous = join(historicalKit(s, "0.7.6"), "bin/forge");
    s.ok([previous, "init", s.work]);
    const oldLock = JSON.parse(s.read(lockPath));
    expect(oldLock.kit_version).toBe("0.7.6");
    expect(existsSync(join(s.work, skillPath("pr-triage")))).toBe(true);
    expect(existsSync(join(s.work, playbookPath))).toBe(false);
    expect(Object.hasOwn(oldLock.managed_files, playbookPath)).toBe(false);
    const before = paths.map(s.read);
    const priorDelegation = delegationPaths.map(s.read);

    const candidate = releaseCLI(s);
    const release = dirname(dirname(candidate));
    const sync = [candidate, "sync", s.work];
    const result = JSON.parse(s.ok(sync));
    const managed = assertInstalledTriage(s, release, candidate);
    const hashes = Object.fromEntries(
      [...paths, playbookPath].map((path) => [path, digest(join(s.work, path))]),
    );
    const expectedLock = { kit_version: currentVersion, managed_files: hashes };
    expect(result.lock).toMatchObject(expectedLock);
    expect(JSON.parse(s.read(lockPath))).toMatchObject(expectedLock);
    expect(JSON.parse(readFileSync(join(release, "package.json"), "utf8")).version).toBe(
      expectedLock.kit_version,
    );

    for (const [index, path] of paths.entries()) {
      const installed = s.read(path);
      const released = readFileSync(join(release, "core", path), "utf8");
      expect(installed, path).not.toBe(before[index]);
      if (path.endsWith(".toml")) expect(instructions(installed), path).toBe(instructions(released));
      else expect(installed, path).toBe(released);
    }

    const showSkill = (id: string): { source: string; value: { body: string; path: string } } =>
      JSON.parse(s.ok([s.forge, "instance", "show", "skill", id, "--json"]));
    for (const id of skills) {
      const skill = showSkill(id);
      expect(skill.source).toBe("core");
      expect(s.read(skillPath(id))).toContain(skill.value.body.trim());
    }
    const bugfix = showSkill("bugfix").value.body;
    expect(bugfix).toContain("--depth targeted");
    expect(bugfix).toContain("scope.md");
    const review = showSkill("review").value;
    expect(review.body).toContain(`](${rubric})`);
    expect(digest(join(dirname(review.path), rubric))).toBe(hashes[rubricPath]!);

    // D01: Sync overwrites the old managed guidance and doctor accepts the upgraded instance.
    for (const [index, path] of delegationPaths.entries()) {
      const installed = s.read(path);
      const guidance = installed
        .split("\n")
        .find((line) => line.includes("executor") && /全套测试|全测/.test(line));
      expect(guidance, path).toBeDefined();
      expect(priorDelegation[index], path).not.toContain(guidance!);
      expect(readFileSync(join(release, "core", path), "utf8"), path).toContain(guidance!);
      for (const text of ["构建", "隔离检出", "一次", "正式回执", "关键结果", "轮询"]) {
        expect(guidance, path).toContain(text);
      }
      if (path === "AGENTS.md") {
        expect(installed).toMatch(/首次或重新派发[^\n]*`executor`[^\n]*fork_turns="none"/);
        expect(guidance).toMatch(/完整验证[^\n]*一次返回正式回执/);
      } else {
        expect(guidance, path).toContain('fork_turns="none"');
        expect(guidance, path).toMatch(/首次/);
        expect(guidance, path).toMatch(/(?:验证|运行至)结束/);
      }
      expect(guidance, path).not.toMatch(/\bgpt-\S+|\bclaude-\S+|\bgemini-\S+/i);
    }
    const help = s.ok([s.forge, "verify", "--help"]);
    expect(help).not.toMatch(/executor|fork_turns|轮询/);

    expect(JSON.parse(s.ok(sync)).lock).toMatchObject(expectedLock);
    expect(assertInstalledTriage(s, release, candidate)).toEqual(managed);
    expect(JSON.parse(s.ok([s.forge, "doctor", s.work, "--json"]))).toMatchObject({ ok: true, issues: [] });
  } finally {
    s.cleanup();
    expect(existsSync(s.root)).toBe(false);
  }
}, 30_000);
