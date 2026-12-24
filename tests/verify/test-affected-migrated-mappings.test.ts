import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { selectAffectedTests } from "../../scripts/test-affected";

// A path's old implicit test domains must remain selected after its relocation,
// even for CLI tests without a static dependency on the implementation.
const migratedPaths = [
  ["src/verify/execution/instance-stage-command.ts", ["instance", "verify", "workbench"]],
  ["src/verify/execution/instance-stage-runner.ts", ["instance", "verify", "workbench"]],
  ["src/ledger/delivery/stage-observation.ts", ["audit", "ledger", "verify"]],
  ["src/git/commit-revision.ts", ["audit", "git", "ledger"]],
  ["src/git/pinned-tree.ts", ["audit", "git", "ledger"]],
  ["src/git/prospective-merge.ts", ["git", "ship"]],
  ["src/workbench/task-run-directory.ts", ["audit", "instance", "ledger", "workbench"]],
  ["src/workbench/verification-defaults.ts", ["instance", "verify", "workbench"]],
] as const;

const witness = (domain: string) => `tests/${domain}/nested/witness.test.ts`;

test("retains implicit test domains for migrated paths and deduplicates their static-dependent union", () => {
  const root = mkdtempSync(join(tmpdir(), "forge-affected-migrations-"));
  try {
    const write = (path: string, contents: string) => {
      const target = join(root, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, contents);
    };
    for (const domain of [
      "audit",
      "git",
      "instance",
      "ledger",
      "ship",
      "verify",
      "workbench",
      "workbench-other",
    ])
      write(witness(domain), "// Indirect test through a CLI subprocess.\n");
    for (const [path] of migratedPaths) write(path, "export {};\n");
    write("src/verify/execution/instance-stage-command-extra.ts", "export {};\n");
    write("src/independent/probe.ts", "export {};\n");
    const staticTest = "tests/independent/probe.test.ts";
    write(staticTest, 'import "../../src/independent/probe";\n');

    for (const [path, domains] of migratedPaths)
      expect(selectAffectedTests(root, { paths: [path] }), path).toEqual({ files: domains.map(witness) });

    expect(
      selectAffectedTests(root, { paths: ["src/verify/execution/instance-stage-command-extra.ts"] }),
    ).toEqual({
      files: [witness("verify")],
    });
    expect(
      selectAffectedTests(root, {
        paths: [...migratedPaths.map(([path]) => path), "src/independent/probe.ts"],
      }),
    ).toEqual({
      files: ["audit", "git", "instance", "ledger", "ship", "verify", "workbench"]
        .map(witness)
        .concat(staticTest)
        .sort(),
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
