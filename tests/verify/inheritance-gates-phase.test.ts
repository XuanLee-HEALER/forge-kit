import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { copyFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { Ledger } from "../../src/ledger/ledger";
import { appendEventInTx } from "../../src/ledger/base/transactions";
import { readAuditSummary } from "../../src/ledger/archive/files-reader";
import { withReadLedger } from "../../src/ui/projections/ledger-reader";
import { task as projectTask } from "../../src/ui/projections/task-projections";
import { withPhaseFixture } from "../helpers/phase-checkpoint";
import { refusal, success } from "../helpers/lifecycle-fixture";

test("T11 mixed task-level evidence signs a phase and completes final verification and archive", () => {
  withPhaseFixture((f) => {
    const config = parse(f.s.read(".workbench/workbench.yaml"));
    config.extensions.stages.build.when_globs = ["build.txt"];
    config.extensions.stages.test.when_globs = ["test.txt"];
    config.extensions.stages.docs.when_globs = ["docs.txt"];
    config.extensions.stages.docs.always = true;
    config.extensions.actions.skip = { purpose: "verify", argv: ["bun", "-e", "process.exit(19)"] };
    config.extensions.stages.skip = { action: "skip", when_globs: ["skip.txt"] };
    config.extensions.verification.stages.push("skip");
    config.extensions.verification.required_evidence = ["smoke"];
    config.extensions.verification.non_advanceable_globs = ["test.txt"];
    f.s.privateFile(".workbench/workbench.yaml", stringify(config));

    const t = f.open();
    const r = f.primary;
    const readiness = () => JSON.parse(f.call("ledger", "readiness", t.id, "--json").out);
    const project = () => withReadLedger(realpathSync(f.s.work), (ledger) => projectTask(ledger, t.id));
    const latest = () =>
      t
        .receipts()
        .filter(({ receipt }) => receipt.kind === "verify")
        .at(-1)!;
    const record = (kind: string) =>
      f.ledger(
        "record",
        t.id,
        ...f.target(r),
        "--sha",
        r.head(),
        "--kind",
        kind,
        "--status",
        "pass",
        "--summary",
        "Fixture evidence",
      );
    t.start("p1");
    r.commit("build.txt", "build candidate");
    const h1 = r.commit("test.txt", "first candidate");
    t.review();
    success(t.verify());
    const source = latest();
    expect(source.sha).toBe(h1);
    expect(f.trace()).toEqual(["build", "test", "docs"]);

    const h2 = r.commit("test.txt", "second candidate");
    success(t.verify());
    const mixed = latest();
    expect(f.trace()).toEqual(["build", "test", "docs", "test", "docs"]);
    const reference = { reused: true, reused_from_sha: h1, reused_from_seq: source.seq };
    expect(mixed.receipt.meta.stages[0]).toMatchObject({ stage: "build", ...reference });
    const before = t.events();
    refusal(t.phase("checkpoint", "--summary", "Missing review"), /review/i);
    expect(t.events().filter(({ event_type }) => event_type === "PHASE_CHECKPOINTED")).toEqual(
      before.filter(({ event_type }) => event_type === "PHASE_CHECKPOINTED"),
    );
    t.review();
    const dbPath = join(f.s.work, ".workbench/ledger/ledger.sqlite");
    const backup = join(f.s.root, "phase-before-tamper.sqlite");
    const db = new Database(dbPath);
    try {
      db.run("VACUUM INTO ?", [backup]);
    } finally {
      db.close();
    }
    const malformed = structuredClone(mixed.receipt);
    malformed.meta.stages[0].reused_from_seq = 999999;
    const ledger = new Ledger(f.s.work);
    try {
      ledger.db.transaction(() =>
        appendEventInTx(ledger.db, {
          task_id: t.id,
          event_type: "EVIDENCE_CAPTURED",
          actor: "tool",
          repo: r.name,
          branch: r.branch,
          sha: h2,
          payload: malformed,
        }),
      )();
    } finally {
      ledger.closeDb();
    }
    const invalidEvents = t.events();
    refusal(t.phase("checkpoint", "--summary", "Invalid inherited witness"), /verif|evidence/i);
    expect(t.events().filter(({ event_type }) => event_type === "PHASE_CHECKPOINTED")).toEqual(
      invalidEvents.filter(({ event_type }) => event_type === "PHASE_CHECKPOINTED"),
    );
    for (const suffix of ["-wal", "-shm"]) rmSync(dbPath + suffix, { force: true });
    copyFileSync(backup, dbPath);
    t.checkpoint();
    expect(t.status().phase.current.status).toBe("CHECKPOINTED");
    const signed = t.events().findLast(({ event_type }) => event_type === "PHASE_CHECKPOINTED")!;
    expect(JSON.parse(signed.payload_json).targets[0]).toMatchObject({
      checkpoint_sha: h2,
      verification_seq: mixed.seq,
    });

    t.start("p2");
    r.commit("test.txt", "third candidate");
    t.review();
    const beforeAdvance = t.events().filter(({ event_type }) => event_type === "EVIDENCE_ADVANCED");
    refusal(
      f.call(
        "ledger",
        "advance",
        t.id,
        ...f.target(r),
        "--from",
        h2,
        "--kind",
        "verify",
        "--reason",
        "Fixture attempted advancement across changed test",
      ),
      /non.advanceable|redline|glob/i,
    );
    expect(t.events().filter(({ event_type }) => event_type === "EVIDENCE_ADVANCED")).toEqual(beforeAdvance);
    success(t.verify(r, "--stage", "test", "--stage", "docs"));
    t.checkpoint();
    record("smoke");
    expect(readiness().ready).toBe(false);
    refusal(f.call("ledger", "close", t.id), /final full verification|verify/i);
    expect(t.status().task.status).toBe("OPEN");
    success(t.verify());
    const recovered = latest();
    expect(readiness()).toMatchObject({ ready: true });
    const recoveredBuild = recovered.receipt.meta.stages[0];
    const finalReference = recoveredBuild.reused
      ? reference
      : { reused: true, reused_from_sha: recovered.sha, reused_from_seq: recovered.seq };

    t.start("p3");
    r.commit("test.txt", "fourth candidate");
    t.review();
    success(t.verify());
    const final = latest();
    expect(final.receipt.meta.stages[0]).toMatchObject({ stage: "build", ...finalReference });
    t.checkpoint();
    record("smoke");
    expect(readiness()).toMatchObject({ ready: true });
    expect(project().readiness?.attachments[0]?.result).toMatchObject({ ready: true });

    const history = () => project().verification.filter(({ seq }) => seq === final.seq);
    expect(history()).toContainEqual(expect.objectContaining({ stage: "build", ...finalReference }));
    expect(history()).toContainEqual(expect.objectContaining({ stage: "test", status: "pass" }));
    expect(history()).toContainEqual(expect.objectContaining({ stage: "skip", status: "skipped" }));

    // The required evidence gate remains independent of the final verification result.
    f.ledger(
      "record",
      t.id,
      ...f.target(r),
      "--sha",
      r.head(),
      "--kind",
      "smoke",
      "--status",
      "fail",
      "--summary",
      "Fixture failed supplemental evidence",
    );
    expect(readiness().ready).toBe(false);
    refusal(f.call("ledger", "close", t.id), /smoke/i);
    record("smoke");
    expect(readiness().ready).toBe(true);
    expect(f.ledger("close", t.id).task.status).toBe("CLOSED");
    expect(readAuditSummary(realpathSync(f.s.work), t.id)).not.toBeNull();
    expect(project().readiness).toMatchObject({ state: "pass" });
    expect(history()).toContainEqual(expect.objectContaining({ stage: "build", ...finalReference }));
    expect(history()).toContainEqual(expect.objectContaining({ stage: "skip", status: "skipped" }));
  });
}, 120_000);
