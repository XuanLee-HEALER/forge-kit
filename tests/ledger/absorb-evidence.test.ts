import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
import { refusal } from "../helpers/lifecycle-fixture";
import { reviewSession } from "../helpers/review-session";

const timeout = 45_000;
const reviewGap = (gap: string) => /review|评审/i.test(gap);
const verifyGap = (gap: string) => /verification|verify|验证/i.test(gap);

function prepare(
  f: AbsorbFixture,
  options: { full?: boolean; push?: boolean; fresh?: boolean; parentGap?: boolean; childPath?: string } = {},
) {
  f.task(
    parentSession,
    parent,
    ...(options.full ? ["--depth", "full"] : []),
    ...(options.push ? ["--endpoint", "push"] : []),
  );
  const a = f.repo(options.fresh ? "new-service" : "app");
  const b = f.repo("stable");
  const p0 = options.fresh ? a.base : a.startParent();
  const stableHead = b.startParent();
  if (!options.fresh) f.attach("parent", a, a.base, p0);
  f.attach("parent", b, b.base, stableHead);
  f.freeze(parentSession, parent, options.full);
  if (!options.fresh && !options.parentGap) f.review("parent", a, a.base, p0);
  f.review("parent", b, b.base, stableHead);
  if (options.full) {
    if (!options.fresh && !options.parentGap) f.review("parent", a, a.base, p0, "business");
    f.review("parent", b, b.base, stableHead, "business");
  }
  if (!options.fresh) f.verify("parent", a);
  f.verify("parent", b);
  if (options.push && !options.fresh) f.push("parent", a);
  f.push("parent", b);
  const stableReadiness = f.readiness(b.name);
  expect(stableReadiness).toMatchObject({ ready: true, missing: [] });
  f.task(childSession, child, "--parent", parent);
  a.startChild(p0);
  const c1 = a.childCommit(options.childPath ?? "child.txt", "short branch adjustment");
  f.attach("child", a, p0, c1);
  f.freeze(childSession, child);
  f.review("child", a, p0, c1);
  return { a, b, p0, c1, stableReadiness };
}

function evidenceOf(f: AbsorbFixture, r: AbsorbRepo, id = parent) {
  return f
    .status(id)
    .events.filter((event) => event.repo === r.name && event.event_type === "EVIDENCE_CAPTURED");
}

function verifyEvent(f: AbsorbFixture, id: string, r: AbsorbRepo) {
  const event = f
    .status(id)
    .events.findLast((event) => event.repo === r.name && JSON.parse(event.payload_json).kind === "verify");
  expect(event).toBeDefined();
  return event!;
}

