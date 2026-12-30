import { afterAll, beforeAll, expect, test } from "bun:test";
import { releaseCLI } from "../helpers/historical-kit";
import { refusal } from "../helpers/lifecycle-fixture";
import {
  approveWaiver,
  capture,
  configure,
  createWaiver,
  expectWaiver,
  gaps,
  listWaivers,
  readiness,
  ready,
  readyCandidate,
  reason,
  record,
  revoke,
  showsWaiver,
  timeout,
  verification,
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
  "W01 evidence waiver requires precisely one eligible type and a root-session approval",
  () =>
    withEvidence(candidate, (f) => {
      configure(f, ["staging", "smoke"], { sibling: { required_evidence: ["e2e"] } });
      const t = f.open(f.initRepo("service"), "operator-waiver", "push");
      readyCandidate(f, t);
      expect(t.evidence().some((row) => row.receipt.kind === "test")).toBe(false);
      const id = createWaiver(f, t, "staging");
      const pending = expectWaiver(f, t, id, "PENDING");
      expect(pending).toMatchObject({
        task_id: t.id,
        repo: t.repo.name,
        branch: t.repo.branch,
        head: t.repo.head(),
        freeze_seq: t.status().spec.freeze_seq,
        reason,
      });
      gaps(f, t, ["staging", "smoke"]);

      for (const [options, diagnostic] of [
        [[], /--evidence|--stage/i],
        [["--stage", "baseline", "--evidence", "staging"], /--evidence|--stage/i],
        [["--evidence", "e2e"], /e2e|evidence|验收/i],
      ] as const) {
        refusal(
          f.call(
            "ledger",
            "waiver",
            "create",
            "--task",
            t.id,
            "--repo",
            t.repo.name,
            "--sha",
            t.repo.head(),
            "--reason",
            reason,
            ...options,
          ),
          diagnostic,
        );
        expect(listWaivers(f, t)).toEqual([pending]);
      }
      const remainsPending = () => {
        expectWaiver(f, t, id, "PENDING");
        gaps(f, t, ["staging", "smoke"]);
      };
      f.approve(id, "fixture-child");
      remainsPending();
      f.approve(id, "fixture-main", " and continue");
      remainsPending();
      const record = capture(f, t.id, t.repo, "note", "info", "批准 " + id);
      expect(record.code, record.out + record.err).toBe(0);
      remainsPending();

      f.approve(id);
      expectWaiver(f, t, id, "APPROVED");
      gaps(f, t, ["smoke"]);
      showsWaiver(readiness(f, t), id, "staging");
    }),
  timeout,
);

test(
  "W02 approved waiver preserves explicit failure and expires on revocation",
  () =>
    withEvidence(candidate, (f) => {
      const t = f.open(f.initRepo("service"), "waive-current-failure", "push");
      readyCandidate(f, t);
      const original = record(f, t, "staging", "fail");
      gaps(f, t, ["staging"], "failed");
      const missing = f.call("ledger", "readiness", t.id);
      expect(missing.code).toBe(1);
      expect(missing.out).toMatch(
        /Request bw- only before merging into the main branch, final delivery, or task close/,
      );
      expect(missing.out).toMatch(
        /Collect actual evidence for intermediate FAT acceptance and PRs that will remain unmerged/,
      );
      expect(readiness(f, t)).toMatchObject({ baseline_waiver_hint: expect.any(String) });

      for (const skill of ["verify", "ship"]) {
        const installed = f.s.read(`.agents/skills/${skill}/SKILL.md`);
        expect(installed).toMatch(/合并主干、最终交付或关账前.*申请 `bw-`/);
        expect(installed).toMatch(/FAT 中间部署验收和仅提未合并 PR.*实际/);
      }
      const id = approveWaiver(f, t, "staging");
      const binding = { repo: t.repo.name, branch: t.repo.branch, head: t.repo.head(), kind: "staging" };
      expect(ready(f, t).required_evidence).toEqual([
        { ...binding, status: "waived", waiver_id: id, receipt_status: "fail", receipt_seq: original.seq },
      ]);
      expect(t.evidence().filter((row) => row.receipt.kind === "staging")).toEqual([original]);
      revoke(f, id);
      expectWaiver(f, t, id, "REVOKED");
      gaps(f, t, ["staging"], "failed");
      const current = record(f, t, "staging");
      expect(ready(f, t)).not.toHaveProperty("baseline_waiver_hint");
      expect(ready(f, t).required_evidence).toEqual([
        { ...binding, status: "pass", receipt_status: "pass", receipt_seq: current.seq },
      ]);
    }),
  timeout,
);

