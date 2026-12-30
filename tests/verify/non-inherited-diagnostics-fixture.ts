import { expect } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { selectionTask } from "./change-selection-fixture";
import type { incrementalFixture, IncrementalReceipt, StageEvidence } from "./incremental-fixture";

type Fixture = ReturnType<typeof incrementalFixture>;
type Candidate = ReturnType<Fixture["initial"]>;
type Diagnostic = StageEvidence & { non_inherited_reason?: string; non_inherited_detail?: string };
type Expected = Record<string, string>;
const planReason: Record<string, string[]> = {
  no_prior_receipt: ["no_prior_pass"],
  no_prior_receipt_in_freeze: ["head_changed", "no_prior_pass"],
  no_reuse_flag: ["no_reuse_flag"],
  always_stage: ["always_stage"],
  dependency_reexecuted: ["head_changed"],
  affected_paths_changed: ["head_changed"],
  unconditional_cross_commit: ["head_changed"],
  policy_or_execution_changed: ["policy_changed", "inputs_changed"],
  prior_stage_not_passed: ["prior_failed", "no_prior_pass"],
  history_or_scope_ineligible: ["inputs_changed", "phase_scope", "head_changed"],
};

export function noDiagnostic(value: object) {
  expect(value).not.toHaveProperty("non_inherited_reason");
  expect(value).not.toHaveProperty("non_inherited_detail");
}

export function stage(receipt: IncrementalReceipt, id: string): Diagnostic {
  const value = receipt.meta.stages.find((row) => row.stage === id);
  expect(value, id).toBeDefined();
  return value!;
}

function files(path: string): unknown {
  if (!existsSync(path)) return null;
  return readdirSync(path, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => [
      entry.name,
      entry.isDirectory()
        ? files(join(path, entry.name))
        : entry.isFile()
          ? createHash("sha256")
              .update(readFileSync(join(path, entry.name)))
              .digest("hex")
          : entry.isSymbolicLink()
            ? "symlink"
            : "other",
    ]);
}

export function snapshot(f: Fixture, r: Candidate, task = selectionTask) {
  return {
    ledger: f.ledger("status", "--task", task, "--json"),
    persisted: files(join(f.s.work, ".workbench/ledger")),
    runs: files(join(f.s.work, ".workbench/runs")),
    probes: f.events(),
    head: f.git(r.dir, "rev-parse", "HEAD"),
    status: f.git(r.dir, "status", "--porcelain"),
    worktrees: f.git(r.source, "worktree", "list", "--porcelain"),
    tmp: files(f.s.env.TMPDIR),
  };
}

export function diagnose(
  f: Fixture,
  r: Candidate,
  expected: Expected,
  options: {
    args?: string[];
    reuse?: string[];
    probes?: string[];
    fail?: boolean;
    task?: string;
  } = {},
) {
  const task = options.task ?? selectionTask;
  const invoke = (...extra: string[]) =>
    f.call(
      "verify",
      "--task",
      task,
      "--cwd",
      r.dir,
      "--mode",
      "all",
      "--json",
      ...(options.args ?? []),
      ...extra,
    );
  const before = snapshot(f, r, task);
  const preview = invoke("--plan");
  expect(preview.code, preview.out + preview.err).toBe(0);
  const plan = JSON.parse(preview.out);
  expect(plan).toMatchObject({ repo: r.name, head_sha: r.head });
  expect(snapshot(f, r, task)).toEqual(before);
  for (const row of plan.stages) {
    if (row.id in expected) {
      expect(row.decision, row.id).toBe("run");
      expect(row.non_inherited_reason, row.id).toBe(expected[row.id]);
      expect(planReason[expected[row.id]], row.id).toContain(row.invalidation_reason);
    } else if (options.reuse?.includes(row.id)) {
      expect(row.decision).toBe("reuse");
      noDiagnostic(row);
    } else if (row.decision === "skip") noDiagnostic(row);
    else expect(options.fail, row.id).toBe(true);
  }
  const historical = f.evidence(task);
  const result = invoke();
  expect(result.code, result.out + result.err).toBe(options.fail ? 1 : 0);
  const output = JSON.parse(result.out);
  const probes = f.events().slice(before.probes.length);
  expect(probes.map(({ id }) => id)).toEqual(options.probes ?? Object.keys(expected));
  for (const probe of probes) expect(probe.head).toBe(r.head);
  const receipts = f.evidence(task);
  expect(receipts.slice(0, historical.length)).toEqual(historical);
  const receipt = receipts.at(-1)!;
  if (!output.reused) {
    expect(receipt.seq).toBeGreaterThan(historical.at(-1)?.seq ?? 0);
    expect(receipt).toMatchObject({ repo: r.name, sha: r.head, status: options.fail ? "fail" : "pass" });
    for (const [id, reason] of Object.entries(expected)) {
      const actual = output.results.find((row: Diagnostic) => row.stage === id);
      const persisted = stage(receipt, id);
      const planned = plan.stages.find((row: { id: string }) => row.id === id);
      expect(planned.non_inherited_detail).toBe(actual.non_inherited_detail);
      expect(actual).toMatchObject({ non_inherited_reason: reason });
      expect(persisted).toMatchObject({ non_inherited_reason: reason });
      if (actual.non_inherited_detail !== undefined) {
        expect(actual.non_inherited_detail.length).toBeLessThanOrEqual(160);
        expect(persisted.non_inherited_detail).toBe(actual.non_inherited_detail);
      } else expect(persisted).not.toHaveProperty("non_inherited_detail");
    }
    for (const row of receipt.meta.stages) if (!(row.stage in expected)) noDiagnostic(row);
  }
  for (const row of output.results ?? []) if (!(row.stage in expected)) noDiagnostic(row);
  for (const source of [receipt?.meta, output]) {
    for (const field of ["skipped_stages", "blocked_stages", "narrowed_stages"])
      for (const row of source?.[field] ?? []) noDiagnostic(row);
  }
  if (output.reused) expect(receipts).toEqual(historical);
  return { receipt, output, plan };
}