for (const mode of ["--ff-only", "--no-ff"])
  test(
    `T11 reuses exact review intervals and identical verified trees after ${mode}`,
    async () => {
      await withAbsorbFixture((f) => {
        const { a, b, p0, c1, stableReadiness } = prepare(f, { push: true });
        expect(p0).not.toBe(a.base);
        expect(a.ancestor(a.base, p0)).toBe(true);
        expect(a.ancestor(p0, c1)).toBe(true);
        verifyHistoricalChild(f, a);
        const source = verifyEvent(f, child, a);
        expect(source.sha).toBe(c1);
        const sourcePolicy = JSON.parse(source.payload_json).meta.policy_sha256;
        expect(sourcePolicy).toMatch(/^[a-f0-9]{64}$/);
        expect(JSON.parse(source.payload_json)).toMatchObject({
          kind: "verify",
          status: "pass",
          meta: { environment: "isolated" },
        });
        const close = f.closeChild();
        const before = f.status();
        const stableEvidence = evidenceOf(f, b);
        expect(stableEvidence.map((event) => JSON.parse(event.payload_json).kind)).toEqual(
          expect.arrayContaining(["review", "verify", "push"]),
        );
        let firstParent = p0;
        if (mode === "--no-ff") {
          a.git("commit", "--allow-empty", "-m", "Independent parent milestone");
          firstParent = a.head();
          expect(a.ancestor(firstParent, c1)).toBe(false);
          expect(a.ancestor(c1, firstParent)).toBe(false);
          expect(a.tree(firstParent)).toBe(a.tree(p0));
        }
        a.merge(mode);
        const p1 = a.head();
        expect(a.ancestor(c1, p1)).toBe(true);
        expect(a.tree(p1)).toBe(a.tree(c1));
        if (mode === "--ff-only") expect(p1).toBe(c1);
        else {
          expect(p1).not.toBe(c1);
          expect(a.git("show", "-s", "--format=%P", p1)).toBe(`${firstParent} ${c1}`);
        }
        expect(a.git("diff", "--name-only", p0, p1)).toBe("child.txt");
        // The parent-side policy reader runs in a new process with a different bun candidate.
        const daemonTools = join(f.s.root, "daemon-tools");
        mkdirSync(daemonTools);
        symlinkSync(process.execPath, join(daemonTools, "bun"));
        f.s.env.PATH = [daemonTools, f.s.env.PATH].join(":");
        const receipt = f.absorb();
        expect(receipt).toMatchObject({
          child_id: child,
          parent_id: parent,
          close_seq: close.seq,
          close_hash: close.entry_hash,
          repos: [a.name],
        });
        expect(receipt.results).toMatchObject([
          {
            repo: a.name,
            old_head: p0,
            new_head: p1,
            child_base: p0,
            child_head: c1,
            verification: { inherited: true },
          },
        ]);
        expect(receipt.results[0].review).toMatchObject([
          { role: "quality", intervals: expect.arrayContaining([{ base: p0, head: c1 }]), gaps: [] },
        ]);
        const childReview = evidenceOf(f, a, child).find(
          (event) => JSON.parse(event.payload_json).kind === "review",
        );
        expect(childReview).toBeDefined();
        expect(receipt.results[0].review_sources).toMatchObject([
          {
            seq: childReview!.seq,
            entry_hash: childReview!.entry_hash,
            role: "quality",
            base: p0,
            head: c1,
            report_sha256: JSON.parse(childReview!.payload_json).meta.report_sha256,
          },
        ]);
        expect(receipt.results[0].verification.source).toEqual({
          seq: source.seq,
          entry_hash: source.entry_hash,
        });
        expect(f.readiness(a.name)).toMatchObject({ ready: true, missing: [] });
        expect(f.readiness(b.name)).toEqual(stableReadiness);
        expect(evidenceOf(f, b)).toEqual(stableEvidence);
        const after = f.status();
        expect(after.spec.freeze_seq).toBe(before.spec.freeze_seq);
        expect(after.spec.evidence_floor_seq).toEqual(before.spec.evidence_floor_seq);
        const absorbed = after.events.at(-1)!;
        expect(JSON.parse(absorbed.payload_json)).toMatchObject({
          child_id: child,
          close_seq: close.seq,
          close_hash: close.entry_hash,
          results: [
            {
              repo: a.name,
              child_head: c1,
              new_head: p1,
              verification: {
                inherited: true,
                policy_sha256: sourcePolicy,
                source: { seq: source.seq, entry_hash: source.entry_hash },
              },
            },
          ],
        });
        expect(f.absorb()).toMatchObject({ reused: true, results: receipt.results });
        expect(f.status().events).toEqual(after.events);
        expect(after.events.slice(before.events.length).map((event) => event.event_type)).toEqual([
          "CHILD_ABSORBED",
        ]);
        expect(
          evidenceOf(f, a)
            .filter((event) => JSON.parse(event.payload_json).kind === "push")
            .map((event) => event.sha),
        ).toEqual([p0]);
        refusal(f.call(parentSession, "ledger", "close", parent, "--no-archive"), /push delivery evidence/i);
        f.push("parent", a);
        expect(f.ledger(parentSession, "close", parent, "--no-archive").task.status).toBe("CLOSED");
      });
    },
    timeout,
  );

