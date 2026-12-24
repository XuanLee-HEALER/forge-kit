import { expect, test } from "bun:test";
import { renameSync } from "node:fs";
import { stringify } from "yaml";
import {
  type AbsorbFixture,
  type AbsorbRepo,
  child,
  childSession,
  parent,
  parentSession,
  withAbsorbFixture,
} from "./absorb-fixture";
import { verifyHistoricalChild } from "./absorb-receipt-fixture";

function requireAppEvidence(f: AbsorbFixture, ...kinds: string[]) {
  f.s.privateFile(
    ".workbench/workbench.yaml",
    stringify({
      ...f.config,
      extensions: {
        ...f.config.extensions,
        verification: {
          ...f.config.extensions.verification,
          repos: { app: { required_evidence: kinds } },
        },
      },
    }),
  );
}

function attachParent(f: AbsorbFixture, repo: AbsorbRepo) {
  f.attach("parent", repo, repo.base, repo.startParent());
}

function attachChild(f: AbsorbFixture, repo: AbsorbRepo) {
  const base = repo.head();
  repo.startChild(base);
  f.attach("child", repo, base, repo.childCommit("observations.txt", "Review the child candidate"));
}

function verifyChild(f: AbsorbFixture, repo: AbsorbRepo) {
  f.review("child", repo, repo.head(), repo.childHead());
  verifyHistoricalChild(f, repo);
}

function recordChild(f: AbsorbFixture, repo: AbsorbRepo, kind: "fat" | "staging"): { seq: number } {
  return f.ledger(
    childSession,
    "record",
    child,
    ...repo.bind("child"),
    "--kind",
    kind,
    "--status",
    "pass",
    "--sha",
    repo.childHead(),
    "--summary",
    "Independent fixture observation",
  );
}

for (const rerecord of [false, true]) {
  test(`Absorb only credits direct FAT from the child close round (fresh FAT: ${rerecord})`, async () => {
    await withAbsorbFixture((f) => {
      requireAppEvidence(f, "fat", "staging");
      const app = f.repo("app");
      f.task(parentSession, parent);
      attachParent(f, app);
      f.freeze(parentSession, parent);
      f.review("parent", app, app.base, app.head());
      f.task(childSession, child, "--parent", parent);
      attachChild(f, app);
      f.freeze(childSession, child);
      const head = app.childHead();
      const old = recordChild(f, app, "fat");
      const initialFloor = f.status(child).spec.evidence_floor_seq.fat;

      f.ledger(childSession, "amend", child, "--scope", "test_spec", "--reason", "Refreeze fixture tests");
      f.ledger(childSession, "freeze", child);
      const spec = f.status(child).spec;
      expect(spec.freeze_seq).toBeGreaterThan(old.seq);
      expect(spec.evidence_floor_seq.fat).toBe(initialFloor);
      expect(app.childHead()).toBe(head);
      const current = rerecord ? recordChild(f, app, "fat") : undefined;
      const staging = recordChild(f, app, "staging");
      verifyChild(f, app);
      f.closeChild();

      app.merge();
      expect(app.head()).toBe(head);
      const expected = [
        ...(current ? [{ kind: "fat", receipt_seq: current.seq }] : []),
        { kind: "staging", receipt_seq: staging.seq },
      ];
      const absorbed = f.absorb();
      expect(absorbed.results[0].verification.inherited).toBe(true);
      const readiness = f.readiness(app.name);
      expect(readiness).toMatchObject({
        ready: rerecord,
        evidence_sources: expect.arrayContaining(
          expected.map((source) =>
            expect.objectContaining({
              ...source,
              repo: app.name,
              child_id: child,
              head,
              source: "child_direct",
            }),
          ),
        ),
      });
      expect(readiness).not.toMatchObject({
        evidence_sources: expect.arrayContaining([expect.objectContaining({ receipt_seq: old.seq })]),
      });
      expect(readiness.missing.some((gap) => /required evidence.*fat/i.test(gap))).toBe(!rerecord);
    });
  }, 45_000);
}

test("Absorb plans required-evidence hints for the selected repo with an offline sibling checkout", async () => {
  await withAbsorbFixture((f) => {
    const app = f.repo("app");
    const stable = f.repo("stable");
    f.task(parentSession, parent);
    for (const repo of [app, stable]) attachParent(f, repo);
    f.freeze(parentSession, parent);
    f.task(childSession, child, "--parent", parent);
    for (const repo of [app, stable]) attachChild(f, repo);
    f.freeze(childSession, child);
    for (const repo of [app, stable]) verifyChild(f, repo);
    f.closeChild();

    requireAppEvidence(f, "fat");
    app.merge();
    renameSync(stable.dir, stable.dir + ".offline");
    try {
      expect(f.absorb("--repo", app.name)).toMatchObject({
        repos: [app.name],
        results: [
          {
            repo: app.name,
            gaps: expect.arrayContaining([expect.stringMatching(/missing required evidence.*fat/i)]),
            next_steps: expect.arrayContaining([expect.stringMatching(/ledger record.*--kind fat/)]),
          },
        ],
      });
    } finally {
      renameSync(stable.dir + ".offline", stable.dir);
    }
    expect(f.status().task.children).toMatchObject([
      { task_id: child, absorbed: [app.name], pending: [stable.name] },
    ]);
  });
}, 45_000);
