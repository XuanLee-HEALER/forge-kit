import { expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const root = join(import.meta.dir, "../..");

/** Create an isolated repository layout and remove it even if an assertion fails. */
function withStructureFixture<T>(files: Record<string, string>, evaluate: (cwd: string) => T): T {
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
    return evaluate(cwd);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

/** Run the same structure entry point as the check script from the fixture repository. */
function runStructureCheck(cwd: string) {
  const result = Bun.spawnSync([process.execPath, join(root, "scripts/check-structure.ts")], { cwd });
  return { code: result.exitCode, stderr: result.stderr.toString() };
}

function checkStructure(files: Record<string, string>) {
  return withStructureFixture(files, runStructureCheck);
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

test("S01 accepts permitted domain dependencies and shared downstream modules", () => {
  const { code, stderr } = checkStructure({
    "src/shared/paths.ts": 'export const rootPath = ".";\n',
    "src/git/refs.ts": 'export { rootPath } from "../shared/paths";\n',
    "src/ledger/readiness/summary.ts": "export const readSummary = () => ({ ready: true });\n",
    "src/ledger/cli/status.ts": 'export { readSummary } from "../readiness/summary";\n',
    "src/ui/projections/readiness.ts": 'export { readSummary } from "../../ledger/readiness/summary";\n',
    "src/ui/registry.ts": 'export const registry = "registry.json";\n',
    "src/ui/cli.ts": 'export { registry } from "./registry";\n',
    "src/ui/auto-register.ts": 'export { registry } from "./registry";\n',
    "src/cli/cli-ui.ts": 'export { registry } from "../ui/cli";\n',
    "src/workbench/install.ts": 'export { registry } from "../ui/auto-register";\n',
  });
  expect(code, stderr).toBe(0);
  expect(stderr).not.toContain("Boundary rule");
  expect(stderr).not.toContain("Circular source dependency:");
});

/** Check the exact resolved edge and rule in one diagnostic for an acyclic fixture. */
function expectBoundaryViolation(
  { code, stderr }: ReturnType<typeof runStructureCheck>,
  rule: number,
  source: string,
  target: string,
) {
  expect(code, stderr).not.toBe(0);
  expect(stderr.trim().split("\n")).toContain(`Boundary rule ${rule}: ${source} -> ${target}`);
  expect(stderr).not.toContain("Circular source dependency:");
}

test("S02 and S07 reject a shared-to-git import and pass after correcting it in place", () => {
  const source = "src/shared/nested/consumer.ts";
  const target = "src/git/nested/target.ts";
  withStructureFixture(
    {
      [source]: 'import { value } from "../../git/nested/target";\nexport const result = value;\n',
      [target]: "export const value = 1;\n",
      "src/shared/nested/local.ts": "export const value = 2;\n",
    },
    (cwd) => {
      expectBoundaryViolation(runStructureCheck(cwd), 1, source, target);

      writeFileSync(join(cwd, source), 'import { value } from "./local";\nexport const result = value;\n');
      const { code, stderr } = runStructureCheck(cwd);
      expect(code, stderr).toBe(0);
      expect(stderr).not.toContain(`Boundary rule 1: ${source} -> ${target}`);
    },
  );
});

test.each([
  [
    "S03 rejects a git-to-workbench type import",
    2,
    "src/git/nested/consumer.ts",
    'import type { Value } from "../../workbench/nested/target";\nexport type Result = Value;\n',
    "src/workbench/nested/target.ts",
    "export type Value = string;\n",
  ],
  [
    "S04 rejects a verify-to-ui index re-export",
    3,
    "src/verify/nested/consumer.ts",
    'export { value } from "../../ui/nested";\n',
    "src/ui/nested/index.ts",
    "export const value = 1;\n",
  ],
  [
    "S05 rejects a ledger spec-to-cli dynamic import",
    4,
    "src/ledger/spec/nested/consumer.ts",
    'export const load = () => import("../../cli/nested/target");\n',
    "src/ledger/cli/nested/target.ts",
    "export const value = 1;\n",
  ],
  [
    "S06 rejects a ui-to-ledger delivery require",
    5,
    "src/ui/nested/consumer.ts",
    'export const load = () => require("../../ledger/delivery/nested/target");\n',
    "src/ledger/delivery/nested/target.ts",
    "export const value = 1;\n",
  ],
] as const)("%s", (_name, rule, source, sourceContents, target, targetContents) => {
  const result = checkStructure({ [source]: sourceContents, [target]: targetContents });
  expectBoundaryViolation(result, rule, source, target);
});
