import { expect, spyOn, test } from "bun:test";
import { realpathSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Ledger } from "../../src/ledger/ledger";
import { checkpointPhase } from "../../src/ledger/phase/phase-commands";
import * as hashing from "../../src/shared/hash";
import { phaseRoles, phaseSession, type PhaseTask, withPhaseFixture } from "../helpers/phase-checkpoint";
import { refusal, success } from "../helpers/lifecycle-fixture";

const timeout = 120_000;
const startArgs = ["--id", "p1", "--title", "First"];
const checkpointArgs = ["--summary", "Accepted"];
const pivotArgs = ["--to", "p2", "--title", "Second", "--reason", "Change direction"];

test(
  "PC03 rejects multi-repo checkpoint when a frozen document changes after its first hash check",
  () =>
    withPhaseFixture((f) => {
      const t = f.open("phase-mid-checkpoint-drift", [f.primary, f.sibling]);
      t.start("p1");
      for (const repo of [f.primary, f.sibling]) {
        repo.commit("candidate.txt");
        t.review(repo);
        success(t.verify(repo));
      }
      const before = t.events();
      const beforePhase = t.phaseJson("status");
      const ledger = new Ledger(f.s.work);
      const file = realpathSync(join(f.s.work, ".workbench/specs", t.id, "ssot.md"));
      const original = hashing.sha256File;
      let changed = false;
      const hashes = spyOn(hashing, "sha256File").mockImplementation((path) => {
        const result = original(path);
        if (!changed && path === file) {
          changed = true;
          writeFileSync(file, "Fixture edited during checkpoint validation\n");
        }
        return result;
      });
      try {
        expect(() => checkpointPhase(ledger, t.id, { summary: "Accept" })).toThrow(/drift|inputs changed/i);
        expect(changed).toBe(true);
        expect(hashes.mock.calls.filter(([path]) => path === file)).toHaveLength(2);
      } finally {
        hashes.mockRestore();
        ledger.closeDb();
      }
      expect(t.events()).toEqual(before);
      expect(t.phaseJson("status")).toEqual(beforePhase);
    }),
  timeout,
);

function event(t: PhaseTask, kind: string) {
  const result = t
    .events()
    .filter((row) => row.event_type === kind)
    .at(-1)!;
  expect(result).toBeDefined();
  return { ...result, payload: JSON.parse(result.payload_json) };
}

function unchanged(t: PhaseTask, run: () => void) {
  const before = t.events();
  const projection = t.status().phase;
  run();
  expect(t.events()).toEqual(before);
  expect(t.status().phase).toEqual(projection);
}

function rejects(t: PhaseTask, action: string, args: string[], diagnostic: RegExp) {
  unchanged(t, () => refusal(t.phase(action, ...args), diagnostic));
}

function verifyReceipt(t: PhaseTask) {
  return t
    .receipts()
    .filter((row) => row.receipt.kind === "verify")
    .at(-1)!;
}

function decision(t: PhaseTask, key: string) {
  const found = t
    .events()
    .find((row) => row.event_type.startsWith("DECISION_") && JSON.parse(row.payload_json).key === key);
  expect(found).toBeDefined();
  return found!.seq;
}

