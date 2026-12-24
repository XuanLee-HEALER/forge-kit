import { readCommitRevision, resolvedCommitOid } from "../../git/commit-revision";
import { diffAdvisory, type DiffAdvisory } from "../../git/diff-advisory";
import { isSessionUuid } from "../../rollout/rollout-files";
import { reviewSessionTime } from "../../rollout/review-session-time";
import { sha256Hex } from "../../shared/hash";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  canonicalRepoPath,
  efforts,
  loadModelsConfig,
  reviewRoleModel,
  reviewRoles,
} from "../../workbench/config";
import { runGit } from "../../git/git";
import { resolveTaskCheckout } from "../task-checkout/checkout";
import { recordEvidence } from "../evidence/evidence";
import { convergenceBlocked } from "./convergence";
import { compareReviewTrees } from "../review-facts/review-range";
import { readReviewReceipt } from "../review-facts/review-receipt";
import { getSpecState, historicalReviewBindings, minimumReviewFloor } from "../spec/spec-state";
import type { ReleaseLedger } from "../release-checks/release-inspection";
import { withImmediateTx } from "../base/transactions";
import type { EventRecord, TaskSpecState } from "../base/types";

interface ReviewOptions {
  repo?: string;
  branch?: string;
  role?: string;
  base?: string;
  head?: string;
  status?: string;
  risk?: string;
  report?: string;
  summary?: string;
  "session-id"?: string;
  model?: string;
  effort?: string;
}

type ReviewRecord = EventRecord & {
  advisories?: DiffAdvisory[];
  circuit_breaker?: {
    triggered: true;
    consecutive_blocked: number;
    latest_risk: "L1" | "L2" | "L3";
    reason?: "convergence_stalled";
    l3?: { triggered: true; consecutive_blocked: number };
    guidance: string;
  };
};

function commit(dir: string, revision: string) {
  const oid = resolvedCommitOid(readCommitRevision(dir, revision, true));
  if (!oid) throw new Error("Cannot resolve review commit: " + revision);
  return oid;
}

function pinnedCommit(dir: string, sha: string) {
  if (!/^[a-f0-9]{4,64}$/i.test(sha)) throw new Error("Expected a pinned commit SHA: " + sha);
  const oid = commit(dir, sha);
  if (!oid.startsWith(sha.toLowerCase())) throw new Error("Revision is not a commit SHA: " + sha);
  return oid;
}

/**
 * Hash the original bytes of a nonblank regular report. Open without blocking on special files,
 * reject nonregular or blank input, and close the descriptor on success or failure.
 */
function readReport(file: string) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new Error("Review report must be a regular file");
    const bytes = readFileSync(fd);
    const text = bytes.toString("utf8");
    if (!text.trim()) throw new Error("Review report is empty");
    return sha256Hex(bytes);
  } finally {
    closeSync(fd);
  }
}

function consecutiveBlocked(ledger: ReleaseLedger, current: EventRecord, spec: TaskSpecState) {
  const records = ledger.db
    .query<EventRecord, [string, string | null, string | null, number]>(
      `SELECT * FROM events
       WHERE task_id=? AND canonical_repo(repo)=canonical_repo(?) AND branch=? AND seq>=?
         AND event_type='EVIDENCE_CAPTURED' AND actor='subagent'
         AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.kind')='review'
           AND json_extract(payload_json, '$.source')='subagent' END
       ORDER BY seq DESC`,
    )
    .iterate(
      current.task_id,
      current.repo,
      current.branch,
      Math.max(minimumReviewFloor(spec), (spec.freeze_seq ?? 0) + 1),
    );
  let blocked = 0;
  for (const event of records) {
    const review = readReviewReceipt(event, spec, ledger);
    if (!review?.native) continue;
    if (review.status === "pass") break;
    if (review.status === "blocked") blocked++;
  }
  return blocked;
}

/** Report the current convergence stop while retaining the independent L3 protection. */
function reviewCircuitBreaker(
  ledger: ReleaseLedger,
  event: EventRecord,
  spec: TaskSpecState,
  role: string,
  risk?: "L1" | "L2" | "L3",
): ReviewRecord {
  if (risk === undefined) return event;
  const l3Blocked = risk === "L3" ? consecutiveBlocked(ledger, event, spec) : 0;
  const stalled = convergenceBlocked(ledger, event, role);
  if (stalled >= 3) {
    return {
      ...event,
      circuit_breaker: {
        triggered: true,
        reason: "convergence_stalled",
        consecutive_blocked: stalled,
        latest_risk: risk,
        guidance:
          "Stop auto-patching immediately and ask the operator to reassess the upstream abstraction or scope boundary.",
        ...(l3Blocked >= 2 && { l3: { triggered: true, consecutive_blocked: l3Blocked } }),
      },
    };
  }
  if (l3Blocked < 2) return event;
  return {
    ...event,
    circuit_breaker: {
      triggered: true,
      consecutive_blocked: l3Blocked,
      latest_risk: "L3",
      guidance:
        "L3 circuit breaker triggered: stop auto-patching and escalate to the operator to decide whether to continue fixing or approve an rw- risk waiver.",
    },
  };
}

