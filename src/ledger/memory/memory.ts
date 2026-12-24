import type { Database } from "bun:sqlite";
import { summarizeChildren } from "../child-facts/children";
import { getActiveDecisions } from "../spec/decision-queries";
import { memoryRepos } from "./memory-evidence";
import { memorySpec } from "./memory-spec";
import { memoryText, trimUtf8 } from "./memory-text";
import { fitRelayRow, latestRelay, relayRows } from "../relay/relay-projection";
import { readTaskReviewWaivers } from "../review-facts/risk-waivers-read";
import { getSpecState } from "../spec/spec-state";
import type { LedgerReader } from "../base/types";

const markdownLimit = 4096;
const markdownTarget = 2500;

function openBlockers(db: Database, task: string) {
  return db
    .query<{ blocker_id: string; summary: string; seq: number | null }, [string]>(
      `SELECT b.blocker_id, b.summary, MAX(e.seq) AS seq
     FROM task_blockers b LEFT JOIN events e
       ON e.task_id=b.task_id AND e.event_type='BLOCKER_OPENED'
       AND CASE WHEN json_valid(e.payload_json) THEN json_extract(e.payload_json,'$.blocker_id') END=b.blocker_id
     WHERE b.task_id=? AND b.status='OPEN'
     GROUP BY b.blocker_id, b.summary
     ORDER BY seq, b.blocker_id`,
    )
    .all(task)
    .map((blocker) => ({
      seq: blocker.seq,
      blocker_id: memoryText(blocker.blocker_id, 160),
      summary: memoryText(blocker.summary),
    }));
}

/** Project the task and its direct relationships within the caller's current ledger snapshot. */
function readMemory(ledger: LedgerReader, id: string) {
  const task = ledger.getTask(id);
  if (!task) throw new Error("Task not found: " + (memoryText(id, 160) ?? ""));
  const parent = task.parent_task_id ? ledger.getTask(task.parent_task_id) : null;
  const children = summarizeChildren(ledger, id).map(({ task, summary, pendingClose }) => ({
    task_id: memoryText(task.task_id, 160) ?? "",
    title: memoryText(task.title) ?? "",
    status: task.status,
    absorbed: summary.absorbed.map((repo) => memoryText(repo, 256) ?? ""),
    discarded: summary.discarded.map((repo) => memoryText(repo, 256) ?? ""),
    pending: summary.pending.map((repo) => memoryText(repo, 256) ?? ""),
    pending_without_repos: pendingClose,
  }));
  const spec = getSpecState(ledger, id, { metadataOnly: true });
  const relay = task.status === "OPEN" ? latestRelay(ledger, id) : undefined;
  return {
    task: {
      task_id: memoryText(id, 160) ?? "",
      title: memoryText(task.title) ?? "",
      status: task.status,
      endpoint: memoryText(task.endpoint, 96),
      verification_depth: task.verification_depth,
    },
    ...(relay ? { relay } : {}),
    parent_task_id: memoryText(task.parent_task_id, 160),
    parent_title: memoryText(parent?.title),
    children,
    pending_absorb: children.filter(
      (child) => child.status === "CLOSED" && (child.pending.length || child.pending_without_repos),
    ),
    spec: memorySpec(ledger.workbenchRoot, spec),
    decisions: getActiveDecisions(ledger.db, id)
      .filter(({ event_type }) => event_type !== "DECISION_RECORDED")
      .map(({ seq, key, summary }) => ({ seq, key: memoryText(key, 160), summary: memoryText(summary) })),
    blockers: openBlockers(ledger.db, id),
    review_waivers: readTaskReviewWaivers(ledger, id),
    repos: memoryRepos(ledger, task, spec, relay !== undefined),
    memory_path: ".workbench/runs/" + (memoryText(id, 160) ?? "") + "/memory.md",
  };
}

type MemoryProjection = ReturnType<typeof readMemory>;
export type TaskMemory = MemoryProjection & { markdown: string };
type Evidence = MemoryProjection["repos"][number]["verification" | "fat" | "deployment"];

/** Read one committed snapshot for the complete projection and render its bounded human view. */
export function taskMemory(ledger: LedgerReader, taskId: string): TaskMemory {
  const projection = ledger.db.transaction(() => readMemory(ledger, taskId))();
  return { ...projection, markdown: renderMemory(projection) };
}

function showReceipt(
  evidence: Pick<Evidence, "status" | "sha" | "freshness" | "reason">,
  includeReason = false,
) {
  if (evidence.freshness === "missing") return "missing";
  return [
    evidence.status ?? "unknown",
    evidence.freshness + (evidence.sha ? "@" + evidence.sha.slice(0, 8) : ""),
    includeReason ? evidence.reason : null,
  ]
    .filter(Boolean)
    .join(" ");
}

type MemorySection = { heading: string; rows: string[] };