test(
  "PC02 start validates task state, identifiers and all selected targets atomically",
  () =>
    withPhaseFixture((f) => {
      const t = f.open("phase-start", [f.primary, f.sibling]);
      for (const [args, diagnostic] of [
        [["--id", "../bad", "--title", "Bad"], /id|identifier/i],
        [["--id", "p1", "--title", "  "], /title/i],
        [[...startArgs, "--repo", f.primary.name], /repo|branch/i],
        [[...startArgs, "--branch", f.primary.branch], /repo|branch/i],
        [[...startArgs, "--repo", f.primary.name, "--branch", "unknown"], /repo|branch|attach/i],
      ] as const)
        rejects(t, "start", [...args], diagnostic);
      const moved = f.sibling.dir + "-unavailable";
      unchanged(t, () => {
        renameSync(f.sibling.dir, moved);
        try {
          refusal(t.phase("start", ...startArgs), /checkout|git|head|repo|worktree|branch/i);
        } finally {
          renameSync(moved, f.sibling.dir);
        }
      });
      const started = t.phaseJson(
        "start",
        ...startArgs,
        "--scope",
        "Initial scope",
        "--exit-criteria",
        "Build",
        "--exit-criteria",
        "Test",
      );
      expect(t.memoryFile()).toMatch(/Phase[\s\S]*p1[\s\S]*ACTIVE/i);
      const active = t.status().phase;
      expect(active.current).toMatchObject({ phase_id: "p1", status: "ACTIVE" });
      expect(t.phaseJson("status")).toEqual(active);
      const record = event(t, "PHASE_STARTED");
      expect(record.session_id).toBe(phaseSession);
      expect(record.payload).toMatchObject({
        phase_id: "p1",
        title: "First",
        scope: "Initial scope",
        exit_criteria: ["Build", "Test"],
        freeze_seq: t.status().spec.freeze_seq,
        targets: expect.arrayContaining(
          [f.primary, f.sibling].map((r) => ({ repo: r.name, branch: r.branch, base_sha: r.base })),
        ),
      });
      for (const projection of [started, t.phaseJson("status"), t.phaseJson("list")]) {
        expect(JSON.stringify(projection)).toContain("p1");
        expect(JSON.stringify(projection)).toContain(f.primary.base);
        expect(JSON.stringify(projection)).toContain(f.sibling.base);
      }
      rejects(t, "start", ["--id", "p2", "--title", "Second"], /active|phase/i);
      t.phaseJson("pivot", ...pivotArgs, ...f.target(f.primary));
      const pivot = event(t, "PHASE_PIVOTED");
      expect(pivot.payload.targets).toEqual([
        { repo: f.primary.name, branch: f.primary.branch, base_sha: f.primary.base },
      ]);
      expect(t.status().task.status).toBe("OPEN");
      f.ledger("cancel", t.id, "--reason", "Fixture closed");
      rejects(t, "start", ["--id", "p3", "--title", "Third"], /open|cancel|status/i);
      rejects(t, "checkpoint", checkpointArgs, /open|cancel|status/i);
      rejects(t, "pivot", ["--to", "p3", "--title", "Third", "--reason", "Change"], /open|cancel|status/i);
    }),
  timeout,
);

test(
  "PC03 checkpoint requires frozen files, actual reviews and full tool receipt",
  () =>
    withPhaseFixture((f) => {
      const t = f.open("phase-full", [f.primary], false);
      t.start("p1");
      rejects(t, "checkpoint", checkpointArgs, /froz|spec/i);
      const freeze = t.freeze();
      const h1 = f.primary.commit("p1.txt");
      rejects(t, "checkpoint", [...checkpointArgs, "--id", "p2"], /phase|id/i);
      rejects(t, "checkpoint", ["--summary", "  "], /summary/i);
      f.s.privateFile(".workbench/specs/" + t.id + "/tech-spec.md", "Drift\n");
      rejects(t, "checkpoint", checkpointArgs, /drift|froz|spec/i);
      f.s.privateFile(".workbench/specs/" + t.id + "/tech-spec.md", "Fixture implementation.\n");
      writeFileSync(join(f.primary.dir, "contract.txt"), "Changed\n");
      rejects(t, "checkpoint", checkpointArgs, /drift|froz|spec|lock/i);
      writeFileSync(join(f.primary.dir, "contract.txt"), "Fixture contract\n");
      success(t.verify());
      const verified = verifyReceipt(t);
      expect(verified.receipt).toMatchObject({
        source: "tool",
        kind: "verify",
        status: "pass",
        meta: { mode: "all", freeze_seq: freeze },
      });
      expect(verified.receipt.meta.verification_scope).not.toBe("phase");
      t.review(f.primary, ["quality"]);
      rejects(t, "checkpoint", checkpointArgs, /review|role|coverage/i);
      const failed = success(
        t.reviewRecord(
          f.primary,
          "business",
          "--base",
          f.primary.base,
          "--head",
          h1,
          "--status",
          "blocked",
          "--risk",
          "L1",
        ),
      );
      const blocked = t
        .receipts()
        .filter((row) => row.receipt.meta.report_status === "blocked")
        .at(-1)!;
      expect(failed).toBeDefined();
      rejects(t, "checkpoint", checkpointArgs, /review|block/i);
      success(
        t.reviewRecord(
          f.primary,
          "business",
          "--base",
          f.primary.base,
          "--head",
          h1,
          "--status",
          "pass",
          "--summary",
          `Resolved #${blocked.seq} fixture finding`,
        ),
      );
      success(
        t.reviewRecord(
          f.primary,
          "quality",
          "--base",
          f.primary.base,
          "--head",
          h1,
          "--status",
          "incomplete",
        ),
      );
      const incomplete = t
        .receipts()
        .filter((row) => row.receipt.meta.report_status === "incomplete")
        .at(-1)!;
      rejects(t, "checkpoint", checkpointArgs, /review|incomplete/i);
      success(
        t.reviewRecord(
          f.primary,
          "quality",
          "--base",
          f.primary.base,
          "--head",
          h1,
          "--status",
          "pass",
          "--summary",
          `Resolved #${incomplete.seq} fixture finding`,
        ),
      );
      const passes = t
        .receipts()
        .filter((row) => row.receipt.kind === "review" && row.receipt.status === "pass");
      t.checkpoint("--id", "p1", "--next", "Next change");
      expect(t.memoryFile()).toMatch(/Phase[\s\S]*p1[\s\S]*CHECKPOINTED/i);
      expect(t.status().phase.current).toMatchObject({ phase_id: "p1", status: "CHECKPOINTED" });
      const signed = event(t, "PHASE_CHECKPOINTED");
      expect(signed.session_id).toBe(phaseSession);
      expect(signed.payload).toMatchObject({
        phase_id: "p1",
        freeze_seq: freeze,
        summary: "Accepted fixture",
        next: "Next change",
        targets: [
          {
            repo: f.primary.name,
            branch: f.primary.branch,
            base_sha: f.primary.base,
            checkpoint_sha: h1,
            verification_seq: verified.seq,
            required_review_roles: expect.arrayContaining(phaseRoles),
          },
        ],
      });
      const { review_seqs } = signed.payload.targets[0];
      expect(review_seqs.length).toBeGreaterThanOrEqual(phaseRoles.length);
      for (const seq of review_seqs)
        expect(passes.some((row) => row.seq === seq && row.sha === h1)).toBe(true);
      rejects(t, "checkpoint", checkpointArgs, /active|phase/i);
      rejects(t, "start", startArgs, /id|phase|exist/i);
      const h2 = f.primary.commit("p2.txt");
      t.start("p2");
      expect(event(t, "PHASE_STARTED").payload.targets[0].base_sha).toBe(h1);
      expect(t.plan()).toMatchObject({ base: h1, head: h2, total_files: 1 });
    }),
  timeout,
);

