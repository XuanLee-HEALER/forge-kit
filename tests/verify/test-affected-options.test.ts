import { expect, test } from "bun:test";
import { readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { kit, sandbox } from "../helpers/sandbox";

test("S01 distinguishes a missing value before another option from a file named like an option", () => {
  const s = sandbox();
  try {
    for (const path of [
      "package.json",
      "scripts/test-affected.ts",
      "scripts/test-affected-domains.ts",
      "src/git/changed-paths.ts",
      "src/git/git.ts",
      "src/shared/read-observer.ts",
    ]) {
      s.privateFile(path, readFileSync(join(kit, path), "utf8"));
    }
    symlinkSync(join(kit, "node_modules"), join(s.work, "node_modules"));
    s.privateFile("scripts/test-all.ts", "console.log(JSON.stringify(process.argv.slice(2)));\n");
    s.privateFile("--base", "export {};\n");
    s.privateFile("tests/consumer.test.ts", 'import "../--base";\n');
    s.privateFile("tests/unrelated.test.ts", "export {};\n");

    const run = (...args: string[]) => s.run([process.execPath, "run", "test:affected", ...args]);
    for (const adjacent of ["--base", "--changed-file", "--changed-file=tests/unrelated.test.ts"]) {
      const result = run("--changed-file", adjacent);
      expect(result.code, result.out + result.err).toBe(1);
      expect(result.err).toMatch(/--changed-file.*argument missing/);
      expect(result.out).toBe("");
    }
    for (const args of [["--changed-file=--base"], ["--changed-file", "./--base"]]) {
      const result = run(...args);
      expect(result.code, result.out + result.err).toBe(0);
      expect(JSON.parse(result.out)).toEqual(["tests/consumer.test.ts"]);
    }
  } finally {
    s.cleanup();
  }
});

test("D1 public affected-test help explains the SHA checkout and working-tree alternatives", () => {
  const s = sandbox();
  try {
    const result = s.run([process.execPath, "run", "test:affected", "--help"], kit);
    expect(result.code, result.out + result.err).toBe(0);
    const help = result.out.replace(/\s+/g, " ");
    expect(help).toMatch(/--base and --head together/i);
    expect(help).toMatch(/--head must match the current HEAD/i);
    expect(help).toMatch(/clean.*untracked files.*submodule changes/i);
    expect(help).toMatch(/exits with status 1.*before running any tests or falling back to test:all/i);
    expect(help).toMatch(/repeat --changed-file.*both paths for renames/i);
  } finally {
    s.cleanup();
  }
});
