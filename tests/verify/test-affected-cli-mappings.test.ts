import { expect, test } from "bun:test";
import { copyFileSync, mkdirSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { kit, sandbox } from "../helpers/sandbox";

test("S03 includes implicit CLI and apply callers with directory boundaries and a deduplicated union", () => {
  const s = sandbox();
  try {
    s.privateFile("package.json", '{"scripts":{"test:affected":"bun scripts/test-affected.ts"}}');
    s.privateFile("scripts/test-all.ts", "console.log(JSON.stringify(process.argv.slice(2)));");
    for (const path of [
      "scripts/test-affected.ts",
      "scripts/test-affected-domains.ts",
      "src/git/changed-paths.ts",
      "src/git/git.ts",
      "src/shared/read-observer.ts",
    ]) {
      const target = join(s.work, path);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(join(kit, path), target);
    }
    mkdirSync(join(s.work, "node_modules"));
    symlinkSync(join(kit, "node_modules/commander"), join(s.work, "node_modules/commander"));

    const probe = (domain: string) => `src/${domain}/deep/nested/probe.ts`;
    const witness = (domain: string) => `tests/${domain}/deep/nested/probe.test.ts`;
    for (const domain of ["bin", "apply", "cli", "bin-other", "apply-other"])
      s.privateFile(probe(domain), "// No static consumers");
    for (const domain of ["cli", "apply", "bin", "cli-other", "apply-other", "verify"])
      s.privateFile(witness(domain), "// Test through a subprocess");
    s.privateFile("src/independent.ts", "export const marker = 1;");
    s.privateFile("tests/static.test.ts", 'import "../src/independent";');

    const run = (...paths: string[]) =>
      s.run([process.execPath, "run", "test:affected", ...paths.flatMap((path) => ["--changed-file", path])]);
    const select = (...paths: string[]) => {
      const result = run(...paths);
      expect(result.code, result.err || result.out).toBe(0);
      return JSON.parse(result.out);
    };
    expect(select(probe("bin"))).toEqual([witness("cli")]);
    expect(select(probe("apply"))).toEqual([witness("apply")]);
    for (const domain of ["bin-other", "apply-other"]) {
      const result = run(probe(domain));
      expect(result.code, result.err || result.out).toBe(0);
      expect(result.out.trim()).toBe("0 affected test files");
    }
    expect(select(probe("bin"), probe("apply"), probe("cli"), "src/independent.ts")).toEqual([
      witness("apply"),
      witness("cli"),
      "tests/static.test.ts",
    ]);
  } finally {
    s.cleanup();
  }
});
