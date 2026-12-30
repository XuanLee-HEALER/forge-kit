import { expect, test } from "bun:test";
import { Ledger } from "../../src/ledger/ledger";
import { appendEventInTx } from "../../src/ledger/base/transactions";
import { incrementalEvidence } from "../../src/ledger/domain-queries/incremental-verification";
import type {
  VerificationStageResult,
  FullVerificationMeta,
} from "../../src/verification-contracts/verification-receipt";
import { resolveInstance } from "../../src/workbench/instance";
import { selectionTask } from "./change-selection-fixture";
import { incrementalFixture, type IncrementalReceipt } from "./incremental-fixture";

test("T06 each invalid source attribute independently denies a reusable stage proof", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial([{ id: "stageA", globs: ["a/**"] }]);
    const restore = f.saveLedger();
    const first = f.run(r, ["stageA"]).receipt;
    const spec = f.ledger("status", "--task", selectionTask, "--json").spec;
    const context = {
      task: selectionTask,
      repo: r.name,
      branch: r.branch,
      base: r.base,
      head: r.head,
      dir: r.dir,
      freeze: spec.freeze_seq,
      floors: spec.evidence_floor_seq,
      before: Infinity,
      config: resolveInstance(f.s.work),
    };
    const candidate = (ledger: Ledger) =>
      incrementalEvidence(ledger, context).candidate(
        "stageA",
        first.meta.stages[0] as VerificationStageResult,
        first.meta as FullVerificationMeta,
      );
    type Fields = Parameters<typeof appendEventInTx>[1];
    type Mutation = (fields: Fields, receipt: IncrementalReceipt) => void;
    const cases: [string, Mutation][] = [
      [
        "actor",
        (fields) => {
          fields.actor = "agent";
        },
      ],
      [
        "source",
        (fields) => {
          fields.payload.source = "agent";
        },
      ],
      [
        "repo",
        (fields) => {
          fields.repo = "another";
        },
      ],
      [
        "branch",
        (fields) => {
          fields.branch = "another";
        },
      ],
      [
        "task metadata",
        (_, receipt) => {
          receipt.meta.review_task_id = "another";
        },
      ],
      [
        "freeze",
        (_, receipt) => {
          receipt.meta.freeze_seq = 1;
        },
      ],
      [
        "commit OID",
        (fields) => {
          fields.sha = "not-an-oid";
        },
      ],
      [
        "scope",
        (_, receipt) => {
          receipt.meta.verification_scope = "unknown";
        },
      ],
      [
        "mode",
        (_, receipt) => {
          receipt.meta.mode = "unknown";
        },
      ],
      [
        "selected stages",
        (_, receipt) => {
          receipt.meta.selected_stages = [];
        },
      ],
      [
        "changed path digest",
        (_, receipt) => {
          receipt.meta.changed_files_sha256 = "a".repeat(64);
        },
      ],
      [
        "policy",
        (_, receipt) => {
          receipt.meta.policy_sha256 = "a".repeat(64);
        },
      ],
      [
        "environment",
        (_, receipt) => {
          receipt.meta.environment = "unknown";
        },
      ],
      [
        "stage policy",
        (_, receipt) => {
          Object.assign(receipt.meta.stages[0], { incremental_policy_sha256: "a".repeat(64) });
        },
      ],
      [
        "stage execution",
        (_, receipt) => {
          Object.assign(receipt.meta.stages[0], { incremental_execution_sha256: "a".repeat(64) });
        },
      ],
    ];
    function check(label: string, mutate?: Mutation, breakChain = false) {
      restore();
      const receipt = structuredClone(first);
      const fields: Fields = {
        task_id: selectionTask,
        event_type: "EVIDENCE_CAPTURED",
        actor: "tool",
        repo: r.name,
        branch: r.branch,
        sha: r.head,
        payload: {
          kind: "verify",
          status: receipt.status,
          source: "tool",
          summary: receipt.summary,
          meta: receipt.meta,
        },
      };
      mutate?.(fields, receipt);
      if (mutate) Object.assign(receipt.meta.stages[0], { non_inherited_reason: "no_prior_receipt" });
      const ledger = new Ledger(f.s.work);
      try {
        ledger.db.transaction(() => appendEventInTx(ledger.db, fields))();
        if (breakChain)
          ledger.db.run("UPDATE tasks SET tip_hash=? WHERE task_id=?", ["a".repeat(64), selectionTask]);
        const source = candidate(ledger);
        if (!mutate && !breakChain) expect(source, label).toBeDefined();
        else expect(source, label).toBeUndefined();
      } finally {
        ledger.closeDb();
      }
    }
    check("authentic");
    for (const [label, mutate] of cases) check(label, mutate);
    check("invalid hash chain", undefined, true);
  } finally {
    f.s.cleanup();
  }
}, 30_000);

test("T06 a broken later tool failure prevents fallback to an older real pass", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial([{ id: "stageA", globs: ["a/**"] }]);
    const first = f.run(r, ["stageA"]).receipt;
    const spec = f.ledger("status", "--task", selectionTask, "--json").spec;
    const context = {
      task: selectionTask,
      repo: r.name,
      branch: r.branch,
      base: r.base,
      head: r.head,
      dir: r.dir,
      freeze: spec.freeze_seq,
      floors: spec.evidence_floor_seq,
      before: Infinity,
      config: resolveInstance(f.s.work),
    };
    const check = () => {
      const ledger = new Ledger(f.s.work);
      try {
        return incrementalEvidence(ledger, context).candidate(
          "stageA",
          first.meta.stages[0] as VerificationStageResult,
          first.meta as FullVerificationMeta,
        );
      } finally {
        ledger.closeDb();
      }
    };
    expect(check()).toMatchObject({ reused_from_seq: first.seq });
    const failure = structuredClone(first);
    failure.status = "fail";
    failure.meta.stages[0].exit_code = 19;
    failure.meta.policy_sha256 = "a".repeat(64);
    f.appendReceipt(r, failure);
    expect(check()).toBeUndefined();
    const fresh = f.run(r, ["stageA"]).receipt;
    expect(check()).toMatchObject({ reused_from_seq: fresh.seq });
  } finally {
    f.s.cleanup();
  }
}, 30_000);
