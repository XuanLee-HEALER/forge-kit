import { withSpecReadScope } from "../spec/spec-read-scope";
import { existsSync } from "node:fs";
import { isOid, runGit } from "../../git/git";
import { hasLocalPushCommit, pushBranchHead } from "../../git/push-refs";
import { resolveVerificationForRepo } from "../../workbench/instance";
import { installedInstance } from "../../workflow/workflow-config";
import { prRemoteRefs, reachableFromRefs, resolveTaskCheckout } from "../task-checkout/checkout";
import { childHistoryGap } from "../child-facts/child-history";
import type { TaskReader } from "../task-queries/queries";
import type { GateSnapshotAttachment } from "../readiness/gate-snapshot";
import {
  inspectedSnapshotAttachment,
  type ReadinessInspection,
  snapshotSpec,
  uncheckedSnapshotAttachment,
} from "../readiness/gate-snapshot-capture";
import { hasPushReceipt } from "../readiness/push-receipt";
import { inspectReadiness } from "../readiness/readiness";
import type { ReadinessParams } from "../readiness/readiness-context";
import { checkBlockers, type Gaps, type RequiredEvidenceResult } from "../readiness/readiness-gaps";
import type { WaiverReceipt } from "../review-facts/baseline-waivers-read";
import { phaseEnabled } from "../phase/phase-enabled";
import { investigationFinalVerificationGap, missingFinalVerification } from "../phase/final-verification";
import { getSpecState } from "../spec/spec-state";
import { isRolloutEndpoint, usesV05, type TaskRecord, type TaskRepoRecord } from "../base/types";
import { deploymentStages } from "../release-checks/release-inspection";

const unsafeCheckout = "The attached checkout or its locked inputs could not be verified safely.";
const noBranch = "The attached branch could not be resolved and no admissible delivery candidate was found.";
const noHead = "No usable commit is available in the attached checkout.";

type Candidate =
  | { head: string; checkoutDir: string | undefined; removedBranch: boolean }
  | { rejection: string; reason: string };

type CloseInspection =
  | { head: string; inspection: ReadinessInspection; missing: string[]; scopedLocks: boolean }
  | { head: string | null; inspection: null; missing: string[]; reason: string };

/** Retain the original readiness candidate rules for an attached branch that no longer resolves. */
function deliveredCandidate(ledger: TaskReader, task: TaskRecord, row: TaskRepoRecord, dir: string) {
  const remoteRefs =
    task.endpoint === "fat"
      ? ["refs/remotes/origin/fat"]
      : task.endpoint === "pr"
        ? prRemoteRefs(dir, row.branch)
        : isRolloutEndpoint(task.endpoint)
          ? ["refs/remotes/origin/main", "refs/remotes/origin/master"]
          : [];
  // A deployment observer witnesses an exact artifact version independently of any Git ref.
  const observedDeployment =
    isRolloutEndpoint(task.endpoint) &&
    usesV05(ledger, task.task_id) &&
    deploymentStages(installedInstance(ledger.workbenchRoot), task.endpoint).length > 0 &&
    row.head_sha &&
    isOid(row.head_sha) &&
    runGit(dir, ["--no-replace-objects", "cat-file", "-e", row.head_sha + "^{commit}"]).code === 0;
  const observedPush =
    task.endpoint === "push" &&
    row.head_sha &&
    hasPushReceipt(ledger, row, row.head_sha, dir) &&
    pushBranchHead(dir, row.branch) === null &&
    hasLocalPushCommit(dir, row.head_sha);
  return row.head_sha &&
    (observedPush || observedDeployment || reachableFromRefs(dir, row.head_sha, remoteRefs))
    ? row.head_sha
    : null;
}

