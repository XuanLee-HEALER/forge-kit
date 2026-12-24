import { normalizeReviewRole, type TaskReadAccess, type TaskRecord } from "../../ledger/types";
import { sha256Hex } from "../../shared/hash";
import { accountingRoles } from "../../ledger/cost/usage";
import { taskNotFound } from "../http/http-error";
import { withReadLedger } from "../projections/ledger-reader";
import type { Instance } from "../registry";
import { redactUiText } from "../response-redaction";

type Window = { start: number; end: number };
export type SessionScope = Window & { excluded: readonly Window[]; digest: string };
type Peer = Pick<TaskRecord, "task_id" | "created_at" | "closed_at"> & { session_id: string };
type Anchor = { task_id: string; session_id: string; event_type: string | null; role: string | null };
const lifecycle = new Set([
  "TASK_OPENED",
  "TASK_REOPENED",
  "TASK_RESUMED",
  "HANDOFF_RECORDED",
  "TASK_CLOSED",
]);
const canonicalRoles = new Set<string>(accountingRoles);

/** A public identifier must survive URI and redaction round trips unchanged. */
export function publicSessionId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,255}$/.test(value) &&
    redactUiText(value) === value
  );
}

/** Collect the task, lifecycle and review anchors and competing task windows from one M1 snapshot. */
function readEvidence(ledger: TaskReadAccess, taskId: string) {
  const task = ledger.getTask(taskId);
  if (!task) throw taskNotFound();
  const rows = ledger.db
    .query<Anchor, [string]>(`
    SELECT task_id, session_id, event_type, NULL AS role
    FROM events WHERE task_id = ?1 AND session_id IS NOT NULL
    UNION ALL
    SELECT task_id, json_extract(payload_json, '$.meta.session_id'), NULL,
           json_extract(payload_json, '$.meta.role')
    FROM events WHERE task_id = ?1 AND event_type = 'EVIDENCE_CAPTURED'
      AND CASE WHEN json_valid(payload_json)
               THEN json_extract(payload_json, '$.kind') = 'review' ELSE 0 END
  `)
    .all(taskId);
  const anchors = new Set<string>();
  const lifecycleAnchors = new Set<string>();
  const roleHints = new Map<string, Set<string>>();
  for (const row of rows) {
    if (!publicSessionId(row.session_id)) continue;
    anchors.add(row.session_id);
    if (row.event_type && lifecycle.has(row.event_type)) lifecycleAnchors.add(row.session_id);
    if (typeof row.role !== "string") continue;
    const normalized = normalizeReviewRole(row.role);
    const role =
      normalized === "reviewer" || normalized.startsWith("reviewer-") ? normalized : "reviewer-" + normalized;
    if (!canonicalRoles.has(role)) continue;
    const hints = roleHints.get(row.session_id) ?? new Set<string>();
    hints.add(role);
    roleHints.set(row.session_id, hints);
  }
  const peers = ledger.db
    .query<Peer, [string]>(`
    WITH anchors(task_id, session_id) AS (
      SELECT task_id, session_id FROM events WHERE task_id <> ?1 AND session_id IS NOT NULL
      UNION
      SELECT task_id, json_extract(payload_json, '$.meta.session_id')
      FROM events WHERE task_id <> ?1 AND event_type = 'EVIDENCE_CAPTURED'
        AND CASE WHEN json_valid(payload_json)
                 THEN json_extract(payload_json, '$.kind') = 'review' ELSE 0 END
      UNION
      SELECT task_id, approved_session_id FROM runbooks WHERE task_id <> ?1
      UNION
      SELECT task_id, approved_session_id FROM fast_track_envelopes WHERE task_id <> ?1
      UNION
      SELECT i.task_id, b.approved_session_id
      FROM release_items i JOIN releases USING (release_id) JOIN runbooks b USING (runbook_id)
      WHERE i.task_id <> ?1
      UNION
      SELECT f.task_id, b.approved_session_id
      FROM fast_track_envelopes f JOIN runbooks b ON b.runbook_id = f.redeemed_runbook_id
      WHERE f.task_id <> ?1
      UNION
      SELECT f.task_id, b.approved_session_id
      FROM fast_track_envelopes f JOIN exact_ship_envelopes USING (envelope_id)
      JOIN runbooks b USING (runbook_id) WHERE f.task_id <> ?1
    )
    SELECT task_id, session_id, created_at, closed_at
    FROM anchors JOIN tasks USING (task_id) WHERE session_id IS NOT NULL
    ORDER BY task_id, session_id
  `)
    .all(taskId)
    .filter(({ session_id }) => publicSessionId(session_id));
  return { task, anchors: [...anchors].sort(), lifecycleAnchors, peers, roleHints, captured: Date.now() };
}

export type SessionEvidence = ReturnType<typeof readEvidence>;

/** Capture read-only authorization evidence before inspecting any Codex path. */
export function sessionEvidence(instance: Instance, taskId: string): SessionEvidence {
  return withReadLedger(instance.root, (ledger) => readEvidence(ledger, taskId));
}

/** Recognize the two terminal states whose lists are served entirely from summaries. */
export function terminalTask(task: Pick<TaskRecord, "status">): boolean {
  return task.status === "CLOSED" || task.status === "CANCELLED";
}

/** Clamp both open and closed windows to the same pagination snapshot instant. */
export function taskWindow(task: Pick<TaskRecord, "created_at" | "closed_at">, asOf: number): Window {
  return {
    start: Date.parse(task.created_at),
    end: Math.min(asOf, task.closed_at ? Date.parse(task.closed_at) : asOf),
  };
}

/** Normalize inclusive overlaps so identical authorization always has the same digest. */
export function makeScope(
  evidence: SessionEvidence,
  asOf: number,
  peers: Peer[],
  binding: unknown,
): SessionScope {
  const { start, end } = taskWindow(evidence.task, asOf);
  const overlaps = peers
    .map((peer) => taskWindow(peer, asOf))
    .map((window) => ({
      start: Number.isFinite(window.start) ? Math.max(start, window.start) : start,
      end: Number.isFinite(window.end) ? Math.min(end, window.end) : end,
    }))
    .filter((window) => window.start <= window.end)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const excluded: Window[] = [];
  for (const interval of overlaps) {
    const previous = excluded.at(-1);
    if (previous && interval.start <= previous.end + 1) previous.end = Math.max(previous.end, interval.end);
    else excluded.push(interval);
  }
  return { start, end, excluded, digest: sha256Hex(JSON.stringify([start, end, excluded, binding])) };
}

/** Return the containing authorization interval, excluding unknown or overlapping ownership. */
export function scopeInterval(scope: SessionScope, timestamp: string | null): number | null {
  const time = timestamp === null ? NaN : Date.parse(timestamp);
  if (!(time >= scope.start && time <= scope.end)) return null;
  const next = scope.excluded.findIndex(({ end }) => time <= end);
  if (next === -1) return scope.excluded.length;
  return time < scope.excluded[next].start ? next : null;
}

/** Unknown timestamps and overlapping ownership are ineligible for either transcript view. */
export function scopeAllows(scope: SessionScope, timestamp: string | null): boolean {
  return scopeInterval(scope, timestamp) !== null;
}

/** An unattributed cumulative span can contribute only when the entire interval belongs to the task. */
export function scopeIncludesSpan(scope: SessionScope, from: string | null, to: string | null): boolean {
  if (!scopeAllows(scope, from) || !scopeAllows(scope, to)) return false;
  const start = Date.parse(from!);
  const end = Date.parse(to!);
  return start <= end && !scope.excluded.some((window) => window.start <= end && window.end > start);
}
