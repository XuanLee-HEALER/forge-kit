import { readAdvancementEvents, readEventPayload } from "../../ledger/ui-queries/history";
export { milestoneTypes } from "../../ledger/ui-queries/history";
import { advancementHistory } from "../../ledger/advancement-facts/history";
import { readFrozenPayload } from "../../ledger/spec/spec-state";
import type { ReadLedger } from "./ledger-reader";
import type { TaskRecord } from "../../ledger/base/types";
import { legacyDoctor } from "./blueprint";
import { readActiveTasks, readArchivedTasks, type ArchiveFilter } from "../../ledger/ui-queries/task-lists";
import { PatchCache } from "../changes/patch-cache";
import { closedGates, closedTaskDetail, latestCloseEvents } from "./closed-task";
import { evidenceBinding, evidenceHistory as readEvidenceHistory } from "./evidence-history";
import { evidenceHistory } from "./task-evidence-history";
import { evidenceSummary } from "./evidence-summary";
import { notFound } from "../http/http-error";
import type { InstanceSummary } from "../instances";
import { redactClosedTask } from "./archive-redaction";
import { type Attention, attentionRows } from "./task-attention";
import { taskFamily } from "./task-family";
import { taskGates } from "./task-gates";
import { withTaskGit } from "../http/readonly-git";
import { projectPhase } from "../../ledger/phase/phase-projection";
import { withAttachmentInputs } from "./projection-witness";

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

function terminalSummary(ledger: ReadLedger, row: TaskRecord) {
  const history = readEvidenceHistory(ledger, row.task_id).get(row.task_id)?.overall;
  if (row.status === "CLOSED") {
    const { closure, readiness, stages, evidence_summary } = closedGates(
      latestCloseEvents(ledger, row.task_id).get(row.task_id),
      history,
    );
    return {
      closure,
      readiness,
      stages,
      evidence_summary,
      ...(readiness && { gap_count: readiness.missing.length }),
    };
  }
  return { evidence_summary: evidenceSummary(ledger.workbenchRoot, [], history) };
}

/** Terminal evidence is independent of mutable family metadata and live checkout state. */
export class ArchivedSummaries {
  private readonly entries = new PatchCache<ReturnType<typeof terminalSummary>>(1024, 16 * 1024 * 1024);

  private key(ledger: ReadLedger, database: string, row: TaskRecord & { max_seq: number | null }) {
    return JSON.stringify([
      ledger.workbenchRoot,
      database,
      row.task_id,
      row.status,
      row.max_seq,
      row.tip_hash,
    ]);
  }

  read(ledger: ReadLedger, database: string, row: TaskRecord & { max_seq: number | null }) {
    const key = this.key(ledger, database, row);
    const cached = this.entries.get(key);
    if (cached) return cached;
    const summary = terminalSummary(ledger, row);
    this.entries.set(key, summary);
    return summary;
  }

  /** Resolve all existing hits before admitting misses so a legacy full scan cannot evict its next hit. */
  readMany(ledger: ReadLedger, database: string, rows: (TaskRecord & { max_seq: number | null })[]) {
    const cached = rows.map((row) => this.entries.get(this.key(ledger, database, row)));
    return rows.map((row, index) => cached[index] ?? this.read(ledger, database, row));
  }
}

/** Read selected terminal summaries and rebuild their current relationship metadata. */
export function archivedPage(
  ledger: ReadLedger,
  database: string,
  summaries: ArchivedSummaries,
  filter?: ArchiveFilter,
) {
  const { rows, total } = readArchivedTasks(ledger.db, filter);
  const cached = summaries.readMany(ledger, database, rows);
  const archived_tasks = rows.map((row, index) => {
    const summary = cached[index];
    const family = taskFamily(ledger, row);
    const fields = { ...taskFields(row), ...familyCounts(family) };
    const item = { ...fields, ...summary };
    return row.status === "CLOSED"
      ? redactClosedTask(
          ledger.workbenchRoot,
          filter
            ? {
                ...item,
                ...family,
                closure:
                  "closure" in summary && summary.closure.status === "available" ? summary.closure : null,
                ...("closure" in summary && summary.closure.status !== "available"
                  ? { closure_summary: summary.closure }
                  : {}),
              }
            : item,
          filter ? "detail" : "overview",
        )
      : filter
        ? { ...item, ...family, closure: null }
        : item;
  });
  const end = (filter?.cursor ?? 0) + archived_tasks.length;
  return { archived_tasks, total, next_cursor: end < total ? end : null };
}

function familyCounts({ children }: ReturnType<typeof taskFamily>) {
  return {
    child_count: children.length,
    open_child_count: children.filter(({ status }) => status === "OPEN" || status === "HANDED_OFF").length,
    pending_absorb_count: children.filter(
      ({ status, pending, pending_without_repos }) =>
        status === "CLOSED" && (pending.length || pending_without_repos),
    ).length,
  };
}

/** Common active detail calculation and card projection for each cockpit layer. */
export function activeCards(ledger: ReadLedger, read = activeTaskDetail) {
  const attention = attentionRows(ledger);
  const active_tasks = readActiveTasks(ledger.db).map((row) => {
    const detail = read(ledger, row);
    const { task: fields, stages, readiness, evidence_summary, parent, children, task_repos, spec } = detail;
    const phase = detail.phase;
    attention.push(...driftAttention(row, spec.freeze_seq, spec.drift_detected));
    const legacy = {
      ...fields,
      ...familyCounts({ parent, children }),
      stages,
      readiness,
      gap_count: readiness.missing.length,
      evidence_summary,
    };
    const node = (id: string) => stages.find((stage) => stage.id === id)?.state ?? null;
    const phase_summary = phase
      ? {
          phase_id: phase.current.phase_id,
          title: phase.current.title,
          status: phase.current.status,
          start_seq: phase.current.start_seq,
          checkpoint_seq: phase.current.checkpoint_seq ?? null,
        }
      : null;
    return {
      legacy,
      card: {
        ...legacy,
        parent,
        children,
        repos: task_repos.map(({ repo, branch, head_sha }) => ({ repo, branch, head_sha })),
        phase_summary,
        phase: phase ?? null,
        nodes: {
          spec: node("spec"),
          phase: phase_summary?.status ?? null,
          review: node("review"),
          verify: node("verify"),
          ship: node("ship"),
        },
      },
    };
  });
  attention.sort(
    (a, b) =>
      (b.ts ?? "").localeCompare(a.ts ?? "") || a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id),
  );
  return { active_tasks, attention };
}

/** Preserve the original cockpit response while sharing active and terminal materializations. */
export function overview(
  ledger: ReadLedger,
  instance: InstanceSummary,
  database = "",
  summaries = new ArchivedSummaries(),
  read = activeTaskDetail,
) {
  const { active_tasks, attention } = activeCards(ledger, read);
  return {
    instance,
    doctor: legacyDoctor(ledger, instance),
    attention,
    active_tasks: active_tasks.map(({ legacy }) => legacy),
    archived_tasks: archivedPage(ledger, database, summaries).archived_tasks,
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
  return activeTaskDetail(ledger, row);
}

/** Materialize live task gates and evidence once for all active read-model consumers. */
export function activeTaskDetail(ledger: ReadLedger, row: TaskRecord) {
  const taskId = row.task_id;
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
  const phase = projectPhase(ledger, taskId, [], false, (attachment, read) =>
    withAttachmentInputs(JSON.stringify([attachment.task_id, attachment.repo, attachment.branch]), () =>
      withTaskGit(ledger.workbenchRoot, task_repos, read),
    ),
  );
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
