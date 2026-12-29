import { expect, test } from "bun:test";
import type { VerificationProof } from "../../src/ledger/absorb-facts/absorb-evidence-bindings";
import {
  type AbsorbFixture,
  child,
  childSession,
  parent,
  parentSession,
  withAbsorbFixture,
} from "./absorb-fixture";
import { rewriteFixtureHistory, verificationReceipt } from "./absorb-receipt-fixture";
import historicalReceipt from "./fixtures/absorb-baseline-verify-receipt.json";

type SelectedReceipt = {
  meta: {
    environment: "isolated" | "worktree";
    policy_sha256: string;
    base_sha?: string;
    changed_files_sha256?: string;
    blocked_stages?: { id: string; reason: string; blocked_by: string[] }[];
    stages?: unknown[];
  };
};

const changedFilesDigest = new Bun.CryptoHasher("sha256").update("parent.txt\nreviewed.txt\n").digest("hex");
const bindingGap = /child isolated forge verify witness lacks successful execution of all stages/i;

function prepare(f: AbsorbFixture, differentBase: boolean) {
  const app = f.repo("app");
  f.task(parentSession, parent);
  const parentBase = app.base;
  app.git("switch", "-c", app.branch("parent"));
  f.attach("parent", app, parentBase, parentBase);
  f.freeze(parentSession, parent);
  // The equivalent fork point is an empty commit above the recorded parent baseline.
  if (differentBase)
    app.git("commit", "--allow-empty", "-m", "Equivalent baseline tree at a distinct commit");
  const childBase = app.head();
  f.task(childSession, child, "--parent", parent);
  app.startChild(childBase);
  app.childCommit("parent.txt", "Parent reviewed change");
  const head = app.childCommit("reviewed.txt", "Child verified change");
  f.attach("child", app, childBase, head);
  f.freeze(childSession, child);
  f.review("child", app, childBase, head);

  expect(app.tree(parentBase)).toBe(app.tree(childBase));
  expect(app.git("diff", "--name-only", parentBase, head)).toBe("parent.txt\nreviewed.txt");
  expect(app.git("diff", "--name-only", childBase, head)).toBe("parent.txt\nreviewed.txt");
  return { app, head, parentBase, childBase };
}

function readAbsorption(f: AbsorbFixture) {
  return JSON.parse(f.event("CHILD_ABSORBED").payload_json) as {
    close_hash: string;
    results: { verification: VerificationProof }[];
  };
}

test("C09 inherits a new public verify receipt when the attached bases and changed paths agree", async () => {
  await withAbsorbFixture((f) => {
    const { app, head, parentBase, childBase } = prepare(f, false);
    expect(parentBase).toBe(childBase);
    f.verify("child", app);
    const source = verificationReceipt(f);
    expect(JSON.parse(source.payload_json)).toMatchObject({
      status: "pass",
      meta: {
        base_sha: childBase,
        changed_files_sha256: changedFilesDigest,
        selected_stages: ["check"],
        skipped_stages: [],
      },
    });
    f.closeChild();
    app.merge();
    expect(app.head()).toBe(head);
    const verification = {
      inherited: true,
      source: { seq: source.seq, entry_hash: source.entry_hash },
    };
    expect(f.absorb().results[0].verification).toMatchObject(verification);
    expect(readAbsorption(f).results[0].verification).toMatchObject(verification);
    expect(f.readiness(app.name)).toMatchObject({ ready: true, missing: [] });
  });
}, 45_000);

