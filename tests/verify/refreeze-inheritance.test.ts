import { expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Ledger } from "../../src/ledger/ledger";
import { incrementalEvidence } from "../../src/ledger/domain-queries/incremental-verification";
import type {
  FullVerificationMeta,
  VerificationStageResult,
} from "../../src/verification-contracts/verification-receipt";
import { resolveInstance } from "../../src/workbench/instance";
import { withPhaseFixture } from "../helpers/phase-checkpoint";
import { withReviewDelivery } from "../helpers/review-delivery";
import { selectionTask, skipped } from "./change-selection-fixture";
import { incrementalFixture, inherited, type IncrementalReceipt } from "./incremental-fixture";

type Fixture = ReturnType<typeof incrementalFixture>;
const stage = (receipt: IncrementalReceipt, id = "stageA") =>
  receipt.meta.stages.find((row) => row.stage === id)!;

function refreeze(f: Fixture) {
  const path = ".workbench/specs/" + selectionTask + "/scope.md";
  const old = f.ledger("status", "--task", selectionTask, "--json").spec;
  f.ledger("amend", selectionTask, "--scope", "requirement", "--reason", "Clarify fixture requirement");
  f.s.privateFile(path, "Clarification of existing fixture.\n" + f.s.read(path));
  const next = f.ledger("freeze", selectionTask).spec;
  expect(next.freeze_seq).toBeGreaterThan(old.freeze_seq);
  return next.freeze_seq;
}

