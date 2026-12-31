import type { Database, SQLQueryBindings } from "bun:sqlite";
import type { TaskRecord } from "../base/types";

export type ArchiveFilter = {
  limit: number;
  cursor: number;
  q?: string;
  status?: string;
};

const terminal = "status IN ('CLOSED','CANCELLED','ABANDONED')";
type ArchiveRow = TaskRecord & { max_seq: number | null };

/** Return active metadata only, including handed-off work. */
export function readActiveTasks(db: Database) {
  return db
    .query<TaskRecord, []>(
      "SELECT * FROM tasks WHERE status IN ('OPEN','HANDED_OFF') ORDER BY updated_at DESC, task_id ASC",
    )
    .all();
}

/** Count terminal tasks without reading any event payloads. */
export function archivedTaskCount(db: Database) {
  return db.query<{ total: number }, []>(`SELECT COUNT(*) AS total FROM tasks WHERE ${terminal}`).get()!
    .total;
}

/** Count and page the same filtered snapshot, retaining only the last event sequence for cache identity. */
export function readArchivedTasks(db: Database, filter?: ArchiveFilter) {
  const clauses = [terminal];
  const bindings: SQLQueryBindings[] = [];
  if (filter?.status) {
    clauses.push("status=?");
    bindings.push(filter.status);
  }
  if (filter?.q) {
    clauses.push("(instr(lower(task_id),lower(?))>0 OR instr(lower(title),lower(?))>0)");
    bindings.push(filter.q, filter.q);
  }
  const where = clauses.join(" AND ");
  return db.transaction(() => {
    const total = db
      .query<{ total: number }, SQLQueryBindings[]>(`SELECT COUNT(*) AS total FROM tasks WHERE ${where}`)
      .get(...bindings)!.total;
    const rows = db
      .query<ArchiveRow, SQLQueryBindings[]>(
        `SELECT tasks.*, (SELECT MAX(seq) FROM events WHERE task_id=tasks.task_id) AS max_seq
      FROM tasks WHERE ${where} ORDER BY updated_at DESC, task_id ASC${filter ? " LIMIT ? OFFSET ?" : ""}`,
      )
      .all(...bindings, ...(filter ? [filter.limit, filter.cursor] : []));
    return { rows, total };
  })();
}
