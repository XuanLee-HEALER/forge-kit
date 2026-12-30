import { expect, test } from "bun:test";
import { symlinkSync } from "node:fs";
import { join } from "node:path";
import { incrementalFixture } from "./incremental-fixture";
import { diagnose, noDiagnostic, stage } from "./non-inherited-diagnostics-fixture";

test("D05 B-ENV-01 default environment transition explains the rejected same-HEAD receipt", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial([{ id: "A", globs: ["a/**"] }], { environment: "worktree" });
    const first = diagnose(f, r, { A: "no_prior_receipt" }).receipt;
    expect(first.meta.environment).toBe("worktree");
    f.edit(({ extensions }) => {
      extensions.verification.environment = "isolated";
    });
    const next = diagnose(f, r, { A: "policy_or_execution_changed" });
    expect(next.plan.stages[0].invalidation_reason).toBe("inputs_changed");
    expect(next.receipt.sha).toBe(first.sha);
    expect(next.receipt.meta.environment).toBe("isolated");
    expect(next.receipt.meta.stages[0].exit_code).toBe(0);
    expect(next.receipt.meta.stages[0].reused).not.toBe(true);
    const reused = diagnose(f, r, {}, { reuse: ["A"] });
    expect(reused.output.reused).toBe(true);
    expect(reused.output.receipt_seq).toBe(next.receipt.seq);
    noDiagnostic(reused.output.results[0]);
  } finally {
    f.s.cleanup();
  }
}, 60_000);

test("D08 Q-ALIAS-01 configured symlink aliases and canonical repository names stay out of path samples", () => {
  const alias = "fixture-alias-one";
  const canonical = "fixture-canonical-one";
  const f = incrementalFixture(["app", alias]);
  try {
    const other = f.repo(canonical);
    symlinkSync(other.source, join(f.s.work, alias));
    const r = f.initial([{ id: "A", globs: ["a/**"] }]);
    diagnose(f, r, { A: "no_prior_receipt" });
    for (const name of [alias, canonical, "ordinary"]) f.write(r.dir, `a/${name}/notice.txt`, "fixture path");
    r.head = f.commit(r.dir, "affected paths with synthetic repository names", ["a"]);
    const result = diagnose(f, r, { A: "affected_paths_changed" });
    const detail = stage(result.receipt, "A").non_inherited_detail;
    expect(detail).toContain("a/ordinary/notice.txt");
    for (const value of [
      detail,
      result.plan.stages[0].non_inherited_detail,
      result.output.results[0].non_inherited_detail,
    ]) {
      expect(value).not.toContain(alias);
      expect(value).not.toContain(canonical);
    }
    diagnose(f, r, {}, { reuse: ["A"] });
  } finally {
    f.s.cleanup();
  }
}, 60_000);

test("D11 B-HELP-01 the public verify help documents non-inheritance diagnostics", () => {
  const f = incrementalFixture();
  try {
    const help = f.call("verify", "--help");
    expect(help.code, help.err).toBe(0);
    for (const token of [
      "non_inherited_reason",
      "non_inherited_detail",
      "no_reuse_flag",
      "always_stage",
      "no_prior_receipt",
      "no_prior_receipt_in_freeze",
      "dependency_reexecuted",
      "affected_paths_changed",
      "unconditional_cross_commit",
      "policy_or_execution_changed",
      "prior_stage_not_passed",
      "history_or_scope_ineligible",
    ])
      expect(help.out).toMatch(new RegExp(`\\b${token}\\b`));
    const text = help.out.replace(/\s+/g, " ");
    expect(text).toMatch(
      /stages that actually start include non_inherited_reason and optional non_inherited_detail.*pass or fail/,
    );
    expect(text).toMatch(/plan includes the same explanation for stages with a run decision/);
    expect(text).toMatch(
      /whole-receipt reuse, inherited, skipped, narrowed and unstarted stages omit both fields/i,
    );
    expect(text).toMatch(/older receipts without these fields remain valid under existing rules/i);
    expect(text).toMatch(
      /diagnostics do not affect policy digests, reuse keys, inheritance eligibility or readiness/i,
    );
  } finally {
    f.s.cleanup();
  }
});