test("V01 and V04 refreeze preserves original execution evidence, always and skipped stages", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial([
      { id: "stageA", globs: ["a/**"], required_fixture_env: ["FORGE_FIXTURE_TEST"] },
      { id: "stageB", globs: ["b/**"] },
      { id: "smoke", always: true },
      { id: "skip", globs: ["skip/**"] },
    ]);
    const fixture = join(f.s.root, "fixture.txt");
    writeFileSync(fixture, "stable fixture bytes");
    const flags = ["--fixture-env", "FORGE_FIXTURE_TEST=" + fixture];
    const first = f.run(r, ["stageA", "stageB", "smoke"], ...flags).receipt;
    expect(first.meta.changed_files_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(first.meta.policy_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(first.meta.fixture_sha256).toMatchObject({
      FORGE_FIXTURE_TEST: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    f.review(r);
    expect(f.readiness(r.name).ready).toBe(true);
    const expectedSkip = { ...skipped("skip"), duration_ms: 0 };
    for (let iteration = 0; iteration < 2; iteration++) {
      const freeze = refreeze(f);
      expect(f.readiness(r.name).ready).toBe(false);
      const next = f.run(r, ["smoke"], ...flags).receipt;
      expect(next.seq).toBeGreaterThan(first.seq);
      expect(next.meta.freeze_seq).toBe(freeze);
      expect(next.sha).toBe(first.sha);
      for (const key of ["base_sha", "changed_files_sha256", "policy_sha256", "fixture_sha256"]) {
        expect(next.meta[key]).toEqual(first.meta[key]);
      }
      for (const id of ["stageA", "stageB"]) {
        inherited(next, id, first);
        for (const key of ["incremental_policy_sha256", "incremental_execution_sha256"] as const) {
          expect(Reflect.get(stage(next, id), key)).toMatch(/^[a-f0-9]{64}$/);
          expect(Reflect.get(stage(next, id), key)).toBe(Reflect.get(stage(first, id), key));
        }
      }
      expect(next.meta.skipped_stages).toEqual([expectedSkip]);
      expect(stage(next, "smoke").reused).not.toBe(true);
      expect(f.readiness(r.name).ready).toBe(false);
      f.review(r);
      expect(f.readiness(r.name).ready).toBe(true);
    }
    refreeze(f);
    const forced = f.run(r, ["stageA", "stageB", "smoke"], "--no-reuse", ...flags).receipt;
    expect(forced.meta.stages.every(({ reused }) => !reused)).toBe(true);
    expect(forced.meta.skipped_stages).toEqual([expectedSkip]);
  } finally {
    f.s.cleanup();
  }
}, 30_000);

for (const mutation of ["head", "base", "policy", "fixture", "profile", "execution"] as const) {
  test("V02 different " + mutation + " invalidates refreeze reuse", () => {
    const f = incrementalFixture();
    try {
      f.configure([{ id: "stageA", globs: ["a/**"], required_fixture_env: ["FORGE_FIXTURE_TEST"] }], {
        profiles: { acceptance: { stages: ["stageA"] } },
      });
      const r = f.repo("app", { "a/one.txt": "base" });
      const alternateBase = f.commit(r.dir, "empty alternate ancestor");
      f.makeCandidate(r, "a/one.txt", "candidate");
      f.open([r]);
      const fixture = join(f.s.root, "fixture.txt");
      writeFileSync(fixture, "original");
      const flags = ["--fixture-env", "FORGE_FIXTURE_TEST=" + fixture];
      const first = f.run(r, ["stageA"], ...flags).receipt;
      refreeze(f);
      if (mutation === "head") f.makeCandidate(r, "a/one.txt", "new candidate");
      if (mutation === "base") {
        // A different ancestor with identical contents and changed-file manifest.
        r.base = alternateBase;
        f.replaceBase(r.name, r.base);
      }
      if (mutation === "policy")
        f.edit(({ extensions }) => {
          extensions.stages.stageA.flaky_retries = 1;
        });
      if (mutation === "fixture") writeFileSync(fixture, "different");
      if (mutation === "profile") flags.push("--profile", "acceptance");
      if (mutation === "execution") flags.push("--offline");
      const next = f.run(r, ["stageA"], ...flags).receipt;
      expect(stage(next).reused).not.toBe(true);
      expect(stage(next)).not.toHaveProperty("reused_from_seq");
      if (mutation === "base") {
        expect(next.meta.base_sha).not.toBe(first.meta.base_sha);
        expect(next.meta.changed_files_sha256).toBe(first.meta.changed_files_sha256);
      }
    } finally {
      f.s.cleanup();
    }
  }, 30_000);
}

test("V02 cross-freeze proof validation independently binds each digest and attachment", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial([{ id: "stageA" }]);
    const first = f.run(r, ["stageA"]).receipt;
    const freeze = refreeze(f);
    const spec = f.ledger("status", "--task", selectionTask, "--json").spec;
    const ledger = new Ledger(f.s.work);
    try {
      const context = {
        task: selectionTask,
        repo: r.name,
        branch: r.branch,
        base: r.base,
        head: r.head,
        dir: r.dir,
        freeze,
        floors: spec.evidence_floor_seq,
        before: freeze + 1,
        config: resolveInstance(f.s.work),
      };
      const meta = { ...first.meta, freeze_seq: freeze } as FullVerificationMeta;
      const proof = stage(first) as VerificationStageResult;
      const query = incrementalEvidence(ledger, context);
      expect(query.candidate("stageA", proof, meta)).toMatchObject({
        reused_from_seq: first.seq,
        reused_from_sha: first.sha,
      });
      for (const key of ["changed_files_sha256", "policy_sha256"] as const) {
        expect(query.candidate("stageA", proof, { ...meta, [key]: "a".repeat(64) }), key).toBeUndefined();
      }
      for (const key of ["incremental_policy_sha256", "incremental_execution_sha256"] as const) {
        expect(query.candidate("stageA", { ...proof, [key]: "a".repeat(64) }, meta), key).toBeUndefined();
      }
      for (const changed of [
        { task: "another-task" },
        { repo: "another-repo" },
        { branch: "another-branch" },
      ]) {
        expect(
          incrementalEvidence(ledger, { ...context, ...changed }).candidate("stageA", proof, meta),
        ).toBeUndefined();
      }
    } finally {
      ledger.closeDb();
    }
  } finally {
    f.s.cleanup();
  }
}, 30_000);

test("V03 a later same-HEAD targeted failure invalidates only its own stage", () => {
  withPhaseFixture((f) => {
    const task = f.open();
    task.start("p1");
    f.primary.commit("candidate.txt");
    const verifyReceipt = () =>
      task
        .receipts()
        .filter((row) => row.receipt.kind === "verify")
        .at(-1)!;
    const firstResult = task.verify(f.primary, "--mode", "all");
    expect(firstResult.code, firstResult.out + firstResult.err).toBe(0);
    const first = verifyReceipt();
    expect(f.trace()).toEqual(["build", "test", "docs"]);
    f.configure([0, 19, 0]);
    const failed = task.verify(f.primary, "--stage", "test", "--no-reuse");
    expect(failed.code, failed.out + failed.err).toBe(1);
    expect(f.trace().slice(3)).toEqual(["build", "test"]);
    const failure = verifyReceipt();
    expect(failure.seq).toBeGreaterThan(first.seq);
    expect(failure.sha).toBe(first.sha);
    expect(failure.receipt.meta.stages).toContainEqual(
      expect.objectContaining({ stage: "test", exit_code: 19 }),
    );
    f.configure();
    task.amend();
    const before = f.trace().length;
    const result = task.verify(f.primary, "--mode", "all");
    expect(result.code, result.out + result.err).toBe(0);
    expect(f.trace().slice(before)).toContain("test");
    expect(f.trace().slice(before)).not.toContain("docs");
    const recovered = verifyReceipt();
    expect(recovered.receipt.meta.stages).toContainEqual(
      expect.objectContaining({
        stage: "docs",
        reused: true,
        reused_from_sha: first.sha,
        reused_from_seq: first.seq,
      }),
    );
  });
}, 30_000);

