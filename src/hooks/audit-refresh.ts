import { spawnSync } from "node:child_process";
import { deferAuditRefresh } from "../audit/archive/refresh-process";
import { logHookError } from "./diagnostics";
import type { CodexHookInput } from "../hook-protocol/hook-io";

const candidateLimit = 8;
const recentExplicitLimit = 6;
const refreshTimeoutMs = 450;
const refreshBytes = 16 * 1024 * 1024;
const diagnostic = "Session audit refresh failed";

type HookCandidates = { associated: string[]; explicit: string[] };

function mainSession(input: CodexHookInput) {
  if (input.agent_id || input.agent_type) return;
  if (input.hook_event_name !== "SessionStart" && input.hook_event_name !== "UserPromptSubmit") return;
  const session = typeof input.session_id === "string" ? input.session_id.trim() : "";
  if (session && session.length <= 512 && !/[\x00-\x1f\x7f]/.test(session)) return session;
}

/** Bound all refresh work, including startup, lookup, file traversal and reconstruction. */
export function refreshHookAudits(root: string, input: CodexHookInput): void {
  const session = mainSession(input);
  if (!session) return;
  try {
    const child = spawnSync(process.execPath, [process.argv[1], "ledger-hook", "--refresh-audits"], {
      cwd: root,
      input: JSON.stringify({ hook_event_name: input.hook_event_name, session_id: session }),
      stdio: ["pipe", "pipe", "ignore"],
      timeout: refreshTimeoutMs,
      killSignal: "SIGKILL",
    });
    if (child.error || child.status !== 0) {
      logHookError(root, diagnostic);
      const selection = child.stdout?.toString();
      if (selection) {
        const { associated, explicit } = JSON.parse(selection) as HookCandidates;
        deferAuditRefresh(root, associated.slice(0, candidateLimit));
        deferAuditRefresh(root, explicit.slice(0, Math.max(0, candidateLimit - associated.length)), session);
      }
    }
  } catch {
    logHookError(root, diagnostic);
  }
}

/** Refresh only bounded terminal candidates with an explicit event or approval association. */
export async function runHookAuditRefresh(root: string, input: CodexHookInput): Promise<void> {
  const session = mainSession(input);
  if (!session) return;
  const deadline = Date.now() + refreshTimeoutMs / 2;
  const { loadWorkbenchConfig } = await import("../workbench/config");
  if (!loadWorkbenchConfig(root).ledger.enabled) return;
  const { readAuditDatabase } = await import("../ledger/archive/files-reader");
  const db = readAuditDatabase(root);
  if (!db) return;
  try {
    db.run("PRAGMA busy_timeout = 0;");
    const rows = db
      .query<{ task_id: string }, [string, number]>(`
      SELECT task_id FROM tasks t
      WHERE status IN ('CLOSED', 'HANDED_OFF')
        AND (
          EXISTS (SELECT 1 FROM events e WHERE e.task_id = t.task_id AND e.session_id = ?1)
          OR EXISTS (
            SELECT 1 FROM fast_track_envelopes f WHERE f.task_id = t.task_id AND f.approved_session_id = ?1
          )
          OR EXISTS (
            SELECT 1 FROM runbooks b WHERE b.approved_session_id = ?1 AND (
              b.task_id = t.task_id
              OR b.runbook_id IN (
                SELECT r.runbook_id FROM releases r JOIN release_items i USING(release_id)
                WHERE i.task_id = t.task_id
              )
              OR b.runbook_id IN (
                SELECT f.redeemed_runbook_id FROM fast_track_envelopes f WHERE f.task_id = t.task_id
              )
              OR b.runbook_id IN (
                SELECT x.runbook_id FROM exact_ship_envelopes x JOIN fast_track_envelopes f USING(envelope_id)
                WHERE f.task_id = t.task_id
              )
            )
          )
        )
      ORDER BY COALESCE(t.closed_at, t.updated_at) DESC, task_id LIMIT ?2
    `)
      .all(session, candidateLimit);
    const associated = rows.map(({ task_id }) => task_id);
    // An explicit archive session can be absent from the ledger history. Inspect only
    // a few recent owners, and require the exact sidecar session before reading a summary.
    const explicit =
      rows.length >= candidateLimit
        ? []
        : db
            .query<{ task_id: string }, [number]>(`
            SELECT task_id FROM tasks WHERE status IN ('CLOSED', 'HANDED_OFF')
            ORDER BY COALESCE(closed_at, updated_at) DESC, task_id LIMIT ?
          `)
            .all(recentExplicitLimit)
            .map(({ task_id }) => task_id)
            .filter((task) => !associated.includes(task));
    // The parent can hand off the same bounded candidates if the outside deadline interrupts us.
    process.stdout.write(JSON.stringify({ associated, explicit } satisfies HookCandidates));
    const { createRefreshBudget } = await import("../rollout/refresh-budget");
    const { refreshAudit } = await import("../ledger/archive/refresh");
    const budget = createRefreshBudget({
      deadline,
      candidates: candidateLimit,
      bytes: refreshBytes,
      onError: () => logHookError(root, diagnostic),
    });
    const deferred: HookCandidates = { associated: [], explicit: [] };
    for (const task of associated) {
      refreshAudit(root, task, budget, undefined, () => deferred.associated.push(task));
    }
    for (const task of explicit) {
      refreshAudit(root, task, budget, session, () => deferred.explicit.push(task));
    }
    deferAuditRefresh(root, deferred.associated);
    deferAuditRefresh(root, deferred.explicit, session);
  } catch {
    logHookError(root, diagnostic);
  } finally {
    db.close();
  }
}
