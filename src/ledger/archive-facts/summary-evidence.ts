import { historicalReviewBindings } from "../spec/spec-state";
import {
  evidenceSource,
  normalizeReviewRole,
  reviewFactKind,
  type EventRecord,
  type LedgerReader,
} from "../base/types";
import { redactAuditText } from "../../shared/redact";
import type { WaiverReceipt } from "../review-facts/baseline-waivers-read";
import { accountingRoles as auditRoles } from "../cost-facts/usage";

const lifecycle = new Set([
  "TASK_OPENED",
  "TASK_REOPENED",
  "TASK_RESUMED",
  "HANDOFF_RECORDED",
  "TASK_CLOSED",
]);
const verification = ["verify", "test", "lint", "build"] as const;
type Approval = {
  approved_session_id?: string;
  created_at?: string;
  authorization_at?: string;
  approved_at?: string;
  completed_at?: string;
  revoked_at?: string;
};
type Payload = {
  kind?: string;
  status?: string;
  source?: string;
  summary?: unknown;
  meta?: Record<string, unknown>;
};
export type StageResult = {
  event: EventRecord;
  meta: Record<string, unknown>;
  kind: "review" | "manual" | (typeof verification)[number];
  status?: "pass" | "fail";
  summary?: string;
};
type Review = StageResult & { session?: string };
type EvidenceReader = Pick<
  LedgerReader,
  "db" | "workbenchRoot" | "getTask" | "getTaskEvents" | "getTaskRepos"
>;

export function time(value: unknown) {
  return typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : NaN;
}

function sessionID(value: unknown) {
  return typeof value === "string" && !/[\u0000-\u001f\u007f]/.test(value.trim())
    ? value.trim() || undefined
    : undefined;
}

function approvals(ledger: EvidenceReader, task: string): Approval[] {
  const columns = (table: string) =>
    new Set(
      ledger.db
        .query<{ name: string }, []>("SELECT name FROM pragma_table_info('" + table + "')")
        .all()
        .map(({ name }) => name),
    );
  const books = columns("runbooks");
  const fast = columns("fast_track_envelopes");
  const exact = columns("exact_ship_envelopes");
  const releases = columns("releases");
  const items = columns("release_items");
  const rows: Approval[] = [];
  const links: string[] = [];
  if (books.has("task_id")) links.push("b.task_id = ?1");
  if (
    releases.has("runbook_id") &&
    releases.has("release_id") &&
    items.has("release_id") &&
    items.has("task_id")
  )
    links.push(
      "b.runbook_id IN (SELECT r.runbook_id FROM releases r JOIN release_items i USING(release_id) WHERE i.task_id=?1)",
    );
  if (fast.has("task_id") && fast.has("redeemed_runbook_id"))
    links.push("b.runbook_id IN (SELECT redeemed_runbook_id FROM fast_track_envelopes WHERE task_id=?1)");
  if (fast.has("task_id") && fast.has("envelope_id") && exact.has("envelope_id") && exact.has("runbook_id"))
    links.push(
      "b.runbook_id IN (SELECT e.runbook_id FROM exact_ship_envelopes e JOIN fast_track_envelopes f USING(envelope_id) WHERE f.task_id=?1)",
    );
  if (books.has("runbook_id") && links.length)
    rows.push(
      ...ledger.db
        .query<Approval, [string]>(
          "SELECT b.* FROM runbooks b WHERE " + links.join(" OR ") + " ORDER BY b.runbook_id",
        )
        .all(task),
    );
  // Advance authorization is a session anchor. Redemption and the linked runbook
  // supply delivery evidence because the advance approval can precede implementation.
  const envelopes = fast.has("task_id")
    ? ledger.db
        .query<Approval & { redeemed_at?: string }, [string]>(
          "SELECT * FROM fast_track_envelopes WHERE task_id=?",
        )
        .all(task)
        .map((row) => ({
          approved_session_id: row.approved_session_id,
          created_at: row.created_at,
          authorization_at: row.approved_at,
          approved_at: row.redeemed_at,
        }))
    : [];
  return [...rows, ...envelopes];
}

