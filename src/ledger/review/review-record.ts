import { withSpecReadScope } from "../spec/spec-read-scope";
import { bindingRoles } from "../spec/review-floors";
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
import { consecutiveBlocked, convergenceStall } from "./convergence";
import { parseOpenIssues } from "../review-facts/open-issues";
import { compareReviewTrees } from "../review-facts/review-range";
import { getSpecState, historicalReviewBindings } from "../spec/spec-state";
import type { ReleaseLedger } from "../release-checks/release-inspection";
import { activePhaseTarget, phaseEnabled, phaseReviewBase } from "../phase/phase-projection";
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
  openIssues?: string;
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
    stalled_issues?: string[];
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
  const stalled = convergenceStall(ledger, event, role);
  if (stalled.triggered) {
    return {
      ...event,
      circuit_breaker: {
        triggered: true,
        reason: "convergence_stalled",
        consecutive_blocked: stalled.count,
        ...(stalled.stalledIssues && { stalled_issues: stalled.stalledIssues }),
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
  { risk: suppliedRisk, openIssues: suppliedIssues, ...options }: ReviewOptions,
): ReviewRecord {
  const role = reviewRoles.find((role) => role === options.role);
  const { base, head, status, report, summary } = options;
  const phaseDefaults = (!base || !head) && phaseEnabled(ledger, task);
  if (
    !role ||
    base === "" ||
    head === "" ||
    ((!base || !head) && !phaseDefaults) ||
    !status ||
    !["pass", "blocked", "incomplete"].includes(status) ||
    !report ||
    !summary?.trim()
  )
    throw new Error(
      phaseDefaults
        ? "Expected --role, --status, --report and a nonempty --summary; supplied --base and --head must be nonempty"
        : "Expected --role, --base, --head, --status, --report and a nonempty --summary",
    );
  const risk = suppliedRisk?.toUpperCase();
  if (status === "blocked") {
    if (risk !== "L1" && risk !== "L2" && risk !== "L3")
      throw new Error("Blocked review requires --risk L1, L2 or L3");
  } else if (risk !== undefined) {
    throw new Error("--risk is only allowed for a blocked review");
  }
  if (suppliedIssues !== undefined && status !== "blocked") {
    throw new Error("--open-issues is only allowed for a blocked review");
  }
  const openIssues = suppliedIssues === undefined ? undefined : parseOpenIssues(suppliedIssues);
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
    const { spec, binding, attachment, dir, active, from, to } = withSpecReadScope(() => {
      if (ledger.getTask(task)?.status !== "OPEN")
        throw new Error("Review registration requires an OPEN task");
      const spec = getSpecState(ledger, task, { metadataOnly: true });
      if (spec.state !== "FROZEN") throw new Error("Review registration requires a FROZEN specification");
      const rows = ledger
        .getTaskRepos(task)
        .filter((row) => (!repo || row.repo === repo) && (!options.branch || row.branch === options.branch));
      if (rows.length !== 1)
        throw new Error("Select one attached repository and branch with --repo and --branch");
      const attachment = rows[0];
      const binding =
        spec.freeze_seq === null ? undefined : historicalReviewBindings(ledger, task).get(spec.freeze_seq);
      if (!binding) throw new Error("Review registration requires a valid frozen review binding");
      if (!attachment.base_sha) throw new Error("Missing review baseline");
      const { dir } = resolveTaskCheckout(root, attachment);
      const start = commit(dir, attachment.base_sha);
      const phaseBase = phaseReviewBase(ledger, task, attachment);
      if ((!base || !head) && phaseBase === undefined)
        throw new Error("Expected --role, --base, --head, --status, --report and a nonempty --summary");
      const active = activePhaseTarget(ledger, task, attachment);
      const from = pinnedCommit(dir, base ?? phaseBase!);
      const to = head ? pinnedCommit(dir, head) : commit(dir, "refs/heads/" + attachment.branch);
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
      return { spec, binding, attachment, dir, active, from, to };
    });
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
          ...(active && { phase_id: active.phase_id, phase_base_sha: active.base_sha }),
          base: from,
          head: to,
          report_status: status,
          ...(risk !== undefined ? { risk } : {}),
          ...(openIssues !== undefined ? { open_issues: openIssues } : {}),
          report_path: reportPath,
          report_sha256: digest,
          session_id: session,
          ...sessionTime,
          model: options.model ?? tier.model,
          effort: options.effort ?? tier.effort,
          freeze_seq: spec.freeze_seq,
          review_task_id: task,
          // A legacy freeze still issues scalar receipts; its effective role floor can be higher.
          review_floor_seq: bindingRoles(binding, attachment.repo)?.[role] ?? binding.floor,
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