test(
  "PC03 multi-repo checkpoint rolls back when the second target lacks proof",
  () =>
    withPhaseFixture((f) => {
      const t = f.open("phase-multi", [f.primary, f.sibling]);
      t.start("p1");
      f.primary.commit("p1.txt");
      f.sibling.commit("p1.txt", "Sibling change");
      t.review();
      success(t.verify(f.primary, "--stage", "test"));
      rejects(t, "checkpoint", checkpointArgs, /review|verify|verification|evidence/i);
      expect(t.status().task.status).toBe("OPEN");
      t.review(f.sibling);
      success(t.verify(f.sibling, "--stage", "test"));
      t.checkpoint();
      const signed = event(t, "PHASE_CHECKPOINTED").payload;
      expect(signed.targets).toHaveLength(2);
      for (const r of [f.primary, f.sibling]) {
        const target = signed.targets.find((row: { repo: string }) => row.repo === r.name);
        expect(target).toMatchObject({ checkpoint_sha: r.head(), base_sha: r.base });
        for (const seq of [...target.review_seqs, target.verification_seq]) {
          expect(t.events().find((row) => row.seq === seq)).toMatchObject({ repo: r.name, branch: r.branch });
        }
      }
    }),
  timeout,
);

test(
  "PC04 pivot atomically invalidates an effective replacement without resurrecting its predecessor",
  () =>
    withPhaseFixture((f) => {
      const t = f.open("phase-pivot");
      const other = f.open("other", [f.sibling]);
      const decide = (task: PhaseTask, key: string, ...args: string[]) => {
        f.ledger("decide", task.id, "--key", key, "--summary", key + " summary", ...args);
        return decision(task, key);
      };
      const old = decide(t, "Old choice");
      const replace = decide(t, "Replacement choice", "--supersedes", String(old));
      const keep = decide(t, "Retained choice");
      const foreign = decide(other, "Foreign choice");
      rejects(t, "pivot", pivotArgs, /phase|active/i);
      t.start("p1");
      for (const [args, diagnostic] of [
        [["--to", "p2", "--title", "Second", "--reason", " "], /reason/i],
        [["--to", "p1", "--title", "Second", "--reason", "New"], /id|phase|exist/i],
        [["--to", "../p2", "--title", "Second", "--reason", "New"], /id|phase/i],
        [[...pivotArgs, "--supersede-decision", String(old)], /decision|supersed/i],
        [
          [...pivotArgs, "--supersede-decision", String(replace), "--supersede-decision", String(foreign)],
          /decision|supersed/i,
        ],
        [[...pivotArgs, "--supersede-decision", "999999"], /decision|supersed/i],
      ] as const)
        rejects(t, "pivot", [...args], diagnostic);
      const prior = t.status().spec;
      t.phaseJson(
        "pivot",
        ...pivotArgs,
        "--scope",
        "Revised scope",
        "--exit-criteria",
        "Build",
        "--supersede-decision",
        String(replace),
      );
      const disk = t.memoryFile();
      expect(disk).toMatch(/Phase[\s\S]*p2[\s\S]*ACTIVE/i);
      expect(disk).toContain("Change direction");
      expect(t.status().phase).toMatchObject({
        current: { phase_id: "p2", status: "ACTIVE" },
        history: expect.arrayContaining([expect.objectContaining({ phase_id: "p1", status: "PIVOTED" })]),
      });
      const pivot = event(t, "PHASE_PIVOTED");
      expect(pivot.session_id).toBe(phaseSession);
      expect(pivot.payload).toMatchObject({
        from_phase_id: "p1",
        to_phase_id: "p2",
        reason: "Change direction",
        title: "Second",
        scope: "Revised scope",
        exit_criteria: ["Build"],
        superseded_decision_seqs: [replace],
        invalidate_checkpoints: false,
        freeze_seq: prior.freeze_seq,
        targets: [{ repo: f.primary.name, branch: f.primary.branch, base_sha: f.primary.base }],
      });
      const invalidation = event(t, "DECISION_SUPERSEDED");
      expect(invalidation.session_id).toBe(phaseSession);
      expect(invalidation.payload).toMatchObject({
        supersedes_seq: replace,
        reason: "Change direction",
        from_phase_id: "p1",
        to_phase_id: "p2",
      });
      const decisions = t.memory().decisions;
      expect(decisions.map((row: { seq: number }) => row.seq)).toEqual([keep]);
      expect(JSON.stringify(decisions)).not.toMatch(/Old choice|Replacement choice/);
      expect(t.events().filter((row) => [old, replace].includes(row.seq))).toHaveLength(2);
      expect(other.memory().decisions).toHaveLength(1);
      expect(other.memory().decisions[0].seq).toBe(foreign);
    }),
  timeout,
);

