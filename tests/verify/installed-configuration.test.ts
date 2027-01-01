import { currentVersion } from "../helpers/current-version";
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { releaseCLI } from "../helpers/historical-kit";
import { kit, sandbox } from "../helpers/sandbox";

test("T08 candidate package and installed skills carry the public verification configuration", () => {
  const s = sandbox();
  try {
    const candidate = releaseCLI(s);
    const release = dirname(dirname(candidate));
    s.ok([candidate, "init", s.work]);
    const show = (name: string) =>
      JSON.parse(s.ok([s.forge, "instance", "show", "skill", name, "--json"])).value.body;
    const apply = show("apply");
    const verify = show("verify");
    expect(apply).toMatch(/actions/);
    expect(apply).toMatch(/stages/);
    expect(apply).toMatch(/verification\.repos|仓级/);
    expect(verify).toMatch(/worktree/);
    expect(verify).toMatch(/isolated/);
    expect(verify).toMatch(/\$apply|extensions\.verification/);
    const template = readFileSync(join(release, "templates/workbench.yaml"), "utf8");
    for (const text of ["verification:", "worktree", "isolated", "stages:"]) expect(template).toContain(text);
    expect(JSON.parse(readFileSync(join(release, "package.json"), "utf8")).version).toBe(currentVersion);
    expect(Bun.TOML.parse(readFileSync(join(release, "kit.toml"), "utf8"))).toMatchObject({
      kit: { version: currentVersion },
    });

    const sentinel = "PRIVATE_VERIFICATION_FIXTURE_SENTINEL";
    for (const name of [
      "AGENTS.local.md",
      ".workbench/specs/test/scope.md",
      ".workbench/runs/test/receipt.json",
      ".workbench/env/credentials",
    ]) {
      const path = join(release, name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, sentinel);
    }
    const tar = join(s.root, "candidate.tgz");
    s.ok(["bun", "pm", "pack", "--ignore-scripts", "--filename", tar], release);
    const listed = s.ok(["tar", "-tf", tar]);
    expect(listed).not.toMatch(/(?:\.workbench|^package\/AGENTS\.local\.md$|\/tests\/)/m);
    for (const expected of [
      "bin/forge",
      "dist/cli.js",
      "dist/ui-server.js",
      "dist/ui/index.html",
      "dist/ui/app.js",
      "dist/ui/app.css",
      "kit.toml",
      "package.json",
      "core/AGENTS.md",
      "core/.agents/skills/review/references/api-doc-rubric.md",
      "templates/workbench.yaml",
    ])
      expect(listed).toContain("package/" + expected);
    const unpacked = join(s.root, "unpacked");
    mkdirSync(unpacked);
    s.ok(["tar", "-xf", tar, "-C", unpacked]);
    for (const asset of ["cli.js", "ui-server.js", "ui/index.html", "ui/app.js", "ui/app.css"]) {
      expect(readFileSync(join(unpacked, "package/dist", asset))).toEqual(
        readFileSync(join(release, "dist", asset)),
      );
    }
    const installedDocs = join(unpacked, "package/dist/docs");
    const releaseDocs = join(release, "dist/docs");
    const bookFiles = (root: string) =>
      Array.from(new Bun.Glob("**/*").scanSync({ cwd: root, dot: true, onlyFiles: true })).sort();
    expect(bookFiles(installedDocs)).toEqual(bookFiles(releaseDocs));
    for (const page of [
      "index.html",
      "00-start/installation.html",
      "00-start/quick-start.html",
      "03-control-plane/workbench-and-config.html",
    ])
      expect(bookFiles(installedDocs)).toContain(page);
    for (const path of bookFiles(releaseDocs))
      expect(readFileSync(join(installedDocs, path)), path).toEqual(readFileSync(join(releaseDocs, path)));
    for (const path of new Bun.Glob("**/*").scanSync({ cwd: unpacked, dot: true, onlyFiles: true }))
      expect(readFileSync(join(unpacked, path), "utf8"), path).not.toContain(sentinel);
    const obsolete = "lang-check";
    for (const dir of ["src", "core"])
      for (const path of new Bun.Glob("**/*").scanSync({ cwd: join(kit, dir), dot: true, onlyFiles: true }))
        expect(readFileSync(join(kit, dir, path), "utf8"), path).not.toContain(obsolete);
    for (const path of [join(kit, "src", obsolete + ".ts"), join(kit, "tests", obsolete + ".test.ts")])
      expect(existsSync(path)).toBe(false);
  } finally {
    s.cleanup();
  }
}, 20_000);
