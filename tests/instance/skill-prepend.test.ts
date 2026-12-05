import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse } from "yaml";
import { releaseCLI } from "../helpers/historical-kit";
import { refusal } from "../helpers/v070-lifecycle";
import { sandbox } from "../helpers/sandbox";
import {
  id,
  skillDir,
  skillPath,
  lockPath,
  source,
  prepend,
  marker,
  fixture,
  configure,
  diskSkill,
  show,
  doctor,
} from "../helpers/skill-prepend-fixture";

const description = "Core fixture description";
const coreBody = [
  "Core first line",
  ...Array.from({ length: 65 }, (_, index) => `Core rule ${index + 1}`),
  "Core final line",
].join("\n");
const bundle = sandbox();
let candidate: string;

beforeAll(() => {
  candidate = releaseCLI(bundle);
});
afterAll(() => bundle.cleanup());

test(
  "S02 prepend is discoverable from metadata and the first 30 lines, and sync is reproducible",
  () =>
    fixture((s) => {
      // Copy the release so that changing this Core manifest cannot affect another fixture.
      const copied = join(s.root, "candidate");
      s.ok(["cp", "-R", dirname(dirname(candidate)), copied]);
      const cli = join(copied, "bin/forge");
      writeFileSync(
        join(copied, "core", skillPath),
        `---\nname: ready\ndescription: ${description}\n---\n\n${coreBody}\n`,
      );
      s.ok([cli, "init", s.work]);
      const local = "Fixture local rules begin here.\nUse this local workflow first.";
      s.privateFile(
        prepend,
        "---\nname: ignored\ndescription: Ignored local metadata\n---\n\n" + local + "\n",
      );
      configure(s, { prepend });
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
        "## 工作台本地补充规则\n\n" + local,
        coreBody,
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
    }),
  30_000,
);

test(
  "S03 prepend resources track drift and failure preserves the installed files and lock",
  () =>
    fixture((s) => {
      const copied = join(s.root, "candidate");
      s.ok(["cp", "-R", dirname(dirname(candidate)), copied]);
      const cli = join(copied, "bin/forge");
      const directories = ["references", "assets", "scripts"];
      const core = join(copied, "core", skillDir);
      const links = (name: string) => directories.map((dir) => `[${dir}](${dir}/${name}.md)`).join("\n");
      for (const dir of directories) {
        mkdirSync(join(core, dir), { recursive: true });
        writeFileSync(join(core, dir, "core.md"), `Core ${dir}\n`);
        s.privateFile(`${source}/${dir}/local.md`, `Local ${dir}\n`);
      }
      writeFileSync(
        join(core, "SKILL.md"),
        readFileSync(join(core, "SKILL.md"), "utf8") + "\n" + links("core") + "\n",
      );
      s.ok([cli, "init", s.work]);
      configure(s, { prepend });
      s.privateFile(prepend, links("local"));
      const sync = () => s.ok([cli, "sync", s.work]);
      sync();
      expect(diskSkill(s).body).toContain(links("local"));
      for (const dir of directories) {
        expect(s.read(`${skillDir}/${dir}/local.md`)).toBe(`Local ${dir}\n`);
        expect(s.read(`${skillDir}/${dir}/core.md`)).toBe(`Core ${dir}\n`);
      }
      expect(JSON.parse(s.read(lockPath)).skill_customizations[id]).toMatchObject({
        mode: "prepend",
        source: prepend,
      });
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
      const installedPaths = [
        skillPath,
        ...directories.flatMap((dir) => [`${skillDir}/${dir}/core.md`, `${skillDir}/${dir}/local.md`]),
      ];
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
    }),
  30_000,
);
