import { expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const root = join(import.meta.dir, "../..");

/** Run the same structure entry point as the check script against an isolated repository layout. */
function checkStructure(files: Record<string, string>) {
  const cwd = mkdtempSync(join(tmpdir(), "forge-structure-"));
  try {
    mkdirSync(join(cwd, "src"));
    mkdirSync(join(cwd, "tests"));
    copyFileSync(join(root, "tsconfig.json"), join(cwd, "tsconfig.json"));
    for (const [path, contents] of Object.entries(files)) {
      const target = join(cwd, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, contents);
    }
    const result = Bun.spawnSync([process.execPath, join(root, "scripts/check-structure.ts")], { cwd });
    return { code: result.exitCode, stderr: result.stderr.toString() };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

test.each(["tests/misplaced.test.ts", "src/misplaced.ts"])("reports misplaced file %s", (path) => {
  const { code, stderr } = checkStructure({ [path]: "export {};\n" });
  expect(code, stderr).not.toBe(0);
  expect(stderr).toContain(path);
});

/** Require a closed chain of repository-relative paths, allowing any starting module. */
function expectCycle(files: Record<string, string>, paths: string[]) {
  const { code, stderr } = checkStructure(files);
  expect(code, stderr).not.toBe(0);
  const chains = paths.map((path, index) =>
    [...paths.slice(index), ...paths.slice(0, index), path].join(" -> "),
  );
  expect(chains, stderr).toContain(stderr.trim().replace(/^Circular source dependency: /, ""));
}

test("reports a multi-module cycle through static imports, an index module and a re-export", () => {
  expectCycle(
    {
      "src/domain/a.ts": 'import "./nested";\n',
      "src/domain/nested/index.ts": 'export * from "../z";\n',
      "src/domain/z.ts": 'import "./a.js";\n',
    },
    ["src/domain/a.ts", "src/domain/nested/index.ts", "src/domain/z.ts"],
  );
});

test.each([
  ["dynamic import", 'export const load = () => import("./b");\n'],
  ["require", 'export const load = () => require("./b");\n'],
  ["type-only import", 'import type { B } from "./b";\nexport type A = B;\n'],
])("reports a cycle through a %s", (_name, contents) => {
  expectCycle(
    {
      "src/domain/a.ts": contents,
      "src/domain/b.ts": 'import "./a";\nexport type B = string;\n',
    },
    ["src/domain/a.ts", "src/domain/b.ts"],
  );
});

test("reports a self-cycle", () => {
  expectCycle({ "src/domain/self.ts": 'import "./self";\n' }, ["src/domain/self.ts"]);
});

test("accepts a shared downstream dependency and a large module", () => {
  const largeModule = Array.from(
    { length: 2_000 },
    (_, index) => `export const value${index} = ${index};`,
  ).join("\n");
  const { code, stderr } = checkStructure({
    "src/domain/entry.ts": 'import "./left";\nimport "./right";\n',
    "src/domain/left.ts": 'import "./shared";\n',
    "src/domain/right.ts": 'import "./shared";\n',
    "src/domain/shared.ts": largeModule,
    "tests/domain/nested.test.ts": "export {};\n",
  });
  expect(code, stderr).toBe(0);
});