test(
  "T12 missing path-selected review is the sole added evidence gap",
  async () => {
    await withAbsorbFixture((f) => {
      const { a, b, p0, c1 } = prepare(f, { childPath: "external-api.txt" });
      verifyHistoricalChild(f, a);
      f.closeChild();
      f.config.extensions.review.role_triggers.push({
        role: "comments",
        globs: ["external-api.txt"],
        repos: [a.name],
      });
      f.configure();
      a.merge();
      expect(a.git("diff", "--name-only", p0, c1)).toBe("external-api.txt");
      const receipt = f.absorb();
      expect(receipt.results[0].verification.inherited).toBe(true);
      const check = f.readiness(a.name);
      expect(check.ready).toBe(false);
      expect(check.missing).toHaveLength(1);
      expect(check.missing[0]).toMatch(/comments/);
      expect(check.missing[0]).not.toMatch(/\bquality\b/);
      expect(check.missing[0]).toContain(p0.slice(0, 8));
      expect(check.missing[0]).toContain(c1.slice(0, 8));
      f.review("parent", a, p0, c1, "comments");
      expect(f.readiness(a.name)).toMatchObject({ ready: true, missing: [] });
      expect(f.readiness(b.name)).toMatchObject({ ready: true, missing: [] });
    });
  },
  timeout,
);

test(
  "T12 existing review and blocker gaps survive alongside an unreviewed parent-only commit",
  async () => {
    await withAbsorbFixture((f) => {
      const { a, p0, c1 } = prepare(f, { parentGap: true });
      verifyHistoricalChild(f, a);
      f.closeChild();
      f.ledger(
        parentSession,
        "blocker",
        parent,
        "open",
        "--id",
        "fat-awaiting",
        "--summary",
        "Await independent FAT sign-off",
      );
      const independent = a.parentCommit("unreviewed.txt", "parent-only adjustment");
      a.merge("--no-ff");
      const p1 = a.head();
      expect(a.git("show", "-s", "--format=%P", p1)).toBe(`${independent} ${c1}`);
      const receipt = f.absorb();
      expect(receipt.results[0]).toMatchObject({ old_head: p0, new_head: p1, child_head: c1 });
      const after = f.readiness(a.name);
      expect(after.ready).toBe(false);
      expect(after.missing.join("\n")).toMatch(/blocker/i);
      expect(after.missing.filter(reviewGap).join("\n")).toContain(a.base.slice(0, 8));
      expect(JSON.stringify(receipt.results[0].review)).toContain(c1);
      expect(receipt.results[0].review).toMatchObject([
        { role: "quality", gaps: [{ base: p0, head: independent }] },
      ]);
      expect(after.missing.filter(reviewGap).join("\n")).toContain(independent.slice(0, 8));
      f.review("parent", a, a.base, p1);
      expect(f.readiness(a.name).missing.filter(reviewGap)).toEqual([]);
      expect(f.readiness(a.name).missing.join("\n")).toMatch(/blocker/i);
    });
  },
  timeout,
);

for (const conflict of [true, false])
  test(
    `T13 isolates ${conflict ? "a real merge conflict" : "a manual edit in an otherwise clean merge"}`,
    async () => {
      await withAbsorbFixture((f) => {
        const { a, b, p0, c1 } = prepare(f, { childPath: conflict ? "shared.txt" : "child.txt" });
        verifyHistoricalChild(f, a);
        f.closeChild();
        const stable = evidenceOf(f, b);
        const first = a.parentCommit(
          conflict ? "shared.txt" : "independent.txt",
          "parent reviewed adjustment",
        );
        f.review("parent", a, p0, first);
        const merge = f.s.run(["git", "-C", a.dir, "merge", "--no-ff", "--no-commit", a.branch("child")]);
        expect(merge.code, merge.out + merge.err).toBe(conflict ? 1 : 0);
        if (conflict) expect(a.git("diff", "--name-only", "--diff-filter=U")).toBe("shared.txt");
        const changed = conflict ? "shared.txt" : "extra.txt";
        f.s.privateFile(join(a.name, changed), "manual resolution\n");
        a.git("add", "--", changed);
        a.git("commit", "-m", "Confirm manual resolution");
        const p1 = a.head();
        expect(a.git("show", "-s", "--format=%P", p1)).toBe(`${first} ${c1}`);
        expect(a.tree(p1)).not.toBe(a.tree(c1));
        const receipt = f.absorb();
        expect(receipt.results[0]).toMatchObject({
          repo: a.name,
          new_head: p1,
          child_head: c1,
          verification: { inherited: false },
        });
        expect(receipt.results[0].verification.reason).toMatch(/tree|树/i);
        expect(receipt.results[0].review).toMatchObject([
          {
            role: "quality",
            intervals: expect.arrayContaining([{ base: p0, head: c1 }]),
            gaps: [{ head: p1, parents: [first, c1] }],
          },
        ]);
        const open = f.readiness(a.name);
        expect(open.ready).toBe(false);
        const missingReview = open.missing.filter(reviewGap).join("\n");
        expect(missingReview).toContain("quality");
        expect(missingReview).toContain(p1.slice(0, 8));
        expect(open.missing.some(verifyGap)).toBe(true);
        const [gap] = receipt.results[0].review[0].gaps;
        expect([first, c1]).toContain(gap.base);
        f.review("parent", a, gap.base, p1);
        const reviewed = f.readiness(a.name);
        expect(reviewed.ready).toBe(false);
        expect(reviewed.missing.filter(reviewGap)).toEqual([]);
        expect(reviewed.missing.some(verifyGap)).toBe(true);
        f.verify("parent", a);
        expect(f.readiness(a.name)).toMatchObject({ ready: true, missing: [] });
        expect(f.readiness(b.name)).toMatchObject({ ready: true, missing: [] });
        expect(evidenceOf(f, b)).toEqual(stable);
      });
    },
    timeout,
  );

