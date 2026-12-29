import {
  readOverviewTasks,
  readMilestones,
  readAdvancementEvents,
  readEventPayload,
} from "../../ledger/ui-queries/history";
export { milestoneTypes } from "../../ledger/ui-queries/history";
import {
  hasReuseReference,
  recordedBlockedStages,
  recordedVerificationSelection,
  verificationStageFacts,
} from "../../verification-contracts/verification-receipt";
import { isOid } from "../../git/git";
import { advancementHistory } from "../../ledger/advancement-facts/history";
import { readFrozenPayload } from "../../ledger/spec/spec-state";
import type { ReadLedger } from "./ledger-reader";
import { EXECUTABLE_EVIDENCE, isRolloutEndpoint, type TaskRecord } from "../../ledger/base/types";
import { loadWorkbenchConfig } from "../../workbench/config";
import { resolveInstanceSettings } from "../../workbench/instance";
import { diagnoseInstanceActionPrograms } from "../../workbench/instance-actions";
import { closedGates, closedTaskDetail, latestCloseEvents } from "./closed-task";
import {
  evidenceBinding,
  evidenceHistory as readEvidenceHistory,
  type HistoricalEvidence,
} from "./evidence-history";
import { evidenceSummary } from "./evidence-summary";
import { notFound } from "../http/http-error";
import type { InstanceSummary } from "../instances";
import { redactClosedTask } from "./archive-redaction";
import { type Attention, attentionRows } from "./task-attention";
import { childCounts, taskFamily } from "./task-family";
import { taskGates } from "./task-gates";
import { projectPhase } from "../../ledger/phase/phase-projection";

/** Limit task metadata to fields used in the cockpit and task summary. */
function taskFields({
  parent_task_id = null,
  task_id,
  title,
  status,
  endpoint,
  verification_depth,
  open_blockers,
  created_at,
  updated_at,
  closed_at,
}: TaskRecord) {
  return {
    parent_task_id,
    task_id,
    title,
    status,
    endpoint,
    verification_depth,
    open_blockers,
    created_at,
    updated_at,
    closed_at,
  };
}

/** Diagnose only the installed configuration and the ledger's current read snapshot. */
function doctor(ledger: ReadLedger, instance: InstanceSummary) {
  const issues: { level: string; check: string; message: string }[] = [];
  if (!instance.kit_version)
    issues.push({ level: "warn", check: "kit_lock", message: "Kit version could not be verified." });
  try {
    loadWorkbenchConfig(ledger.workbenchRoot);
    const settings = resolveInstanceSettings(ledger.workbenchRoot);
    diagnoseInstanceActionPrograms(ledger.workbenchRoot, settings);
  } catch {
    issues.push({
      level: "error",
      check: "configuration",
      message: "Workbench configuration could not be verified. Check it locally and retry.",
    });
  }
  return {
    status: issues.some((issue) => issue.level === "error")
      ? "unavailable"
      : issues.length
        ? "warning"
        : "healthy",
    scope: "Workbench configuration and ledger readability",
    checked_at: new Date().toISOString(),
    issues,
  };
}

function driftAttention(task: TaskRecord, freezeSeq: number | null, drifted: boolean): Attention[] {
  return drifted
    ? [
        {
          kind: "spec_drift",
          id: `${task.task_id}:${freezeSeq}`,
          task_id: task.task_id,
          status: "DRIFTED",
          title: "Frozen specification or locked tests drifted",
          ts: task.updated_at,
        },
      ]
    : [];
}

/** Read the instance cockpit in the enclosing ledger snapshot. */
export function overview(ledger: ReadLedger, instance: InstanceSummary) {
  const rows = readOverviewTasks(ledger.db);
  const attention = attentionRows(ledger);
  const counts = childCounts(ledger, rows);
  const histories = readEvidenceHistory(ledger);
  const closures = latestCloseEvents(ledger);
  const active_tasks = [];
  const archived_tasks = [];
  for (const row of rows) {
    const fields = { ...taskFields(row), ...counts(row) };
    const history = histories.get(row.task_id)?.overall;
    if (row.status === "CLOSED") {
      const { closure, readiness, stages, evidence_summary } = closedGates(
        closures.get(row.task_id),
        history,
      );
      archived_tasks.push(
        redactClosedTask(
          ledger.workbenchRoot,
          {
            ...fields,
            closure,
            readiness,
            stages,
            evidence_summary,
            ...(readiness && { gap_count: readiness.missing.length }),
          },
          "overview",
        ),
      );
      continue;
    }
    if (row.status === "CANCELLED" || row.status === "ABANDONED") {
      archived_tasks.push({
        ...fields,
        evidence_summary: evidenceSummary(ledger.workbenchRoot, [], history),
      });
      continue;
    }
    const { spec, stages, readiness, evidenceChecks } = taskGates(
      ledger,
      row,
      ledger.getTaskRepos(row.task_id),
    );
    for (const item of driftAttention(row, spec.freeze_seq, spec.drift_detected)) attention.push(item);
    active_tasks.push({
      ...fields,
      stages,
      readiness,
      gap_count: readiness.missing.length,
      evidence_summary: evidenceSummary(ledger.workbenchRoot, evidenceChecks, history),
    });
  }
  attention.sort(
    (a, b) =>
      (b.ts ?? "").localeCompare(a.ts ?? "") || a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id),
  );
  return { instance, doctor: doctor(ledger, instance), attention, active_tasks, archived_tasks };
}