/** Build summary sections in priority order. Receipt details follow the per-repo conclusions. */
function memorySections(memory: MemoryProjection): MemorySection[] {
  const { relay, blockers, pending_absorb, repos, children, decisions, spec, review_waivers } = memory;
  return [
    ...(relay ? [{ heading: "Session Relay", rows: relayRows(relay, memoryText) }] : []),
    {
      heading: "Blockers",
      rows: blockers.map(({ blocker_id, summary }) => `${blocker_id ?? "?"} · ${summary ?? ""}`),
    },
    {
      heading: "Pending absorption",
      rows: pending_absorb.map(
        (child) =>
          `${child.task_id} · ${child.title} · ${child.pending_without_repos ? "task-level (no repositories)" : child.pending.join(", ")}`,
      ),
    },
    {
      heading: "Accepted review dispositions",
      rows: review_waivers.map(
        (waiver) =>
          `${waiver.waiver_id} · ${waiver.disposition} · ${waiver.risk} · #${waiver.review_seq} · ${waiver.role} · ${waiver.repo}:${waiver.branch} · ${waiver.reason} · revisit: ${waiver.revisit} · approved #${waiver.approval_seq}`,
      ),
    },
    {
      heading: "Repositories",
      rows: repos.map((repo) => {
        const range = `${repo.base_sha?.slice(0, 8) ?? "?"}..${repo.head_sha?.slice(0, 8) ?? "?"}`;
        const reviews =
          repo.reviews.map((review) => `${review.role} ${showReceipt(review)}`).join(", ") || "missing";
        const { verification } = repo;
        const depth = verification.depth ? verification.depth + " " : "";
        const live = relay ? ` | Live HEAD ${repo.live_head_sha ?? "unavailable"}` : "";
        return `${repo.repo}:${repo.branch} · ${range}${live} | Review ${reviews} | Verify ${depth}${showReceipt(verification, true)} | FAT ${showReceipt(repo.fat, true)} | Deployment ${showReceipt(repo.deployment, true)}`;
      }),
    },
    {
      heading: "Children",
      rows: children.map(
        (child) =>
          `${child.task_id} · ${child.status} · ${child.title} | absorbed ${child.absorbed.join(", ") || "none"} | discarded ${child.discarded.join(", ") || "none"} | pending ${child.pending_without_repos ? "task-level" : child.pending.join(", ") || "none"}`,
      ),
    },
    { heading: "Decisions", rows: decisions.map(({ key, summary }) => `${key ?? "?"} · ${summary ?? ""}`) },
    {
      heading: "Specification",
      rows: [
        [spec.state, spec.freeze_seq !== null ? "freeze #" + spec.freeze_seq : null, spec.reason, spec.title]
          .filter(Boolean)
          .join(" · "),
        ...(spec.ssot_confirmed
          ? [`SSOT confirmed #${spec.ssot_confirmed_seq} · ${spec.ssot_confirmed_sha256}`]
          : []),
        ...(spec.addendum ? ["Addendum " + spec.addendum] : []),
        ...spec.invariants,
      ],
    },
    {
      heading: "Evidence details",
      rows: repos.flatMap((repo) => {
        const details = [
          ...repo.reviews.map((review) =>
            [review.role, review.summary, review.reason].filter(Boolean).join(" "),
          ),
          ...[repo.verification, repo.fat, repo.deployment].flatMap((fact) =>
            fact.summary ? [fact.kind + " " + fact.summary] : [],
          ),
          ...repo.verification.stages.map((stage) => `${stage.stage} ${stage.status}`),
          ...(repo.verification.skipped_stages ?? []).map(({ id, reason }) => `${id} skipped (${reason})`),
          ...Object.entries(repo.inherited).flatMap(([kind, proof]) =>
            proof ? [`inherited ${kind} @${proof.sha?.slice(0, 8) ?? "?"} ${proof.reason}`] : [],
          ),
        ];
        return details.length ? [repo.repo + " · " + repo.branch + " | " + details.join(" · ")] : [];
      }),
    },
  ];
}

/** Render from sanitized facts, prioritizing core context and reserving space to explain omissions. */
export function renderMemory(memory: MemoryProjection, budget = markdownLimit): string {
  const { task, parent_task_id, parent_title, repos } = memory;
  const limit = Math.min(budget, markdownLimit);
  const suffix = `\n\nEntries omitted or shortened. Run forge ledger list --json or forge ledger memory ${task.task_id} --json.\n`;
  const heading =
    `# Task ${task.task_id} · ${task.status}\n\n${task.title} · ${task.endpoint ?? "?"}/${task.verification_depth}` +
    (parent_task_id ? `\nParent ${parent_task_id} · ${parent_title ?? ""}` : "");
  const guidance = repos.length ? "\n\nRun forge ledger readiness for the delivery decision." : "";
  const maxBody = limit - Buffer.byteLength(suffix + guidance);
  if (Buffer.byteLength(heading) > maxBody)
    return (
      trimUtf8(heading, Math.max(0, maxBody)) + trimUtf8(guidance + suffix, limit - Math.max(0, maxBody))
    );

  const chunks = [heading];
  let size = Buffer.byteLength(heading);
  let omitted = false;
  for (const { heading, rows } of memorySections(memory)) {
    let section = "\n\n## " + heading;
    const available = heading === "Evidence details" ? Math.min(maxBody, markdownTarget) : maxBody;
    for (const row of rows) {
      const fitted =
        heading === "Session Relay"
          ? fitRelayRow(row, 600)
          : Buffer.byteLength(row) > 600
            ? trimUtf8(row, 597) + "…"
            : row;
      const entry = section + "\n- " + fitted;
      const length = Buffer.byteLength(entry);
      if (size + length > available) {
        omitted = true;
        break;
      }
      if (row !== fitted) omitted = true;
      chunks.push(entry);
      size += length;
      section = "";
    }
  }
  return chunks.join("") + guidance + (omitted ? suffix : "\n");
}
