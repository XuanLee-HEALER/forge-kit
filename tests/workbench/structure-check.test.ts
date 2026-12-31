import { expect, test } from "bun:test";
import {
  copyFileSync,
  readFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";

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
    "src/cli/ledger/status.ts": 'export { readSummary } from "../../ledger/readiness/summary";\n',
    "src/ui/projections/readiness.ts": 'export { readSummary } from "../../ledger/readiness/summary";\n',
    "src/instance-registry/registry.ts": 'export const registry = "registry.json";\n',
    "src/ui/cli.ts": 'export { registry } from "../instance-registry/registry";\n',
    "src/instance-registry/auto-register.ts": 'export { registry } from "./registry";\n',
    "src/rex/navigation.ts": 'export { registry } from "../instance-registry/registry";\n',
    "src/cli/cli-ui.ts": 'export { registry } from "../ui/cli";\n',
    "src/workbench-ops/install.ts": 'export { registry } from "../instance-registry/auto-register";\n',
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
    'export const load = () => import("../../../cli/ledger/nested/target");\n',
    "src/cli/ledger/nested/target.ts",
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

test.each([
  [2, "git", "rex"],
  [2, "git", "skill"],
  [2, "git", "instance-registry"],
  [2, "git", "workbench-ops"],
  [3, "rex", "ui"],
  [3, "skill", "ui"],
  [3, "workbench-ops", "ui"],
  [3, "instance-registry", "ui"],
  [5, "ui", "rex"],
  [5, "ui", "skill"],
  [5, "ui", "workbench-ops"],
] as const)("rule %i rejects %s -> %s and recovers after correction", (rule, sourceDomain, targetDomain) => {
  const source = `src/${sourceDomain}/consumer.ts`;
  const target = `src/${targetDomain}/target.ts`;
  const specifier = relative(dirname(source), target).replace(/\.ts$/, "");
  withStructureFixture(
    { [source]: `export { value } from ${JSON.stringify(specifier)};`, [target]: "export const value = 1;" },
    (cwd) => {
      expectBoundaryViolation(runStructureCheck(cwd), rule, source, target);
      writeFileSync(join(cwd, source), "export {};");
      const corrected = runStructureCheck(cwd);
      expect(corrected.code, corrected.stderr).toBe(0);
    },
  );
});

const deprecatedDeclaration = `
/** @deprecated Use modern. */
export const old = 1;
export const modern = 1;
/** @deprecated Use the string signature. */
export function choose(input: number): number;
export function choose(input: string): string;
export function choose(input: number | string) { return input; }
`;
const deprecatedCall =
  'import { old, choose } from "./api";\nexport const value = old;\nexport const selected = choose(1);\n';
const modernCall =
  'import { modern, choose } from "./api";\nexport const value = modern;\nexport const selected = choose("1");\n';

test.each(["src/domain", "ui/src", "scripts", "tests/domain"])(
  "S1-01 detects and clears deprecated symbol and signature references in %s",
  (directory) => {
    const path = directory + "/consumer.ts";
    withStructureFixture(
      { [directory + "/api.ts"]: deprecatedDeclaration, [path]: deprecatedCall },
      (cwd) => {
        const invalid = runStructureCheck(cwd);
        expect(invalid.code, invalid.stderr).toBe(1);
        expect(invalid.stderr).toMatch(new RegExp(path + ":2:[0-9]+: TS6385:"));
        expect(invalid.stderr).toMatch(new RegExp(path + ":3:[0-9]+: TS6387:"));
        writeFileSync(join(cwd, path), modernCall + "\nconst old = 2;\nexport const unrelated = old;\n");
        const valid = runStructureCheck(cwd);
        expect(valid.code, valid.stderr).toBe(0);
      },
    );
  },
);

test("S1-01 bun run check rejects a type-correct formatted deprecated reference and recovers", () => {
  const path = "src/domain/consumer.ts";
  withStructureFixture({ "src/domain/api.ts": deprecatedDeclaration, [path]: modernCall }, (cwd) => {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    writeFileSync(
      join(cwd, "package.json"),
      JSON.stringify({ type: "module", version: pkg.version, scripts: pkg.scripts }, null, 2) + "\n",
    );
    copyFileSync(join(root, "biome.json"), join(cwd, "biome.json"));
    symlinkSync(join(root, "node_modules"), join(cwd, "node_modules"), "dir");
    mkdirSync(join(cwd, "scripts"), { recursive: true });
    mkdirSync(join(cwd, "ui/src"), { recursive: true });
    copyFileSync(join(root, "scripts/check-structure.ts"), join(cwd, "scripts/check-structure.ts"));
    copyFileSync(join(root, "scripts/check-version.ts"), join(cwd, "scripts/check-version.ts"));
    copyFileSync(join(root, "kit.toml"), join(cwd, "kit.toml"));
    copyFileSync(join(root, "ui/tsconfig.json"), join(cwd, "ui/tsconfig.json"));
    writeFileSync(join(cwd, "ui/src/main.ts"), "export {};\n");
    writeFileSync(join(cwd, path), deprecatedCall);
    const run = (...args: string[]) => Bun.spawnSync([process.execPath, ...args], { cwd });
    const format = run("x", "--no-install", "biome", "format", "--write", ".");
    expect(format.exitCode, format.stderr.toString()).toBe(0);
    const typecheck = run("run", "typecheck");
    expect(typecheck.exitCode, typecheck.stderr.toString()).toBe(0);
    const style = run("x", "--no-install", "biome", "check", ".");
    expect(style.exitCode, style.stderr.toString()).toBe(0);
    const invalid = run("run", "check");
    expect(invalid.exitCode, invalid.stderr.toString()).toBe(1);
    expect(invalid.stderr.toString()).toContain("TS6385:");
    expect(invalid.stderr.toString()).toContain("TS6387:");
    writeFileSync(join(cwd, path), modernCall);
    const valid = run("run", "check");
    expect(valid.exitCode, valid.stderr.toString()).toBe(0);
    mkdirSync(join(cwd, "src/other"));
    writeFileSync(join(cwd, "src/other/api.ts"), 'export { modern } from "../domain/api";\n');
    writeFileSync(join(cwd, path), 'export { value } from "../other/value";\n');
    writeFileSync(join(cwd, "src/other/value.ts"), "export const value = 1;\n");
    const cycle = run("run", "check");
    expect(cycle.exitCode, cycle.stderr.toString()).toBe(1);
    expect(cycle.stderr.toString()).toContain("Circular top-level module dependency:");
    expect(cycle.stderr.toString()).not.toContain("Circular source dependency:");
    writeFileSync(join(cwd, path), modernCall);
    const corrected = run("run", "check");
    expect(corrected.exitCode, corrected.stderr.toString()).toBe(0);
  });
}, 30_000);

test("S2-01 accepts an acyclic top-level graph with internal and shared dependencies", () => {
  const { code, stderr } = checkStructure({
    "src/a/entry.ts": 'export { A } from "./nested";\n',
    "src/a/nested.ts": 'export { A } from "../b/entry";\n',
    "src/b/entry.ts": 'export type { A } from "../base/api";\n',
    "src/c/entry.ts": 'export { A } from "../base/api";\n',
    "src/base/api.ts": "export type A = string;\n",
  });
  expect(code, stderr).toBe(0);
});

test.each([
  [
    ["a", "b"],
    {
      "src/a/entry.ts": 'import type { B } from "../b/type";\nexport type A = B;\n',
      "src/b/type.ts": "export type B = string;\n",
      "src/b/entry.ts": 'export { value } from "../a/value";\n',
      "src/a/value.ts": "export const value = 1;\n",
    },
    "src/b/entry.ts",
  ],
  [
    ["a", "b", "c"],
    {
      "src/a/entry.ts": 'export { b } from "../b/value";\n',
      "src/b/value.ts": "export const b = 1;\n",
      "src/b/entry.ts": 'export { c } from "../c/value";\n',
      "src/c/value.ts": "export const c = 2;\n",
      "src/c/entry.ts": 'export { a } from "../a/value";\n',
      "src/a/value.ts": "export const a = 3;\n",
    },
    "src/c/entry.ts",
  ],
] as const)(
  "S2-01 rejects top-level cycle %j even though its file graph is acyclic",
  (modules, files, edge) => {
    withStructureFixture(files, (cwd) => {
      const invalid = runStructureCheck(cwd);
      expect(invalid.code, invalid.stderr).toBe(1);
      expect(invalid.stderr).not.toContain("Circular source dependency:");
      expect(invalid.stderr).not.toContain("Boundary rule");
      const chains = modules.map((_, index) =>
        [...modules.slice(index), ...modules.slice(0, index), modules[index]].join(" -> "),
      );
      expect(chains, invalid.stderr).toContain(
        invalid.stderr
          .split("\n")
          .find((line) => line.startsWith("Circular top-level module dependency:"))
          ?.replace("Circular top-level module dependency: ", "") ?? "",
      );
      writeFileSync(join(cwd, edge), "export {};\n");
      const valid = runStructureCheck(cwd);
      expect(valid.code, valid.stderr).toBe(0);
    });
  },
);

test("S2-02 shared cannot import a newly named upper layer even without a cycle", () => {
  const { code, stderr } = checkStructure({
    "src/shared/consumer.ts": 'export { value } from "../domain/value";\n',
    "src/domain/value.ts": "export const value = 1;\n",
  });
  expectBoundaryViolation({ code, stderr }, 1, "src/shared/consumer.ts", "src/domain/value.ts");
  expect(stderr).not.toContain("Circular top-level module dependency:");
  const valid = checkStructure({
    "src/shared/value.ts": "export const value = 1;\n",
    "src/domain/consumer.ts": 'export { value } from "../shared/value";\n',
  });
  expect(valid.code, valid.stderr).toBe(0);
});

test("T08 accepts an acyclic ledger facade, domains, and shared base", () => {
  const { code, stderr } = checkStructure({
    "src/ledger/store.ts": 'export { left } from "./a/one";\nexport { right } from "./b/one";\n',
    "src/ledger/a/one.ts": 'export { value as left } from "../base/api";\n',
    "src/ledger/b/one.ts": 'export { value as right } from "../base/api";\n',
    "src/ledger/base/api.ts": "export const value = 1;\n",
  });
  expect(code, stderr).toBe(0);
});

/** These fixtures contain only one-way file edges. Require a closed ledger-domain chain and its file edges. */
function expectLedgerCycle(files: Record<string, string>, nodes: string[], edges: string[]) {
  const { code, stderr } = checkStructure(files);
  expect(code, stderr).not.toBe(0);
  expect(stderr).not.toContain("Circular source dependency:");
  expect(stderr).not.toContain("Circular top-level module dependency:");
  const chains = nodes.map((node, index) =>
    [...nodes.slice(index), ...nodes.slice(0, index), node].join(" -> "),
  );
  expect(chains, stderr).toContain(
    stderr
      .split("\n")
      .find((line) => line.startsWith("Circular ledger submodule dependency:"))
      ?.replace("Circular ledger submodule dependency: ", "") ?? "",
  );
  for (const edge of edges) expect(stderr).toContain(edge);
}

test("T08 rejects a two-domain ledger cycle without a file cycle", () => {
  expectLedgerCycle(
    {
      "src/ledger/a/one.ts": 'import "../b/one";\n',
      "src/ledger/b/one.ts": "export {};\n",
      "src/ledger/b/two.ts": 'import "../a/two";\n',
      "src/ledger/a/two.ts": "export {};\n",
    },
    ["ledger/a", "ledger/b"],
    ["src/ledger/a/one.ts -> src/ledger/b/one.ts", "src/ledger/b/two.ts -> src/ledger/a/two.ts"],
  );
});

test("T08 rejects a three-domain ledger cycle without any reciprocal direct edge", () => {
  expectLedgerCycle(
    {
      "src/ledger/a/entry.ts": 'export { value } from "../b/value";\n',
      "src/ledger/b/value.ts": "export const value = 1;\n",
      "src/ledger/b/entry.ts": 'export { value } from "../new-domain/nested/value";\n',
      "src/ledger/new-domain/nested/value.ts": "export const value = 2;\n",
      "src/ledger/new-domain/entry.ts": 'export { value } from "../a/value";\n',
      "src/ledger/a/value.ts": "export const value = 3;\n",
    },
    ["ledger/a", "ledger/b", "ledger/new-domain"],
    [
      "src/ledger/a/entry.ts -> src/ledger/b/value.ts",
      "src/ledger/b/entry.ts -> src/ledger/new-domain/nested/value.ts",
      "src/ledger/new-domain/entry.ts -> src/ledger/a/value.ts",
    ],
  );
});

test("T08 base and facade are separate nodes and both participate in cross-file cycles", () => {
  expectLedgerCycle(
    {
      "src/ledger/store.ts": 'import "./base/one";\n',
      "src/ledger/base/one.ts": "export {};\n",
      "src/ledger/base/two.ts": 'import "../ledger";\n',
      "src/ledger/ledger.ts": "export {};\n",
    },
    ["ledger", "ledger/base"],
    ["src/ledger/store.ts -> src/ledger/base/one.ts", "src/ledger/base/two.ts -> src/ledger/ledger.ts"],
  );
});

test("T08 requires classification of a new ledger root file instead of dropping its edges", () => {
  const { code, stderr } = checkStructure({
    "src/ledger/store.ts": 'import "./new-root";\n',
    "src/ledger/new-root.ts": 'import "./new-domain/value";\n',
    "src/ledger/new-domain/value.ts": "export {};\n",
  });
  expect(code, stderr).not.toBe(0);
  expect(stderr).toContain("Unclassified ledger root source file: src/ledger/new-root.ts");
});

const sqlCalls = `declare const ledger: { db: {
  query(sql: string): unknown;
  prepare(sql: string): unknown;
  run(sql: string): unknown;
  exec(sql: string): unknown;
} };
ledger.db.query("SELECT 1");
ledger.db.prepare("SELECT 1");
ledger.db.run("SELECT 1");
ledger.db.exec("SELECT 1");
export {};
`;

test("SQL S01 accepts ledger calls, transaction wrappers and non-code mentions", () => {
  const result = checkStructure({
    "src/ledger/domain/sql.ts": sqlCalls,
    "src/domain/transaction.ts": `declare const ledger: { db: { transaction(fn: () => void): () => void } };
declare function withImmediateTx(db: unknown, fn: () => void): void;
withImmediateTx(ledger.db, () => {});
ledger.db.transaction(() => {})();
const example = "ledger.db.query('SELECT 1')";
 // ledger.db.run("SELECT 1");
 /* ledger.db.prepare("SELECT 1"); ledger.db.exec("SELECT 1"); */
export { example };
`,
  });
  expect(result.code, result.stderr).toBe(0);
});

test("SQL S02 rejects all direct calls outside ledger and passes after removal", () => {
  const paths = ["src/domain/sql.ts", "src/domain/nested/sql.ts"];
  withStructureFixture(Object.fromEntries(paths.map((path) => [path, sqlCalls])), (cwd) => {
    const invalid = runStructureCheck(cwd);
    expect(invalid.code, invalid.stderr).not.toBe(0);
    for (const path of paths) {
      for (const [index, method] of ["query", "prepare", "run", "exec"].entries()) {
        const line = invalid.stderr.split("\n").find((line) => line.includes(path) && line.includes(method));
        expect(line, invalid.stderr).toBeDefined();
        expect(line).toMatch(new RegExp(":" + (index + 7) + "(?::|\\b)"));
      }
      writeFileSync(join(cwd, path), "export {};\n");
    }
    const valid = runStructureCheck(cwd);
    expect(valid.code, valid.stderr).toBe(0);
  });
});
