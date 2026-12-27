// One row owns the shared implicit domains of related paths; prefix rows still
// apply independently. Only changed roots participate in these mappings.
export const testDomains: readonly [readonly string[], readonly string[]][] = [
  [["src/guard"], ["guard", "hooks"]],
  [["src/workbench"], ["instance", "workbench"]],
  [["src/workbench-ops"], ["instance", "workbench"]],
  [["src/assets"], ["instance", "workbench"]],
  [["src/workflow"], ["instance", "workbench", "verify"]],
  [["src/verification-contracts"], ["verify"]],
  [["src/verification-runtime"], ["verify"]],
  [["src/cli-base"], ["cli"]],
  [["src/hook-protocol"], ["hooks"]],
  [["src/rollout"], ["audit"]],
  [["src/verify"], ["verify"]],
  [["src/ledger"], ["ledger", "audit"]],
  [["src/ship"], ["ship"]],
  [["src/ui"], ["ui"]],
  [["ui"], ["ui"]],
  [["src/cli"], ["cli"]],
  [["src/cli/ledger"], ["ledger", "audit"]],
  [["src/workbench/runtime-config.ts"], ["rt"]],
  [["src/workbench/task-run-directory.ts"], ["ledger", "audit"]],
  [["src/workbench/verification-defaults.ts"], ["verify"]],
  [["src/verify/execution/instance-stage-command.ts"], ["instance", "workbench"]],
  [["src/verify/execution/instance-stage-runner.ts"], ["instance", "workbench"]],
  [["src/ledger/delivery/stage-observation.ts"], ["verify"]],
  [["src/git/commit-revision.ts"], ["ledger", "audit"]],
  [["src/git/pinned-tree.ts"], ["ledger", "audit"]],
  [["src/git/prospective-merge.ts"], ["ship"]],
  [["src/shared/fs-safe.ts"], ["ledger", "audit", "ui"]],
  [["src/shared/darwin-syscalls.ts"], ["ledger", "audit"]],
  [["src/bin"], ["cli"]],
  [["src/apply"], ["apply"]],
  [["src/git"], ["git"]],
  [["src/rt"], ["rt"]],
  [["core"], ["upgrade", "workbench"]],
  [["global-skills"], ["portable"]],

  // These query contracts cross domain boundaries. Map both ends of the migration
  // so a caller edit, removed source, or standalone query change selects the same witnesses.
  [["src/ledger/ui-queries"], ["ui"]],
  [["src/ui/instances.ts"], ["ledger", "audit"]],
  [["src/ui/projections/closed-task.ts"], ["ledger", "audit"]],
  [["src/ui/projections/evidence-history.ts"], ["ledger", "audit"]],
  [["src/ui/projections/ledger-reader.ts"], ["ledger", "audit"]],
  [["src/ui/projections/projection-cache.ts"], ["ledger", "audit"]],
  [["src/ui/projections/projections.ts"], ["ledger", "audit"]],
  [["src/ui/projections/task-attention.ts"], ["ledger", "audit"]],
  [["src/ui/projections/task-gates.ts"], ["ledger", "audit"]],
  [["src/ui/projections/task-projections.ts"], ["ledger", "audit"]],
  [["src/ui/realtime/ledger-watcher.ts"], ["ledger", "audit"]],
  [["src/ui/sessions/scope.ts"], ["ledger", "audit"]],
  [["src/ledger/domain-queries/hook-tasks.ts"], ["cli", "guard", "hooks"]],
  [["src/guard/child-task.ts"], ["ledger", "audit"]],
  [["src/hooks/audit-refresh.ts"], ["ledger", "audit", "guard", "hooks"]],
  [["src/hooks/memory-context.ts"], ["audit", "cli", "guard", "hooks", "ledger"]],
  [["src/ledger/domain-queries/ship-history.ts"], ["ship", "upgrade"]],
  [
    ["src/ship/forge-ship.ts", "src/ship/ship-execute.ts"],
    ["audit", "ledger", "upgrade"],
  ],
  [["src/ledger/domain-queries/sweep-ownership.ts"], ["instance", "workbench"]],
  [
    ["src/workbench-ops/wb-git-sweep.ts", "src/workbench-ops/wb-git-sweep-plan.ts"],
    ["ledger", "audit"],
  ],
  [["src/ledger/domain-queries/verification-reuse.ts"], ["verify"]],
  [["src/verify/receipts/verification-receipt-reuse.ts"], ["ledger", "audit"]],
  [["src/ledger/history-queries"], ["rt"]],
  [["src/rt/changes-ledger.ts"], ["ledger", "audit"]],
  [["src/rt/changes-repo.ts"], ["ledger", "audit"]],

  // Retain the cross-domain witnesses of relocated ledger implementations and
  // compatibility entrypoints, including subprocess and bundle-input probes.
  [
    ["src/ledger/schema.ts", "src/ledger/base/schema.ts"],
    ["upgrade", "workbench"],
  ],
  [
    ["src/ledger/chain-check.ts", "src/ledger/base/chain-check.ts"],
    ["ui", "upgrade"],
  ],
  [
    ["src/ledger/schema-version.ts", "src/ledger/base/schema-version.ts"],
    ["cli", "guard", "hooks", "ui", "upgrade"],
  ],
  [
    ["src/ledger/read-queries.ts", "src/ledger/base/read-queries.ts"],
    ["hooks", "instance", "ship", "ui", "upgrade", "verify", "workbench"],
  ],
  [
    ["src/ledger/publication-lock.ts", "src/ledger/base/publication-lock.ts"],
    ["shared", "ui"],
  ],
  [
    ["src/ledger/types.ts", "src/ledger/base/types.ts"],
    ["cli", "guard", "hooks", "instance", "rt", "ship", "ui", "verify", "workbench"],
  ],
  [
    ["src/ledger/transactions.ts", "src/ledger/base/transactions.ts"],
    ["cli", "hooks", "instance", "ship", "upgrade", "verify", "workbench"],
  ],
  [
    ["src/ledger/checkout.ts", "src/ledger/task-checkout"],
    ["hooks", "ship", "ui"],
  ],
  [
    [
      "src/ledger/tasks.ts",
      "src/ledger/task-lifecycle/tasks.ts",
      "src/ledger/task-lifecycle/task-attachments.ts",
      "src/ledger/task-lifecycle/task-rules.ts",
    ],
    ["cli", "guard", "hooks", "instance", "ship", "upgrade", "verify", "workbench"],
  ],
  [["src/ledger/task-runs.ts", "src/ledger/task-lifecycle/task-runs.ts"], ["cli"]],

  [
    ["src/ledger/queries.ts", "src/ledger/task-queries"],
    ["cli", "guard", "hooks", "instance", "ship", "ui", "upgrade", "verify", "workbench"],
  ],
  [["src/ledger/session.ts", "src/ledger/base/session.ts"], ["cli"]],

  [
    ["src/ledger/evidence.ts", "src/ledger/evidence"],
    ["hooks", "verify"],
  ],
  [
    ["src/ledger/heavy-runs.ts", "src/ledger/maintenance"],
    ["cli", "instance", "workbench"],
  ],
  [
    ["src/ledger/absorb/child-delivery.ts", "src/ledger/child-policy/child-delivery.ts"],
    ["guard", "hooks", "ship"],
  ],
  [
    ["src/ledger/absorb/children.ts", "src/ledger/child-facts/children.ts"],
    ["cli", "hooks", "instance", "ship", "ui", "upgrade"],
  ],
  [
    ["src/ledger/advance/history.ts", "src/ledger/advancement-facts/history.ts"],
    ["ship", "ui"],
  ],
  [
    ["src/ledger/advance/projection.ts", "src/ledger/advancement-facts/projection.ts"],
    ["cli", "ship"],
  ],
  [
    ["src/ledger/delivery/pr.ts", "src/ledger/delivery-plan/pr.ts"],
    ["hooks", "instance", "ship", "workbench"],
  ],
  [
    ["src/ledger/delivery/ship-actions.ts", "src/ledger/delivery-plan/ship-actions.ts"],
    ["cli", "ship"],
  ],
  [["src/ledger/delivery/delivery-stages.ts", "src/ledger/delivery-plan/delivery-stages.ts"], ["ship"]],

  [
    ["src/ledger/delivery/execution.ts", "src/ledger/delivery-checks/execution.ts"],
    ["upgrade", "verify"],
  ],
  [
    [
      "src/ledger/delivery/release-inspection.ts",
      "src/ledger/release-checks/release-inspection.ts",
      "src/ledger/delivery-plan/handoff-queries.ts",
    ],
    ["hooks", "ship", "upgrade"],
  ],
  [
    ["src/ledger/delivery/fast-track.ts", "src/ledger/delivery/fast-track-scope.ts"],
    ["cli", "guard", "hooks", "ship", "upgrade"],
  ],
  [
    ["src/ledger/delivery/runbook.ts", "src/ledger/delivery/runbook-create.ts"],
    ["cli", "guard", "hooks", "ship", "upgrade", "workbench"],
  ],
  [
    ["src/ledger/delivery/release.ts", "src/ledger/delivery/release-observation.ts"],
    ["cli", "ship", "ui", "upgrade"],
  ],
  [
    ["src/ledger/review/risk-waivers-read.ts", "src/ledger/review-facts/risk-waivers-read.ts"],
    ["cli", "guard", "instance", "ship", "ui", "upgrade", "verify"],
  ],
  [
    ["src/ledger/review/baseline-waivers-read.ts", "src/ledger/review-facts/baseline-waivers-read.ts"],
    ["cli", "ship", "ui", "upgrade", "verify"],
  ],
  [
    ["src/ledger/review/review-receipt.ts", "src/ledger/review-facts/review-receipt.ts"],
    ["guard", "instance", "ship", "ui", "upgrade", "verify"],
  ],
  [
    ["src/ledger/cost/usage.ts", "src/ledger/cost-facts/usage.ts"],
    ["ui", "upgrade"],
  ],
  [
    ["src/ledger/cost/cost-summary.ts", "src/ledger/archive-schema/cost-summary.ts"],
    ["ui", "upgrade"],
  ],

  // Installed CLI and hook tests execute these implementations without importing
  // them. Keep these witnesses on both compatibility paths and relocated roots.
  [
    [
      "src/cli/ledger/commands-tasks.ts",
      "src/cli/ledger/commands-task-queries.ts",
      "src/cli/ledger/cli-queries.ts",
    ],
    ["guard", "hooks", "instance", "ship", "ui", "upgrade", "verify", "workbench"],
  ],
  [
    ["src/cli/ledger/commands-task-evidence.ts"],
    ["guard", "hooks", "instance", "ship", "ui", "upgrade", "verify"],
  ],
  [["src/ledger/domain-queries/task-history.ts"], ["cli", "instance", "upgrade"]],
  [["src/cli/ledger/stats.ts"], ["upgrade"]],
  [
    ["src/ledger/memory", "src/ledger/base/memory-events.ts", "src/ledger/base/text.ts"],
    ["cli", "hooks", "instance"],
  ],
  [
    ["src/ledger/review/review-policy.ts", "src/ledger/review-facts/review-policy.ts"],
    ["guard", "instance", "ship", "ui", "upgrade", "verify"],
  ],
  [
    ["src/ledger/review/review-range.ts", "src/ledger/review-facts/review-range.ts"],
    ["guard", "instance", "ship", "ui", "upgrade", "verify"],
  ],
  [
    ["src/ledger/review/review-readiness.ts", "src/ledger/review-evaluation/review-readiness.ts"],
    ["guard", "instance", "ship", "ui", "upgrade", "verify"],
  ],
  [
    ["src/ledger/advance/native-review.ts", "src/ledger/readiness/advancement-native-review.ts"],
    ["ship", "upgrade"],
  ],
  [
    ["src/ledger/advance/proof.ts", "src/ledger/readiness/advancement-proof.ts"],
    ["ship", "ui"],
  ],
  [
    ["src/ledger/advance/receipts.ts", "src/ledger/readiness/advancement-receipts.ts"],
    ["ship", "ui"],
  ],
  [
    ["src/ledger/advance/readiness.ts", "src/ledger/readiness/advancements.ts"],
    ["ship", "ui"],
  ],
  [
    ["src/ledger/readiness/head-progress.ts", "src/ledger/delivery-checks/head-progress.ts"],
    ["guard", "instance", "ship", "ui", "upgrade", "verify"],
  ],
  [
    ["src/ledger/absorb/absorb-required-evidence.ts", "src/ledger/readiness/absorb-required-evidence.ts"],
    ["ship", "ui", "instance"],
  ],
  [
    ["src/ledger/absorb/absorb-evidence-bindings.ts", "src/ledger/absorb-facts/absorb-evidence-bindings.ts"],
    ["instance", "ui"],
  ],
  [
    ["src/ledger/absorb/absorb-review-graph.ts", "src/ledger/absorb-facts/absorb-review-graph.ts"],
    ["instance", "ui"],
  ],
  [
    ["src/ledger/absorb/absorb-review-sources.ts", "src/ledger/absorb-facts/absorb-review-sources.ts"],
    ["instance", "ui"],
  ],
  [
    ["src/ledger/absorb/absorb-verification.ts", "src/ledger/absorb-facts/absorb-verification.ts"],
    ["instance", "ui"],
  ],
  [
    ["src/ledger/absorb/absorb-evidence-records.ts", "src/ledger/child-facts/absorb-evidence-records.ts"],
    ["instance", "ui"],
  ],
  [
    ["src/ledger/absorb/child-attachments.ts", "src/ledger/child-facts/child-attachments.ts"],
    ["guard", "hooks", "instance", "ui", "verify"],
  ],
  [
    ["src/ledger/absorb/child-history.ts", "src/ledger/child-facts/child-history.ts"],
    ["instance", "ui"],
  ],
  [
    ["src/ledger/archive/summary.ts", "src/ledger/archive-schema"],
    ["ui", "upgrade"],
  ],
  [
    ["src/ledger/archive/summary-evidence.ts", "src/ledger/archive-facts/summary-evidence.ts"],
    ["ui", "upgrade"],
  ],
  [
    [
      "src/ledger/archive/runtime-query.ts",
      "src/ledger/archive/trace.ts",
      "src/ledger/archive/trace-output.ts",
      "src/ledger/trace",
    ],
    ["ui", "upgrade"],
  ],
  [["src/ledger/cost/cost.ts"], ["ui", "upgrade"]],
  [["src/ledger/cost/cost-metrics.ts"], ["ui", "upgrade"]],
  [["src/ledger/cost/cost-rollup.ts"], ["ui", "upgrade"]],
  [["src/ledger/cost/cost-overlap.ts"], ["ui", "upgrade"]],
  [["src/ledger/cost/cost-report.ts"], ["ui", "upgrade"]],

  // Standalone shell, Git and configuration implementations have runtime consumers.
  // Trace redaction lazily loads shell analysis. Include its transitive shell dependencies.
  [
    [
      "src/command-analysis/shell-ansi.ts",
      "src/command-analysis/shell-segments.ts",
      "src/command-analysis/shell-words.ts",
    ],
    ["audit"],
  ],
  [
    [
      "src/command-analysis/shell-ast.ts",
      "src/command-analysis/shell-ast-invocation.ts",
      "src/command-analysis/shell-ast-scope.ts",
    ],
    ["cli", "guard", "hooks"],
  ],
  [["src/ui/http/readonly-git.ts"], ["git"]],
  [
    [
      "src/git/git.ts",
      "src/git/read-policy.ts",
      "src/git/read-inputs.ts",
      "src/git/read-system-inputs.ts",
      "src/git/read-worktree-inputs.ts",
      "src/git/read-changes.ts",
    ],
    ["ui"],
  ],
  [["src/workbench-ops/doctor.ts"], ["cli", "hooks", "rt", "upgrade"]],
  [
    ["src/workbench-ops/doctor-skills.ts", "src/workbench-ops/doctor-hooks-trust.ts"],
    ["cli", "hooks", "upgrade"],
  ],
  [
    ["src/workbench/config.ts"],
    ["apply", "cli", "guard", "hooks", "ledger", "audit", "rt", "ship", "ui", "upgrade", "verify"],
  ],
  [["src/workbench/models-config.ts"], ["audit", "cli", "ledger", "ui", "upgrade"]],
  [["src/workbench/ship-policy.ts"], ["audit", "cli", "ledger", "ship", "ui", "upgrade"]],
  [
    ["src/rollout/rollout-files.ts", "src/rollout/rollout-record-reader.ts"],
    ["ui", "upgrade"],
  ],
  [["scripts/check-structure.ts"], ["workbench"]],

  // Historical archive callers also run out of process.
  [["src/ledger/archive/files.ts", "src/ledger/archive/files-reader.ts"], ["upgrade"]],
  [
    [
      "src/ledger/rollout",
      "src/rollout/rollout-record.ts",
      "src/rollout/rollout-prefixes.ts",
      "src/rollout/refresh-budget.ts",
    ],
    ["upgrade"],
  ],
];