/** Register an inspected native report against the current freeze and attached branch. */
export function recordReview(
  ledger: ReleaseLedger,
  task: string,
  { risk: suppliedRisk, ...options }: ReviewOptions,
): ReviewRecord {
  const role = reviewRoles.find((role) => role === options.role);
  const { base, head, status, report, summary } = options;
  if (
    !role ||
    !base ||
    !head ||
    !status ||
    !["pass", "blocked", "incomplete"].includes(status) ||
    !report ||
    !summary?.trim()
  )
    throw new Error("Expected --role, --base, --head, --status, --report and a nonempty --summary");
  const risk = suppliedRisk?.toUpperCase();
  if (status === "blocked") {
    if (risk !== "L1" && risk !== "L2" && risk !== "L3")
      throw new Error("Blocked review requires --risk L1, L2 or L3");
  } else if (risk !== undefined) {
    throw new Error("--risk is only allowed for a blocked review");
  }
  const session = options["session-id"] ?? null;
  if (session !== null && !isSessionUuid(session))
    throw new Error("--session-id must be a UUID in 8-4-4-4-12 hexadecimal format");
  for (const [name, value] of Object.entries(options)) {
    if (!value.trim()) throw new Error("Empty --" + name);
  }
  const root = ledger.workbenchRoot;
  const repo = options.repo && canonicalRepoPath(root, options.repo);
  const reportPath = resolve(report);
  const digest = readReport(reportPath);
  if (options.effort && !efforts.some((effort) => effort === options.effort))
    throw new Error("Unknown --effort");
  const config = loadModelsConfig(root);
  const tier = reviewRoleModel(config, role);
  const sessionTime = session ? reviewSessionTime(session) : undefined;
  const { receipt, dir, from, to, repoId } = withImmediateTx(ledger.db, () => {
    if (ledger.getTask(task)?.status !== "OPEN") throw new Error("Review registration requires an OPEN task");
    const spec = getSpecState(ledger, task, { metadataOnly: true });
    if (spec.state !== "FROZEN") throw new Error("Review registration requires a FROZEN specification");
    const binding =
      spec.freeze_seq === null ? undefined : historicalReviewBindings(ledger, task).get(spec.freeze_seq);
    if (!binding) throw new Error("Review registration requires a valid frozen review binding");
    const rows = ledger
      .getTaskRepos(task)
      .filter((row) => (!repo || row.repo === repo) && (!options.branch || row.branch === options.branch));
    if (rows.length !== 1)
      throw new Error("Select one attached repository and branch with --repo and --branch");
    const attachment = rows[0];
    if (!attachment.base_sha) throw new Error("Missing review baseline");
    const { dir } = resolveTaskCheckout(root, attachment);
    const start = commit(dir, attachment.base_sha);
    const from = pinnedCommit(dir, base);
    const to = pinnedCommit(dir, head);
    for (const [older, newer] of [
      [start, from],
      [from, to],
    ]) {
      if (runGit(dir, ["--no-replace-objects", "merge-base", "--is-ancestor", older, newer]).code)
        throw new Error("Review range must lie within the task baseline and attached HEAD");
    }
    const trees = compareReviewTrees(dir, from, to);
    if (trees !== "changed")
      throw new Error(trees === "equal" ? "Review diff is empty" : "Cannot inspect review trees");
    if (commit(dir, "refs/heads/" + attachment.branch) !== to)
      throw new Error("Review HEAD differs from attached branch HEAD");
    const event = recordEvidence(
      ledger,
      {
        task_id: task,
        repo: attachment.repo,
        branch: attachment.branch,
        sha: to,
        actor: "subagent",
        session_id: session,
        kind: "review",
        source: "subagent",
        status: status === "pass" ? "pass" : "fail",
        summary,
        meta: {
          role,
          base: from,
          head: to,
          report_status: status,
          ...(risk !== undefined ? { risk } : {}),
          report_path: reportPath,
          report_sha256: digest,
          session_id: session,
          ...sessionTime,
          model: options.model ?? tier.model,
          effort: options.effort ?? tier.effort,
          freeze_seq: spec.freeze_seq,
          review_task_id: task,
          // A legacy freeze still issues scalar receipts; its effective role floor can be higher.
          review_floor_seq: binding.roles?.[role] ?? binding.floor,
        },
      },
      status === "pass" ? { kind: "review", freezeSeq: spec.freeze_seq } : undefined,
    );
    return {
      receipt: reviewCircuitBreaker(ledger, event, spec, role, risk),
      dir,
      from,
      to,
      repoId: attachment.repo,
    };
  });
  const advisory = diffAdvisory(repoId, dir, from, to);
  return advisory ? { ...receipt, advisories: [advisory] } : receipt;
}