test("V03 missing, skipped, failed and unverifiable sources cannot establish a real pass", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial([{ id: "stageA" }]);
    const path = ".workbench/specs/" + selectionTask + "/scope.md";
    const initialSpec = f.s.read(path);
    const restore = f.saveLedger();
    const first = f.run(r, ["stageA"]).receipt;
    for (const invalid of ["failed", "skipped", "missing", "unverifiable"] as const) {
      restore();
      f.s.privateFile(path, initialSpec);
      const receipt = structuredClone(first);
      if (invalid === "failed") {
        receipt.status = "fail";
        stage(receipt).exit_code = 19;
      }
      if (invalid === "skipped") {
        receipt.meta.selected_stages = [];
        receipt.meta.skipped_stages = [skipped("stageA")];
        receipt.meta.stages = [];
      }
      if (invalid === "missing") receipt.meta.stages = [];
      if (invalid === "unverifiable") Reflect.deleteProperty(stage(receipt), "incremental_execution_sha256");
      f.appendReceipt(r, receipt);
      refreeze(f);
      f.review(r);
      expect(f.readiness(r.name).ready, invalid).toBe(false);
      expect(f.call("ledger", "close", selectionTask).code, invalid).not.toBe(0);
      expect(stage(f.run(r, ["stageA"]).receipt).reused, invalid).not.toBe(true);
      expect(f.readiness(r.name).ready, invalid).toBe(true);
    }
  } finally {
    f.s.cleanup();
  }
}, 30_000);

