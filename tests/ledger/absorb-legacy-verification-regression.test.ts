import { expect, test } from "bun:test";
import type { VerificationProof } from "../../src/ledger/absorb-facts/absorb-evidence-bindings";
import { child, childSession, parent, parentSession, withAbsorbFixture } from "./absorb-fixture";
import { rewriteFixtureHistory, verificationReceipt, verifyHistoricalChild } from "./absorb-receipt-fixture";

type VerifyOutcome = {
  kind: string;
  status: "pass" | "fail";
  meta: {
    environment: "isolated" | "worktree";
    policy_sha256: string;
    stages: { exit_code: number }[];
  };
};

type AbsorbPayload = {
  close_hash: string;
  results: { verification: VerificationProof; required_evidence?: unknown }[];
};

test("Legacy isolated absorb retains its original source after a newer worktree pass and blocks on a newer failure", async () => {
  await withAbsorbFixture((f) => {
    f.config.extensions.verification.environment = "worktree";
    f.configure();
    const app = f.repo("app");
    f.task(parentSession, parent);
    const base = app.startParent();
    f.attach("parent", app, app.base, base);
    f.freeze(parentSession, parent);
    f.review("parent", app, app.base, base);
    f.task(childSession, child, "--parent", parent);
    app.startChild(base);
    const head = app.childCommit("reviewed.txt", "Child candidate");
    f.attach("child", app, base, head);
    f.freeze(childSession, child);
    f.review("child", app, base, head);
    verifyHistoricalChild(f, app, "--isolated");
    const original = verificationReceipt(f);
    const isolated = JSON.parse(original.payload_json) as VerifyOutcome;
    expect(isolated).toMatchObject({ status: "pass", meta: { environment: "isolated" } });
    verifyHistoricalChild(f, app);
    const later = verificationReceipt(f);
    expect(later.seq).toBeGreaterThan(original.seq);
    expect(later.sha).toBe(head);
    expect(JSON.parse(later.payload_json)).toMatchObject({
      status: "pass",
      meta: { environment: "worktree" },
    });
    f.closeChild();
    app.merge();
    expect(f.absorb().results[0].verification.source?.seq).toBe(later.seq);

    const event = f.event("CHILD_ABSORBED");
    const legacy = {
      inherited: true,
      source: { seq: original.seq, entry_hash: original.entry_hash },
      policy_sha256: isolated.meta.policy_sha256,
    };
    rewriteFixtureHistory<AbsorbPayload>(f, event, (payload) => {
      delete payload.results[0].required_evidence;
      payload.results[0].verification = legacy;
    });
    expect(f.ledger(parentSession, "verify", "--task", parent, "--json")).toMatchObject({ ok: true });
    expect(f.readiness(app.name)).toMatchObject({ ready: true, missing: [] });
    expect(f.absorb()).toMatchObject({ reused: true, results: [{ verification: legacy }] });

    const closeHash = rewriteFixtureHistory<VerifyOutcome>(f, later, (payload) => {
      payload.status = "fail";
      payload.meta.stages[0].exit_code = 19;
    });
    rewriteFixtureHistory<AbsorbPayload>(f, f.event("CHILD_ABSORBED"), (payload) => {
      payload.close_hash = closeHash;
    });
    expect(f.ledger(parentSession, "verify", "--task", child, "--json")).toMatchObject({ ok: true });
    expect(f.ledger(parentSession, "verify", "--task", parent, "--json")).toMatchObject({ ok: true });
    expect(f.readiness(app.name)).toMatchObject({
      ready: false,
      missing: expect.arrayContaining([expect.stringMatching(/latest child .*forge verify witness failed/i)]),
    });
  });
}, 45_000);
