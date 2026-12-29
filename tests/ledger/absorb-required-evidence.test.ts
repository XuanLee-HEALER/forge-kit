import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { stringify } from "yaml";
import { success } from "../helpers/lifecycle-fixture";
import {
  approveAbsorbWaiver,
  type AbsorbFixture,
  type AbsorbRepo,
  child,
  childSession,
  parent,
  parentSession,
  withAbsorbFixture,
} from "./absorb-fixture";
import { verifyHistoricalChild } from "./absorb-receipt-fixture";

const timeout = 45_000;
const verificationGap = /missing completed verification/i;

function requireEvidence(f: AbsorbFixture, kinds = ["staging", "fat"], sibling = false) {
  f.s.privateFile(
    ".workbench/workbench.yaml",
    stringify({
      ...f.config,
      extensions: {
        ...f.config.extensions,
        verification: {
          ...f.config.extensions.verification,
          repos: {
            app: { required_evidence: kinds },
            ...(sibling && { stable: { required_evidence: ["staging"] } }),
          },
        },
      },
    }),
  );
}

function record(
  f: AbsorbFixture,
  repo: AbsorbRepo,
  side: "parent" | "child",
  kind: string,
  sha: string,
  status = "pass",
) {
  return f.ledger(
    side === "parent" ? parentSession : childSession,
    "record",
    side === "parent" ? parent : child,
    ...repo.bind(side),
    "--kind",
    kind,
    "--status",
    status,
    "--sha",
    sha,
    "--summary",
    "Independent fixture observation",
  );
}

function demandAdditionalReview(f: AbsorbFixture) {
  f.config.extensions.review.role_triggers.push({ role: "business", globs: ["notes.txt"], repos: ["app"] });
  requireEvidence(f);
}

function prepare(
  f: AbsorbFixture,
  defect?:
    | "fail"
    | "wrong-head"
    | "wrong-target"
    | "missing-review"
    | "other-repo"
    | "pre-freeze"
    | "waiver"
    | "forced",
) {
  const app = f.repo("app");
  const others = defect === "other-repo" ? [f.repo("stable")] : [];
  const repos = [app, ...others];
  requireEvidence(f, undefined, others.length > 0);
  f.task(parentSession, parent);
  for (const repo of repos) {
    const tip = repo.startParent();
    f.attach("parent", repo, repo.base, tip);
    repo.startChild(tip);
  }
  f.freeze(parentSession, parent);
  for (const repo of repos) f.review("parent", repo, repo.base, repo.head());
  f.task(childSession, child, "--parent", parent);
  const base = app.head();
  const from = app.childCommit("evidence.txt", "Observed child candidate");
  f.attach("child", app, base, from);
  const early =
    defect === "pre-freeze" ? app.childCommit("notes.txt", "Clarify observation notes") : undefined;
  if (early) record(f, app, "child", "staging", early);
  for (const repo of others) {
    const head = repo.childCommit("extra.txt", "Independent repository candidate");
    f.attach("child", repo, repo.head(), head);
  }
  f.freeze(childSession, child);
  if (!early) f.review("child", app, base, from);
  const fat = record(f, app, "child", "fat", from);
  const to = early ?? app.childCommit("notes.txt", "Clarify observation notes");
  f.review("child", app, early ? base : from, to);
  const [advance] = f.ledger(
    childSession,
    "advance",
    child,
    ...app.bind("child"),
    "--from",
    from,
    "--to",
    to,
    "--kind",
    "fat",
    "--reason",
    "Independently reviewed fixture notes",
    "--json",
  );
  expect(advance).toMatchObject({
    repo: app.name,
    kind: "fat",
    sha: to,
    root_receipt_seq: fat.seq,
  });
  const head = defect === "wrong-target" ? app.childCommit("later.txt", "Separate change") : to;
  if (head !== to) f.review("child", app, to, head);
  const staging =
    defect === "waiver"
      ? { seq: 0 }
      : defect === "pre-freeze"
        ? f.status(child).events.find(({ payload_json }) => JSON.parse(payload_json).kind === "staging")!
        : record(
            f,
            others[0] ?? app,
            "child",
            "staging",
            others[0]?.childHead() ?? (defect === "wrong-head" ? from : head),
          );
  if (defect === "waiver") {
    const { waiver_id } = f.ledger(
      childSession,
      "waiver",
      "create",
      "--task",
      child,
      "--repo",
      app.name,
      "--sha",
      head,
      "--evidence",
      "staging",
      "--reason",
      "A child-only evidence waiver",
    );
    approveAbsorbWaiver(f, waiver_id);
  }
  if (defect === "fail") record(f, app, "child", "staging", head, "fail");
  for (const repo of others) {
    f.review("child", repo, repo.head(), repo.childHead());
    f.verify("child", repo);
  }
  verifyHistoricalChild(f, app);
  const requiresTemporaryScope = defect && !["missing-review", "waiver", "forced"].includes(defect);
  if (requiresTemporaryScope)
    requireEvidence(f, defect === "wrong-target" ? ["staging"] : ["fat"], others.length > 0);
  const closed = f.closeChild(
    ...(defect === "forced" ? ["--force-incomplete", "--reason", "Record a forced fixture disposition"] : []),
  );
  if (requiresTemporaryScope) requireEvidence(f);
  if (defect === "missing-review") demandAdditionalReview(f);
  return { app, head, closed, fat, staging, advance };
}