test("V05 full task review floors and missing reviewers remain authoritative after refreeze", () => {
  withReviewDelivery(
    (f) => {
      const roles = ["business", "comments", "quality", "simplify"] as const;
      const head = f.change("candidate");
      for (const role of roles) f.native(f.base, head, { role });
      f.verify();
      const receipts = () =>
        f
          .status()
          .events.flatMap((event: { event_type: string; seq: number; sha: string; payload_json: string }) => {
            const payload = JSON.parse(event.payload_json);
            return event.event_type === "EVIDENCE_CAPTURED" && payload.kind === "verify"
              ? [{ ...payload, seq: event.seq, sha: event.sha } as IncrementalReceipt]
              : [];
          });
      const first = receipts().at(-1)!;
      const old = f.ledger("spec-status", f.task);
      const reviews = f.reviews();
      f.ledger("amend", f.task, "--scope", "test_spec", "--reason", "Clarify existing test");
      f.s.privateFile(
        f.specDir + "/test-spec.md",
        "Check nonempty revisions and describe the existing fixture.\n",
      );
      f.freeze();
      const current = f.ledger("spec-status", f.task);
      expect(current.review_floor_seq).toEqual(old.review_floor_seq);
      f.verify();
      inherited(receipts().at(-1)!, "check", first);
      expect(f.reviews()).toEqual(reviews);
      expect(f.ledger("readiness", f.task, "--json").ready).toBe(true);

      f.ledger("amend", f.task, "--scope", "requirement", "--reason", "Clarify existing requirement");
      const path = f.specDir + "/ssot.md";
      f.s.privateFile(path, "Clarification of existing requirement.\n" + f.s.read(path));
      for (const hook of f.s.hook("UserPromptSubmit", {
        session_id: f.s.env.FORGE_SESSION_ID,
        prompt: `确认规格 ${f.task}`,
      })) {
        expect(hook.code, hook.text).toBe(0);
      }
      f.freeze();
      const revised = f.ledger("spec-status", f.task);
      for (const role of roles) expect(revised.review_floor_seq[role]).toBe(revised.freeze_seq);
      f.verify();
      inherited(receipts().at(-1)!, "check", first);
      expect(f.reviews()).toEqual(reviews);
      const blocked = f.s.run([f.s.forge, "ledger", "readiness", f.task, "--json"]);
      expect(blocked.code).not.toBe(0);
      const readiness = JSON.parse(blocked.out);
      expect(readiness.ready).toBe(false);
      for (const role of roles) expect(readiness.missing.join("\n")).toContain(role);
      expect(f.s.run([f.s.forge, "ledger", "close", f.task]).code).not.toBe(0);
      for (const role of roles) f.native(f.base, head, { role });
      expect(f.ledger("readiness", f.task, "--json").ready).toBe(true);

      f.ledger("amend", f.task, "--scope", "test_spec", "--reason", "Clarify existing test again");
      f.s.privateFile(f.specDir + "/test-spec.md", "Check nonempty revisions with the original reader.\n");
      f.freeze();
      const newHead = f.change("new candidate");
      f.verify();
      const fresh = receipts().at(-1)!;
      expect(stage(fresh, "check").reused).not.toBe(true);
      for (const role of roles) f.native(f.base, newHead, { role });
      const finding = f.native(f.base, newHead, { role: "quality", status: "blocked", risk: "L3" });
      const waiver = f.ledger(
        "waiver",
        "create",
        "--task",
        f.task,
        "--repo",
        "app",
        "--review",
        String(finding.seq),
        "--reason",
        "Controlled fixture finding",
        "--revisit",
        "Revisit before fixture delivery",
      );
      expect(waiver.status).toBe("PENDING");
      f.ledger("amend", f.task, "--scope", "test_spec", "--reason", "Clarify existing test once more");
      f.s.privateFile(f.specDir + "/test-spec.md", "Check the same nonempty revision contract.\n");
      f.freeze();
      f.verify();
      inherited(receipts().at(-1)!, "check", fresh);
      const pending = f.s.run([f.s.forge, "ledger", "readiness", f.task, "--json"]);
      expect(pending.code).not.toBe(0);
      expect(JSON.parse(pending.out).missing.join("\n")).toContain("quality");
      expect(f.ledger("waiver", "list", "--task", f.task)).toContainEqual(
        expect.objectContaining({ waiver_id: waiver.waiver_id, status: "PENDING" }),
      );
      expect(f.s.run([f.s.forge, "ledger", "close", f.task]).code).not.toBe(0);
    },
    { full: true },
  );
}, 60_000);

test("V06 refrozen candidate must still pass required fixture and forbidden-path checks", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial(
      [{ id: "stageA", required_fixture_env: ["FORGE_FIXTURE_TEST"], inputs: ["input.txt"] }],
      { forbidden_paths: ["residue/**"] },
    );
    f.makeCandidate(r, ".gitignore", "residue/\n");
    const fixture = join(f.s.root, "fixture.txt");
    writeFileSync(fixture, "fixture");
    const flags = ["--fixture-env", "FORGE_FIXTURE_TEST=" + fixture];
    f.run(r, ["stageA"], ...flags);
    refreeze(f);
    f.review(r);
    const assertBlocked = (required: string, ...args: string[]) => {
      const offset = f.events().length;
      const result = f.verify(r, "--mode", "all", ...args);
      expect(result.code).not.toBe(0);
      expect(result.err + result.out).toContain(required);
      expect(f.events()).toHaveLength(offset);
      expect(f.readiness(r.name).ready).toBe(false);
      expect(f.call("ledger", "close", selectionTask).code).not.toBe(0);
    };
    assertBlocked("FORGE_FIXTURE_TEST");
    f.write(r.dir, "residue/hidden.txt", "ignored");
    assertBlocked("residue", ...flags);
    rmSync(join(r.dir, "residue"), { recursive: true });
    const recovery = f.run(r, ["stageA"], ...flags).receipt;
    expect(stage(recovery).reused).not.toBe(true);
    expect(f.readiness(r.name).ready).toBe(true);
    refreeze(f);
    f.git(r.dir, "rm", "input.txt");
    r.head = f.commit(r.dir, "remove input");
    assertBlocked("input.txt", ...flags);
    f.makeCandidate(r, "input.txt", "restored input");
    f.run(r, ["stageA"], ...flags);
  } finally {
    f.s.cleanup();
  }
}, 30_000);
