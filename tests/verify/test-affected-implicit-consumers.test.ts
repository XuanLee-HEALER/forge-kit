import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { selectAffectedTests } from "../../scripts/test-affected";

// The CLI, installed kit, and hook subprocess tests exercise these implementations
// without a static import edge. Include current implementation paths.
const consumers = [
  [
    [
      "cli/ledger/commands-task-evidence",
      "cli/ledger/commands-delivery",
      "cli/ledger/rex-automation",
      "ledger/relay/relay-projection",
      "ledger/release-checks/release-inspection",
      "rex/relay-automation",
      "rex/handoff-automation",
    ],
    ["rex/relay-handoff-contract"],
  ],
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
      "rollout/rollout-files",
      "rollout/rollout-record-reader",
    ],
    ["upgrade/audit-archive"],
  ],
  [
    ["ledger/base/memory-events", "ledger/base/read-queries", "ledger/base/transactions"],
    ["hooks/task-memory-hook"],
  ],
  [
    ["ledger/base/text", "ledger/memory/memory-text"],
    ["hooks/task-memory-hook", "hooks/compact-budget"],
  ],
  [
    ["ledger/delivery-plan/handoff-queries", "ledger/release-checks/release-inspection"],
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
    ["ledger/base/memory-events", "ledger/base/text", "ledger/memory/memory-text"],
    ["instance/subtask-guidance"],
  ],
  [["ledger/absorb-facts/absorb-evidence-bindings"], ["instance/subtask-guidance"]],
  [["ledger/task-lifecycle/tasks", "ledger/task-lifecycle/task-rules"], ["instance/subtask-guidance"]],
  [["cli/ledger/cli-queries"], ["instance/installation", "verify/verification-scheduling"]],
  [
    [
      "ledger/review-evaluation/review-readiness",
      "ledger/review-facts/review-policy",
      "ledger/review-facts/review-range",
      "ledger/review-facts/review-receipt",
    ],
    ["ship/required-evidence"],
  ],
  [["ledger/review-facts/review-range", "ledger/review-facts/review-receipt"], ["upgrade/review-batches"]],
  [["ledger/review-evaluation/review-readiness"], ["verify/verification-scheduling"]],
  [
    ["ledger/review-facts/baseline-waivers-read"],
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
    "rex",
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

// Domain membership is measured from the checkout so new tests also need to be
// selected. Each changed path is evaluated independently, including bundle-only
// consumers that have no static dependency on the implementation.
test("runtime and shared implementations select their complete consumer domains", () => {
  const domainCases = [
    [["src/rex/ask.ts", "src/rex/installation.ts", "src/rex/sessions.ts"], ["rex"]],
    [["src/skill/manage.ts"], ["portable", "cli", "instance", "workbench"]],
    [["src/hooks/session-start.ts", "src/hooks/classify.ts"], ["hooks"]],
    [["src/audit/archive/refresh-worker.ts"], ["audit"]],
    [
      [
        "src/command-analysis/shell-ansi.ts",
        "src/command-analysis/shell-segments.ts",
        "src/command-analysis/shell-words.ts",
        "src/command-analysis/shell-ast.ts",
        "src/command-analysis/shell-ast-invocation.ts",
        "src/command-analysis/shell-ast-scope.ts",
      ],
      ["audit", "cli", "guard", "hooks"],
    ],
    [
      [
        "src/instance-registry/registry.ts",
        "src/instance-registry/auto-register.ts",
        "src/instance-registry/response-redaction.ts",
      ],
      ["ui", "rex", "workbench", "instance", "upgrade", "portable"],
    ],
    [
      [
        "src/shared/fs-safe.ts",
        "src/shared/fs-safe-directory.ts",
        "src/shared/darwin-syscalls.ts",
        "src/shared/path.ts",
      ],
      [
        "apply",
        "audit",
        "cli",
        "git",
        "guard",
        "hooks",
        "instance",
        "ledger",
        "portable",
        "rex",
        "rt",
        "ship",
        "ui",
        "upgrade",
        "verify",
        "workbench",
      ],
    ],
    [
      ["src/shared/redact.ts"],
      [
        "apply",
        "audit",
        "cli",
        "guard",
        "hooks",
        "instance",
        "ledger",
        "portable",
        "rex",
        "rt",
        "ship",
        "ui",
        "upgrade",
        "verify",
        "workbench",
      ],
    ],
    [
      ["src/shared/sqlite-readonly.ts"],
      ["cli", "guard", "hooks", "instance", "ledger", "rex", "ship", "ui", "upgrade", "verify", "workbench"],
    ],
  ] as const;
  const missing: string[] = [];
  for (const [paths, domains] of domainCases) {
    expect(paths.length).toBeGreaterThan(0);
    const witnesses = domains.flatMap((domain) => {
      const files = [...new Bun.Glob(`tests/${domain}/**/*.test.ts`).scanSync({ cwd: root })];
      expect(files.length, domain).toBeGreaterThan(0);
      return files;
    });
    for (const path of paths) {
      // The SessionStart entrypoint is implemented in classify.ts; also
      // exercise the specified standalone changed path, which is absent.
      if (path !== "src/hooks/session-start.ts") expect(existsSync(join(root, path)), path).toBe(true);
      const files = new Set(selected(root, [path]));
      for (const witness of witnesses) {
        if (!files.has(witness)) missing.push(`${path}: ${witness}`);
      }
    }
  }
  expect(missing).toEqual([]);
}, 120_000);

// Keep representative real witnesses for command-analysis paths whose static
// callers already select the required subprocess tests.
test("command-analysis static callers retain runtime test witnesses", () => {
  const cases = [
    [
      "shell-command",
      [
        "audit/runtime-query-redaction",
        "audit/archive-turn-seal",
        "guard/shell-short-circuit",
        "hooks/ledger-hook",
      ],
    ],
    ["shell", ["guard/sql-diagnostics", "hooks/ledger-hook"]],
    ["sql-client", ["guard/sql-diagnostics"]],
    ["sql", ["guard/sql-diagnostics"]],
    ["gh-remote", ["cli/argument-compatibility", "hooks/ledger-hook"]],
    ["action-program", ["hooks/ledger-hook", "verify/verification-scheduling"]],
    ["failure-parser-command", ["verify/verification-scheduling"]],
  ] as const;
  for (const [source, witnesses] of cases) {
    const path = `src/command-analysis/${source}.ts`;
    expect(existsSync(join(root, path)), path).toBe(true);
    const files = selected(root, [path]);
    for (const witness of witnesses) {
      const testFile = `tests/${witness}.test.ts`;
      expect(existsSync(join(root, testFile)), testFile).toBe(true);
      expect(files, path).toContain(testFile);
    }
  }
});