function payload(raw: string): Record<string, unknown> {
  try {
    const data = JSON.parse(raw);
    return data && typeof data === "object" ? data : {};
  } catch {
    return {};
  }
}

const string = (value: unknown) => (typeof value === "string" ? value : null);
const number = (value: unknown) => (typeof value === "number" && Number.isSafeInteger(value) ? value : null);

function evidenceHistory(
  ledger: ReadLedger,
  task: TaskRecord,
  history?: Pick<
    HistoricalEvidence,
    "waivedStages" | "reusedStages" | "retriedStages" | "validatedStageFacts"
  >,
) {
  const rows = readMilestones(ledger.db, task.task_id);
  const verification = [];
  const delivery = [];
  const reviewEvents = [];
  const milestones = [];
  let freeze: number | null = null;
  for (const { seq, task_id, ts, event_type, repo, branch, sha, payload_json } of rows) {
    const data = payload(payload_json);
    const status = string(data.status);
    const kind = string(data.kind);
    const summary = string(data.summary) ?? string(data.reason) ?? string(data.title);
    if (event_type === "SPEC_FROZEN") freeze = seq;
    milestones.push({
      task_id,
      seq,
      event_type,
      kind: event_type === "EVIDENCE_CAPTURED" ? kind : null,
      status,
      ts,
      repo,
      branch,
      sha,
      summary,
    });
    if (event_type !== "EVIDENCE_CAPTURED" || !repo || !branch || !sha || !kind || !status) continue;
    const meta = data.meta && typeof data.meta === "object" ? (data.meta as Record<string, unknown>) : {};
    const entry = {
      repo,
      branch,
      head_sha: sha,
      freeze_seq: number(meta.freeze_seq) ?? freeze,
      stage: kind,
      ...(kind === "verify" &&
        typeof meta.verification_profile === "string" && { verification_profile: meta.verification_profile }),
      status,
      seq,
      ts,
      summary,
    };
    if (kind === "review") reviewEvents.push({ ...entry, role: string(meta.role) });
    if (kind === "verify" || (kind !== "review" && kind !== "pr" && EXECUTABLE_EVIDENCE.has(kind))) {
      if (kind === "verify" && Array.isArray(meta.stages) && meta.stages.length) {
        for (const result of meta.stages) {
          if (typeof result?.stage !== "string") continue;
          if (hasReuseReference(result)) {
            verification.push({
              ...entry,
              stage: result.stage,
              status: history?.reusedStages?.get(seq)?.has(result.stage) ? "reused" : "unverifiable",
              reused: true,
              ...(typeof result.reused_from_sha === "string" &&
                isOid(result.reused_from_sha) && {
                  reused_from_sha: result.reused_from_sha,
                }),
              ...(Number.isSafeInteger(result.reused_from_seq) &&
                result.reused_from_seq > 0 && {
                  reused_from_seq: result.reused_from_seq,
                }),
            });
            continue;
          }
          const retryClaimed = Object.hasOwn(result, "attempts") || Object.hasOwn(result, "flaky_recovered");
          const retryValid = retryClaimed && history?.retriedStages?.get(seq)?.has(result.stage);
          const stageStatus =
            retryClaimed && !retryValid
              ? "unverifiable"
              : result.termination || result.exit_code !== 0
                ? "fail"
                : "pass";
          const waiverId = stageStatus === "fail" ? string(result.waiver_id) : null;
          const waived = waiverId && history?.waivedStages?.get(seq)?.has(result.stage);
          verification.push({
            ...entry,
            stage: result.stage,
            status: waived ? "waived" : stageStatus,
            ...(waiverId && { waiver_id: waiverId, exit_code: number(result.exit_code) }),
            ...(retryValid && {
              attempts: result.attempts,
              ...(result.flaky_recovered === true && { flaky_recovered: true }),
            }),
          });
        }
      } else if (!Array.isArray(meta.narrowed_stages) || !meta.narrowed_stages.length)
        verification.push(entry);
      if (kind === "verify") {
        if (Array.isArray(meta.narrowed_stages)) {
          for (const item of meta.narrowed_stages)
            if (typeof item?.id === "string" && typeof item.reason === "string")
              verification.push({
                ...entry,
                stage: item.id,
                status: history?.validatedStageFacts?.has(seq) ? "narrowed" : "unverifiable",
                summary: item.reason,
                ...(history?.validatedStageFacts?.has(seq) &&
                  Number.isSafeInteger(item.prior_pass_seq) &&
                  item.prior_pass_seq > 0 &&
                  typeof item.prior_pass_sha === "string" &&
                  isOid(item.prior_pass_sha) && {
                    prior_pass_seq: item.prior_pass_seq,
                    prior_pass_sha: item.prior_pass_sha,
                  }),
              });
        }
        const selection = recordedVerificationSelection(meta);
        for (const { id, reason } of selection?.skipped_stages ?? [])
          verification.push({ ...entry, stage: id, status: "skipped", summary: reason });
        if (
          selection &&
          (history?.validatedStageFacts?.has(seq) ||
            verificationStageFacts(status, meta, selection.selected_stages))
        ) {
          for (const { id, reason, blocked_by } of recordedBlockedStages(meta, selection.selected_stages) ??
            [])
            verification.push({ ...entry, stage: id, status: "blocked", summary: reason, blocked_by });
        }
      }
    }
    if (["pr", "fat", "prod", "push"].includes(kind) || kind === task.endpoint) {
      delivery.push({
        ...entry,
        stage:
          kind === "prod" && isRolloutEndpoint(task.endpoint)
            ? (string(meta.delivery_endpoint) ?? kind)
            : kind,
      });
    }
  }
  return {
    verification: verification.reverse(),
    delivery: delivery.reverse(),
    reviewEvents,
    milestones: milestones.reverse(),
  };
}

