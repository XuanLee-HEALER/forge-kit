import { afterAll, beforeAll, expect, test } from "bun:test";
import { resolveInstance, resolveVerificationForRepo } from "../../src/workbench/instance";
import { releaseCLI } from "../helpers/historical-kit";
import { refusal, success, withLifecycle } from "../helpers/lifecycle-fixture";
import {
  approveWaiver,
  capture,
  configure,
  gaps,
  readiness,
  ready,
  readyCandidate,
  record,
  showsWaiver,
  timeout,
  verification,
  verify,
  verifyAfterRefreeze,
  withEvidence,
} from "../helpers/evidence-fixture";
import { sandbox } from "../helpers/sandbox";

const bundle = sandbox();
let candidate: string;
beforeAll(() => {
  candidate = releaseCLI(bundle);
});
afterAll(() => bundle.cleanup());

test(
  "E01 defaults preserve closure and required evidence is independently inherited, replaced and cleared",
  () =>
    withLifecycle(candidate, (f) => {
      f.configure({ passes: true });
      const a = f.initRepo("service");
      const b = f.siblingClone(a);
      const c = f.initRepo("third");
      configure(f, undefined, {}, [a.name, b.name, c.name]);
      const resolved = () => resolveInstance(f.s.work);
      for (const repo of [a, b, c])
        expect(resolveVerificationForRepo(resolved(), repo.name).required_evidence).toEqual([]);
      const legacy = f.open(a, "no-required-evidence", "prod");
      readyCandidate(f, legacy);
      a.git("tag", "v1.2.3", a.head());
      a.git("push", "origin", "refs/tags/v1.2.3");
      expect(f.s.git(f.bare, "rev-parse", "refs/tags/v1.2.3").trim()).toBe(a.head());
      record(f, legacy, "prod");
      ready(f, legacy);
      expect(success(legacy.close()).task.status).toBe("CLOSED");

      configure(
        f,
        ["staging", "smoke"],
        { [b.name]: { required_evidence: ["e2e"] }, [c.name]: { required_evidence: [] } },
        [a.name, b.name, c.name],
      );
      const matrix = [
        [a, ["staging", "smoke"]],
        [b, ["e2e"]],
        [c, []],
      ] as const;
      for (const [repo, expected] of matrix) {
        expect(resolveVerificationForRepo(resolved(), repo.name).required_evidence).toEqual([...expected]);
      }
      expect(f.json("instance", "list", "--json")).toContainEqual(
        expect.objectContaining({
          kind: "verification",
          value: expect.objectContaining({
            required_evidence: ["staging", "smoke"],
            repos: {
              [b.name]: expect.objectContaining({ required_evidence: ["e2e"] }),
              [c.name]: expect.objectContaining({ required_evidence: [] }),
            },
          }),
        }),
      );
      const t = f.open(a, "per-repo-evidence", "local", [b, c]);
      for (const [repo, expected] of matrix) {
        readyCandidate(f, t, repo);
        gaps(f, t, [...expected], "missing", repo);
      }
    }),
  timeout,
);

test(
  "E02 evidence values are validated at both levels and preserve attestation provenance",
  () =>
    withEvidence(candidate, (f) => {
      const accepted = ["fat", "staging", "smoke", "e2e", "A2_env-1", "7"];
      configure(f, accepted);
      expect(f.json("instance", "list", "--json")).toContainEqual(
        expect.objectContaining({
          kind: "verification",
          value: expect.objectContaining({ required_evidence: accepted }),
        }),
      );
      const rejects: [unknown, RegExp][] = [
        ["smoke", /list|array|数组/i],
        [42, /list|array|数组/i],
        [null, /list|array|null|数组/i],
        [[null], /\[0\]|null/i],
        [[4], /\[0\]|\b4\b/i],
        [[""], /\[0\]|empty|空/i],
        [[" "], /\[0\]|空|whitespace/i],
        [["bad value"], /\[0\]|bad value/i],
        [[" leading"], /\[0\]|leading/i],
        [["_illegal"], /\[0\]|_illegal/i],
        [["line.dot"], /\[0\]|line\.dot/i],
        [["e2e", "e2e"], /e2e|\[1\]/i],
        ...[
          "verify",
          "lint",
          "test",
          "build",
          "hurl",
          "review",
          "review_selection",
          "pr",
          "prod",
          "note",
        ].map((kind) => [[kind], new RegExp(`\\b${kind}\\b|\\[0\\]`, "i")] as [unknown, RegExp]),
      ];
      for (const [value, issue] of rejects) {
        configure(f, value);
        const result = f.call("instance", "list", "--json");
        refusal(result, /extensions\.verification\.required_evidence/);
        expect(result.out + result.err).toMatch(issue);
      }
      configure(f, [], { service: { required_evidence: [false] } });
      const badOverride = f.call("instance", "list", "--json");
      refusal(badOverride, /extensions\.verification\.repos\.service\.required_evidence/);
      expect(badOverride.out + badOverride.err).toMatch(/\[0\]|false/i);

      configure(f, ["staging", "e2e"]);
      const repo = f.initRepo("service");
      const t = f.open(repo, "manual-provenance", "push");
      record(f, t, "staging");
      record(f, t, "e2e", "fail");
      record(f, t, "e2e");
      const manual = record(f, t, "verify");
      const original = t.evidence();
      refusal(capture(f, t.id, repo, "review"), /review-record|review|评审/i);
      refusal(capture(f, t.id, repo, "not_configured"), /not_configured|manual|evidence|验收/i);
      expect(t.evidence()).toEqual(original);
      t.review();
      expect(f.ledger("reviews", t.id)).toContainEqual(
        expect.objectContaining({ kind: "review", status: "pass", source: "subagent" }),
      );
      const before = readiness(f, t);
      expect(before.ready).toBe(false);
      expect(before.missing).toHaveLength(1);
      expect(before.missing[0]).toMatch(verification);
      verify(f, t);
      ready(f, t);
      expect(t.evidence()).toContainEqual(manual);
    }),
  timeout,
);