function inherited(
  app: AbsorbRepo,
  receipts: { fat: { seq: number }; staging: { seq: number }; advance: { seq: number } },
) {
  const binding = { repo: app.name, branch: app.branch("parent"), head: app.head(), child_id: child };
  return [
    { ...binding, kind: "staging", receipt_seq: receipts.staging.seq, source: "child_direct" },
    {
      ...binding,
      kind: "fat",
      receipt_seq: receipts.fat.seq,
      source: "child_advanced",
      advancement_seq: receipts.advance.seq,
    },
  ];
}

function checkSources(f: AbsorbFixture, app: AbsorbRepo, sources: Record<string, unknown>[]) {
  const result = f.readiness(app.name);
  expect(result).toMatchObject({
    evidence_sources: expect.arrayContaining(sources.map((source) => expect.objectContaining(source))),
  });
  const text = f.call(parentSession, "ledger", "readiness", parent, "--repo", app.name);
  expect(text.code, text.out + text.err).toBe(result.ready ? 0 : 1);
  for (const source of sources) {
    expect(text.out).toContain(String(source.kind));
    expect(text.out).toContain(String(source.receipt_seq));
    if (source.child_id) expect(text.out).toContain(String(source.child_id));
  }
  return result;
}

test(
  "E01 carries a direct receipt and a FAT advancement into readiness, close and audit",
  async () => {
    await withAbsorbFixture((f) => {
      const fixture = prepare(f);
      const { app, head, closed, staging, fat, advance } = fixture;
      app.merge("--no-ff");
      expect(app.head()).not.toBe(head);
      expect(app.tree(app.head())).toBe(app.tree(head));
      const before = f.status().events.filter(({ event_type }) => event_type === "EVIDENCE_CAPTURED");
      const receipt = f.absorb();
      expect(receipt).toMatchObject({
        child_id: child,
        close_seq: closed.seq,
        close_hash: closed.entry_hash,
      });
      expect(receipt.results[0]).toMatchObject({
        required_evidence: [
          { kind: "staging", source: { seq: staging.seq, entry_hash: expect.any(String) } },
          {
            kind: "fat",
            source: { seq: fat.seq, entry_hash: expect.any(String) },
            advancement: { seq: advance.seq, entry_hash: expect.any(String) },
          },
        ],
      });
      const sources = inherited(app, fixture);
      expect(checkSources(f, app, sources)).toMatchObject({ ready: true, missing: [] });
      expect(f.status().events.filter(({ event_type }) => event_type === "EVIDENCE_CAPTURED")).toEqual(
        before,
      );
      f.ledger(parentSession, "close", parent);
      const gate = JSON.parse(f.event("TASK_CLOSED").payload_json).gate_snapshot;
      expect(gate.attachments).toMatchObject([
        { repo: app.name, head_sha: app.head(), evidence_sources: expect.arrayContaining(sources) },
      ]);
      const summary = JSON.parse(
        readFileSync(join(f.s.work, ".workbench/audit", parent, "summary.json"), "utf8"),
      );
      expect(summary.evidence_sources).toEqual(expect.arrayContaining(sources));
    });
  },
  timeout,
);