type ReviewEvent = ReturnType<typeof evidenceHistory>["reviewEvents"][number];
type ReviewBinding = Pick<ReviewEvent, "repo" | "branch" | "freeze_seq"> & {
  head_sha: string | null;
};

/** Keep every historical review and attach captured role requirements to the exact close binding. */
function archivedReviews(
  root: string,
  captured: ReturnType<typeof closedTaskDetail>["reviewBindings"],
  events: ReviewEvent[],
) {
  function key({ repo, branch, head_sha, freeze_seq }: ReviewBinding) {
    return JSON.stringify([evidenceBinding(root, repo, branch), head_sha, freeze_seq]);
  }
  const groups = new Map<
    string,
    ReviewBinding & {
      required: string[] | null;
      recorded: string[] | null;
      review_waivers?: (typeof captured)[number]["review_waivers"];
      result: ReviewEvent[];
    }
  >();
  for (const {
    repo,
    branch,
    head_sha,
    freeze_seq,
    required_review_roles,
    recorded_review_roles,
    review_waivers,
  } of captured) {
    const binding = { repo, branch, head_sha, freeze_seq };
    groups.set(key(binding), {
      ...binding,
      required: required_review_roles,
      recorded: recorded_review_roles,
      review_waivers,
      result: [],
    });
  }
  for (const event of events) {
    const id = key(event);
    const group = groups.get(id);
    if (group) group.result.push(event);
    else {
      const { repo, branch, head_sha, freeze_seq } = event;
      groups.set(id, { repo, branch, head_sha, freeze_seq, required: null, recorded: null, result: [event] });
    }
  }
  return [...groups.values()];
}

/** Preserve raw history independently of snapshot availability or the close binding. */
function archivedTask(ledger: ReadLedger, row: TaskRecord) {
  const taskId = row.task_id;
  const close = latestCloseEvents(ledger, taskId).get(taskId);
  const history = readEvidenceHistory(ledger, taskId).get(taskId);
  const { reviewBindings, ...gates } = closedTaskDetail(ledger, row, close, history);
  const { verification, delivery, reviewEvents, milestones } = evidenceHistory(ledger, row, history);
  const evidence_advancements = advancementHistory(
    advancementEvents(ledger, taskId),
    gates.readiness?.attachments.flatMap(({ result }) => result.evidence_advancements ?? []),
    "close",
  );
  const phase = projectPhase(ledger, taskId);
  return redactClosedTask(
    ledger.workbenchRoot,
    {
      task: taskFields(row),
      ...(phase && { phase }),
      ...taskFamily(ledger, row),
      ...gates,
      ...(evidence_advancements.length && { evidence_advancements }),
      reviews: archivedReviews(ledger.workbenchRoot, reviewBindings, reviewEvents),
      verification,
      approvals: [
        ...attentionRows(ledger, taskId),
        ...driftAttention(row, gates.spec?.freeze_seq ?? null, gates.spec?.drift_detected ?? false),
      ],
      delivery,
      milestones,
    },
    "detail",
  );
}

