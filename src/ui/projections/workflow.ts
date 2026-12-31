import type { AppliedReviewWaiver } from "../../ledger/review-facts/risk-waivers-read";
import type { ReadLedger } from "./ledger-reader";
import { task } from "./task-projections";
import { evidenceHistory as readEvidenceHistory } from "./evidence-history";
import { evidenceHistory } from "./task-evidence-history";
import { taskFamily } from "./task-family";
import { attentionRows } from "./task-attention";
import { readMilestones } from "../../ledger/ui-queries/history";
import { pendingWorkflowWaivers } from "../../ledger/ui-queries/workflow-approvals";
import { validOpenIssues } from "../../ledger/review-facts/open-issues";
import { notFound } from "../http/http-error";
import { eventPayload, object, string, workflowVerification } from "./workflow-verification";
import { replayRecordedSpecEvents, replaySpecEvents } from "../../ledger/spec/spec-state";
import { recordedRepoPath, snapshotRoles } from "../../ledger/spec/review-floors";
import type { TaskRecord } from "../../ledger/base/types";
import type { PhaseProjection, PhaseRecord } from "../../ledger/phase/phase-types";
import { decodePhaseEvent } from "../../ledger/phase-facts/phase-payload";
import { phaseEventTypes } from "../../ledger/phase-facts/phase-types";
import { isOid } from "../../git/git";
import { redactArchivedUiValue } from "../../instance-registry/response-redaction";

type Detail = ReturnType<typeof task>;
type ReviewEvent = ReturnType<typeof evidenceHistory>["reviewEvents"][number];

/** Keep terminal history independent of current checkout validity. */
function terminalDetail(ledger: ReadLedger, row: TaskRecord) {
  const history = readEvidenceHistory(ledger, row.task_id).get(row.task_id);
  return {
    task: {
      task_id: row.task_id,
      parent_task_id: row.parent_task_id ?? null,
      title: row.title,
      status: row.status,
      endpoint: row.endpoint,
      verification_depth: row.verification_depth,
      open_blockers: row.open_blockers,
      created_at: row.created_at,
      updated_at: row.updated_at,
      closed_at: row.closed_at,
    },
    ...taskFamily(ledger, row),
    task_repos: ledger
      .getTaskRepos(row.task_id)
      .map(({ repo, branch }) => ({ repo, branch, head_sha: null, base_sha: null })),
    readiness: null,
    spec: null,
    reviews: [],
    stages: [],
    approvals: attentionRows(ledger, row.task_id),
    ...evidenceHistory(ledger, row, history),
  };
}

/** Preserve accepted close checkpoints; for uncaptured terminal history, expose recorded edges as unknown. */
function workflowPhase(
  events: ReturnType<typeof readMilestones>,
  projected: PhaseProjection | undefined,
  active: boolean,
) {
  if (
    projected &&
    (active ||
      events.some((event) => event.event_type === "TASK_CLOSED" && eventPayload(event).phase_snapshot))
  ) {
    return {
      current: projected.current,
      history: projected.history,
      targets: projected.targets,
      checkpoints: projected.targets.flatMap((target) => target.chain),
      pivots: projected.pivots,
    };
  }
  let current: PhaseRecord | null = null;
  const checkpoints = [];
  const pivots = [];
  for (const event of events) {
    if (!phaseEventTypes.some((type) => type === event.event_type)) continue;
    const decoded = decodePhaseEvent(event);
    if (decoded.kind === "start") current = { ...decoded.payload, start_seq: event.seq, status: "ACTIVE" };
    else if (decoded.kind === "pivot") {
      const { to_phase_id, title, scope, exit_criteria, freeze_seq, targets } = decoded.payload;
      pivots.push({ ...decoded.payload, seq: event.seq });
      current = {
        phase_id: to_phase_id,
        title,
        scope,
        exit_criteria,
        freeze_seq,
        targets,
        start_seq: event.seq,
        status: "ACTIVE",
      };
    } else {
      if (current)
        Object.assign(current, {
          status: "CHECKPOINTED",
          checkpoint_seq: event.seq,
          summary: decoded.payload.summary,
          next: decoded.payload.next,
        });
      checkpoints.push(
        ...decoded.payload.targets.map((target) => ({
          ...target,
          phase_id: decoded.payload.phase_id,
          freeze_seq: decoded.payload.freeze_seq,
          seq: event.seq,
          valid: null,
          reason: "Checkpoint validity was not captured at closure",
        })),
      );
    }
  }
  return current ? { current, history: null, targets: null, checkpoints, pivots } : null;
}