for (const change of ["HEAD", "HEAD with product changes", "freeze"] as const) {
  test(
    "W02 changing " + change + " makes a prior approval ineffective",
    () =>
      withEvidence(candidate, (f) => {
        const t = f.open(f.initRepo("service"), "waiver-lifecycle", "push");
        const approvedHead = t.repo.head();
        const approvedFreeze = t.status().spec.freeze_seq;
        readyCandidate(f, t);
        const id = approveWaiver(f, t, "staging");
        showsWaiver(ready(f, t), id, "staging");
        if (change !== "freeze") {
          const head = change === "HEAD" ? f.bump(t.repo) : f.bumpProduct(t.repo);
          expect(head).not.toBe(approvedHead);
          expect(t.status().spec.freeze_seq).toBe(approvedFreeze);
          readyCandidate(f, t);
        } else {
          expect(t.amend()).toBeGreaterThan(approvedFreeze);
          expect(t.repo.head()).toBe(approvedHead);
          t.review();
          verifyAfterRefreeze(f, t);
        }
        gaps(f, t, ["staging"]);
        expect(JSON.stringify(readiness(f, t))).not.toContain(id);
        expectWaiver(f, t, id, "APPROVED");
      }),
    timeout,
  );
}

test(
  "W02 approval cannot transfer across task, branch or evidence type",
  () =>
    withEvidence(candidate, (f) => {
      configure(f, ["staging", "smoke"]);
      const main = f.initRepo("service");
      const feature = f.checkout(main, "feature", main.head());
      const t = f.open(feature, "target-waiver-binding", "push");
      const freeze = t.status().spec.freeze_seq;
      const head = feature.head();
      expect(main.head()).toBe(head);

      t.detach(feature);
      const other = f.open(feature, "source-waiver-binding", "push");
      expect(other.status().spec.freeze_seq).toBe(freeze);
      const taskId = approveWaiver(f, other, "staging");
      const source = expectWaiver(f, other, taskId, "APPROVED");
      expect(source).toMatchObject({
        task_id: other.id,
        repo: feature.name,
        branch: feature.branch,
        head,
        freeze_seq: freeze,
      });
      const approval = other.events().find((row) => row.seq === source.approval_seq);
      expect(approval?.seq).toBeGreaterThan(freeze);
      expect(approval?.payload_json).toContain(taskId);
      other.detach(feature);
      t.attach(feature);
      readyCandidate(f, t);
      gaps(f, t, ["staging", "smoke"]);

      t.detach(feature);
      t.attach(main);
      const branchId = approveWaiver(f, t, "staging", main);
      expect(expectWaiver(f, t, branchId, "APPROVED")).toMatchObject({
        task_id: t.id,
        repo: feature.name,
        branch: main.branch,
        head,
        freeze_seq: freeze,
      });
      t.detach(main);
      t.attach(feature);
      // The earlier full verification belongs to the previous attachment.
      expect(readiness(f, t).missing).toContainEqual(expect.stringMatching(/Missing completed verification/));
      readyCandidate(f, t);
      gaps(f, t, ["staging", "smoke"]);

      const kindId = approveWaiver(f, t, "smoke");
      gaps(f, t, ["staging"]);
      const view = readiness(f, t);
      showsWaiver(view, kindId, "smoke");
      for (const id of [taskId, branchId]) expect(JSON.stringify(view)).not.toContain(id);
    }),
  timeout,
);

test(
  "W02 approval for the same branch and SHA in another repository stays scoped to that repository",
  () =>
    withEvidence(candidate, (f) => {
      const repo = f.initRepo("service");
      const sibling = f.siblingClone(repo);
      expect(sibling.head()).toBe(repo.head());
      expect(sibling.branch).toBe(repo.branch);
      const t = f.open(repo, "waiver-repository-binding", "push", [sibling]);
      readyCandidate(f, t);
      readyCandidate(f, t, sibling);
      const id = approveWaiver(f, t, "staging", sibling);
      expect(expectWaiver(f, t, id, "APPROVED")).toMatchObject({
        task_id: t.id,
        repo: sibling.name,
        branch: repo.branch,
        head: repo.head(),
        freeze_seq: t.status().spec.freeze_seq,
      });
      gaps(f, t, [], "missing", sibling);
      showsWaiver(readiness(f, t, sibling), id, "staging");
      gaps(f, t, ["staging"]);
      expect(JSON.stringify(readiness(f, t, repo))).not.toContain(id);
    }),
  timeout,
);