function advancementEvents(ledger: ReadLedger, taskId: string) {
  return readAdvancementEvents(ledger.db, taskId);
}

/** Read the requested task and its current binding plus historical evidence in the enclosing snapshot. */
export function task(ledger: ReadLedger, taskId: string) {
  const row = ledger.getTask(taskId);
  if (!row) throw notFound();
  if (row.status === "CLOSED") return archivedTask(ledger, row);
  if (row.status === "ABANDONED") {
    const history = readEvidenceHistory(ledger, taskId).get(taskId);
    const { verification, delivery, reviewEvents, milestones } = evidenceHistory(ledger, row, {
      reusedStages: history?.reusedStages,
      retriedStages: history?.retriedStages,
      validatedStageFacts: history?.validatedStageFacts,
    });
    const task_repos = ledger.getTaskRepos(taskId);
    return redactClosedTask(
      ledger.workbenchRoot,
      {
        task: taskFields(row),
        ...taskFamily(ledger, row),
        task_repos,
        attachment_evidence: task_repos.map(({ repo, branch }) => ({
          repo,
          branch,
          evidence_summary: evidenceSummary(
            ledger.workbenchRoot,
            [],
            history?.attachments.get(evidenceBinding(ledger.workbenchRoot, repo, branch)),
          ),
        })),
        spec: null,
        assumptions: null,
        tech_stack: null,
        evidence_summary: evidenceSummary(ledger.workbenchRoot, [], history?.overall),
        readiness: null,
        stages: [],
        reviews: archivedReviews(ledger.workbenchRoot, [], reviewEvents),
        verification,
        approvals: attentionRows(ledger, taskId),
        delivery,
        milestones,
      },
      "detail",
    );
  }
  const task_repos = ledger.getTaskRepos(row.task_id);
  const { spec, readiness, stages, evidenceChecks } = taskGates(ledger, row, task_repos);
  const frozen = spec.freeze_seq === null ? null : readEventPayload(ledger.db, taskId, spec.freeze_seq);
  const witness = frozen ? readFrozenPayload(ledger.workbenchRoot, frozen.payload_json) : null;
  const history = readEvidenceHistory(ledger, taskId).get(taskId);
  const { verification, delivery, reviewEvents, milestones } = evidenceHistory(ledger, row, history);
  const evidence_advancements = advancementHistory(
    advancementEvents(ledger, taskId),
    readiness.attachments.flatMap(({ result }) => result?.evidence_advancements ?? []),
  );
  const reviews = readiness.attachments.map(({ repo, branch, head_sha, freeze_seq, result }) => ({
    repo,
    branch,
    head_sha,
    freeze_seq,
    required: result?.required_review_roles ?? null,
    recorded: result?.recordedReviewRoles ?? [],
    result: reviewEvents.filter(
      (event) =>
        event.repo === repo &&
        event.branch === branch &&
        event.head_sha === head_sha &&
        event.freeze_seq === freeze_seq,
    ),
  }));
  const phase = projectPhase(ledger, taskId);
  return {
    task: taskFields(row),
    ...(phase && { phase }),
    ...taskFamily(ledger, row),
    task_repos,
    evidence_summary: evidenceSummary(ledger.workbenchRoot, evidenceChecks, history?.overall),
    attachment_evidence: evidenceChecks.map((binding) => ({
      repo: binding.repo,
      branch: binding.branch,
      evidence_summary: evidenceSummary(
        ledger.workbenchRoot,
        [binding],
        history?.attachments.get(evidenceBinding(ledger.workbenchRoot, binding.repo, binding.branch)),
      ),
    })),
    readiness,
    ...(evidence_advancements.length && { evidence_advancements }),
    spec,
    assumptions: witness?.assumptions ?? null,
    tech_stack: witness?.tech_stack_checks ?? null,
    reviews,
    verification,
    approvals: [
      ...attentionRows(ledger, taskId),
      ...driftAttention(row, spec.freeze_seq, spec.drift_detected),
    ],
    delivery,
    milestones,
    stages,
  };
}