for (const difference of ["depth", "policy", "worktree", "older-head"] as const)
  test(
    `T14 rejects ${difference} verification reuse only for the updated repository`,
    async () => {
      await withAbsorbFixture((f) => {
        const { a, b, p0, c1: initial } = prepare(f, { full: difference === "depth" });
        const stable = evidenceOf(f, b);
        let c1 = initial;
        if (difference === "depth") f.review("child", a, p0, c1, "business");
        if (difference === "older-head") {
          verifyHistoricalChild(f, a);
          const old = verifyEvent(f, child, a);
          expect(old.sha).toBe(initial);
          c1 = a.childCommit("another.txt", "second short branch adjustment");
          expect(a.ancestor(initial, c1)).toBe(true);
          f.review("child", a, initial, c1);
        }
        if (difference === "policy") f.config.extensions.verification.stages = ["alternate"];
        if (difference === "worktree" || difference === "older-head")
          f.config.extensions.verification.environment = "worktree";
        f.configure();
        verifyHistoricalChild(f, a);
        const childVerify = verifyEvent(f, child, a);
        expect(childVerify.sha).toBe(c1);
        expect(JSON.parse(childVerify.payload_json).meta.environment).toBe(
          f.config.extensions.verification.environment,
        );
        f.closeChild();
        f.config.extensions.verification.environment = "isolated";
        f.config.extensions.verification.stages = ["check"];
        f.configure();
        a.merge();
        const receipt = f.absorb();
        expect(receipt.results).toMatchObject([
          { repo: a.name, child_head: c1, new_head: c1, verification: { inherited: false } },
        ]);
        const reason = receipt.results[0].verification.reason;
        expect(reason).toMatch(
          difference === "depth"
            ? /depth|深度/i
            : difference === "policy"
              ? /policy|策略/i
              : /isolated|witness|receipt|隔离|见证/i,
        );
        const check = f.readiness(a.name);
        expect(check.ready).toBe(false);
        expect(check.missing.filter(reviewGap)).toEqual([]);
        expect(check.missing.some(verifyGap)).toBe(true);
        expect(f.readiness(b.name)).toMatchObject({ ready: true, missing: [] });
        f.verify("parent", a);
        expect(f.readiness(a.name)).toMatchObject({ ready: true, missing: [] });
        expect(evidenceOf(f, b)).toEqual(stable);
      });
    },
    timeout,
  );