/** Compose L2 from existing gate/history projections and exact receipt metadata. */
export function workflow(ledger: ReadLedger, taskId: string, supplied?: Detail) {
  const row = ledger.getTask(taskId);
  if (!row) throw notFound();
  const active = row.status === "OPEN" || row.status === "HANDED_OFF";
  const detail =
    active || row.status === "CLOSED" ? (supplied ?? task(ledger, taskId)) : terminalDetail(ledger, row);
  const events = readMilestones(ledger.db, taskId);
  const close = events.findLast((event) => event.event_type === "TASK_CLOSED");
  const blockers = ledger.getTaskBlockers(taskId);
  const historical = readEvidenceHistory(ledger, taskId).get(taskId);
  const history = evidenceHistory(ledger, row, historical);
  const bySeq = new Map(events.map((event) => [event.seq, event]));
  const key = (repo: string, branch: string) =>
    JSON.stringify([recordedRepoPath(ledger.workbenchRoot, repo), branch]);
  const groups = new Map<
    string,
    {
      repo: string;
      branch: string;
      head_sha: string | null;
      freeze_seq: number | null;
      required_roles: string[] | null;
      recorded_roles: string[] | null;
      result: ReviewEvent[] | null;
      rounds: (ReviewEvent & {
        report_status: string | null;
        open_issues: string[] | null;
        blocker: unknown;
        review_waivers: AppliedReviewWaiver[] | null;
      })[];
    }
  >();
  const binding = (entry: {
    repo: string;
    branch: string;
    head_sha: string | null;
    freeze_seq: number | null;
  }) => JSON.stringify([key(entry.repo, entry.branch), entry.head_sha, entry.freeze_seq]);
  for (const entry of detail.reviews) {
    const attachment = detail.readiness?.attachments.find(
      (candidate) => key(candidate.repo, candidate.branch) === key(entry.repo, entry.branch),
    );
    groups.set(binding(entry), {
      repo: entry.repo,
      branch: entry.branch,
      head_sha: entry.head_sha,
      freeze_seq: entry.freeze_seq,
      required_roles: entry.required,
      recorded_roles: active && !attachment?.result ? null : entry.recorded,
      result: entry.result ?? null,
      rounds: [],
    });
  }
  for (const event of history.reviewEvents) {
    const id = binding(event);
    const group = groups.get(id) ?? {
      repo: event.repo,
      branch: event.branch,
      head_sha: event.head_sha,
      freeze_seq: event.freeze_seq,
      required_roles: null,
      recorded_roles: null,
      result: null,
      rounds: [],
    };
    const source = bySeq.get(event.seq);
    const meta = source ? object(eventPayload(source).meta) : {};
    const blockerId = string(meta.blocker_id) ?? string(meta.blocker);
    const reportStatus = meta.report_status;
    const report_status =
      (event.status === "pass" && reportStatus === "pass") ||
      (event.status === "fail" && (reportStatus === "blocked" || reportStatus === "incomplete"))
        ? reportStatus
        : null;
    const open_issues = validOpenIssues(meta.open_issues) ? meta.open_issues : null;
    const resolveBlocker = (id: string) => blockers.find((blocker) => blocker.blocker_id === id) ?? id;
    const attachment = detail.readiness?.attachments.find(
      (candidate) => key(candidate.repo, candidate.branch) === key(event.repo, event.branch),
    );
    const waivers = attachment?.result?.review_waivers;
    const matched = waivers?.filter(
      (waiver) =>
        waiver.status === "APPROVED" && waiver.review_seq === event.seq && waiver.role === event.role,
    );
    // An effective disposition may reference a review from an earlier revision.
    // Only captured evidence for the exact attachment can establish absence.
    const review_waivers = matched?.length
      ? matched
      : waivers && attachment && binding(attachment) === id
        ? []
        : null;
    group.rounds.push({
      ...event,
      report_status,
      open_issues,
      review_waivers,
      blocker: blockerId ? resolveBlocker(blockerId) : (open_issues?.map(resolveBlocker) ?? null),
    });
    groups.set(id, group);
  }
  const spec = detail.spec;
  const replay =
    spec?.freeze_seq != null
      ? active
        ? replaySpecEvents(ledger, taskId, Infinity)
        : close
          ? replayRecordedSpecEvents(ledger, taskId, close.seq)
          : null
      : null;
  const frozenReplay = replay?.freezeSeq === spec?.freeze_seq ? replay : null;
  const reviewSnapshot =
    spec?.freeze_seq != null && frozenReplay?.reviewBindings.has(spec.freeze_seq)
      ? frozenReplay.reviewSnapshot
      : null;
  const closePayload = close ? eventPayload(close) : {};
  const repos = detail.task_repos.map((repo) => {
    const current = detail.readiness?.attachments.find(
      (entry) => key(entry.repo, entry.branch) === key(repo.repo, repo.branch),
    );
    const attach = events.findLast(
      (event) =>
        event.event_type === "REPO_ATTACHED" &&
        event.repo &&
        event.branch &&
        key(event.repo, event.branch) === key(repo.repo, repo.branch),
    );
    const base = string(attach && eventPayload(attach).base_sha);
    return {
      repo: repo.repo,
      branch: repo.branch,
      base_sha: active ? repo.base_sha : base && isOid(base) ? base : null,
      head_sha: current?.head_sha ?? null,
      freeze_seq: current?.freeze_seq ?? spec?.freeze_seq ?? null,
      source: current?.head_sha ? (active ? "live" : "close") : attach ? "history" : "unknown",
    };
  });
  const specRepos = repos.map(({ repo, branch }) => {
    const amend = events.findLast((event) => {
      if (event.event_type !== "SPEC_AMENDED" || (!active && close && event.seq >= close.seq)) return false;
      const selection = eventPayload(event).repos;
      return (
        selection === undefined ||
        (Array.isArray(selection) &&
          selection.some(
            (value) =>
              typeof value === "string" &&
              recordedRepoPath(ledger.workbenchRoot, value) === recordedRepoPath(ledger.workbenchRoot, repo),
          ))
      );
    });
    return {
      repo,
      branch,
      amend_seq: amend?.seq ?? null,
      evidence_floor_seq: frozenReplay?.floors ?? closePayload.evidence_floor_seq ?? null,
      review_floor_seq:
        reviewSnapshot && frozenReplay
          ? snapshotRoles(reviewSnapshot, frozenReplay.reviewHistory.repoForEvidence(repo, branch))
          : null,
    };
  });
  const result = {
    task: detail.task,
    parent: detail.parent,
    children: detail.children,
    task_repos: repos,
    readiness: detail.readiness,
    stages: detail.stages,
    evidence_summary: "evidence_summary" in detail ? detail.evidence_summary : null,
    attachment_evidence: "attachment_evidence" in detail ? detail.attachment_evidence : null,
    ...("closure" in detail && { closure: detail.closure }),
    spec: spec
      ? {
          state: spec.state,
          freeze_seq: spec.freeze_seq,
          drift_detected: spec.drift_detected,
          drifted_files: spec.drifted_files,
          drifted_locked_tests: spec.drifted_locked_tests,
          repos: specRepos,
        }
      : null,
    phase: workflowPhase(events, "phase" in detail ? detail.phase : undefined, active),
    review: [...groups.values()],
    verify: workflowVerification(events, history.verification),
    ship: {
      endpoint: detail.task.endpoint,
      receipts: detail.delivery,
      stage: detail.stages.find((stage) => stage.id === "ship") ?? null,
    },
    gaps: {
      missing: detail.readiness?.missing ?? null,
      approvals: [
        ...detail.approvals.filter(
          (item) =>
            item.kind !== "blocker" &&
            item.kind !== "spec_drift" &&
            (item.kind === "release"
              ? !["COMPLETED", "CANCELLED"].includes(item.status)
              : item.status === "PENDING"),
        ),
        ...pendingWorkflowWaivers(ledger.db, taskId),
      ].sort(
        (a, b) =>
          (b.ts ?? "").localeCompare(a.ts ?? "") || a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id),
      ),
      blockers: blockers.filter((blocker) => blocker.status === "OPEN"),
    },
  };
  if (active) return result;
  const bindingFields = { repo: "identifier", branch: "identifier" } as const;
  const receiptFields = { latest_pass: bindingFields, latest_failure: bindingFields };
  const evidenceFields = {
    review: receiptFields,
    verify: receiptFields,
    fat: receiptFields,
    overall: receiptFields,
  };
  return redactArchivedUiValue(ledger.workbenchRoot, result, {
    task_repos: [bindingFields],
    readiness: { attachments: [bindingFields] },
    stages: [{ attachments: [bindingFields] }],
    evidence_summary: evidenceFields,
    attachment_evidence: [{ ...bindingFields, evidence_summary: evidenceFields }],
    spec: { repos: [bindingFields], drifted_files: ["identifier"], drifted_locked_tests: ["identifier"] },
    phase: {
      current: { targets: [bindingFields] },
      history: [{ targets: [bindingFields] }],
      targets: [{ ...bindingFields, chain: [bindingFields] }],
      checkpoints: [bindingFields],
      pivots: [{ targets: [bindingFields] }],
    },
    review: [{ ...bindingFields, rounds: [bindingFields], result: [bindingFields] }],
    verify: { latest: bindingFields, history: [bindingFields] },
    ship: { receipts: [bindingFields], stage: { attachments: [bindingFields] } },
    children: [{ absorbed: ["identifier"], discarded: ["identifier"], pending: ["identifier"] }],
  });
}