test(
  "PC04-PC05 signed prefix survives requirement refreeze in either pivot order and invalidate restores baseline",
  () =>
    withPhaseFixture((f) => {
      for (const [i, r] of [f.primary, f.sibling].entries()) {
        const t = f.open("phase-order-" + i, [r]);
        t.start("p1");
        const h1 = r.commit("p1.txt");
        t.review(r);
        success(t.verify(r, "--stage", "test"));
        t.checkpoint();
        expect(t.plan(r).dispatch_ranges).toEqual([]);
        const readiness = () =>
          JSON.parse(f.call("ledger", "readiness", t.id, "--json").out).missing as string[];
        expect(readiness().some((gap) => /review/i.test(gap))).toBe(false);
        const freeze = t.status().spec.freeze_seq;
        if (i === 0) t.amend(false);
        t.phaseJson("pivot", ...pivotArgs);
        const pivot = event(t, "PHASE_PIVOTED").payload;
        expect(pivot.targets[0].base_sha).toBe(h1);
        const amendSeq = t.events().find((row) => row.event_type === "SPEC_AMENDED")?.seq ?? null;
        expect(pivot.amend_seq).toBe(amendSeq);
        if (i === 0) t.freeze();
        else t.amend();
        expect(t.status().spec.freeze_seq).toBeGreaterThan(freeze);
        const h2 = r.commit("p2.txt");
        const plan = t.plan(r);
        expect(plan).toMatchObject({
          base: h1,
          head: h2,
          total_files: 1,
          required_roles: expect.arrayContaining(phaseRoles),
        });
        expect(r.git("diff", "--name-only", plan.base, plan.head)).toBe("p2.txt");
        expect(readiness().some((gap) => /review/i.test(gap))).toBe(true);
        for (const role of phaseRoles) {
          success(t.reviewRecord(r, role, "--status", "pass"));
          expect(t.receipts().at(-1)!.receipt.meta).toMatchObject({ phase_id: "p2", phase_base_sha: h1 });
        }
        expect(t.plan(r).dispatch_ranges).toEqual([]);
        success(t.verify(r, "--stage", "test"));
        t.checkpoint();
        expect(t.plan(r).dispatch_ranges).toEqual([]);
        t.phaseJson(
          "pivot",
          "--to",
          "p3",
          "--title",
          "Third",
          "--reason",
          "Invalidate",
          "--invalidate-checkpoints",
        );
        expect(event(t, "PHASE_PIVOTED").payload.targets[0].base_sha).toBe(r.base);
        expect(t.plan(r)).toMatchObject({ base: r.base, head: h2, total_files: 2 });
        expect(t.plan(r).dispatch_ranges.length).toBeGreaterThan(0);
        expect(readiness().some((gap) => /review/i.test(gap))).toBe(true);
        t.review(r);
        expect(readiness().some((gap) => /review/i.test(gap))).toBe(false);
        expect(t.plan(r).dispatch_ranges).toEqual([]);
        success(t.verify(r, "--stage", "test"));
        t.checkpoint();
      }
    }),
  timeout,
);

