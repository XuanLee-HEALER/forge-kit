import { currentVersion } from "./current-version";
import { expect } from "bun:test";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { digest } from "./historical-kit";
import type { Sandbox } from "./sandbox";

export const skillPath = ".agents/skills/pr-triage/SKILL.md";
export const playbookResource = "references/triage-playbook.md";
export const playbookPath = join(dirname(skillPath), playbookResource);

/** Assert the actual projected bytes, their lock entries, discoverability and health through the CLI. */
export function assertInstalledTriage(s: Sandbox, source: string, cli: string) {
  const lock = JSON.parse(s.read(".workbench/kit-lock.json"));
  expect(lock.kit_version).toBe(currentVersion);
  for (const path of [skillPath, playbookPath]) {
    const released = join(source, "core", path);
    const installed = join(s.work, path);
    expect(readFileSync(installed), path).toEqual(readFileSync(released));
    expect(digest(installed), path).toBe(digest(released));
    expect(lock.managed_files[path], path).toBe(digest(released));
  }
  const skill = JSON.parse(s.ok([cli, "instance", "show", "skill", "pr-triage", "--json"]));
  expect(skill.source).toBe("core");
  expect(skill.value.description.trim().length).toBeGreaterThan(0);
  expect(realpathSync(skill.value.path)).toBe(realpathSync(join(s.work, skillPath)));
  expect(s.read(skillPath)).toContain(skill.value.body.trim());
  const resource = skill.value.body.match(/\]\((references\/triage-playbook\.md)\)/)?.[1];
  expect(resource).toBe(playbookResource);
  const reference = join(dirname(skill.value.path), resource!);
  expect(realpathSync(reference)).toBe(realpathSync(join(s.work, playbookPath)));
  expect(readFileSync(reference)).toEqual(readFileSync(join(source, "core", playbookPath)));
  expect(JSON.parse(s.ok([cli, "doctor", s.work, "--json"]))).toMatchObject({ ok: true, issues: [] });
  return lock.managed_files;
}