/** Resolve the revision used for close. Force capture requires an available local commit before using evidence. */
function candidateForClose(
  ledger: TaskReader,
  task: TaskRecord,
  row: TaskRepoRecord,
  force: boolean,
): Candidate {
  const { dir, registered } = resolveTaskCheckout(ledger.workbenchRoot, row, true);
  if (existsSync(dir)) {
    const live = runGit(dir, ["rev-parse", "--verify", `refs/heads/${row.branch}`], 3000);
    const head = live.stdout.trim();
    if (live.code === 0 && head) {
      if (force && !hasLocalPushCommit(dir, head)) return { reason: noHead, rejection: noHead };
      return { head, checkoutDir: registered ? dir : undefined, removedBranch: false };
    }
    const delivered = deliveredCandidate(ledger, task, row, dir);
    if (delivered) {
      if (force && !hasLocalPushCommit(dir, delivered)) return { reason: noHead, rejection: noHead };
      return { head: delivered, checkoutDir: undefined, removedBranch: true };
    }
    return {
      reason: noBranch,
      rejection: `${row.repo}:${row.branch} live branch refs/heads/${row.branch} could not be resolved on disk (if renamed/abandoned, run 'forge ledger detach ${task.task_id} --repo ${row.repo} --branch ${row.branch}')`,
    };
  }
  if (force || !row.head_sha)
    return { reason: noHead, rejection: `${row.repo}:${row.branch} has no recorded head_sha` };
  return { head: row.head_sha, checkoutDir: registered ? dir : undefined, removedBranch: false };
}

/** Keep checkout resolution and inspection failures local during a force close. */
function inspectAttachment(
  ledger: TaskReader,
  task: TaskRecord,
  row: TaskRepoRecord,
  force: boolean,
): CloseInspection {
  let head: string | null = null;
  try {
    const candidate = candidateForClose(ledger, task, row, force);
    if ("rejection" in candidate)
      return { head, inspection: null, missing: [candidate.rejection], reason: candidate.reason };
    head = candidate.head;
    const params: ReadinessParams = {
      task_id: task.task_id,
      repo: row.repo,
      branch: row.branch,
      head_sha: head,
      ...(!candidate.removedBranch && { checkoutDir: candidate.checkoutDir }),
      checkEndpoint: true,
    };
    const { inspection, scopedLocks } = inspectCloseCandidate(ledger, params, force);
    const rejectedDelivery = candidate.removedBranch && !inspection.result.ready;
    const missing = rejectedDelivery
      ? [
          `${row.repo}:${row.branch} live branch refs/heads/${row.branch} could not be resolved on disk (and recorded ${head.slice(0, 8)} lacks full evidence; detach obsolete branch with 'forge ledger detach' if abandoned)`,
          ...inspection.result.missing,
        ]
      : inspection.result.missing;
    return inspection.context
      ? { head, inspection, missing, scopedLocks }
      : { head, inspection: null, missing, reason: unsafeCheckout };
  } catch (error) {
    if (!force) throw error;
    return { head, inspection: null, missing: [], reason: unsafeCheckout };
  }
}

/** Fall back to scoped lock checks only when a forced close cannot complete the ordinary inspection. */
function inspectCloseCandidate(ledger: TaskReader, params: ReadinessParams, force: boolean) {
  try {
    return { inspection: inspectReadiness(ledger, params, true), scopedLocks: false };
  } catch (error) {
    if (!force) throw error;
    return {
      inspection: inspectReadiness(ledger, { ...params, specLockScope: "attachment" }, true),
      scopedLocks: true,
    };
  }
}

/** Read remaining attachment identities without checkout normalization when no approval depends on them. */
function storedAttachments(ledger: TaskReader, taskId: string) {
  return ledger.db
    .query<TaskRepoRecord, [string]>("SELECT * FROM task_repos WHERE task_id=? ORDER BY attached_at,rowid")
    .all(taskId);
}

/** Recover explicit FAT applicability independently of a missing checkout or unreadable receipt. */
function requiresFat(ledger: TaskReader, row: TaskRepoRecord) {
  try {
    const instance = installedInstance(ledger.workbenchRoot);
    return !!instance && resolveVerificationForRepo(instance, row.repo).required_evidence.includes("fat");
  } catch {
    return false;
  }
}

/** Reuse the close authorization decision for regular closes and collect best-effort observations for forced ones. */
export function checkCloseReadiness(ledger: TaskReader, task: TaskRecord, force: boolean) {
  return withSpecReadScope(() => closeReadinessSnapshot(ledger, task, force));
}

