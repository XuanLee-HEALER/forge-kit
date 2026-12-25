import { expect, test } from "bun:test";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import { kit, sandbox } from "../helpers/sandbox";

const recipes = {
  setup: ["install", "--frozen-lockfile"],
  check: ["run", "check"],
  typecheck: ["run", "typecheck"],
  lint: ["run", "lint"],
  format: ["run", "format"],
  "format-check": ["run", "format:check"],
  "check-structure": ["scripts/check-structure.ts"],
  test: ["run", "test"],
  "test-all": ["run", "test:all"],
  "test-affected": ["run", "test:affected"],
  fixtures: ["scripts/prepare-historical-fixtures.ts"],
  "fixtures-json": ["scripts/prepare-historical-fixtures.ts", "--json"],
  "fixtures-args": ["scripts/prepare-historical-fixtures.ts", "--print-args"],
  build: ["run", "build"],
  "build-cli": ["scripts/build.ts", "dist", "--cli-only"],
  "docs-build": ["run", "docs:build"],
  "docs-serve": ["run", "docs:serve"],
  package: ["scripts/package-portable.ts"],
  "smoke-portable": ["scripts/smoke-portable.ts"],
  forge: ["run", "forge"],
};

function runnerFixture() {
  const s = sandbox();
  copyFileSync(join(kit, "justfile"), join(s.work, "justfile"));
  const just = Bun.which("just");
  if (!just) throw new Error("just must be available");
  symlinkSync(just, join(s.bin, "just"));
  return s;
}

test("D01 just lists documented recipes and preserves each command's arguments and status", () => {
  const s = runnerFixture();
  try {
    const log = join(s.root, "commands.jsonl");
    s.env.COMMAND_LOG = log;
    unlinkSync(join(s.bin, "bun"));
    const probe = s.privateFile(
      "../probe.ts",
      `
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(process.env.COMMAND_LOG!, JSON.stringify(args) + "\\n");
if (JSON.stringify(args) === process.env.FAIL_COMMAND) process.exit(19);
if (args[0] === "scripts/prepare-historical-fixtures.ts" && args.includes("--json"))
  console.log(JSON.stringify({manifest: [], built: 0, reused: 0}));
`,
    );
    const bun = s.privateFile(
      "../bin/bun",
      `#!/bin/sh\nif [ "$1" = scripts/test-with-historical-fixtures.ts ]; then\n  exec "${process.execPath}" "$@"\nfi\nexec "${process.execPath}" "${probe}" "$@"\n`,
    );
    chmodSync(bun, 0o755);
    const list = s.ok(["just"]);
    expect(list).toEqual(s.ok(["just", "--list"]));
    expect(readFileSync(join(s.work, "justfile"), "utf8")).toContain(
      'set shell := ["bash", "-euo", "pipefail", "-c"]',
    );
    for (const recipe of [...Object.keys(recipes), "ci", "clean"]) {
      expect(list, recipe).toMatch(new RegExp(`^\\s+${recipe}(?:\\s|$).*# \\S`, "m"));
    }
    const calls = () =>
      readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
    for (const [name, command] of Object.entries(recipes)) {
      const args = ["test-all", "test-affected", "forge"].includes(name) ? ["two words", "--flag", ""] : [];
      const before = existsSync(log) ? calls().length : 0;
      s.ok(["just", name, ...args]);
      expect(calls().slice(before), name).toEqual([[...command, ...args]]);
    }
    s.env.FAIL_COMMAND = JSON.stringify(recipes.check);
    expect(s.run(["just", "check"]).code).not.toBe(0);
    delete s.env.FAIL_COMMAND;

    // Run the real historical-preparation wrapper, with a controlled manifest and test runner.
    mkdirSync(join(s.work, "scripts"));
    copyFileSync(
      join(kit, "scripts/test-with-historical-fixtures.ts"),
      join(s.work, "scripts/test-with-historical-fixtures.ts"),
    );
    const expected = [
      recipes.setup,
      recipes.check,
      ["scripts/prepare-historical-fixtures.ts", "--json", "--online"],
      recipes["test-all"],
      recipes.build,
      recipes.package,
      recipes["smoke-portable"],
    ];
    let before = calls().length;
    s.ok(["just", "ci"]);
    expect(calls().slice(before)).toEqual(expected);
    for (const command of expected) {
      before = calls().length;
      s.env.FAIL_COMMAND = JSON.stringify(command);
      const result = s.run(["just", "ci"]);
      expect(result.code, result.out + result.err).not.toBe(0);
      expect(calls().slice(before)).toEqual(expected.slice(0, expected.indexOf(command) + 1));
    }
  } finally {
    s.cleanup();
  }
});

test("D02 just clean preserves workbench user data and persistent historical fixtures", () => {
  const s = runnerFixture();
  try {
    for (const path of ["scripts", "src"]) cpSync(join(kit, path), join(s.work, path), { recursive: true });
    symlinkSync(join(kit, "node_modules"), join(s.work, "node_modules"));
    for (const path of ["dist", "dist-release", "docs/book"])
      mkdirSync(join(s.work, path), { recursive: true });
    const sentinels = [".workbench/operator.txt", ".workbench/fixtures/historical/fixture.tar", "user.txt"];
    for (const path of sentinels) s.privateFile(path, "preserve");
    s.ok(["just", "clean"]);
    for (const path of ["dist", "dist-release", "docs/book"])
      expect(existsSync(join(s.work, path))).toBe(false);
    for (const path of sentinels) expect(s.read(path)).toBe("preserve");
  } finally {
    s.cleanup();
  }
});
