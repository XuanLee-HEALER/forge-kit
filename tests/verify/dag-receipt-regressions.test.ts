import { expect, test } from "bun:test";
import { realpathSync, writeFileSync } from "node:fs";
import { Ledger } from "../../src/ledger/ledger";
import { appendEventInTx } from "../../src/ledger/base/transactions";
import { withReadLedger } from "../../src/ui/projections/ledger-reader";
import { task as projectTask } from "../../src/ui/projections/task-projections";
import {
  completedVerificationStages,
  fullVerificationStatus,
  type FullVerificationMeta,
  recordedVerificationSelection,
} from "../../src/verification-contracts/verification-receipt";
import { bootstrap } from "../helpers/sandbox";
import { withReviewDelivery } from "../helpers/review-delivery";
import { success, withLifecycle } from "../helpers/lifecycle-fixture";
import { create, targeted } from "../helpers/verification-waiver";
import { readiness } from "../helpers/evidence-fixture";
import { changeSelectionFixture } from "./change-selection-fixture";

test("V09 failure-only stage evidence contradicts a successful full receipt", () => {
  const f = changeSelectionFixture();
  try {
    const ids = ["build", "test"];
    f.configure(ids.map((id) => ({ id })));
    const r = f.changedRepo();
    f.open([r]);
    f.review(r);
    const restore = f.saveLedger();
    f.checkPass(f.verify(r));
    const authentic = f.evidence().at(-1)!;
    const selection = recordedVerificationSelection(authentic.meta as FullVerificationMeta)!;
    const status = (receipt: typeof authentic) =>
      fullVerificationStatus(
        receipt.status,
        receipt.meta as FullVerificationMeta,
        ids,
        authentic.meta.policy_sha256,
        undefined,
        {
          selection,
        },
      );
    expect(status(authentic)).toBe("pass");
    expect(
      completedVerificationStages(authentic.meta.stages, ids, authentic.meta as FullVerificationMeta),
    ).toBe(true);
    expect(f.readiness(r.name)).toMatchObject({ ready: true });
    expect(f.checkPass(f.verify(r))).toMatchObject({ reused: true });
    for (const fields of [
      {
        output_boundary: {
          version: 1,
          sha256: (authentic.meta.stages[0] as { output_sha256?: string }).output_sha256,
        },
      },
      { failure_fingerprint: { version: 1, features: ["a".repeat(64)] } },
      { failure_parser_input_over_limit: true },
    ]) {
      restore();
      const contradictory = structuredClone(authentic);
      Object.assign(contradictory.meta.stages[0], fields);
      f.appendReceipt(r, contradictory);
      expect(f.readiness(r.name), JSON.stringify(fields)).toMatchObject({ ready: false });
      expect(status(contradictory)).toBe("fail");
      expect(
        completedVerificationStages(
          contradictory.meta.stages,
          ids,
          contradictory.meta as FullVerificationMeta,
        ),
      ).toBe(false);
      const offset = f.events().length;
      expect(f.checkPass(f.verify(r)).reused).not.toBe(true);
      expect(
        f
          .events()
          .slice(offset)
          .map(({ id }) => id),
      ).toEqual(ids);
      expect(f.readiness(r.name)).toMatchObject({ ready: true });
    }
  } finally {
    f.s.cleanup();
  }
}, 30_000);

