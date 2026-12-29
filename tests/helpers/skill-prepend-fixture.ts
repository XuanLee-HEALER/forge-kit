import { expect } from "bun:test";
import { existsSync } from "node:fs";
import { parse, stringify } from "yaml";
import { success } from "./lifecycle-fixture";
import { sandbox, type Sandbox } from "./sandbox";

export const id = "ready";

export const skillDir = ".agents/skills/" + id;

export const skillPath = skillDir + "/SKILL.md";

export const config = ".workbench/workbench.yaml";

export const lockPath = ".workbench/kit-lock.json";

export const source = ".workbench/local-skills";

export const prepend = source + "/prepend.md";

export const marker = "（含工作台本地补充规则）";

export function fixture(run: (s: Sandbox) => void) {
  const s = sandbox();
  try {
    run(s);
  } finally {
    s.cleanup();
    expect(existsSync(s.root)).toBe(false);
  }
}

export function configure(s: Sandbox, entry?: unknown, skillId = id) {
  const yaml = parse(s.read(config));
  s.privateFile(
    config,
    stringify({ ...yaml, extensions: entry === undefined ? {} : { skills: { [skillId]: entry } } }),
  );
}

export function readSkill(document: string) {
  const [, metadata, body] = document.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/)!;
  return { ...parse(metadata), body: body.trim() };
}

export const diskSkill = (s: Sandbox) => readSkill(s.read(skillPath));

export const show = (s: Sandbox) =>
  success(s.run([s.forge, "instance", "show", "skill", id, "--json"])).value;

export function doctor(s: Sandbox) {
  const result = s.run([s.forge, "doctor", s.work, "--json"]);
  return { ...result, report: JSON.parse(result.out) };
}
