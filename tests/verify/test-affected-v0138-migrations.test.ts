import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { selectAffectedTests } from "../../scripts/test-affected";

// Each group names the old implementation and its new location(s). Tests that
// launch a CLI or server cannot rely on static imports to select these domains.
const ledgerMigrations = [
  [["absorb/absorb-evidence-bindings", "absorb-facts/absorb-evidence-bindings"], []],
  [["absorb/absorb-review-graph", "absorb-facts/absorb-review-graph"], []],
  [["absorb/absorb-review-sources", "absorb-facts/absorb-review-sources"], []],
  [["absorb/absorb-verification", "absorb-facts/absorb-verification"], []],
  [["absorb/absorb-evidence-records", "child-facts/absorb-evidence-records"], []],
  [["absorb/child-attachments", "child-facts/child-attachments"], []],
  [["absorb/child-history", "child-facts/child-history"], []],
  [
    ["absorb/children", "child-facts/children"],
    ["cli", "ui"],
  ],
  [
    ["absorb/child-delivery", "child-policy/child-delivery"],
    ["guard", "hooks", "ship"],
  ],
  [["absorb/absorb-required-evidence", "readiness/absorb-required-evidence"], []],
  [
    ["advance/history", "advancement-facts/history"],
    ["ship", "ui"],
  ],
  [
    ["advance/projection", "advancement-facts/projection"],
    ["cli", "ship"],
  ],
  [["advance/native-review", "readiness/advancement-native-review"], []],
  [["advance/proof", "readiness/advancement-proof"], []],
  [["advance/receipts", "readiness/advancement-receipts"], []],
  [["advance/readiness", "readiness/advancements"], []],
  [["archive/summary-evidence", "archive-facts/summary-evidence"], []],
  [["archive/summary", "archive-schema/summary-projections", "archive-schema/summary-types"], []],
  [["cost/cost-summary", "archive-schema/cost-summary"], ["ui"]],
  [["cost/usage", "cost-facts/usage"], ["ui"]],
  [["archive/runtime-query", "trace/runtime-query"], []],
  [["archive/trace", "trace/trace"], []],
  [["archive/trace-output", "trace/trace-output", "trace/trace-output-parts"], []],
  [
    ["chain-check", "base/chain-check"],
    ["ui", "upgrade"],
  ],
  [["memory/memory-events", "base/memory-events"], []],
  [["memory/memory-text", "base/text"], []],
  [
    ["publication-lock", "base/publication-lock"],
    ["shared", "ui"],
  ],
  [
    ["read-queries", "base/read-queries"],
    ["ui", "workbench"],
  ],
  [
    ["schema", "base/schema"],
    ["upgrade", "workbench"],
  ],
  [
    ["schema-version", "base/schema-version"],
    ["cli", "guard", "hooks", "ui", "upgrade"],
  ],
  [["session", "base/session"], ["cli"]],
  [
    ["transactions", "base/transactions"],
    ["cli", "instance", "ship", "verify", "workbench"],
  ],
  [
    ["types", "base/types"],
    ["cli", "guard", "hooks", "instance", "rt", "ship", "ui", "verify", "workbench"],
  ],
  [["delivery/execution", "delivery-checks/execution"], ["verify"]],
  [["readiness/head-progress", "delivery-checks/head-progress"], []],
  [["delivery/delivery-stages", "delivery-plan/delivery-stages"], ["ship"]],
  [
    ["delivery/release-inspection", "release-checks/release-inspection", "delivery-plan/handoff-queries"],
    ["hooks"],
  ],
  [
    ["delivery/pr", "delivery-plan/pr"],
    ["hooks", "instance", "ship", "workbench"],
  ],
  [
    ["delivery/ship-actions", "delivery-plan/ship-actions"],
    ["cli", "ship"],
  ],
  [
    ["delivery/fast-track", "delivery/fast-track-scope"],
    ["cli", "guard", "hooks", "ship"],
  ],
  [["delivery/release", "delivery/release-observation"], ["cli"]],
  [
    ["delivery/runbook", "delivery/runbook-create"],
    ["cli", "guard", "hooks", "workbench"],
  ],
  [
    ["evidence", "evidence/evidence"],
    ["hooks", "verify"],
  ],
  [
    ["heavy-runs", "maintenance/heavy-runs", "maintenance/runs-scan"],
    ["cli", "instance", "workbench"],
  ],
  [["review/review-readiness", "review-evaluation/review-readiness"], []],
  [["review/baseline-waivers-read", "review-facts/baseline-waivers-read"], ["ui"]],
  [["review/review-policy", "review-facts/review-policy"], []],
  [["review/review-range", "review-facts/review-range"], []],
  [["review/review-receipt", "review-facts/review-receipt"], ["ui"]],
  [
    ["review/risk-waivers-read", "review-facts/risk-waivers-read"],
    ["cli", "ship"],
  ],
  [
    ["checkout", "task-checkout/checkout"],
    ["hooks", "ship", "ui"],
  ],
  [
    ["tasks", "task-lifecycle/tasks", "task-lifecycle/task-attachments", "task-lifecycle/task-rules"],
    ["cli", "workbench"],
  ],
  [["task-runs", "task-lifecycle/task-runs"], ["cli"]],
  [
    ["queries", "task-queries/queries"],
    ["cli", "ui"],
  ],
] as const;