test(
  "W03 required evidence and automated-stage waivers hold independent prerequisites",
  () =>
    withEvidence(candidate, (f) => {
      f.configure({ endpoint: "push", failFast: true });
      configure(f, ["staging"]);
      const t = f.open(f.initRepo("service"), "independent-waivers", "push");
      t.review();
      const evidenceId = approveWaiver(f, t, "staging");
      const stage = () =>
        f.call(
          "ledger",
          "waiver",
          "create",
          "--task",
          t.id,
          "--repo",
          t.repo.name,
          "--sha",
          t.repo.head(),
          "--stage",
          "baseline",
          "--reason",
          reason,
        );
      refusal(stage(), /failure|failed|失败/i);
      expect(listWaivers(f, t)).toHaveLength(1);
      const raw = t.verify();
      refusal(raw, /baseline/i);
      expect(JSON.parse(raw.out).results).toMatchObject([
        { stage: "compile", exit_code: 0 },
        { stage: "baseline", exit_code: 19 },
      ]);

      const onlyEvidence = readiness(f, t);
      expect(onlyEvidence.ready).toBe(false);
      expect(onlyEvidence.missing.join("\n")).toMatch(verification);
      showsWaiver(onlyEvidence, evidenceId, "staging");
      const stageRun = stage();
      expect(stageRun.code, stageRun.out + stageRun.err).toBe(0);
      const stageId = JSON.parse(stageRun.out).waiver_id;
      f.approve(stageId);
      expectWaiver(f, t, stageId, "APPROVED");
      expect(readiness(f, t).missing.join("\n")).toMatch(/integration|完整验证|verification/i);

      const continued = t.verify();
      expect(JSON.parse(continued.out).results).toMatchObject([
        { stage: "compile", exit_code: 0 },
        { stage: "baseline", exit_code: 19, waiver_id: stageId },
        { stage: "integration", exit_code: 0 },
      ]);
      const noTargeted = readiness(f, t);
      expect(noTargeted.ready).toBe(false);
      expect(noTargeted.missing.join("\n")).toMatch(/targeted|专项|kind test/i);
      const targeted = t.targeted();
      expect(targeted.code, targeted.out + targeted.err).toBe(0);
      const qualified = ready(f, t);
      showsWaiver(qualified, evidenceId, "staging");
      showsWaiver(qualified, stageId, "baseline");

      revoke(f, evidenceId);
      gaps(f, t, ["staging"]);
      const environmentMissing = readiness(f, t);
      expectWaiver(f, t, stageId, "APPROVED");
      const persisted = t.evidence().findLast((row) => row.receipt.kind === "verify");
      expect(persisted?.receipt.meta.stages.at(-1)).toMatchObject({ stage: "integration", exit_code: 0 });
      expect(persisted?.receipt.meta.stages[1]).toMatchObject({
        stage: "baseline",
        exit_code: 19,
        waiver_id: stageId,
      });
      expect(JSON.stringify(environmentMissing)).not.toContain(evidenceId);
    }),
  timeout,
);

test(
  "T01 close with an approved required-evidence waiver preserves its receipt and passes",
  () =>
    withEvidence(candidate, (f) => {
      const repo = f.initRepo("service");
      const t = f.open(repo, "waived-close", "push");
      readyCandidate(f, t);
      const original = record(f, t, "staging", "fail");
      const waiver = approveWaiver(f, t, "staging");
      const head = repo.head();
      const freeze = t.status().spec.freeze_seq;
      repo.git("push", "origin", repo.branch);
      f.ledger("push-sync", t.id, "--repo", repo.name, "--branch", repo.branch);
      const result = t.close();
      expect(result.code, result.out + result.err).toBe(0);
      const [event] = t.events().filter((event) => event.event_type === "TASK_CLOSED");
      const pass = { state: "pass", missing: [] };
      expect(JSON.parse(event.payload_json)).toMatchObject({
        evidence_waivers: [
          {
            repo: repo.name,
            branch: repo.branch,
            head,
            kind: "staging",
            status: "waived",
            waiver_id: waiver,
            receipt_status: "fail",
            receipt_seq: original.seq,
          },
        ],
        gate_snapshot: {
          readiness: pass,
          attachments: [
            {
              repo: repo.name,
              branch: repo.branch,
              head_sha: head,
              freeze_seq: freeze,
              readiness: pass,
              stages: { spec: pass, review: pass, verify: pass, ship: pass },
            },
          ],
        },
      });
      expect(t.evidence()).toContainEqual(original);
      expect(f.ledger("verify", "--task", t.id, "--json")).toMatchObject({ ok: true });
    }),
  timeout,
);
