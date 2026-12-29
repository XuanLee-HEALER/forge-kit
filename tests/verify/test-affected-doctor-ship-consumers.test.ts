import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { selectAffectedTests } from "../../scripts/test-affected";

const root = resolve(import.meta.dir, "../..");

// Installed doctor checks and ship hook invocations consume these implementations
// in separate processes, without a static import from their test files.
const witnesses = [
  ["workbench-ops/doctor", ["portable/package", "rex/installation"]],
  ["command-analysis/sql-client", ["ship/delivery"]],
] as const;

for (const [source, consumers] of witnesses) {
  const path = `src/${source}.ts`;
  test(`${path} independently selects its subprocess test consumers`, () => {
    expect(existsSync(join(root, path)), path).toBe(true);
    const result = selectAffectedTests(root, { paths: [path] });
    if (!("files" in result)) throw new Error(`${path}: ${result.fullSuite}`);
    const missing: string[] = [];
    for (const consumer of consumers) {
      const file = `tests/${consumer}.test.ts`;
      expect(existsSync(join(root, file)), file).toBe(true);
      if (!result.files.includes(file)) missing.push(file);
    }
    expect(missing, path).toEqual([]);
  }, 30_000);
}
