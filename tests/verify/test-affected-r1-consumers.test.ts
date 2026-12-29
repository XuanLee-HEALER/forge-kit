import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { selectAffectedTests } from "../../scripts/test-affected";

const root = resolve(import.meta.dir, "../..");

// These witnesses exercise the candidate CLI, installed assets, or hooks in a
// separate process. Evaluate every source independently to detect missing edges.
const witnesses = [
  ["command-analysis/sql-client", ["guard/installed-policy", "hooks/break-glass"]],
  ["command-analysis/sql", ["guard/installed-policy", "hooks/break-glass"]],
  ["command-analysis/shell-ast", ["ship/delivery", "ship/production-runbook", "rex/ask"]],
  ["shared/yaml", ["apply/repository-scan", "rex/sessions"]],
  ["shared/hash", ["rex/installation", "portable/global-skill"]],
  ["shared/audit-ignore", ["audit/fresh-installation"]],
  ["hooks/classify", ["rex/sessions"]],
  ["workbench-ops/doctor", ["verify/doctor-output-regression"]],
  ["workbench-ops/doctor-codex", ["verify/doctor-output-regression", "workbench/codex-doctor-trust"]],
] as const;

test("each reviewed runtime source selects its real subprocess consumers", () => {
  const missing: string[] = [];
  for (const [source, testFiles] of witnesses) {
    const path = `src/${source}.ts`;
    expect(existsSync(join(root, path)), path).toBe(true);
    const result = selectAffectedTests(root, { paths: [path] });
    if (!("files" in result)) throw new Error(`${path}: ${result.fullSuite}`);
    expect(result.files, path).toEqual([...new Set(result.files)].sort());
    for (const witness of testFiles) {
      const file = `tests/${witness}.test.ts`;
      expect(existsSync(join(root, file)), file).toBe(true);
      if (!result.files.includes(file)) missing.push(`${path}: ${file}`);
    }
  }
  expect(missing).toEqual([]);
}, 30_000);