test("V09 ordinary waiver stage references bind to their actual earlier targeted witness", () => {
  withLifecycle(bootstrap, (f) => {
    writeFileSync(f.failureFlag, "fail");
    const t = f.open(f.initRepo("service"), "targeted-sequence");
    t.review();
    expect(t.verify().code).toBe(1);
    const origin = t.evidence().at(-1)!;
    expect(origin.receipt.meta.stages[0]).toMatchObject({ stage: "compile", exit_code: 0 });
    const first = success(create(f, t));
    const second = success(create(f, t, t.repo, "integration"));
    f.approve(first.waiver_id);
    f.approve(second.waiver_id);
    const directed = targeted(t);
    expect(success(t.verify()).reused).not.toBe(true);
    let authentic = t.evidence().at(-1)!;
    expect(authentic.receipt.meta.stages[0]).toMatchObject({
      stage: "compile",
      exit_code: 0,
      reused: true,
      reused_from_seq: origin.seq,
      reused_from_sha: origin.sha,
    });
    expect(authentic.receipt.meta.stages[1]).toMatchObject({
      waiver_id: first.waiver_id,
      targeted_seq: directed.seq,
    });
    expect(authentic.receipt.meta.stages[2]).toMatchObject({
      waiver_id: second.waiver_id,
      targeted_seq: directed.seq,
    });
    const later = targeted(t);
    expect(later.seq).toBeGreaterThan(directed.seq);
    expect(readiness(f, t)).toMatchObject({ ready: true });
    expect(success(t.verify())).toMatchObject({ reused: true });
    const append = (targetedSeq?: number) => {
      const payload = structuredClone(authentic.receipt);
      payload.meta.stages[1].targeted_seq = later.seq;
      if (targetedSeq === undefined) delete payload.meta.stages[2].targeted_seq;
      else payload.meta.stages[2].targeted_seq = targetedSeq;
      const ledger = new Ledger(f.s.work);
      try {
        ledger.db.transaction(() =>
          appendEventInTx(ledger.db, {
            task_id: t.id,
            event_type: "EVIDENCE_CAPTURED",
            actor: "tool",
            repo: t.repo.name,
            branch: t.repo.branch,
            sha: t.repo.head(),
            payload,
          }),
        )();
      } finally {
        ledger.closeDb();
      }
      return t.evidence().at(-1)!;
    };
    for (const wrong of [9999, -1, authentic.seq]) {
      const invalid = append(wrong);
      expect(readiness(f, t), `targeted_seq=${wrong}`).toMatchObject({ ready: false });
      const history = withReadLedger(realpathSync(f.s.work), (ledger) =>
        projectTask(ledger, t.id),
      ).verification;
      expect(history).toContainEqual(
        expect.objectContaining({ seq: invalid.seq, stage: "baseline", status: "waived" }),
      );
      expect(history).toContainEqual(
        expect.objectContaining({ seq: invalid.seq, stage: "integration", status: "fail" }),
      );
      const before = f.trace().length;
      expect(success(t.verify()).reused).not.toBe(true);
      expect(f.trace().slice(before)).toEqual(["compile:0", "baseline:19", "integration:23"]);
      expect(readiness(f, t)).toMatchObject({ ready: true });
      // The malformed receipt is a barrier to older compile origins. Start the
      // next mutation from the newly executed, valid full receipt.
      authentic = t.evidence().at(-1)!;
    }
    // Historical ordinary waiver records without an explicit sequence still use a matching targeted pass.
    append();
    expect(readiness(f, t)).toMatchObject({ ready: true });
    expect(success(t.verify())).toMatchObject({ reused: true });
  });
}, 60_000);

test.each([false, true])(
  "V09 advancement gates successful source receipts with contradictory evidence=%s",
  (contradictory) => {
    withReviewDelivery(
      (f) => {
        const from = f.change("First revision");
        f.verify();
        f.native(f.base, from);
        const source = f
          .status()
          .events.findLast(
            (event: { event_type: string; payload_json: string }) =>
              event.event_type === "EVIDENCE_CAPTURED" && JSON.parse(event.payload_json).kind === "verify",
          );
        const to = f.change("Second revision");
        f.native(from, to);
        const advance = () =>
          f.s.run([
            f.s.forge,
            "ledger",
            "advance",
            f.task,
            "--from",
            from,
            "--kind",
            "verify",
            "--reason",
            "Reviewed revision update",
            "--json",
          ]);
        if (!contradictory) {
          expect(success(advance())).toMatchObject([
            { kind: "verify", carried_from_seq: source.seq, sha: to },
          ]);
          return;
        }
        const payload = JSON.parse(source.payload_json);
        payload.meta.stages[0].failure_parser_input_over_limit = true;
        const db = new Ledger(f.s.work);
        try {
          db.db.transaction(() =>
            appendEventInTx(db.db, {
              task_id: f.task,
              event_type: "EVIDENCE_CAPTURED",
              actor: "tool",
              repo: "app",
              branch: "main",
              sha: from,
              payload,
            }),
          )();
        } finally {
          db.closeDb();
        }
        const rejected = advance();
        expect(rejected.code, rejected.out + rejected.err).not.toBe(0);
        expect(rejected.out + rejected.err).toMatch(/source|receipt|pass|verif|fail/i);
        expect(
          f.status().events.some((event: { event_type: string }) => event.event_type === "EVIDENCE_ADVANCED"),
        ).toBe(false);
      },
      { controlledVerification: true },
    );
  },
  30_000,
);
