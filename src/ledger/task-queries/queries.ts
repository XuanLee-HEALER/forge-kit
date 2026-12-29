import type { Database } from "bun:sqlite";
import { getActiveDecisions } from "../spec/decision-queries";
import { availableHandoffs } from "../delivery-plan/handoff-queries";
import {
  evidenceSource,
  type EventRecord,
  type LedgerReader,
  type TaskBlockerRecord,
  type TaskRecord,
} from "../base/types";

export interface TaskReader extends LedgerReader {
  getTaskBlockers(task_id: string): TaskBlockerRecord[];
}

export function handedOffOwner(ledger: Pick<LedgerReader, "db">, repo: string, branch: string) {
  return ledger.db
    .query<TaskRecord, [string, string]>(
      "SELECT t.* FROM tasks t JOIN task_repos tr USING(task_id) WHERE canonical_repo(tr.repo) = canonical_repo(?) AND tr.branch=? AND t.status='HANDED_OFF'",
    )
    .get(repo, branch);
}

export {
  findOpenTasksByRepoBranch,
  findOpenTasksByRepoCommits,
  getTask,
  getTaskBlockers,
  getTaskEvents,
  getTaskRepos,
  listOpenTasks,
} from "../base/read-queries";

export interface QueryParams {
  q?: string;
  repo?: string;
  status?: string;
  since?: string;
  limit?: number;
}

export function query(db: Database, params: QueryParams): { tasks: TaskRecord[]; events: EventRecord[] } {
  const limit = params.limit ?? 50;
  const where: string[] = [];
  const args: (string | number)[] = [];

  if (params.status) {
    where.push("t.status = ?");
    args.push(params.status);
  }
  if (params.since) {
    where.push("t.updated_at >= ?");
    args.push(params.since);
  }
  if (params.repo) {
    where.push(
      "EXISTS (SELECT 1 FROM task_repos tr WHERE tr.task_id = t.task_id AND canonical_repo(tr.repo) = canonical_repo(?))",
    );
    args.push(params.repo);
  }

  const sql = `SELECT t.* FROM tasks t ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY t.updated_at DESC LIMIT ?`;
  const tasks = db.query(sql).all(...args, limit) as TaskRecord[];

  let events: EventRecord[] = [];
  if (params.q && params.q.trim()) {
    const evWhere: string[] = ["events_fts MATCH ?"];
    const evArgs: (string | number)[] = [params.q.trim()];
    if (params.status) {
      evWhere.push("t.status = ?");
      evArgs.push(params.status);
    }
    if (params.since) {
      evWhere.push("e.ts >= ?");
      evArgs.push(params.since);
    }
    if (params.repo) {
      evWhere.push(
        "(canonical_repo(e.repo) = canonical_repo(?) OR EXISTS (SELECT 1 FROM task_repos tr WHERE tr.task_id = e.task_id AND canonical_repo(tr.repo) = canonical_repo(?)))",
      );
      evArgs.push(params.repo, params.repo);
    }
    events = db
      .query(
        `SELECT e.* FROM events e
         INNER JOIN events_fts f ON f.rowid = e.id
         INNER JOIN tasks t ON t.task_id = e.task_id
         WHERE ${evWhere.join(" AND ")}
         ORDER BY e.ts DESC LIMIT ?`,
      )
      .all(...evArgs, limit) as EventRecord[];
  }
  return { tasks, events };
}

export function formatCompactContext(ledger: TaskReader, maxTasks = 8): string {
  const open = ledger.listOpenTasks().slice(0, maxTasks);
  const count = availableHandoffs(ledger).length;
  const quiet = count
    ? "Handoffs awaiting release: " +
      count +
      ' (run forge ledger release create --from-handoffs --title "<title>")'
    : "";
  if (!open.length) return quiet;
  const lines: string[] = ["[Workbench Active Task Ledgers]"];
  for (const t of open) {
    const repos = ledger.getTaskRepos(t.task_id);
    const repoDesc =
      repos.map((r) => `${r.repo}:${r.branch}${r.head_sha ? `@${r.head_sha.slice(0, 7)}` : ""}`).join(", ") ||
      "no-repo";

    const openBlockers = ledger.getTaskBlockers(t.task_id).filter((b) => b.status === "OPEN");
    const blockerText =
      openBlockers.length > 0
        ? ` | blockers: ${openBlockers.map((b) => `${b.blocker_id}(${b.summary.slice(0, 40)})`).join(", ")}`
        : "";

    const activeDecs = getActiveDecisions(ledger.db, t.task_id)
      .filter((d) => d.key && d.summary)
      .slice(-2)
      .map((d) => `${d.key}=${d.summary}`)
      .join("; ");

    const specState = ledger.getSpecState(t.task_id);
    const recentEvidence = ledger.db
      .query(
        "SELECT actor, payload_json FROM events WHERE task_id = ? AND event_type = 'EVIDENCE_CAPTURED' ORDER BY seq DESC LIMIT 4",
      )
      .all(t.task_id) as Pick<EventRecord, "actor" | "payload_json">[];
    const evidence = recentEvidence
      .map((row) => {
        const payload = JSON.parse(row.payload_json);
        return `[${evidenceSource(payload, row.actor)}] ${payload.kind}/${payload.status}`;
      })
      .join(", ");
    const driftCount = specState.drifted_files.length + specState.drifted_locked_tests.length;
    const specBadge =
      specState.state === "FROZEN"
        ? ` | spec:FROZEN${driftCount ? `(DRIFT:${driftCount})` : ""}`
        : specState.state === "AMENDED"
          ? ` | spec:AMENDED(${specState.amend_scope ?? "?"})`
          : "";

    lines.push(
      `- ${t.task_id} (${t.endpoint}/${t.verification_depth}): ${t.title} [${repoDesc}]${specBadge}${evidence ? " | " + evidence : ""}${blockerText}${activeDecs ? ` | decisions: ${activeDecs}` : ""}`,
    );
  }
  if (quiet) lines.push(quiet);
  return lines.join("\n");
}

/** Return the active navigation tasks in display order. */
export function navigationTasks(db: Database) {
  return db
    .query<TaskRecord, []>(
      "SELECT * FROM tasks WHERE status IN ('OPEN','HANDED_OFF') ORDER BY updated_at DESC, task_id",
    )
    .all();
}
