import { expect, test } from "bun:test";
import { realpathSync, writeFileSync } from "node:fs";
import { parse, stringify } from "yaml";
import { withReadLedger } from "../../src/ui/projections/ledger-reader";
import { task as projectTask } from "../../src/ui/projections/task-projections";
import { bootstrap } from "../helpers/sandbox";
import { success, withLifecycle } from "../helpers/lifecycle-fixture";
import { create, listed, targeted } from "../helpers/verification-waiver";
import { readiness } from "../helpers/evidence-fixture";

test("V07/V10/V11 separate approvals satisfy dependencies and revocation blocks reuse", () => {
  withLifecycle(bootstrap, (f) => {
    const path = ".workbench/workbench.yaml";
    const config = parse(f.s.read(path));
    config.extensions.stages.dependent = { action: "compile", depends_on: ["baseline"] };
    config.extensions.stages.skipped = { action: "compile", when_globs: ["docs/**"] };
    config.extensions.verification.stages = ["compile", "baseline", "dependent", "integration", "skipped"];
    f.s.privateFile(path, stringify(config));
    writeFileSync(f.failureFlag, "fail");
    const t = f.open(f.initRepo("service"), "multi-waiver");
    t.review();
    const run = (code: number, stages: string[]) => {
      const before = t.evidence().filter((e) => e.receipt.kind === "verify").length;
      const result = t.verify();
      expect(result.code, result.err + result.out).toBe(code);
      expect(JSON.parse(result.out).reused).not.toBe(true);
      const receipts = t.evidence().filter((e) => e.receipt.kind === "verify");
      expect(receipts).toHaveLength(before + 1);
      const receipt = receipts.at(-1)!;
      expect(receipt.receipt.meta.stages.map((row: { stage: string }) => row.stage)).toEqual(stages);
      return receipt;
    };
    const failed = run(1, ["compile", "baseline", "integration"]);
    const first = success(create(f, t, t.repo, "baseline"));
    const second = success(create(f, t, t.repo, "integration"));
    expect(first.waiver_id).not.toBe(second.waiver_id);
    for (const waiver of [first, second])
      expect(waiver).toMatchObject({ failure_seq: failed.seq, status: "PENDING" });
    run(1, ["compile", "baseline", "integration"]);
    f.approve(first.waiver_id);
    targeted(t);
    const partial = run(1, ["compile", "baseline", "dependent", "integration"]);
    expect(partial.receipt.meta.stages[1]).toMatchObject({ exit_code: 19, waiver_id: first.waiver_id });
    expect(partial.receipt.meta.stages[3]).toMatchObject({ exit_code: 23 });
    expect(partial.receipt.meta.stages[3]).not.toHaveProperty("waiver_id");
    expect(readiness(f, t)).toMatchObject({ ready: false });
    f.approve(second.waiver_id);
    const directed = targeted(t);
    const pass = run(0, ["compile", "baseline", "dependent", "integration"]);
    const approvals = listed(f, t);
    for (const [index, waiver, exit_code] of [
      [1, first, 19],
      [3, second, 23],
    ] as const) {
      expect(pass.receipt.meta.stages[index]).toMatchObject({
        exit_code,
        waiver_id: waiver.waiver_id,
        waiver_approval_seq: approvals.find((row) => row.waiver_id === waiver.waiver_id)!.approval_seq,
        targeted_seq: directed.seq,
      });
    }
    expect(readiness(f, t)).toMatchObject({ ready: true });
    const history = withReadLedger(realpathSync(f.s.work), (ledger) =>
      projectTask(ledger, t.id),
    ).verification;
    for (const row of [
      { seq: failed.seq, stage: "baseline", status: "fail" },
      {
        seq: failed.seq,
        stage: "dependent",
        status: "blocked",
        summary: "dependency_failed",
        blocked_by: ["baseline"],
      },
      { seq: failed.seq, stage: "skipped", status: "skipped", summary: "no_matching_changes" },
      { seq: pass.seq, stage: "integration", status: "waived", exit_code: 23, waiver_id: second.waiver_id },
    ])
      expect(history).toContainEqual(expect.objectContaining(row));
    expect(success(t.verify())).toMatchObject({ reused: true });
    success(f.call("ledger", "waiver", "revoke", second.waiver_id));
    expect(readiness(f, t)).toMatchObject({ ready: false });
    run(1, ["compile", "baseline", "dependent", "integration"]);
  });
}, 60_000);

test("V03 fail_fast stops at the first unwaived failure even after a waived failure", () => {
  withLifecycle(bootstrap, (f) => {
    f.configure({ failFast: true });
    const path = ".workbench/workbench.yaml";
    const config = parse(f.s.read(path));
    config.extensions.stages.tail = { action: "compile" };
    config.extensions.verification.stages.push("tail");
    f.s.privateFile(path, stringify(config));
    writeFileSync(f.failureFlag, "fail");
    const t = f.open(f.initRepo("service"), "waived-fast-stop");
    t.review();
    expect(t.verify().code).toBe(1);
    const original = t.evidence().at(-1)!;
    expect(original.receipt.meta.stages[0]).not.toHaveProperty("reused");
    const waiver = success(create(f, t));
    f.approve(waiver.waiver_id);
    const directed = targeted(t);
    const offset = f.trace().length;
    const result = t.verify();
    expect(result.code, result.err + result.out).toBe(1);
    expect(f.trace().slice(offset)).toEqual(["baseline:19", "integration:23"]);
    const meta = t.evidence().at(-1)!.receipt.meta;
    expect(meta).toMatchObject({
      selected_stages: ["compile", "baseline", "integration", "tail"],
      stages: [
        {
          stage: "compile",
          exit_code: 0,
          reused: true,
          reused_from_seq: original.seq,
          reused_from_sha: original.sha,
        },
        { stage: "baseline", exit_code: 19, waiver_id: waiver.waiver_id, targeted_seq: directed.seq },
        { stage: "integration", exit_code: 23 },
      ],
    });
    expect(meta.blocked_stages ?? []).toEqual([]);
    expect(readiness(f, t)).toMatchObject({ ready: false });
  });
}, 30_000);