test(
  "PC05 explicit review bounds and disconnected checkpoint ancestry never grant coverage",
  () =>
    withPhaseFixture((f) => {
      const t = f.open("phase-bounds", [f.primary, f.sibling]);
      t.start("p1");
      const h1 = f.primary.commit("p1.txt");
      const siblingHead = f.sibling.commit("sibling.txt");
      t.review();
      success(t.verify(f.primary, "--stage", "test"));
      // A selected checkpoint must only capture proof for that attachment.
      t.checkpoint(...f.target(f.primary));
      const signed = event(t, "PHASE_CHECKPOINTED").payload;
      expect(signed.targets).toHaveLength(1);
      expect(signed.targets[0]).toMatchObject({ repo: f.primary.name, checkpoint_sha: h1 });
      expect(t.plan(f.sibling)).toMatchObject({ base: f.sibling.base, head: siblingHead });
      expect(t.plan(f.sibling).dispatch_ranges.length).toBeGreaterThan(0);
      t.start("p2");
      const h2 = f.primary.commit("p2.txt");
      for (const args of [
        ["--base", f.primary.git("rev-parse", f.primary.base + "^")],
        ["--head", siblingHead],
        ["--base", h2, "--head", h1],
      ]) {
        refusal(
          f.call("ledger", "review-plan", t.id, ...f.target(f.primary), ...args, "--json"),
          /range|base|head|commit|ancestor/i,
        );
        refusal(
          t.reviewRecord(f.primary, "quality", ...args, "--status", "pass"),
          /range|base|head|commit|ancestor/i,
        );
      }
      // A new live tip descending from B, but not H1, must not inherit H1's review.
      f.primary.git("switch", "-c", "alternate", f.primary.base);
      const divergent = f.primary.commit("alternate.txt");
      f.primary.git("branch", "-f", f.primary.branch, divergent);
      f.primary.git("switch", f.primary.branch);
      const current = t.phaseJson("status");
      expect(current.targets.find((row: { repo: string }) => row.repo === f.primary.name)).toMatchObject({
        effective_base_sha: f.primary.base,
        chain: [expect.objectContaining({ checkpoint_sha: h1, valid: false })],
      });
      expect(t.plan()).toMatchObject({ base: f.primary.base, head: divergent, total_files: 1 });
      expect(t.plan().dispatch_ranges.length).toBeGreaterThan(0);
      // Restoring ancestry should make the legitimate chain reusable.
      f.primary.git("switch", "alternate");
      f.primary.git("branch", "-f", f.primary.branch, h2);
      f.primary.git("switch", f.primary.branch);
      expect(t.plan()).toMatchObject({ base: h1, head: h2 });
      f.ledger("detach", t.id, ...f.target(f.primary), "--reason", "Fixture reattach");
      t.attach(f.primary);
      expect(t.plan()).toMatchObject({ base: f.primary.base, head: h2 });
      expect(t.plan().dispatch_ranges.length).toBeGreaterThan(0);
    }),
  timeout,
);
