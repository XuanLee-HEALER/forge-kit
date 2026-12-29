import { tasksCreatedSince, evidenceCapturedSince } from "./task-history";
import { evidenceSource, reviewFactKind, type LedgerReader } from "../base/types";

function tally(counts: Record<string, number>, key: string) {
  counts[key] = (counts[key] ?? 0) + 1;
}
/** Aggregate historical statistics in one deferred read snapshot, including older schemas. */
export function ledgerStats(ledger: Pick<LedgerReader, "db">, days?: number) {
  if (days !== undefined && (!Number.isSafeInteger(days) || days <= 0))
    throw new Error("--days must be a positive integer");
  const since = days === undefined ? "" : new Date(Date.now() - days * 86400000).toISOString();
  return ledger.db
    .transaction(() => {
      const tables = new Set(
        ledger.db
          .query("SELECT name FROM sqlite_master WHERE type='table'")
          .all()
          .map((row) => (row as { name: string }).name),
      );
      const tasks = {
        by_status: { OPEN: 0, HANDED_OFF: 0, CLOSED: 0, CANCELLED: 0, ABANDONED: 0 },
        by_endpoint: Object.create(null) as Record<string, number>,
      };
      const durations: number[] = [];
      if (tables.has("tasks"))
        for (const row of tasksCreatedSince(ledger.db, since)) {
          tally(tasks.by_status, row.status);
          tally(tasks.by_endpoint, row.endpoint);
          if (row.status === "CLOSED" && row.closed_at)
            durations.push(Date.parse(row.closed_at) - Date.parse(row.created_at));
        }
      durations.sort((a, b) => a - b);
      const n = durations.length;
      const durations_ms = {
        average: n ? durations.reduce((a, b) => a + b, 0) / n : null,
        median: n ? (durations[Math.floor((n - 1) / 2)] + durations[Math.floor(n / 2)]) / 2 : null,
      };
      type Counts = { pass: number; fail: number };
      const verifications: Record<string, Record<string, Counts>> = Object.create(null);
      const reviews: Record<string, Counts & { fallback: number }> = Object.create(null);
      if (tables.has("events"))
        for (const row of evidenceCapturedSince(ledger.db, since)) {
          const p = JSON.parse(row.payload_json);
          if (reviewFactKind(p) === "review_selection" || !["pass", "fail", "fallback"].includes(p.status))
            continue;
          const status = p.status === "fail" ? "fail" : "pass";
          const sources = (verifications[p.kind] ??= Object.create(null));
          const counts = (sources[evidenceSource(p, row.actor)] ??= { pass: 0, fail: 0 });
          counts[status]++;
          if (p.kind === "review") {
            const role = (reviews[p.meta?.role ?? "default"] ??= { pass: 0, fail: 0, fallback: 0 });
            role[status]++;
            if (p.status === "fallback" || p.meta?.fallback_used || p.meta?.original_failure) role.fallback++;
          }
        }
      const runbooks = { PENDING: 0, APPROVED: 0, COMPLETED: 0, REVOKED: 0 };
      if (tables.has("runbooks"))
        for (const row of ledger.db.query("SELECT status FROM runbooks WHERE created_at>=?").all(since) as {
          status: string;
        }[])
          tally(runbooks, row.status);
      return { tasks, durations_ms, verifications, reviews, runbooks };
    })
    .deferred();
}
