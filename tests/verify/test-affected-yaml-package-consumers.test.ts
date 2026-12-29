import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { selectAffectedTests } from "../../scripts/test-affected";

const root = resolve(import.meta.dir, "../..");

test("shared YAML changes select portable installed CLI consumers", () => {
  const source = "src/shared/yaml.ts";
  // The package smoke and global skill tests read workspace configuration
  // through the installed CLI's doctor, init and sync commands.
  const consumers = ["tests/portable/package.test.ts", "tests/portable/global-skill.test.ts"];
  expect(existsSync(join(root, source)), source).toBe(true);
  for (const consumer of consumers) {
    expect(existsSync(join(root, consumer)), consumer).toBe(true);
  }
  const result = selectAffectedTests(root, { paths: [source] });
  if (!("files" in result)) throw new Error(`${source}: ${result.fullSuite}`);
  expect(
    consumers.filter((consumer) => !result.files.includes(consumer)),
    source,
  ).toEqual([]);
}, 30_000);
