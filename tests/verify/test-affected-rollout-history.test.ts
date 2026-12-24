import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { selectAffectedTests } from "../../scripts/test-affected";

// The upgrade test closes tasks through the installed CLI, measuring token_count
// records via buildAudit, readRollouts, rolloutUsage and checkedUsage. The existing
// mapping tests already witness rollout.ts, rollout-usage.ts and the file readers.
const sources = [
  "src/ledger/rollout/rollout-counters.ts",
  "src/ledger/rollout/rollout-increments.ts",
  "src/ledger/rollout/rollout-mirrors.ts",
  "src/ledger/rollout/rollout-requests.ts",
  "src/ledger/rollout/rollout-tree.ts",
  "src/ledger/rollout/rollout-usage-types.ts",
  "src/rollout/rollout-record.ts",
  "src/rollout/rollout-prefixes.ts",
  "src/rollout/refresh-budget.ts",
];

test("T11 rollout accounting changes select the historical archive usage witness", () => {
  const root = resolve(import.meta.dir, "../..");
  const witness = "tests/upgrade/audit-archive.test.ts";
  expect(existsSync(join(root, witness))).toBe(true);

  for (const source of sources) {
    expect(existsSync(join(root, source)), source).toBe(true);
    const result = selectAffectedTests(root, { paths: [source] });
    if (!("files" in result)) throw new Error(`${source}: ${result.fullSuite}`);
    expect(result.files.includes(witness), source).toBe(true);
    expect(result.files, source).toEqual([...new Set(result.files)].sort());
  }
}, 30_000);