for (const defect of [
  "different base",
  "different digest",
  "missing digest",
  "missing base",
  "blocked stage",
  "missing stage",
] as const) {
  test(`C09 rejects a new child receipt with ${defect} during absorption and readiness reread`, async () => {
    await withAbsorbFixture((f) => {
      const differentBase = defect === "different base";
      const { app, head, parentBase, childBase } = prepare(f, differentBase);
      expect(parentBase === childBase).toBe(!differentBase);
      f.verify("child", app);
      const initial = verificationReceipt(f);
      const initialMeta = (JSON.parse(initial.payload_json) as SelectedReceipt).meta;
      expect(initialMeta.base_sha).toBe(childBase);
      expect(initialMeta.changed_files_sha256).toBe(changedFilesDigest);
      f.closeChild();
      if (!differentBase) {
        rewriteFixtureHistory<SelectedReceipt>(f, initial, ({ meta }) => {
          if (defect === "different digest") {
            meta.changed_files_sha256 = (changedFilesDigest[0] === "0" ? "1" : "0").repeat(64);
          } else if (defect === "missing digest") {
            delete meta.changed_files_sha256;
          } else if (defect === "blocked stage") {
            meta.blocked_stages = [{ id: "check", reason: "dependency_failed", blocked_by: ["check"] }];
          } else if (defect === "missing stage") {
            meta.stages = [];
          } else {
            delete meta.base_sha;
          }
        });
      }
      const source = verificationReceipt(f);
      const close = f.event("TASK_CLOSED", child);
      app.merge();
      expect(app.head()).toBe(head);
      const absorbed = f.absorb();
      expect(absorbed).toMatchObject({
        close_seq: close.seq,
        close_hash: close.entry_hash,
        results: [
          {
            base_sha: parentBase,
            child_base: childBase,
            child_head: head,
            new_head: head,
            verification: { inherited: false, reason: expect.stringMatching(bindingGap) },
          },
        ],
      });
      expect(readAbsorption(f).results[0].verification.inherited).toBe(false);
      expect(f.readiness(app.name)).toMatchObject({
        ready: false,
        missing: [expect.stringMatching(/Missing completed verification/), expect.stringMatching(bindingGap)],
      });

      // Seed the optimistic proof an older planner could store. Keep the close and source hashes current.
      rewriteFixtureHistory<ReturnType<typeof readAbsorption>>(f, f.event("CHILD_ABSORBED"), (payload) => {
        payload.results[0].verification = {
          inherited: true,
          source: { seq: source.seq, entry_hash: source.entry_hash },
          policy_sha256: initialMeta.policy_sha256,
          environment: initialMeta.environment,
        };
      });
      expect(f.ledger(parentSession, "verify", "--task", parent, "--json")).toMatchObject({ ok: true });
      expect(f.ledger(parentSession, "verify", "--task", child, "--json")).toMatchObject({ ok: true });
      expect(f.readiness(app.name)).toMatchObject({
        ready: false,
        missing: [expect.stringMatching(/Missing completed verification/), expect.stringMatching(bindingGap)],
      });
      f.verify("parent", app);
      expect(f.readiness(app.name)).toMatchObject({ ready: true, missing: [] });
    });
  }, 45_000);
}

test("C09 retains historical receipt inheritance when base commits differ and preserves the source", async () => {
  await withAbsorbFixture((f) => {
    const { app, head, parentBase, childBase } = prepare(f, true);
    expect(parentBase).not.toBe(childBase);
    f.verify("child", app);
    const current = verificationReceipt(f);
    // Replay the exact receipt captured with verify --mode all at the frozen baseline
    // 7afd16da2c12139a38d889299bc1c8800eafd4d2, bound to this fixture's child event.
    rewriteFixtureHistory<object>(f, current, (payload) => {
      Object.assign(payload, historicalReceipt);
    });
    const source = verificationReceipt(f);
    expect(JSON.parse(source.payload_json)).toEqual(historicalReceipt);
    const { meta } = JSON.parse(source.payload_json);
    for (const key of ["base_sha", "changed_files_sha256", "selected_stages", "skipped_stages"])
      expect(meta).not.toHaveProperty(key);
    f.closeChild();
    app.merge();
    expect(app.head()).toBe(head);
    expect(f.absorb().results[0].verification).toMatchObject({
      inherited: true,
      source: { seq: source.seq, entry_hash: source.entry_hash },
    });
    const stored = f.event("CHILD_ABSORBED");
    expect(f.readiness(app.name)).toMatchObject({ ready: true, missing: [] });
    expect(f.absorb().reused).toBe(true);
    expect(f.event("CHILD_ABSORBED")).toEqual(stored);
    expect(verificationReceipt(f)).toEqual(source);
  });
}, 45_000);