test(
  "A02 preserves an eligible merge with a different tree and lets the parent fill each gap",
  async () => {
    await withAbsorbFixture((f) => {
      const { app, head } = prepare(f);
      app.merge();
      const parentHead = app.parentCommit("local.txt", "Parent-only change");
      expect(app.ancestor(head, parentHead)).toBe(true);
      expect(app.tree(parentHead)).not.toBe(app.tree(head));
      const receipt = f.absorb();
      expect(receipt.results[0]).toMatchObject({
        new_head: parentHead,
        child_head: head,
        verification: { inherited: false },
      });
      const before = f.readiness(app.name);
      expect(before).toMatchObject({
        ready: false,
        required_evidence: [
          { kind: "staging", status: "missing" },
          { kind: "fat", status: "missing" },
        ],
      });
      expect(before.missing.some((gap) => verificationGap.test(gap))).toBe(true);
      expect(before).not.toMatchObject({
        evidence_sources: expect.arrayContaining([expect.objectContaining({ child_id: child })]),
      });
      const hint = `forge verify --task ${parent} --repo ${app.name} --isolated`;
      expect(receipt.results[0].next_steps).toContain(hint);
      f.review("parent", app, head, parentHead);
      expect(success(f.call(parentSession, ...hint.split(" ").slice(1)))).toMatchObject({
        ok: true,
        head: parentHead,
      });
      const staging = record(f, app, "parent", "staging", parentHead);
      const fat = record(f, app, "parent", "fat", parentHead);
      const sources = [
        { repo: app.name, head: parentHead, kind: "staging", source: "direct", receipt_seq: staging.seq },
        { repo: app.name, head: parentHead, kind: "fat", source: "direct", receipt_seq: fat.seq },
      ];
      expect(checkSources(f, app, sources)).toMatchObject({ ready: true, missing: [] });
    });
  },
  timeout,
);

test(
  "A03 a forced close does not transfer otherwise usable verification or evidence",
  async () => {
    await withAbsorbFixture((f) => {
      const { app, closed } = prepare(f, "forced");
      expect(JSON.parse(closed.payload_json)).toMatchObject({ force_incomplete: true });
      app.merge();
      f.rejectAbsorb(/forced|incomplete|强关/i);
      expect(f.absorb("--discard", "--reason", "Do not dispose as an accepted merge")).toMatchObject({
        repos: [app.name],
        results: [],
      });
      expect(f.readiness(app.name)).toMatchObject({
        ready: false,
        required_evidence: [
          { kind: "staging", status: "missing" },
          { kind: "fat", status: "missing" },
        ],
      });
      expect(f.status().events.some(({ event_type }) => event_type === "CHILD_ABSORBED")).toBe(false);
    });
  },
  timeout,
);

for (const defect of [
  "fail",
  "wrong-head",
  "wrong-target",
  "missing-review",
  "other-repo",
  "pre-freeze",
  "waiver",
] as const) {
  test(
    `E02 excludes only the required evidence with ${defect}`,
    async () => {
      await withAbsorbFixture((f) => {
        const fixture = prepare(f, defect);
        const { app, head } = fixture;
        app.merge();
        if (defect === "other-repo")
          f.s.git(join(f.s.work, "stable"), "merge", "--ff-only", "fix/fat-adjustment");
        expect(f.absorb().results.find(({ repo }) => repo === app.name)).toMatchObject({
          child_head: head,
          new_head: head,
          verification: { inherited: true },
        });
        const lost = defect === "wrong-target" || defect === "missing-review" ? "fat" : "staging";
        const retained = inherited(app, fixture).filter(({ kind }) => kind !== lost);
        const before = checkSources(f, app, retained);
        expect(before).toMatchObject({
          ready: false,
          required_evidence: expect.arrayContaining([
            expect.objectContaining({ kind: lost, status: "missing" }),
            expect.objectContaining({ kind: retained[0].kind, status: "pass" }),
          ]),
        });
        expect(before).not.toMatchObject({
          evidence_sources: expect.arrayContaining([
            expect.objectContaining({ kind: lost, child_id: child }),
          ]),
        });
        const replacement = record(f, app, "parent", lost, head);
        expect(
          checkSources(f, app, [
            ...retained,
            {
              repo: app.name,
              head,
              kind: lost,
              source: "direct",
              receipt_seq: replacement.seq,
            },
          ]),
        ).toMatchObject({
          required_evidence: expect.arrayContaining([
            expect.objectContaining({ kind: lost, status: "pass" }),
          ]),
        });
      });
    },
    timeout,
  );
}