const sourceMigrations = [
  [
    ["guard/child-task", "hooks/audit-refresh", "hooks/memory-context", "ledger/domain-queries/hook-tasks"],
    ["audit", "guard", "hooks", "ledger"],
  ],
  [
    ["cli/ledger/cli-queries", "cli/ledger/stats", "ledger/domain-queries/task-history"],
    ["audit", "cli", "ledger"],
  ],
  [
    ["ship/forge-ship", "ship/ship-execute", "ledger/domain-queries/ship-history"],
    ["audit", "ledger", "ship"],
  ],
  [
    ["verify/receipts/verification-receipt-reuse", "ledger/domain-queries/verification-reuse"],
    ["audit", "ledger", "verify"],
  ],
  [
    [
      "workbench-ops/wb-git-sweep",
      "workbench-ops/wb-git-sweep-plan",
      "ledger/domain-queries/sweep-ownership",
    ],
    ["audit", "instance", "ledger", "workbench"],
  ],
  [
    ["rt/changes-ledger", "ledger/history-queries/changes-history"],
    ["audit", "ledger", "rt"],
  ],
  [
    ["rt/changes-repo", "ledger/history-queries/registered-repo"],
    ["audit", "ledger", "rt"],
  ],
  [
    ["ui/projections/task-attention", "ledger/ui-queries/attention"],
    ["audit", "ledger", "ui"],
  ],
  [
    ["ui/projections/closed-task", "ledger/ui-queries/closed-task"],
    ["audit", "ledger", "ui"],
  ],
  [
    ["ui/projections/task-gates", "ledger/ui-queries/endpoint"],
    ["audit", "ledger", "ui"],
  ],
  [
    ["ui/projections/projections", "ledger/ui-queries/events"],
    ["audit", "ledger", "ui"],
  ],
  [
    [
      "ui/instances",
      "ui/projections/evidence-history",
      "ui/projections/task-projections",
      "ledger/ui-queries/history",
    ],
    ["audit", "ledger", "ui"],
  ],
  [
    ["ui/projections/projection-cache", "ledger/ui-queries/revision"],
    ["audit", "ledger", "ui"],
  ],
  [
    ["ui/projections/ledger-reader", "ledger/ui-queries/schema"],
    ["audit", "ledger", "ui"],
  ],
  [
    ["ui/sessions/scope", "ledger/ui-queries/sessions"],
    ["audit", "ledger", "ui"],
  ],
  [
    ["ui/realtime/ledger-watcher", "ledger/ui-queries/watcher"],
    ["audit", "ledger", "ui"],
  ],
  [
    [
      "ui/http/readonly-git",
      "git/git",
      "git/read-policy",
      "git/read-inputs",
      "git/read-worktree-inputs",
      "git/read-changes",
    ],
    ["git", "ui"],
  ],
  [
    ["cli/ledger/commands-tasks", "cli/ledger/commands-task-evidence", "cli/ledger/commands-task-queries"],
    ["audit", "cli", "ledger"],
  ],
  [
    [
      "command-analysis/shell-ast",
      "command-analysis/shell-ast-invocation",
      "command-analysis/shell-ast-scope",
    ],
    ["cli", "guard", "hooks"],
  ],
  [
    ["workbench-ops/doctor", "workbench-ops/doctor-skills", "workbench-ops/doctor-hooks-trust"],
    ["cli", "instance", "workbench"],
  ],
  [
    ["workbench/config"],
    [
      "apply",
      "audit",
      "cli",
      "guard",
      "hooks",
      "instance",
      "ledger",
      "rt",
      "ship",
      "ui",
      "verify",
      "workbench",
    ],
  ],
  [["workbench/models-config"], ["audit", "cli", "instance", "ledger", "ui", "workbench"]],
  [["workbench/ship-policy"], ["audit", "cli", "instance", "ledger", "ship", "ui", "workbench"]],
  [["ui/sessions/statistics", "ui/sessions/statistics-cursor", "ui/sessions/statistics-fields"], ["ui"]],
  [
    ["rollout/rollout-files", "rollout/rollout-record-reader"],
    ["audit", "ui"],
  ],
] as const;

