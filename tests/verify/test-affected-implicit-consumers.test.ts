import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { selectAffectedTests } from "../../scripts/test-affected";

// The CLI, installed kit, and hook subprocess tests exercise these implementations
// without a static import edge. Include compatibility paths alongside new owners.
const consumers = [
  [["command-analysis/shell-segments", "command-analysis/shell-words"], ["audit/runtime-query-redaction"]],
  [["command-analysis/shell-ansi"], ["audit/runtime-query-redaction", "audit/archive-turn-seal"]],
  [
    ["cli/ledger/commands-task-queries", "cli/ledger/commands-tasks"],
    [
      "ship/delivery",
      "upgrade/legacy-task-freeze",
      "instance/installation",
      "verify/verification-scheduling",
    ],
  ],
  [
    [
      "ledger/archive-schema/cost-summary",
      "ledger/cost-facts/usage",
      "ledger/cost/cost-summary",
      "ledger/cost/usage",
      "rollout/rollout-files",
      "rollout/rollout-record-reader",
    ],
    ["upgrade/audit-archive"],
  ],
  [
    [
      "ledger/base/memory-events",
      "ledger/base/read-queries",
      "ledger/base/transactions",
      "ledger/memory/memory-events",
      "ledger/read-queries",
      "ledger/transactions",
    ],
    ["hooks/task-memory-hook"],
  ],
  [
    ["ledger/base/text", "ledger/memory/memory-text"],
    ["hooks/task-memory-hook", "hooks/compact-budget"],
  ],
  [
    [
      "ledger/delivery-plan/handoff-queries",
      "ledger/delivery/release-inspection",
      "ledger/release-checks/release-inspection",
    ],
    ["ship/verified-release-workflow"],
  ],
  [["ledger/delivery/release-observation", "ledger/delivery/release"], ["ship/delivery"]],
  [
    ["ledger/delivery/runbook-create", "ledger/delivery/runbook"],
    [
      "ship/runbook-wave-redemption",
      "ship/runbook-regressions",
      "ship/runbook-entrypoints",
      "ship/runbook-waves",
      "ship/production-runbook",
    ],
  ],
  [["ledger/delivery/runbook"], ["upgrade/production-runbook"]],
  [
    [
      "ledger/base/memory-events",
      "ledger/memory/memory-events",
      "ledger/base/text",
      "ledger/memory/memory-text",
    ],
    ["instance/subtask-guidance"],
  ],
  [
    ["ledger/absorb/absorb-evidence-bindings", "ledger/absorb-facts/absorb-evidence-bindings"],
    ["instance/subtask-guidance"],
  ],
  [
    ["ledger/tasks", "ledger/task-lifecycle/tasks", "ledger/task-lifecycle/task-rules"],
    ["instance/subtask-guidance"],
  ],
  [["cli/ledger/cli-queries"], ["instance/installation", "verify/verification-scheduling"]],
  [
    [
      "ledger/review-evaluation/review-readiness",
      "ledger/review-facts/review-policy",
      "ledger/review-facts/review-range",
      "ledger/review-facts/review-receipt",
      "ledger/review/review-policy",
      "ledger/review/review-range",
      "ledger/review/review-readiness",
      "ledger/review/review-receipt",
    ],
    ["ship/required-evidence"],
  ],
  [
    [
      "ledger/review/review-range",
      "ledger/review-facts/review-range",
      "ledger/review/review-receipt",
      "ledger/review-facts/review-receipt",
    ],
    ["upgrade/review-batches"],
  ],
  [
    ["ledger/review/review-readiness", "ledger/review-evaluation/review-readiness"],
    ["verify/verification-scheduling"],
  ],
  [
    ["ledger/review-facts/baseline-waivers-read", "ledger/review/baseline-waivers-read"],
    ["upgrade/failure-fingerprint-waiver", "verify/baseline-waiver"],
  ],
  [
    ["workbench-ops/doctor-skills", "workbench-ops/doctor", "workbench/config", "workbench/models-config"],
    ["upgrade/installed-releases"],
  ],
  [["workbench-ops/doctor", "workbench/config"], ["rt/runtime"]],
] as const;

const expectations = new Map<string, Set<string>>();
for (const [sources, tests] of consumers) {
  for (const source of sources) {
    const path = `src/${source}.ts`;
    const files = expectations.get(path) ?? new Set<string>();
    for (const testFile of tests) files.add(`tests/${testFile}.test.ts`);
    expectations.set(path, files);
  }
}

const root = resolve(import.meta.dir, "../..");

function selected(checkout: string, paths: string[]) {
  const result = selectAffectedTests(checkout, { paths });
  if (!("files" in result)) throw new Error(`${paths.join(", ")}: ${result.fullSuite}`);
  expect(result.files, paths.join(", ")).toEqual([...new Set(result.files)].sort());
  return result.files;
}

test("each migrated path independently selects real subprocess consumers", () => {
  const missing: string[] = [];
  for (const [path, tests] of expectations) {
    const files = selected(root, [path]);
    for (const testFile of tests) {
      expect(existsSync(join(root, testFile)), testFile).toBe(true);
      if (!files.includes(testFile)) missing.push(`${path}: ${testFile}`);
    }
  }
  expect(missing).toEqual([]);
}, 30_000);

test("implicit consumers remain mapped without static edges or adjacent domain matches", () => {
  const fixture = mkdtempSync(join(tmpdir(), "forge-affected-implicit-"));
  const witness = (domain: string) => `tests/${domain}/nested/witness.test.ts`;
  const domains = [
    "ship",
    "upgrade",
    "hooks",
    "verify",
    "instance",
    "rt",
    "audit",
    "ledger",
    "cli",
    "workbench",
  ];
  const unrelated = [...domains.map((domain) => `${domain}-other`), "independent"];
  const write = (path: string, content: string) => {
    const target = join(fixture, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  };
  try {
    for (const domain of [...domains, ...unrelated]) write(witness(domain), "// Subprocess caller.\n");
    const removedPath = "src/ledger/memory/memory-text.ts";
    const paths = [...expectations.keys()];
    for (const path of paths) {
      if (path !== removedPath) write(path, "export {};\n");
    }

    const union = new Set<string>();
    const missing: string[] = [];
    for (const [path, tests] of expectations) {
      const files = selected(fixture, [path]);
      for (const testFile of tests) {
        const domain = testFile.split("/")[1];
        if (!files.includes(witness(domain))) missing.push(`${path}: ${domain}`);
      }
      for (const domain of unrelated) expect(files, path).not.toContain(witness(domain));
      for (const file of files) union.add(file);
    }
    expect(missing).toEqual([]);
    expect(selected(fixture, [...paths, removedPath])).toEqual([...union].sort());
    expect(selected(fixture, [...paths].reverse())).toEqual([...union].sort());

    // Similar-looking source basenames must not acquire a relocation-specific mapping.
    for (const [source, expected] of [
      ["src/ledger/delivery/runbook-create-extra.ts", ["audit", "ledger"]],
      ["src/workbench-ops/doctor-skills-extra.ts", ["instance", "workbench"]],
      ["src/cli/ledger/commands-task-queries-extra.ts", ["audit", "cli", "ledger"]],
    ] as const) {
      write(source, "export {};\n");
      expect(selected(fixture, [source]), source).toEqual(expected.map(witness));
    }

    const unrelatedSource = "src/independent/probe.ts";
    write(unrelatedSource, "export {};\n");
    expect(selected(fixture, [unrelatedSource])).toEqual([]);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});