test(
  "E03 a parent failure supersedes the child's pass and the next parent pass restores readiness",
  async () => {
    await withAbsorbFixture((f) => {
      const fixture = prepare(f);
      const { app, head } = fixture;
      app.merge();
      f.absorb();
      const [, fat] = inherited(app, fixture);
      const direct = { repo: app.name, head, kind: "staging", source: "direct" };
      const first = record(f, app, "parent", "staging", head);
      expect(checkSources(f, app, [fat, { ...direct, receipt_seq: first.seq }]).ready).toBe(true);
      const fail = record(f, app, "parent", "staging", head, "fail");
      const blocked = checkSources(f, app, [fat]);
      expect(blocked).toMatchObject({
        ready: false,
        required_evidence: expect.arrayContaining([
          expect.objectContaining({ kind: "staging", status: "fail", receipt_seq: fail.seq }),
        ]),
      });
      expect(blocked).not.toMatchObject({
        evidence_sources: expect.arrayContaining([
          expect.objectContaining({ kind: "staging", child_id: child }),
        ]),
      });
      const next = record(f, app, "parent", "staging", head);
      expect(checkSources(f, app, [fat, { ...direct, receipt_seq: next.seq }]).ready).toBe(true);
    });
  },
  timeout,
);

for (const change of ["candidate", "requirement", "attachment", "required-kind", "proof"] as const) {
  test(
    `E04 recomputes effective evidence after ${change} changes`,
    async () => {
      await withAbsorbFixture((f) => {
        const fixture = prepare(f);
        const { app, head } = fixture;
        app.merge();
        f.absorb();
        expect(checkSources(f, app, inherited(app, fixture)).ready).toBe(true);
        if (change === "candidate") {
          app.git("commit", "--allow-empty", "-m", "Different candidate with identical tree");
          expect(app.head()).not.toBe(head);
          expect(app.tree(app.head())).toBe(app.tree(head));
        } else if (change === "requirement") {
          f.ledger(
            parentSession,
            "amend",
            parent,
            "--scope",
            "requirement",
            "--reason",
            "Update fixture acceptance",
          );
          f.s.privateFile(
            `.workbench/specs/${parent}/scope.md`,
            "New agreement.\n\n## Assumptions & Missing Inputs\n- NONE\n",
          );
          f.ledger(parentSession, "freeze", parent);
        } else if (change === "attachment") {
          f.ledger(
            parentSession,
            "detach",
            parent,
            ...app.bind("parent"),
            "--reason",
            "Replace fixture attachment",
          );
          f.attach("parent", app, app.base, head);
        } else if (change === "required-kind") {
          requireEvidence(f, ["staging"]);
        } else {
          // An unavailable advancement must only invalidate the evidence that depends on it.
          demandAdditionalReview(f);
        }
        const ready = f.readiness(app.name);
        expect(ready).not.toMatchObject({
          evidence_sources: expect.arrayContaining([
            expect.objectContaining({ kind: "fat", child_id: child }),
          ]),
        });
        if (change === "required-kind") {
          expect(ready).toMatchObject({
            ready: true,
            required_evidence: [{ kind: "staging", status: "pass" }],
          });
        } else {
          const staging = change === "proof" ? "pass" : "missing";
          expect(ready).toMatchObject({
            ready: false,
            required_evidence: [
              { kind: "staging", status: staging },
              { kind: "fat", status: "missing" },
            ],
          });
          if (change === "candidate")
            expect(ready.missing.some((gap) => verificationGap.test(gap))).toBe(true);
        }
        f.ledger(
          parentSession,
          "close",
          parent,
          ...(ready.ready
            ? []
            : ["--force-incomplete", "--reason", "Capture fixture witness with known gaps"]),
        );
        const gate = JSON.parse(f.event("TASK_CLOSED").payload_json).gate_snapshot;
        const attachment = gate.attachments.find(({ repo }: { repo: string }) => repo === app.name);
        expect(attachment).toBeDefined();
        expect(attachment.evidence_sources ?? []).not.toContainEqual(
          expect.objectContaining({
            kind: "fat",
            child_id: child,
          }),
        );
      });
    },
    timeout,
  );
}