export function captureEvidence(ledger: EvidenceReader, taskId: string, explicitSession?: string) {
  return ledger.db
    .transaction(() => {
      const task = ledger.getTask(taskId);
      if (!task) throw new Error("Expected an existing task ID");
      const events = ledger.getTaskEvents(taskId);
      const approvalRows = approvals(ledger, taskId);
      const anchors = new Set<string>();
      const lifecycleSessions = new Set<string>();
      const roles: Record<string, string> = Object.create(null);
      const warnings: string[] = [];
      const reviews: Review[] = [];
      const receipts: StageResult[] = [];
      const manual: StageResult[] = [];
      const rounds = new Set<string>();
      let freeze: number | null = null;
      let missingRound = false;
      const rework = {
        review_records: 0,
        review_rounds: null as number | null,
        review_blocked: 0,
        review_incomplete: 0,
        verify_failures: 0,
        test_failures: 0,
        lint_failures: 0,
        build_failures: 0,
        spec_amendments: 0,
      };
      const anchor = (value: unknown) => {
        const id = sessionID(value);
        if (id) anchors.add(id);
        return id;
      };
      for (const row of approvalRows) anchor(row.approved_session_id);
      anchor(explicitSession);
      for (const event of events) {
        const id = anchor(event.session_id);
        if (id && lifecycle.has(event.event_type)) lifecycleSessions.add(id);
        if (event.event_type === "SPEC_FROZEN") freeze = event.seq;
        if (event.event_type === "SPEC_AMENDED") {
          rework.spec_amendments++;
          freeze = null;
        }
        if (event.event_type !== "EVIDENCE_CAPTURED") continue;
        let payload: Payload;
        try {
          payload = JSON.parse(event.payload_json) ?? {};
        } catch {
          warnings.push("A ledger evidence payload could not be decoded.");
          continue;
        }
        const meta = payload.meta ?? {};
        const source = evidenceSource(payload, event.actor);
        const reviewSession = payload.kind === "review" ? (anchor(meta.session_id) ?? id) : undefined;
        if (reviewFactKind(payload) === "review") {
          if (
            meta.reused === true ||
            (!meta.backend && Array.isArray(meta.attempts) && !meta.attempts.length)
          )
            continue;
          if (
            !(
              (source === "subagent" && typeof meta.report_sha256 === "string") ||
              ((source === "tool" || source === "hook") &&
                (meta.backend || (Array.isArray(meta.attempts) && meta.attempts.length)))
            )
          )
            continue;
          if (reviewSession && typeof meta.role === "string") {
            const normalized = normalizeReviewRole(meta.role);
            const role =
              normalized.startsWith("reviewer-") || normalized === "reviewer"
                ? normalized
                : "reviewer-" + normalized;
            if (auditRoles.some((candidate) => candidate === role)) {
              const previous = roles[reviewSession];
              if (previous?.startsWith("reviewer") && previous !== role)
                warnings.push("Conflicting rollout roles");
              if (role !== "reviewer" || !previous?.startsWith("reviewer-")) roles[reviewSession] = role;
            }
          }
          const status = meta.reused_from
            ? undefined
            : meta.report_status === "blocked" || meta.report_status === "incomplete"
              ? "fail"
              : payload.status === "pass" &&
                  (meta.report_status === "pass" || (source !== "subagent" && !meta.report_status))
                ? "pass"
                : undefined;
          reviews.push({
            event,
            session: reviewSession,
            meta,
            kind: "review",
            status,
            summary: typeof payload.summary === "string" ? payload.summary : undefined,
          });
          rework.review_records++;
          if (meta.report_status === "blocked") rework.review_blocked++;
          if (meta.report_status === "incomplete") rework.review_incomplete++;
          const candidate = [
            meta.freeze_seq ?? freeze,
            event.repo,
            event.branch,
            meta.base ?? meta.base_sha,
            meta.head ?? meta.head_sha ?? event.sha,
          ];
          if (candidate.slice(1).every((value) => typeof value === "string" && value.length))
            rounds.add(JSON.stringify(candidate));
          else missingRound = true;
        }
        if (
          payload.kind === "manual" &&
          payload.source === "manual" &&
          (payload.status === "pass" || payload.status === "fail")
        ) {
          manual.push({ event, meta, kind: "manual", status: payload.status });
        }
        const kind = verification.find((candidate) => candidate === payload.kind);
        if (
          !kind ||
          (source !== "tool" && source !== "hook") ||
          meta.reused === true ||
          meta.reused_from ||
          (payload.status !== "pass" && payload.status !== "fail")
        )
          continue;
        receipts.push({ event, meta, kind, status: payload.status });
        if (payload.status === "fail") rework[`${kind}_failures`]++;
      }
      rework.review_rounds = missingRound ? null : rounds.size;
      if (missingRound) warnings.push("Some recorded reviews lack a candidate range.");
      // A review can anchor the child in payload metadata while its event belongs to the main session.
      const hasColumn = (table: string, name: string) =>
        ledger.db.query("SELECT 1 FROM pragma_table_info(?) WHERE name=?").get(table, name);
      const related = [];
      if (hasColumn("runbooks", "task_id")) related.push("SELECT task_id, approved_session_id FROM runbooks");
      if (hasColumn("fast_track_envelopes", "approved_session_id"))
        related.push("SELECT task_id, approved_session_id FROM fast_track_envelopes");
      if (hasColumn("releases", "runbook_id") && hasColumn("release_items", "task_id"))
        related.push(
          "SELECT i.task_id, b.approved_session_id FROM release_items i JOIN releases r USING(release_id) JOIN runbooks b USING(runbook_id)",
        );
      const peerAnchors = ledger.db
        .query<
          { task_id: string; session_id: string; created_at: string; closed_at: string | null },
          [string]
        >(`
      WITH anchors(task_id, session_id) AS (
        SELECT task_id, session_id FROM events WHERE session_id IS NOT NULL
        UNION SELECT task_id, json_extract(payload_json,'$.meta.session_id') FROM events
          WHERE event_type='EVIDENCE_CAPTURED' AND json_valid(payload_json)
          AND json_extract(payload_json,'$.kind')='review'
        ${related.map((query) => "UNION " + query).join("\n")}
      )
      SELECT anchors.task_id, anchors.session_id, tasks.created_at, tasks.closed_at
      FROM anchors JOIN tasks USING(task_id) WHERE anchors.task_id != ? AND anchors.session_id IS NOT NULL
    `)
        .all(taskId);
      const closed = events.findLast((event) => event.event_type === "TASK_CLOSED");
      const rawWaivers =
        closed && task.status === "CLOSED" ? JSON.parse(closed.payload_json)?.baseline_waivers : undefined;
      const baselineWaivers = Array.isArray(rawWaivers)
        ? rawWaivers.map((item: WaiverReceipt) => ({
            waiver_id: redactAuditText(item.waiver_id),
            repo: redactAuditText(item.repo),
            stage_id: redactAuditText(item.stage_id),
            head: redactAuditText(item.head),
            verification_seq: item.verification_seq,
            targeted_seq: item.targeted_seq,
          }))
        : undefined;
      return {
        task,
        peerAnchors,
        baselineWaivers,
        repos: ledger.getTaskRepos(taskId),
        events,
        reviewBindings: historicalReviewBindings(ledger, taskId),
        approvalRows,
        anchors: [...anchors].sort(),
        lifecycleSessions,
        roles,
        reviews,
        receipts,
        manual,
        rework,
        warnings,
      };
    })
    .deferred();
}

export type Evidence = ReturnType<typeof captureEvidence>;
