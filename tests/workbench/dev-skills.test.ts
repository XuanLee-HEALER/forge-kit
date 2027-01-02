import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { parse } from "yaml";
import { CORE_SKILLS } from "../../src/assets/skills";
import { kit, sandbox, type Sandbox } from "../helpers/sandbox";

const source = "dev-skills/book-writing";
const target = ".agents/skills/book-writing";
const sample = "---\nname: book-writing\ndescription: Book writing fixture\n---\n# Fixture\n";

function write(root: string, path: string, value: string) {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, value);
}

/** Compare file types, relative paths and bytes without following links. */
function snapshot(root: string): unknown {
  const info = lstatSync(root, { throwIfNoEntry: false });
  if (!info) return null;
  if (info.isSymbolicLink()) return ["link", readlinkSync(root)];
  if (info.isDirectory()) {
    return readdirSync(root)
      .sort()
      .map((name) => [name, snapshot(join(root, name))]);
  }
  expect(info.isFile()).toBe(true);
  return ["file", createHash("sha256").update(readFileSync(root)).digest("hex")];
}

function sync(s: Sandbox) {
  const just = Bun.which("just");
  if (!just) throw new Error("Development skill tests require just on PATH");
  return s.run([just, "sync-dev-skills"]);
}

function projected(s: Sandbox) {
  const result = sync(s);
  expect(result.code, result.out + result.err).toBe(0);
  expect(snapshot(join(s.work, target))).toEqual(snapshot(join(s.work, source)));
}

function setup(s: Sandbox) {
  s.fresh();
  for (const part of ["justfile", "scripts", "src", "core", "package.json", "kit.toml"]) {
    cpSync(join(kit, part), join(s.work, part), { recursive: true });
  }
  symlinkSync(join(kit, "node_modules"), join(s.work, "node_modules"));
  write(s.work, source + "/SKILL.md", sample);
  write(s.work, source + "/references/nested/example.txt", "nested original");
  write(s.work, ".agents/skills/local-only/SKILL.md", "unrelated");
}

function protectedSkills(s: Sandbox) {
  return [...CORE_SKILLS, "local-only"].map((id) => snapshot(join(s.work, ".agents/skills", id)));
}

test("A01 local development skills copy and update through just; managed sync preserves them", () => {
  const s = sandbox();
  try {
    setup(s);
    const protectedBefore = protectedSkills(s);
    projected(s);
    projected(s);
    write(s.work, source + "/SKILL.md", sample + "\nUpdated guidance\n");
    write(s.work, source + "/references/nested/example.txt", "new nested content");
    write(s.work, source + "/references/new.txt", "new resource");
    projected(s);
    projected(s);
    expect(protectedSkills(s)).toEqual(protectedBefore);
    const query = [s.forge, "instance", "show", "skill", "book-writing", "--json"];
    for (let i = 0; i < 2; i++) {
      s.ok([s.forge, "sync", s.work]);
      expect(snapshot(join(s.work, target))).toEqual(snapshot(join(s.work, source)));
      expect(JSON.parse(s.ok(query))).toMatchObject({
        source: "instance-installed",
        id: "book-writing",
        value: { description: "Book writing fixture" },
      });
      expect(s.read(".workbench/kit-lock.json")).not.toContain(target);
      expect(protectedSkills(s)).toEqual(protectedBefore);
    }
    projected(s);

    const other = join(s.root, "other-instance");
    s.ok([join(kit, "bin/forge"), "init", other], s.root);
    s.ok([join(kit, "bin/forge"), "sync", other], other);
    const absent = s.run(
      [join(other, ".workbench/bin/forge"), "instance", "show", "skill", "book-writing", "--json"],
      other,
    );
    expect(absent.code).not.toBe(0);
    expect(existsSync(join(other, target))).toBe(false);
    expect(readFileSync(join(other, ".workbench/kit-lock.json"), "utf8")).not.toContain(target);
  } finally {
    s.cleanup();
  }
}, 60_000);

test("A02 symbol links and core collisions reject changes and permit recovery", () => {
  const s = sandbox();
  try {
    setup(s);
    projected(s);
    const outside = join(s.root, "outside");
    write(outside, "sentinel", "outside directory");
    const outsideFile = join(s.root, "outside-file");
    writeFileSync(outsideFile, "outside file");
    const cases = [
      ["dev-skills", outside],
      [source, outside],
      [source + "/references", outside],
      [source + "/SKILL.md", outsideFile],
      [source + "/broken", join(s.root, "nonexistent")],
      [".agents", outside],
      [".agents/skills", outside],
      [target, outside],
      [target + "/references", outside],
      [target + "/SKILL.md", outsideFile],
      [target + "/broken", join(s.root, "nonexistent")],
    ] as const;
    for (const [path, linkTarget] of cases) {
      write(s.work, source + "/SKILL.md", sample + path);
      const original = join(s.work, path);
      const backup = join(s.root, "backup");
      const existed = existsSync(original);
      if (existed) renameSync(original, backup);
      symlinkSync(linkTarget, original);
      const roots = [join(s.work, "dev-skills"), join(s.work, ".agents"), outside, outsideFile, backup];
      const before = roots.map(snapshot);
      const result = sync(s);
      expect(result.code, path).not.toBe(0);
      expect(result.out + result.err, path).toMatch(
        /symlink|symbolic|符号链接|expected ordinary file or directory/i,
      );
      expect(result.out + result.err, path).toContain(path);
      expect(roots.map(snapshot), path).toEqual(before);
      rmSync(original);
      if (existed) renameSync(backup, original);
      projected(s);
    }

    const protectedBefore = protectedSkills(s);
    write(s.work, source + "/SKILL.md", sample + "pending update");
    const collision = "dev-skills/review";
    write(s.work, collision + "/SKILL.md", "must not replace the core skill");
    const roots = [join(s.work, "dev-skills"), join(s.work, ".agents"), outside, outsideFile];
    const before = roots.map(snapshot);
    const result = sync(s);
    expect(result.code).not.toBe(0);
    expect(result.out + result.err).toMatch(/review/i);
    expect(roots.map(snapshot)).toEqual(before);
    rmSync(join(s.work, collision), { recursive: true });
    projected(s);
    expect(protectedSkills(s)).toEqual(protectedBefore);
  } finally {
    s.cleanup();
  }
}, 60_000);

