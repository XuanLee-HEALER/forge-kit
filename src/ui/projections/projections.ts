import { readEventPage } from "../../ledger/ui-queries/events";
import type { ReadLedger } from "./ledger-reader";
import type { EventRecord } from "../../ledger/base/types";
import { invalidRequest } from "../http/http-error";
import { redactClosedEvent } from "./archive-redaction";

/** Read one task's latest event page with an exclusive sequence cursor. */
export function events(
  ledger: ReadLedger,
  taskId: string,
  { cursor, limit, q, type }: { cursor: number | null; limit: number; q: string | null; type: string | null },
) {
  let rows: EventRecord[];
  try {
    rows = readEventPage(ledger.db, taskId, { cursor, limit, q, type });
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
  const status = ledger.getTask(taskId)?.status;
  const closed = status === "CLOSED" || status === "ABANDONED";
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
