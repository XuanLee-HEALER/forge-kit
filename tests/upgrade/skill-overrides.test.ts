import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse, stringify } from "yaml";
import { digest, historicalKit, releaseCLI } from "../helpers/historical-kit";
import { sandbox, type Sandbox } from "../helpers/sandbox";

const lockPath = ".workbench/kit-lock.json";
const configPath = ".workbench/workbench.yaml";
const id = "ready";
const skillDir = `.agents/skills/${id}`;
const skillPath = `${skillDir}/SKILL.md`;
const sourceDir = ".workbench/local-skills";

const overrideDir = `${sourceDir}/ready`;

const override = "---\nname: ready\ndescription: Private override fixture\n---\n\nPrivate override body.\n";
const suiteTimeout = 45_000;

function configure(s: Sandbox, extensions: Record<string, unknown>, repos?: string[]) {
  const cfg = parse(s.read(configPath));
  s.privateFile(configPath, stringify({ ...cfg, ...(repos && { repos }), extensions }));
}

function skill(s: Sandbox, name = id) {
  return JSON.parse(s.ok([s.forge, "instance", "show", "skill", name, "--json"]));
}

test(
  "S05 upgrading a v0.6.4 override establishes the core baseline and reports a subsequent change",
  () => {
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
      expect(
        output.split("\n").some((line) => /ready/.test(line) && /core|核心|base|override|覆写/i.test(line)),
      ).toBe(true);
      expect(s.read(lockPath)).not.toContain(oldDigest);
      expect(s.read(lockPath)).toMatch(new RegExp(`"core_base_sha256"\\s*:\\s*"${digest(core)}"`));
      expect(s.read(skillPath)).toBe(override);
      expect(skill(s).value.body.trim()).toBe("Private override body.");
    } finally {
      s.cleanup();
    }
  },
  suiteTimeout,
);
