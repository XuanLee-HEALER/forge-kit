import { diffAdvisory, type DiffAdvisory } from "../../git/diff-advisory";
import { canonicalRepoPath, type ReviewRole } from "../../workbench/config";
import { readTaskReviewWaivers, type BoundReviewWaiver } from "../../ledger/review-facts/risk-waivers-read";
import type { WaiverReceipt } from "../../ledger/review/baseline-waivers";
import {
  advancementText,
  type EvidenceAdvancement,
  type EvidenceMeasurement,
} from "../../ledger/advancement-facts/projection";
import { childReadinessGaps } from "../../ledger/child-facts/children";
import type { TaskReader } from "../../ledger/task-queries/queries";
import { inspectReadiness, requiresProductionCi } from "../../ledger/readiness/readiness";
import { verificationHint } from "../../ledger/readiness/verification-hint";
import type { RequiredEvidenceResult } from "../../ledger/readiness/readiness-gaps";
import { resolveVerificationForRepo } from "../../workbench/instance";
import { getSpecState } from "../../ledger/spec/spec-state";

import { evidenceSourceText, type EvidenceSourceRecord } from "../../ledger/readiness/evidence-sources";
import { readinessCheckout } from "../../ledger/readiness/readiness-checkout";

const baselineWaiverHint =
  "Request bw- only before merging into the main branch, final delivery, or task close. Collect actual evidence for intermediate FAT acceptance and PRs that will remain unmerged.";