test(
  "E03 latest current evidence decides readiness and a printed registration command binds the candidate",
  () =>
    withEvidence(candidate, (f) => {
      configure(f, ["staging", "smoke"]);
      const repo = f.initRepo("service");
      const t = f.open(repo, "receipt-history", "push");
      readyCandidate(f, t);
      const binding = { repo: repo.name, branch: repo.branch, head: repo.head() };
      expect(readiness(f, t).required_evidence).toEqual([
        { ...binding, kind: "staging", status: "missing" },
        { ...binding, kind: "smoke", status: "missing" },
      ]);
      const [suggestion] = gaps(f, t, ["staging", "smoke"]);
      // Supply the observation as an argv item if a diagnostic uses a placeholder for the summary.
      const summaryFlag = suggestion.indexOf("--summary");
      if (summaryFlag === -1) suggestion.push("--summary", "Staging attested from printed command");
      else suggestion[summaryFlag + 1] = "Staging attested from printed command";
      const receipt = f.json(...suggestion);
      expect(t.evidence().find((row) => row.seq === receipt.seq)).toMatchObject({
        task_id: t.id,
        repo: repo.name,
        branch: repo.branch,
        sha: repo.head(),
        receipt: {
          kind: "staging",
          status: "pass",
          source: "manual",
          summary: "Staging attested from printed command",
        },
      });
      gaps(f, t, ["smoke"]);
      const smoke = record(f, t, "smoke");
      ready(f, t);
      const stagingFailure = record(f, t, "staging", "fail");
      gaps(f, t, ["staging"], "failed");
      expect(readiness(f, t).required_evidence).toEqual([
        {
          ...binding,
          kind: "staging",
          status: "fail",
          receipt_status: "fail",
          receipt_seq: stagingFailure.seq,
        },
        { ...binding, kind: "smoke", status: "pass", receipt_status: "pass", receipt_seq: smoke.seq },
      ]);
      const stagingPass = record(f, t, "staging");
      expect(ready(f, t).required_evidence).toContainEqual({
        ...binding,
        kind: "staging",
        status: "pass",
        receipt_status: "pass",
        receipt_seq: stagingPass.seq,
      });
    }),
  timeout,
);

test(
  "E04 pre-freeze and prior-cycle acceptance cannot satisfy the same HEAD",
  () =>
    withEvidence(candidate, (f) => {
      const repo = f.initRepo("service");
      const id = "before-freeze";
      const t = f.open(repo, id, "push", [], () => success(capture(f, id, repo, "staging")));
      expect(t.evidence()[0].seq).toBeLessThan(t.status().spec.freeze_seq);
      readyCandidate(f, t);
      gaps(f, t, ["staging"]);
      const old = record(f, t, "staging");
      ready(f, t);
      const head = repo.head();
      const nextFreeze = t.amend();
      expect(repo.head()).toBe(head);
      expect(old.seq).toBeLessThan(nextFreeze);
      t.review();
      verifyAfterRefreeze(f, t);
      gaps(f, t, ["staging"]);
      record(f, t, "staging");
      ready(f, t);
    }),
  timeout,
);

