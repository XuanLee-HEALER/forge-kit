import { realpathSync } from "node:fs";
import { canonicalRepoPath, type ReviewRole } from "../workbench/config";
import type { WaiverReceipt } from "./baseline-waivers";
import { childReadinessGaps } from "./children";
import { currentTaskCheckout, resolveTaskCheckout } from "./checkout";
import { hasLocalPushCommit, hasPushReceipt, pushBranchHead } from "./push-receipt";
import type { TaskReader } from "./queries";
import { checkReadiness, requiresProductionCi, type RequiredEvidenceResult } from "./readiness";
import { getSpecState } from "./spec";
import type { TaskRepoRecord } from "./types";

/** Preserve live checkout readiness, allowing a matching push receipt to cover an unregistered checkout. */
export function readinessCheckout(ledger: TaskReader, row: TaskRepoRecord, endpoint: string) {
  const root = ledger.workbenchRoot;
  if (endpoint !== "push") return { ...currentTaskCheckout(root, row), registered: true, branchExists: true };
  const { dir: resolvedDir, registered } = resolveTaskCheckout(root, row);
  if (registered) return { ...currentTaskCheckout(root, row), registered, branchExists: true };
  const dir = realpathSync(resolvedDir);
  const { repo, branch } = row;
  const live = pushBranchHead(dir, branch);
  const head = live ?? row.head_sha;
  if (!head || (!live && !hasLocalPushCommit(dir, head)) || !hasPushReceipt(ledger, row, head, dir))
    throw new Error(
      "Missing or changed attached checkout for " +
        repo +
        ":" +
        branch +
        " (requires a matching push-sync receipt)",
    );
  return { dir, head, repo, branch, registered, branchExists: live !== null };
}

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
      const required_evidence: RequiredEvidenceResult[] = [];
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
            const check = checkReadiness(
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
        required_evidence,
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
    for (const gap of report.missing) console.log("- " + gap);
  }
  if (!report.ready) process.exitCode = 1;
}