for (const missing of [null, "review", "verify"])
  test(
    `T14 registers a new repository with ${missing ? `${missing} evidence missing` : "complete evidence"}`,
    async () => {
      await withAbsorbFixture((f) => {
        const { a, b, p0, c1 } = prepare(f, { fresh: true, childPath: "external-api.txt" });
        const beforeRefs = a.gitState();
        if (missing === "verify") {
          f.config.extensions.verification.environment = "worktree";
          f.configure();
        }
        f.verify("child", a);
        f.closeChild();
        if (missing === "review")
          f.config.extensions.review.role_triggers.push({
            role: "comments",
            globs: ["external-api.txt"],
            repos: [a.name],
          });
        f.config.extensions.verification.environment = "isolated";
        f.configure();
        const stable = evidenceOf(f, b);
        const receipt = f.absorb();
        expect(receipt.results).toMatchObject([
          {
            repo: a.name,
            branch: a.branch("child"),
            new_head: c1,
            child_head: c1,
            base_sha: p0,
            child_base: p0,
            is_new: true,
            verification: { inherited: missing !== "verify" },
          },
        ]);
        expect(f.attachment(a.name)).toMatchObject({
          repo: a.name,
          branch: a.branch("child"),
          base_sha: p0,
          head_sha: c1,
        });
        expect(a.gitState()).toEqual(beforeRefs);
        expect(
          evidenceOf(f, a).filter((e) =>
            ["push", "fat", "pr", "prod"].includes(JSON.parse(e.payload_json).kind),
          ),
        ).toEqual([]);
        const check = f.readiness(a.name);
        expect(check.ready).toBe(missing === null);
        expect(check.missing.some(reviewGap)).toBe(missing === "review");
        expect(check.missing.some(verifyGap)).toBe(missing === "verify");
        if (missing === "review") {
          const report = f.s.privateFile("parent-new-repo-review.md", `Inspected ${p0}..${c1}.\n`);
          f.ledger(
            parentSession,
            "review-record",
            parent,
            ...a.bind("child"),
            "--base",
            p0,
            "--head",
            c1,
            "--role",
            "comments",
            "--status",
            "pass",
            "--summary",
            "Reviewed public surface",
            "--report",
            report,
            "--session-id",
            reviewSession("parent-new-repo-comments"),
          );
        }
        if (missing === "verify") {
          const result = f.call(
            parentSession,
            "verify",
            "--task",
            parent,
            "--repo",
            a.name,
            "--cwd",
            a.childDir,
          );
          expect(result.code, result.out + result.err).toBe(0);
        }
        expect(f.readiness(a.name)).toMatchObject({ ready: true, missing: [] });
        expect(f.readiness(b.name)).toMatchObject({ ready: true, missing: [] });
        expect(evidenceOf(f, b)).toEqual(stable);
        if (missing === null) {
          const testFile = join(a.childDir, "check.ts");
          const frozen = readFileSync(testFile);
          writeFileSync(testFile, 'console.log("changed locked check");\n');
          expect(a.short("diff", "--name-only")).toBe("check.ts");
          const dirty = f.readiness(a.name);
          expect(dirty.ready).toBe(false);
          expect(dirty.missing.join("\n")).toMatch(/locked|drift|冻结|漂移/i);
          expect(dirty.missing.join("\n")).toContain("new-service/check.ts");
          expect(dirty.freeze_seq).toBe(check.freeze_seq);
          writeFileSync(testFile, frozen);
          expect(f.readiness(a.name)).toMatchObject({ ready: true, missing: [] });
        }
      });
    },
    timeout,
  );

for (const change of ["policy", "requirement"])
  test(
    `T14 a later ${change} change recomputes inherited evidence`,
    async () => {
      await withAbsorbFixture((f) => {
        const { a, c1 } = prepare(f);
        verifyHistoricalChild(f, a);
        f.closeChild();
        a.merge();
        expect(f.absorb().results[0].verification.inherited).toBe(true);
        expect(f.readiness(a.name)).toMatchObject({ ready: true, missing: [] });
        const frozen = f.status().spec;
        if (change === "policy") {
          f.config.extensions.verification.stages = ["alternate"];
          f.configure();
        } else {
          f.ledger(
            parentSession,
            "amend",
            parent,
            "--scope",
            "requirement",
            "--reason",
            "Exercise a real requirement revision",
          );
          f.s.privateFile(
            `.workbench/specs/${parent}/scope.md`,
            "New acceptance requirement.\n\n## Assumptions & Missing Inputs\n- NONE\n",
          );
          f.ledger(parentSession, "freeze", parent);
          expect(f.status().spec.freeze_seq).not.toBe(frozen.freeze_seq);
        }
        const check = f.readiness(a.name);
        expect(check.ready).toBe(false);
        expect(check.missing.some(verifyGap)).toBe(true);
        expect(check.missing.some(reviewGap)).toBe(change === "requirement");
        expect(f.attachment(a.name).head_sha).toBe(c1);
      });
    },
    timeout,
  );