function closeReadinessSnapshot(ledger: TaskReader, task: TaskRecord, force: boolean) {
  const investigation = task.endpoint === "investigation";
  const phased = phaseEnabled(ledger, task.task_id);
  const baselineWaivers: WaiverReceipt[] = [];
  const evidenceWaivers: RequiredEvidenceResult[] = [];
  const verified: TaskRepoRecord[] = [];
  const attachments: GateSnapshotAttachment[] = [];
  const missing: string[] = [];
  let storedSpec: ReturnType<typeof snapshotSpec> | undefined;
  function metadata() {
    if (storedSpec) return storedSpec;
    try {
      storedSpec = snapshotSpec(getSpecState(ledger, task.task_id, { metadataOnly: true }));
    } catch {
      storedSpec = snapshotSpec(null);
    }
    return storedSpec;
  }
  const rows = investigation
    ? storedAttachments(ledger, task.task_id)
    : closeAttachments(ledger, task, force);
  if (!rows.length && !investigation) {
    missing.push(
      `development task (${task.endpoint}) has no attached repository; attach a repo or use --force-incomplete --reason "..."`,
    );
  }
  if (phased && !rows.length) throw new Error(missingFinalVerification(task.task_id));
  let inspected = false;
  let scopedLocks = false;
  for (const row of rows) {
    const checked: CloseInspection = investigation
      ? { head: null, inspection: null, missing: [], reason: "" }
      : inspectAttachment(ledger, task, row, force);
    if (phased) {
      const gap = investigation
        ? investigationFinalVerificationGap(ledger, task.task_id, row)
        : checked.inspection
          ? checked.inspection.finalFullGap
          : missingFinalVerification(task.task_id, row);
      if (gap) throw new Error(gap);
    }
    const historyGap = childHistoryGap(ledger, task, row, checked.head);
    if (historyGap) throw new Error(historyGap);
    if (checked.inspection) {
      const { inspection, head } = checked;
      inspected = true;
      scopedLocks ||= checked.scopedLocks;
      attachments.push(inspectedSnapshotAttachment(row, head, inspection));
      if (!force && inspection.result.ready) {
        if (task.parent_task_id) verified.push({ ...row, head_sha: head });
        baselineWaivers.push(...inspection.result.baseline_waivers);
        evidenceWaivers.push(
          ...inspection.result.required_evidence.filter((item) => item.status === "waived"),
        );
      }
    } else if (force || investigation) {
      const captured = uncheckedSnapshotAttachment(
        row,
        checked.head,
        metadata(),
        task.endpoint,
        checked.reason,
      );
      if (!investigation && !captured.fat && requiresFat(ledger, row)) captured.fat = captured.stages.verify;
      attachments.push(captured);
    }
    if (!force && !investigation) missing.push(...checked.missing);
  }
  if (!force && missing.length) {
    throw new Error(
      `Cannot close task ${task.task_id}; missing completion evidence:\n- ${missing.join("\n- ")}\n(Pass --force-incomplete --reason "..." only if intentionally closing with documented gaps.)`,
    );
  }
  if (force && !investigation && !inspected) {
    const blockers: Gaps = { missing, hasExplicitFailure: false };
    try {
      checkBlockers(ledger, task, blockers);
    } catch {
      missing.push("Task blockers could not be checked safely.");
    }
  }
  if (scopedLocks && attachments.every(({ readiness }) => readiness.state === "pass"))
    missing.push("The combined task locks could not be verified safely.");
  return {
    attachments,
    metadata: attachments[0]?.spec ?? metadata(),
    missing,
    baselineWaivers,
    evidenceWaivers,
    verified,
  };
}

/** Prefer normal canonical bindings, with an identity-only fallback for the existing force override. */
function closeAttachments(ledger: TaskReader, task: TaskRecord, force: boolean) {
  try {
    return ledger.getTaskRepos(task.task_id);
  } catch (error) {
    if (!force) throw error;
    return storedAttachments(ledger, task.task_id);
  }
}