/** Report readiness from a read transaction and signal failure through the CLI exit code. */
export function readinessCli(
  ledger: TaskReader,
  task_id: string | undefined,
  values: { repo?: string; json?: boolean },
) {
  if (task_id === undefined || values.repo === "")
    throw new Error("Usage: forge ledger readiness <task_id> [--repo <repo>] [--json]");
  const root = ledger.workbenchRoot;
  const repo = values.repo === undefined ? undefined : canonicalRepoPath(root, values.repo);
  const report = ledger.db
    .transaction(() => {
      const task = ledger.getTask(task_id);
      const endpoint = task?.endpoint ?? null;
      const freeze_seq = task ? getSpecState(ledger, task_id, { metadataOnly: true }).freeze_seq : null;
      const childGaps = new Set(task ? childReadinessGaps(ledger, task_id) : []);
      const missing = [...childGaps];
      const bindings: { repo: string; branch: string; head: string; required_review_roles?: ReviewRole[] }[] =
        [];
      const baseline_waivers: WaiverReceipt[] = [];
      const review_waivers: BoundReviewWaiver[] = task
        ? readTaskReviewWaivers(ledger, task_id).filter(
            (waiver) => repo === undefined || repo === waiver.repo,
          )
        : [];
      const required_evidence: RequiredEvidenceResult[] = [];
      const evidence_advancements: EvidenceAdvancement[] = [];
      const evidence_measurements: EvidenceMeasurement[] = [];
      const evidence_sources: EvidenceSourceRecord[] = [];
      let showBaselineWaiverHint = false;
      const advisories: DiffAdvisory[] = [];
      const verification_hints: (ReturnType<typeof verificationHint> & { verification_profile?: string })[] =
        [];
      if (!task) missing.push("Task not found: " + task_id);
      else if (task.status !== "OPEN")
        missing.push("Delivery readiness requires an OPEN task. Current status is " + task.status);
      else {
        const repos = ledger.getTaskRepos(task_id).filter((row) => repo === undefined || row.repo === repo);
        if (!repos.length)
          missing.push(
            repo === undefined ? "Task has no attached repositories" : "Repository is not attached: " + repo,
          );
        const requireDeploymentCi = requiresProductionCi(root, task.endpoint);
        for (const row of repos) {
          const label = row.repo + ":" + row.branch;
          try {
            const candidate = readinessCheckout(ledger, row, task.endpoint);
            const { dir, head, repo, branch, branchExists } = candidate;
            const {
              result: check,
              context,
              hasFullReceipt,
              defaultHasFullReceipt,
              hasWaivableVerificationFailure,
            } = inspectReadiness(
              ledger,
              {
                task_id,
                repo,
                branch,
                head_sha: head,
                checkoutDir: dir,
                postPush: !candidate.registered,
                checkEndpoint: false,
                requireDeploymentCi,
              },
              false,
            );
            const current = readinessCheckout(ledger, row, task.endpoint);
            if (
              current.head !== head ||
              current.dir !== dir ||
              current.registered !== candidate.registered ||
              current.branchExists !== branchExists
            )
              throw new Error("Attached checkout changed during readiness check");
            bindings.push({ repo, branch, head, required_review_roles: check.required_review_roles });
            missing.push(
              ...check.missing
                .filter((message) => !childGaps.has(message))
                .map((message) => label + " · " + message),
            );
            baseline_waivers.push(...check.baseline_waivers);
            required_evidence.push(...check.required_evidence);
            if (check.evidence_advancements) evidence_advancements.push(...check.evidence_advancements);
            if (check.evidence_measurements) evidence_measurements.push(...check.evidence_measurements);
            if (check.evidence_sources) evidence_sources.push(...check.evidence_sources);
            const verification = context?.verification;
            showBaselineWaiverHint ||=
              context?.specState.state === "FROZEN" &&
              !context.specState.drift_detected &&
              (hasWaivableVerificationFailure ||
                check.required_evidence.some(({ status }) => status === "missing" || status === "fail"));
            if (values.json && verification) {
              const profiles = "required_profiles" in check ? (check.required_profiles ?? []) : [];
              if (!defaultHasFullReceipt || (!profiles.length && !hasFullReceipt))
                verification_hints.push(verificationHint(repo, verification, dir, row.base_sha, head));
              if (context?.instance)
                for (const { profile, status } of profiles) {
                  if (status === "pass") continue;
                  const settings = resolveVerificationForRepo(context.instance, repo, profile);
                  verification_hints.push({
                    ...verificationHint(repo, settings, dir, row.base_sha, head),
                    verification_profile: profile,
                  });
                }
            }
            if (values.json) {
              const advisory = diffAdvisory(repo, dir, row.base_sha, head);
              if (advisory) advisories.push(advisory);
            }
          } catch (error) {
            missing.push(label + " · " + (error instanceof Error ? error.message : String(error)));
          }
        }
      }
      return {
        task_id,
        endpoint,
        freeze_seq,
        ready: missing.length === 0,
        missing,
        bindings,
        baseline_waivers,
        review_waivers,
        required_evidence,
        verification_hints,
        ...(showBaselineWaiverHint && { baseline_waiver_hint: baselineWaiverHint }),
        ...(evidence_advancements.length > 0 && { evidence_advancements }),
        ...(evidence_measurements.length > 0 && { evidence_measurements }),
        ...(evidence_sources.length > 0 && { evidence_sources }),
        ...(advisories.length > 0 && { advisories }),
      };
    })
    .deferred();
  if (values.json) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(report.task_id + (report.ready ? " · READY" : " · NOT READY"));
    if (report.endpoint)
      console.log("Endpoint " + report.endpoint + " · freeze " + (report.freeze_seq ?? "none"));
    for (const binding of report.bindings)
      console.log(binding.repo + ":" + binding.branch + " @ " + binding.head);
    for (const waiver of report.review_waivers)
      console.log(
        `${waiver.waiver_id} · ${waiver.disposition} · ${waiver.risk} · ${waiver.repo}:${waiver.branch} · #${waiver.review_seq} · ${waiver.role} · ${waiver.reason} · revisit: ${waiver.revisit} · approved #${waiver.approval_seq}`,
      );
    for (const waiver of report.baseline_waivers)
      console.log(waiver.waiver_id + " · " + waiver.stage_id + " · " + waiver.repo + " @ " + waiver.head);
    for (const evidence of report.required_evidence)
      if (evidence.waiver_id)
        console.log(
          evidence.waiver_id +
            " · " +
            evidence.kind +
            " · " +
            evidence.repo +
            ":" +
            evidence.branch +
            " @ " +
            evidence.head,
        );
    for (const { seq, kind, repo, branch, sha, status } of report.evidence_measurements ?? [])
      console.log(`Measured #${seq} ${kind} · ${repo}:${branch} @ ${sha} · ${status}`);
    for (const record of report.evidence_advancements ?? []) console.log(advancementText(record));
    // Keep the ordinary verification report terse while disclosing inherited and required evidence.
    for (const record of report.evidence_sources ?? [])
      if (record.kind !== "verify" || record.source !== "direct") console.log(evidenceSourceText(record));
    for (const gap of report.missing) console.log("- " + gap);
    if (report.baseline_waiver_hint) console.log(report.baseline_waiver_hint);
  }
  if (!report.ready) process.exitCode = 1;
}
