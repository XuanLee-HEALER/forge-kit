import { existsSync, realpathSync } from "node:fs";
import { readVisibleAuditSummaries } from "../ledger/archive/files-reader";
import { ledgerDbPath } from "../ledger/base/types";
import { tokenFields } from "../ledger/cost-facts/usage";
import { Ledger } from "../ledger/store";
import { readRegisteredSessionTasks } from "../ledger/ui-queries/sessions";
import type { SessionRecord } from "./sessions";

interface SessionResult {
  name: string;
  started_at: string;
  dir: string;
  session_id: string;
  forge_task: string[] | null;
  audit: string[] | null;
  tokens: number | null;
}

interface Association {
  tasks: Set<string>;
  audits: Set<string>;
  usage: Map<string, number | null>;
}

function addAuditFacts(associations: Map<string, Association>, task: string, summary: unknown): void {
  if (typeof summary !== "object" || summary === null) return;
  const archive = summary as {
    task_id?: string;
    archive_status?: string;
    billing_usage_incomplete?: boolean;
    usage_missing?: unknown;
    sessions?: {
      session_id: string;
      usage?: Record<string, unknown>;
      started_at?: string | null;
      ended_at?: string | null;
    }[];
  };
  if (archive.task_id !== task || !Array.isArray(archive.sessions)) return;
  for (const session of archive.sessions) {
    if (!session || typeof session.session_id !== "string") continue;
    const association = associations.get(session.session_id);
    if (!association) continue;
    association.tasks.add(task);
    association.audits.add(task);
    const total = session.usage?.total_tokens;
    const signature = JSON.stringify([
      session.started_at ?? null,
      session.ended_at ?? null,
      ...tokenFields.map((field) => session.usage?.[field] ?? null),
    ]);
    const value =
      typeof total === "number" &&
      Number.isSafeInteger(total) &&
      total >= 0 &&
      archive.archive_status !== "no_rollout" &&
      archive.billing_usage_incomplete !== true &&
      (archive.usage_missing === undefined ||
        (Array.isArray(archive.usage_missing) && !archive.usage_missing.includes("total_tokens")))
        ? total
        : null;
    association.usage.set(signature, association.usage.get(signature) === null ? null : value);
  }
}

function groupAssociations(root: string, rows: SessionRecord[]): Map<string, Association> {
  const associations = new Map<string, Association>();
  for (const row of rows)
    associations.set(row.session_id, { tasks: new Set(), audits: new Set(), usage: new Map() });
  if (existsSync(ledgerDbPath(root))) {
    try {
      const ledger = new Ledger(root, { readonly: true });
      try {
        for (const fact of readRegisteredSessionTasks(ledger.db, [...associations.keys()])) {
          associations.get(fact.session_id)?.tasks.add(fact.task_id);
        }
      } finally {
        ledger.closeDb();
      }
    } catch {
      // Preserve registered session history when the ledger cannot be read.
    }
  }
  try {
    for (const { task, summary } of readVisibleAuditSummaries(root))
      addAuditFacts(associations, task, summary);
  } catch {
    // An unavailable audit directory does not invalidate session history.
  }
  return associations;
}

function result(row: SessionRecord, association?: Association): SessionResult {
  const array = (items?: Set<string>) => (items?.size ? [...items].sort() : null);
  // Every audit contributes its task ID. A ledger-only task leaves the session usage incomplete.
  const completeUsage = association && association.audits.size === association.tasks.size;
  return {
    name: row.name,
    started_at: row.started_at,
    dir: row.cwd,
    session_id: row.session_id,
    forge_task: array(association?.tasks),
    audit: array(association?.audits),
    tokens: completeUsage && association.usage.size === 1 ? [...association.usage.values()][0] : null,
  };
}

/** Filter dates and paths before per-workbench reads, then search the complete display projection. */
export function querySessions(
  registry: SessionRecord[],
  query: string[],
  opts: { days?: number; dir?: string; limit?: number },
): SessionResult[] {
  const cutoff = opts.days ? Date.now() - opts.days * 86_400_000 : -Infinity;
  const filterDir = opts.dir?.toLowerCase();
  const rows = registry.filter(
    (row) =>
      Date.parse(row.started_at) >= cutoff && (!filterDir || row.cwd.toLowerCase().includes(filterDir)),
  );
  const groups = new Map<string, SessionRecord[]>();
  const results: SessionResult[] = [];
  for (const row of rows) {
    let root: string;
    try {
      root = realpathSync.native(row.workbench_root);
      if (root !== row.workbench_root) throw new Error("Session workbench changed");
    } catch {
      results.push(result(row));
      continue;
    }
    const group = groups.get(root) ?? [];
    group.push(row);
    groups.set(root, group);
  }
  for (const [root, group] of groups) {
    const associations = groupAssociations(root, group);
    for (const row of group) results.push(result(row, associations.get(row.session_id)));
  }
  const terms = query.map((word) => word.toLowerCase());
  return results
    .filter((row) =>
      terms.every((term) =>
        Object.values(row).some((field) => field !== null && String(field).toLowerCase().includes(term)),
      ),
    )
    .sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at))
    .slice(0, opts.limit ?? results.length);
}

/** Render the same query fields as the JSON output in stable text columns. */
export function renderSessions(rows: SessionResult[]): string {
  const headers = ["NAME", "STARTED", "DIR", "SESSION", "FORGE_TASK", "AUDIT", "TOKENS"];
  const lines = [
    headers,
    ...rows.map((row) => [
      row.name,
      row.started_at,
      row.dir,
      row.session_id,
      row.forge_task?.join(",") ?? "-",
      row.audit?.join(",") ?? "-",
      row.tokens?.toString() ?? "-",
    ]),
  ];
  const widths = headers.map((header) => header.length);
  for (const line of lines) {
    for (const [index, field] of line.entries()) widths[index] = Math.max(widths[index], field.length);
  }
  return lines
    .map((line) =>
      line
        .map((field, index) => (index === line.length - 1 ? field : field.padEnd(widths[index])))
        .join("  "),
    )
    .join("\n");
}