test(
  "E04 receipt binding isolates another task, repository, branch and SHA in one frozen period",
  () =>
    withEvidence(candidate, (f) => {
      const main = f.initRepo("service");
      const feature = f.checkout(main, "feature", main.head());
      const t = f.open(feature, "target-receipt-binding", "push", [main]);
      const freeze = t.status().spec.freeze_seq;
      const previous = record(f, t, "staging");
      expect(previous.seq).toBeGreaterThan(freeze);
      const h2 = f.bump(feature);
      expect(previous.sha).not.toBe(h2);
      main.git("merge", "--ff-only", "feature");
      expect(main.head()).toBe(feature.head());
      const branchReceipt = record(f, t, "staging", "pass", main);
      expect(branchReceipt.seq).toBeGreaterThan(freeze);
      t.detach(main);

      const sibling = f.siblingClone(feature);
      expect(sibling.head()).toBe(h2);
      t.attach(sibling);
      const siblingReceipt = record(f, t, "staging", "pass", sibling);
      expect(siblingReceipt).toMatchObject({ sha: h2, branch: feature.branch });
      expect(siblingReceipt.seq).toBeGreaterThan(freeze);
      t.detach(sibling);

      t.detach(feature);
      const other = f.open(feature, "source-receipt-binding", "push");
      // Sequences are local to a task. Give the source receipt a larger numeric sequence.
      f.ledger("decide", other.id, "--key", "fixture", "--summary", "Unrelated fixture decision");
      const wrongTask = record(f, other, "staging");
      expect(wrongTask.seq).toBeGreaterThan(freeze);
      expect(wrongTask).toMatchObject({ repo: feature.name, branch: feature.branch, sha: h2 });
      other.detach(feature);
      t.attach(feature);
      readyCandidate(f, t);
      gaps(f, t, ["staging"]);
      record(f, t, "staging");
      ready(f, t);
    }),
  timeout,
);

test(
  "E04 a legacy smoke receipt with an empty repository cannot attest the root repository",
  () =>
    withEvidence(candidate, (f) => {
      configure(f, ["smoke"], {}, ["."]);
      const repo = f.initRepo(".");
      const t = f.open(repo, "explicit-root-evidence", "push");
      readyCandidate(f, t);

      const legacy = { ...repo, name: "" };
      const receipt = success(capture(f, t.id, legacy, "smoke"));
      expect(t.evidence().find((row) => row.seq === receipt.seq)).toMatchObject({
        repo: "",
        branch: repo.branch,
        sha: repo.head(),
        receipt: { kind: "smoke", source: "manual", status: "pass" },
      });
      expect(receipt.seq).toBeGreaterThan(t.status().spec.freeze_seq);
      gaps(f, t, ["smoke"]);

      const rootReceipt = record(f, t, "smoke");
      const root = { repo: ".", branch: repo.branch, head: repo.head(), kind: "smoke" };
      expect(ready(f, t).required_evidence).toEqual([
        { ...root, status: "pass", receipt_status: "pass", receipt_seq: rootReceipt.seq },
      ]);

      const late = success(capture(f, t.id, legacy, "smoke", "fail"));
      expect(late.seq).toBeGreaterThan(rootReceipt.seq);
      expect(ready(f, t).required_evidence).toEqual([
        { ...root, status: "pass", receipt_status: "pass", receipt_seq: rootReceipt.seq },
      ]);
    }),
  timeout,
);

test(
  "E05 one current FAT pass meets both gates and a supported amendment preserves its floor",
  () =>
    withEvidence(candidate, (f) => {
      f.configure({ passes: true, endpoint: "fat" });
      configure(f, ["fat", "staging"]);
      const repo = f.initRepo("service");
      const id = "fat-pass-reused";
      const t = f.open(repo, id, "fat", [], () => success(capture(f, id, repo, "fat")));
      readyCandidate(f, t);
      const old = t.evidence().find((row) => row.receipt.kind === "fat")!;
      expect(old.seq).toBeLessThan(t.status().spec.evidence_floor_seq.fat);
      record(f, t, "staging");
      gaps(f, t, ["fat"]);
      const current = record(f, t, "fat");
      expect(
        t
          .evidence()
          .filter((row) => row.receipt.kind === "fat" && row.seq >= t.status().spec.evidence_floor_seq.fat),
      ).toEqual([current]);
      ready(f, t);
      expect(success(t.close()).task.status).toBe("CLOSED");

      const preserved = f.open(repo, "fat-floor-preserved", "fat");
      readyCandidate(f, preserved);
      const pass = record(f, preserved, "fat");
      record(f, preserved, "staging");
      const originalFloor = preserved.status().spec.evidence_floor_seq.fat;
      ready(f, preserved);
      const freeze = preserved.amend();
      expect(freeze).toBeGreaterThan(pass.seq);
      expect(preserved.status().spec.evidence_floor_seq.fat).toBe(originalFloor);
      preserved.review();
      verifyAfterRefreeze(f, preserved);
      gaps(f, preserved, ["staging"]);
      record(f, preserved, "staging");
      ready(f, preserved);
      expect(success(preserved.close()).task.status).toBe("CLOSED");
    }),
  timeout,
);

test(
  "E05 a FAT validation waiver cannot attest the FAT delivery endpoint",
  () =>
    withEvidence(candidate, (f) => {
      f.configure({ passes: true, endpoint: "fat" });
      configure(f, ["fat", "staging"]);
      const t = f.open(f.initRepo("service"), "waive-fat-validation", "fat");
      readyCandidate(f, t);
      record(f, t, "staging");
      const id = approveWaiver(f, t, "fat");
      showsWaiver(ready(f, t), id, "fat");
      refusal(t.close(), /fat|交付/i);
      expect(t.status().task.status).toBe("OPEN");
      expect(t.evidence().filter((row) => row.receipt.kind === "fat")).toEqual([]);
    }),
  timeout,
);
