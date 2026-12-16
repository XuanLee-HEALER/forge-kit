import type { ReadLedger } from "./ledger-reader";
import type { EventRecord } from "../../ledger/types";
import { invalidRequest } from "../http/http-error";
import { redactClosedEvent } from "./archive-redaction";

/** Read one task's latest event page with an exclusive sequence cursor. */
export function events(
  ledger: ReadLedger,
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
  let rows: EventRecord[];
  try {
    rows = ledger.db
      .query<EventRecord, (number | string)[]>(
        `SELECT e.* FROM events e ${join} WHERE ${conditions.join(" AND ")} ORDER BY e.seq DESC LIMIT ?`,
      )
      .all(...args, limit + 1);
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (
      q !== null &&
      /fts5:|unterminated string|malformed MATCH expression|no such column: (?!e\.)/i.test(message)
    )
      throw invalidRequest("Check the full-text search expression and retry.");
    throw error;
  }
  const next_cursor = rows.length > limit ? rows[limit - 1].seq : null;
  const closed = ledger.getTask(taskId)?.status === "CLOSED";
  const events = rows.slice(0, limit).map(({ payload_json, ...row }) => {
    const event = { ...row, payload: decode(payload_json) };
    return closed ? redactClosedEvent(ledger.workbenchRoot, event) : event;
  });
  return { events, next_cursor };
}

/** Verify only the explicitly requested task chain, without repairing ledger records. */
export function verifyChain(ledger: ReadLedger, taskId: string) {
  return ledger.verify(taskId);
}

function decode(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}
