import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { selectAffectedTests } from "../../scripts/test-affected";

// These witnesses launch commands and installed kits, so their source dependencies
// cannot be discovered solely by following import edges. Keep both ends of each
// relocation visible to single-file selection, even after the old source is removed.
const consumers = [
  [
    [
      "ledger/tasks",
      "ledger/task-lifecycle/tasks",
      "ledger/task-lifecycle/task-attachments",
      "ledger/task-lifecycle/task-rules",
      "ledger/absorb/child-attachments",
      "ledger/child-facts/child-attachments",
    ],
    ["guard/default-branch", "hooks/task-memory-hook", "verify/verification-scheduling"],
  ],
  [["ledger/absorb/children", "ledger/child-facts/children"], ["hooks/task-memory-hook"]],
  [
    ["ledger/review/baseline-waivers-read", "ledger/review-facts/baseline-waivers-read"],
    ["cli/argument-compatibility", "ship/required-evidence"],
  ],
  [["ledger/domain-queries/hook-tasks", "hooks/memory-context"], ["cli/argument-compatibility"]],
  [
    [
      "cli/ledger/stats",
      "cli/ledger/cli-queries",
      "ledger/domain-queries/task-history",
      "cli/ledger/commands-task-queries",
    ],
    ["upgrade/legacy-ledger"],
  ],
  [
    [
      "ledger/delivery/fast-track",
      "ledger/delivery/fast-track-scope",
      "ledger/domain-queries/ship-history",
      "ship/forge-ship",
      "ship/ship-execute",
    ],
    ["upgrade/legacy-ledger"],
  ],
  [
    [
      "ledger/delivery/release",
      "ledger/delivery/release-observation",
      "cli/ledger/cli-queries",
      "cli/ledger/commands-task-queries",
    ],
    ["ui/closed-gate-history"],
  ],
  [
    [
      "ledger/archive/files",
      "ledger/archive/files-reader",
      "ledger/rollout/rollout",
      "ledger/rollout/rollout-usage",
    ],
    ["upgrade/audit-archive"],
  ],
  [["ledger/base/text", "ledger/memory/memory-text"], ["hooks/compact-budget"]],
  [["workbench/ship-policy"], ["upgrade/installed-releases"]],
] as const;

const expectations = new Map<string, Set<string>>();
for (const [sources, witnesses] of consumers) {
  for (const source of sources) {
    const path = `src/${source}.ts`;
    const files = expectations.get(path) ?? new Set<string>();
    for (const witness of witnesses) files.add(`tests/${witness}.test.ts`);
    expectations.set(path, files);
  }
}

function selected(root: string, paths: string[]) {
  const result = selectAffectedTests(root, { paths });
  if (!("files" in result)) throw new Error(`${paths.join(", ")}: ${result.fullSuite}`);
  expect(result.files, paths.join(", ")).toEqual([...new Set(result.files)].sort());
  return result.files;
}

test("split paths independently select real subprocess regression witnesses", () => {
  const root = resolve(import.meta.dir, "../..");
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
];
const witness = (domain: string) => `tests/${domain}/nested/witness.test.ts`;

test("split paths preserve implicit selections without static import edges", () => {
  const fixture = mkdtempSync(join(tmpdir(), "forge-affected-split-parity-"));
  const write = (path: string, content: string) => {
    const target = join(fixture, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  };
  const unrelated = [...domains.map((domain) => `${domain}-other`), "independent"];
  const removedPaths = new Set([
    "src/ledger/tasks.ts",
    "src/ledger/absorb/child-attachments.ts",
    "src/ledger/absorb/children.ts",
    "src/ledger/review/baseline-waivers-read.ts",
    "src/ledger/memory/memory-text.ts",
  ]);
  try {
    for (const domain of [...domains, ...unrelated]) write(witness(domain), "// Subprocess caller.\n");
    const paths = [...expectations.keys()];
    for (const path of paths) {
      if (!removedPaths.has(path)) write(path, "export {};\n");
    }

    const missing: string[] = [];
    const union = new Set<string>();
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
    expect(selected(fixture, [...paths, ...removedPaths])).toEqual([...union].sort());
    expect(selected(fixture, [...paths].reverse())).toEqual([...union].sort());

    // Each relocation retains its prior implicit domains and adds the confirmed
    // subprocess consumers on every implementation and compatibility path.
    for (const [sources, expected] of [
      [
        [
          "ledger/tasks",
          "ledger/task-lifecycle/tasks",
          "ledger/task-lifecycle/task-attachments",
          "ledger/task-lifecycle/task-rules",
        ],
        ["audit", "cli", "guard", "hooks", "instance", "ledger", "ship", "upgrade", "verify", "workbench"],
      ],
      [
        ["ledger/absorb/child-attachments", "ledger/child-facts/child-attachments"],
        ["audit", "guard", "hooks", "instance", "ledger", "ui", "verify"],
      ],
      [
        ["ledger/absorb/children", "ledger/child-facts/children"],
        ["audit", "cli", "hooks", "instance", "ledger", "ship", "ui", "upgrade"],
      ],
      [
        ["ledger/review/baseline-waivers-read", "ledger/review-facts/baseline-waivers-read"],
        ["audit", "cli", "ledger", "ship", "ui", "upgrade", "verify"],
      ],
      [
        ["ledger/delivery/fast-track", "ledger/delivery/fast-track-scope"],
        ["audit", "cli", "guard", "hooks", "ledger", "ship", "upgrade"],
      ],
      [
        ["ledger/delivery/release", "ledger/delivery/release-observation"],
        ["audit", "cli", "ledger", "ship", "ui", "upgrade"],
      ],
      [
        [
          "ledger/archive/files",
          "ledger/archive/files-reader",
          "ledger/rollout/rollout",
          "ledger/rollout/rollout-usage",
        ],
        ["audit", "ledger", "upgrade"],
      ],
    ] as const) {
      for (const source of sources) {
        expect(selected(fixture, [`src/${source}.ts`]), source).toEqual(expected.map(witness));
      }
    }

    // Exact file-specific mappings must not spill onto similarly named files.
    for (const [source, expected] of [
      ["src/ledger/task-lifecycle/task-rules-extra.ts", ["audit", "ledger"]],
      ["src/ledger/child-facts/child-attachments-extra.ts", ["audit", "ledger"]],
      ["src/ledger/review-facts/baseline-waivers-read-extra.ts", ["audit", "ledger"]],
      ["src/cli/ledger/stats-extra.ts", ["audit", "cli", "ledger"]],
      ["src/workbench/ship-policy-extra.ts", ["instance", "workbench"]],
    ] as const) {
      write(source, "export {};\n");
      expect(selected(fixture, [source]), source).toEqual(expected.map(witness));
    }
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});