test("A03 development skill is tracked and stays outside managed and distribution assets", () => {
  const s = sandbox();
  try {
    expect(s.git(kit, "ls-files", "--", source + "/SKILL.md").trim()).toBe(source + "/SKILL.md");
    expect(s.git(kit, "check-ignore", target + "/SKILL.md").trim()).toBe(target + "/SKILL.md");
    expect(s.git(kit, "ls-files", "--", target).trim()).toBe("");
    const manifest = JSON.parse(readFileSync(join(kit, "package.json"), "utf8"));
    expect(manifest.files).toEqual(expect.arrayContaining(["core", "global-skills", "dist/docs"]));
    expect(manifest.files.join("\n")).not.toMatch(/dev-skills|book-writing|^\.agents(?:\/|$)/m);
    const managed = Bun.TOML.parse(readFileSync(join(kit, "kit.toml"), "utf8"));
    expect(JSON.stringify(managed)).not.toMatch(/dev-skills|book-writing/);
    for (const root of ["core", "global-skills"]) {
      const paths = [...new Bun.Glob("**/*").scanSync({ cwd: join(kit, root), dot: true })];
      expect(paths.join("\n")).not.toMatch(/(?:^|\/)(?:dev-skills|book-writing)(?:\/|$)/m);
    }
  } finally {
    s.cleanup();
  }
});

function checkWritingSkill(document: string) {
  const match = /^---\r?\n([\s\S]+?)\r?\n---\r?\n([\s\S]+)$/.exec(document);
  expect(match).not.toBeNull();
  const header = parse(match![1]);
  expect(header.name).toBe("book-writing");
  for (const concept of [/Book|书/i, /写作|编写|writ/i, /修订|改写|revis/i, /局部重构|refactor/i]) {
    expect(header.description).toMatch(concept);
  }

  const body = match![2];
  const principleSection = /^##[^\n]*(?:原则|principles)[^\n]*\n([\s\S]*?)(?=^## |(?![\s\S]))/im.exec(body);
  expect(principleSection).not.toBeNull();
  const principles = principleSection![1].match(/^\d+[.)] .+/gm) ?? [];
  expect(principles).toHaveLength(6);
  for (const [index, concept] of [
    /当前|现有|current/i,
    /自顶向下|top.down/i,
    /业务|business/i,
    /2\s*[-–—至到]\s*4\s*句|2\s*[-–—]\s*4\s*sentences/i,
    /引用框|blockquote/i,
    /序言|前言|preface/i,
  ].entries()) {
    expect(principles[index]).toMatch(concept);
  }
  const terminology = /^##[^\n]*(?:术语|terminology)[^\n]*\n([\s\S]*?)(?=^## |(?![\s\S]))/im.exec(body);
  expect(terminology).not.toBeNull();
  for (const term of ["技能", "阶段签收", "签收链", "活动阶段", "物化"]) {
    expect(terminology![1]).toMatch(new RegExp("^\\|[^\\n]*" + term + "[^\\n]*\\|", "m"));
  }
  const antipatterns = /^##[^\n]*(?:反模式|anti.pattern)[^\n]*\n([\s\S]*?)(?=^## |(?![\s\S]))/im.exec(body);
  expect(antipatterns).not.toBeNull();
  expect(antipatterns![1]).toMatch(/^[-*] .+/m);
}

test("A04 book writing skill defines its scope and all required guidance", () => {
  const document = readFileSync(join(kit, source, "SKILL.md"), "utf8");
  checkWritingSkill(document);
  checkWritingSkill(document.replace("当前完整系统", "现有完整系统").replace("编写", "写作"));
  expect(() => checkWritingSkill(document.replace(/^---[\s\S]*?^---\n/m, ""))).toThrow();
  expect(() => checkWritingSkill(document.replace("name: book-writing", "name: another-skill"))).toThrow();
  for (let number = 1; number <= 6; number++) {
    expect(() =>
      checkWritingSkill(document.replace(new RegExp("^" + number + "\\. .+\\n", "m"), "")),
    ).toThrow();
  }
  expect(() =>
    checkWritingSkill(document.replace(/^##[^\n]*反模式[^\n]*\n[\s\S]*?(?=^## |(?![\s\S]))/m, "")),
  ).toThrow();
});