const migratedPaths = [
  { path: "scripts/check-structure.ts", domains: ["workbench"] },
  ...ledgerMigrations.flatMap(([paths, domains]) =>
    paths.map((path) => ({ path: `src/ledger/${path}.ts`, domains: ["audit", "ledger", ...domains] })),
  ),
  ...sourceMigrations.flatMap(([paths, domains]) =>
    paths.map((path) => ({ path: `src/${path}.ts`, domains })),
  ),
];

const domains = [
  "apply",
  "audit",
  "cli",
  "git",
  "guard",
  "hooks",
  "instance",
  "ledger",
  "rt",
  "shared",
  "ship",
  "ui",
  "upgrade",
  "verify",
  "workbench",
  "ledger-other",
];

const witness = (domain: string) => `tests/${domain}/nested/witness.test.ts`;

test("T11 independently selects old and new migration paths for implicit test callers", () => {
  const root = mkdtempSync(join(tmpdir(), "forge-affected-v0138-"));
  try {
    const write = (path: string, contents: string) => {
      const target = join(root, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, contents);
    };

    for (const domain of domains) write(witness(domain), "// Indirect caller via subprocess.");
    for (const { path } of migratedPaths) write(path, "export {};\n");
    const missingOldPath = "src/ledger/archive/trace-output.ts";
    rmSync(join(root, missingOldPath));

    const selected = new Set<string>();
    const missingWitnesses: string[] = [];
    for (const { path, domains } of migratedPaths) {
      const result = selectAffectedTests(root, { paths: [path] });
      expect(result, path).toHaveProperty("files");
      if (!("files" in result)) throw new Error(result.fullSuite);
      for (const domain of domains) {
        if (!result.files.includes(witness(domain))) missingWitnesses.push(path + ": " + domain);
      }
      expect(result.files, path).not.toContain(witness("ledger-other"));
      expect(result.files, path).toEqual([...new Set(result.files)].sort());
      for (const file of result.files) selected.add(file);
    }

    expect(missingWitnesses).toEqual([]);

    const unrelated = "src/independent/unrelated.ts";
    write(unrelated, "export {};\n");
    expect(selectAffectedTests(root, { paths: [unrelated] })).toEqual({ files: [] });

    const dependency = "src/independent/probe.ts";
    const staticTest = "tests/independent/probe.test.ts";
    write(dependency, "export {};\n");
    write(staticTest, 'import "../../src/independent/probe";\n');
    const mixed = [...migratedPaths.map(({ path }) => path), dependency, missingOldPath];
    const expected = { files: [...selected, staticTest].sort() };
    expect(selectAffectedTests(root, { paths: mixed })).toEqual(expected);
    expect(selectAffectedTests(root, { paths: mixed.reverse() })).toEqual(expected);

    const invalid = "src/independent/invalid.ts";
    writeFileSync(join(root, invalid), Buffer.from([0xff]));
    expect(selectAffectedTests(root, { paths: [missingOldPath] })).toEqual({
      fullSuite: 'cannot analyze static imports of "src/independent/invalid.ts"',
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
