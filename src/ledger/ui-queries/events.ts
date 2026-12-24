import type { Database } from "bun:sqlite";
import type { EventRecord } from "../base/types";

/** Read a bounded event page with an exclusive sequence cursor and optional FTS/type filters. */
export function readEventPage(
  db: Database,
  taskId: string,
  { cursor, limit, q, type }: { cursor: number | null; limit: number; q: string | null; type: string | null },
) {
  const conditions = ["e.task_id = ?"];
  const args: (number | string)[] = [taskId];
  if (cursor !== null) {
    conditions.push("e.seq < ?");
    args.push(cursor);
  }
  if (type !== null) {
    conditions.push("e.event_type = ?");
    args.push(type);
  }
  if (q !== null) {
    conditions.push("events_fts MATCH ?");
    args.push(q);
  }
  const join = q === null ? "" : "JOIN events_fts ON events_fts.rowid = e.id";
  return db
    .query<EventRecord, (number | string)[]>(
      `SELECT e.* FROM events e ${join} WHERE ${conditions.join(" AND ")} ORDER BY e.seq DESC LIMIT ?`,
    )
    .all(...args, limit + 1);
}
