import { tasksByUpdate } from "../../ledger/domain-queries/task-history";
import { archivedReviewWaivers } from "../../ledger/archive/review-waivers";
import { readBreakGlassFromDb, breakGlassLockMessage } from "../../ledger/break-glass";
import { auditTask, autoAudit } from "../../ledger/archive/files";
import { pruneAuditTraces } from "../../ledger/archive/prune";
import { lifecycleSession } from "../../ledger/base/session";
import { redactAuditText } from "../../shared/redact";
import { closeWithSweepHint } from "../../workbench-ops/wb-git-sweep";
import { loadWorkbenchConfig } from "../../workbench/config";
import { handedOffOwner } from "../../ledger/task-queries/queries";
import type { Ledger } from "../../ledger/store";
import { cleanupAfterClose } from "../../ledger/maintenance/runs-lifecycle";
import { pruneActiveCaches, pruneHeavyRuns } from "../../ledger/maintenance/heavy-runs";
import { pruneTaskRuns } from "../../ledger/task-lifecycle/task-runs";
import { childSummaries } from "../../ledger/child-facts/children";
import { evidenceSource, type TaskRecord } from "../../ledger/base/types";
import type { absorb } from "../../ledger/absorb/absorb";
import { specStatus } from "./command-context";
import { projectPhase } from "../../ledger/phase/phase-projection";

/** Report exactly the accepted scope. The parent can still have unrelated readiness gaps. */
export function printAbsorption(receipt: ReturnType<typeof absorb>) {
  const action = receipt.reason ? "Discarded" : "Absorbed";
  console.log(
    `${action} ${receipt.child_id} (close #${receipt.close_seq}) · parent ${receipt.parent_id}${receipt.reused ? " · reused" : ""}`,
  );
  if (receipt.reason) console.log((receipt.repos.join(", ") || "Entire child") + " · " + receipt.reason);
  for (const row of receipt.results) {
    console.log(
      `${row.repo}:${row.branch} ${row.is_new ? "new from " + row.base_sha : row.old_head} → ${row.new_head}`,
    );
    console.log(`  Child ${row.child_branch} ${row.child_base}..${row.child_head}`);
    for (const role of row.review) {
      const ranges = role.intervals.map(({ base, head }) => base + ".." + head);
      console.log("  Review " + role.role + " · " + (ranges.join(", ") || "no covered intervals"));
    }
    console.log("  Verification · " + (row.verification.inherited ? "inherited" : "required"));
    for (const gap of row.gaps) console.log("  Gap · " + gap);
    for (const step of row.next_steps) console.log("  " + step);
  }
  console.log("Check remaining gaps with forge ledger readiness " + Bun.$.escape(receipt.parent_id));
}

function printArchiveResult(result: unknown) {
  console.log(
    JSON.stringify(result, (_key, value) => (typeof value === "string" ? redactAuditText(value) : value), 2),
  );
}

/** Include only direct children, including closed children awaiting a decision. */
function related(ledger: Ledger, task: TaskRecord) {
  return { ...task, children: childSummaries(ledger, task.task_id) };
}

/** Attach phase data only to explicitly enabled tasks in status queries. */
function statusTask(ledger: Ledger, task: TaskRecord) {
  const phase = projectPhase(ledger, task.task_id);
  return { ...related(ledger, task), ...(phase && { phase }) };
}

/** Keep closed but unresolved children visible alongside active work. */
function printRelations(task: ReturnType<typeof related>) {
  console.log(
    `${task.task_id} · ${task.status} · ${task.title} · parent_task_id=${task.parent_task_id ?? "null"} · children=${task.children.length}`,
  );
  for (const row of task.children) {
    console.log(
      `  ${row.task_id} · ${row.status} · absorbed=[${row.absorbed.join(", ")}] discarded=[${row.discarded.join(", ")}] pending=[${row.pending.join(", ")}]`,
    );
  }
}

export const queryCommands = {
  list(ledger: Ledger, json: boolean) {
    const tasks = tasksByUpdate(ledger.db);
    if (json)
      console.log(
        JSON.stringify(
          tasks.map((t) => related(ledger, t)),
          null,
          2,
        ),
      );
    else if (!tasks.length) console.log("No task ledgers.");
    else for (const task of tasks) printRelations(related(ledger, task));
  },
  status(
    ledger: Ledger,
    values: { task?: string; repo?: string; branch?: string; json: boolean },
    summary = false,
  ) {
    const emergency = readBreakGlassFromDb(ledger.db);
    if (emergency?.status === "ACTIVE") console.error(breakGlassLockMessage(emergency));
    if (values.task) {
      const task = ledger.getTask(values.task);
      if (!task) throw new Error(`Task not found: ${values.task}`);
      const events = ledger.getTaskEvents(values.task);
      const closed =
        task.status === "CLOSED" && events.findLast((event) => event.event_type === "TASK_CLOSED");
      const baselineWaivers = closed && JSON.parse(closed.payload_json).baseline_waivers;
      const review_waivers = closed ? archivedReviewWaivers(events) : [];
      const phase = projectPhase(ledger, task.task_id);
      const data = {
        task: related(ledger, task),
        ...(phase && { phase }),
        spec: specStatus(ledger.getSpecState(values.task)),
        repos: ledger.getTaskRepos(values.task),
        blockers: ledger.getTaskBlockers(values.task),
        events,
        ...(baselineWaivers && { baseline_waivers: baselineWaivers }),
        ...(review_waivers.length && { review_waivers }),
        evidence: events
          .filter((event) => event.event_type === "EVIDENCE_CAPTURED")
          .map((event) => {
            const payload = JSON.parse(event.payload_json);
            return `[${evidenceSource(payload, event.actor)}] ${payload.kind}/${payload.status}`;
          }),
      };
      if (summary) {
        printRelations(data.task);
        if (task.status === "ABANDONED") {
          const abandoned = events.findLast((event) => event.event_type === "TASK_ABANDONED");
          if (abandoned)
            console.log(
              `  Abandoned: ${JSON.parse(abandoned.payload_json).reason} (${abandoned.actor}, ${abandoned.ts})`,
            );
        }
        if (phase) console.log("  Phase " + JSON.stringify(phase));
        for (const row of data.repos)
          console.log(`  ${row.repo}:${row.branch} @ ${row.head_sha ?? "unknown"}`);
        for (const waiver of review_waivers) console.log("  " + JSON.stringify(waiver));
        for (const item of data.evidence) console.log("  " + item);
      } else console.log(JSON.stringify(data, null, 2));
    } else if (values.repo && values.branch) {
      const tasks = ledger.findOpenTasksByRepoBranch(values.repo, values.branch);
      const owner = handedOffOwner(ledger, values.repo, values.branch);
      if (owner) tasks.push(owner);
      const exemption = ledger.findActiveExemption(values.repo, values.branch);
      console.log(JSON.stringify({ tasks: tasks.map((t) => statusTask(ledger, t)), exemption }, null, 2));
    } else {
      const open = ledger.listOpenTasks();
      if (values.json) {
        console.log(
          JSON.stringify(
            open.map((t) => ({
              ...statusTask(ledger, t),
              repos: ledger.getTaskRepos(t.task_id),
              blockers: ledger.getTaskBlockers(t.task_id),
            })),
            null,
            2,
          ),
        );
      } else if (open.length === 0) {
        console.log("No OPEN task ledgers.");
      } else {
        console.log(ledger.formatCompactContext(50));
        for (const t of open) {
          const task = related(ledger, t);
          if (task.parent_task_id || task.children.length) printRelations(task);
          const phase = projectPhase(ledger, t.task_id);
          if (phase) console.log(`  ${t.task_id} · Phase ${JSON.stringify(phase)}`);
        }
      }
    }
  },

  query(
    ledger: Ledger,
    values: {
      q?: string;
      repo?: string;
      status?: string;
      since?: string;
      limit: string;
      json: boolean;
    },
  ) {
    const res = ledger.query({
      q: values.q,
      repo: values.repo,
      status: values.status,
      since: values.since,
      limit: Number(values.limit),
    });
    console.log(JSON.stringify(res, null, 2));
  },

  verify(ledger: Ledger, values: { task?: string; json: boolean }) {
    const res = ledger.verify(values.task);
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exitCode = 1;
  },

  close(
    ledger: Ledger,
    task_id: string | undefined,
    values: {
      summary?: string;
      sessionId?: string;
      archive: boolean;
      forceIncomplete: boolean;
      force?: boolean;
      reason?: string;
      actor: string;
    },
  ) {
    if (!task_id) throw new Error("Usage: forge ledger close <task_id>");
    const { task, sweepable } = closeWithSweepHint(ledger, {
      task_id,
      summary: values.summary,
      session_id: lifecycleSession(values.sessionId),
      forceIncomplete: Boolean(values.forceIncomplete || values.force),
      forceReason: values.reason,
      actor: values.actor,
    });
    const archivePath = values.archive === false ? null : autoAudit(ledger, task_id);
    const review_waivers = archivedReviewWaivers(ledger.getTaskEvents(task_id));
    printArchiveResult({ task, archivePath, sweepable, ...(review_waivers.length && { review_waivers }) });
    if (values.archive === false || archivePath !== null) cleanupAfterClose(ledger, task);
  },

  archive(ledger: Ledger, task_id: string | undefined, values: { session?: string; trace?: boolean }) {
    if (task_id === undefined) throw new Error("Expected one task ID");
    const result = auditTask(ledger, task_id, {
      session: values.session,
      noTrace: values.trace === false ? true : undefined,
    });
    printArchiveResult({ task_id, ...result });
  },

  cancel(ledger: Ledger, task_id: string | undefined, values: { reason?: string; actor: string }) {
    if (!task_id || !values.reason) {
      throw new Error("Usage: forge ledger cancel <task_id> --reason <text>");
    }
    const res = ledger.cancelTask({
      task_id,
      reason: values.reason,
      actor: values.actor,
    });
    console.log(JSON.stringify(res, null, 2));
  },

  abandon(
    ledger: Ledger,
    task_id: string | undefined,
    values: { reason?: string; actor: string; json?: boolean },
  ) {
    if (!task_id || !values.reason?.trim())
      throw new Error("Usage: forge ledger abandon <task_id> --reason <text> [--json]");
    const task = ledger.abandonTask({
      task_id,
      reason: values.reason,
      actor: values.actor,
      session_id: lifecycleSession(),
    });
    console.log(values.json ? JSON.stringify(task, null, 2) : `Task ${task.task_id}: ABANDONED`);
  },

  prune(
    ledger: Ledger,
    values: {
      before?: string;
      auditTracesOnly?: boolean;
      runsOnly?: boolean;
      heavyRuns?: boolean;
      activeCaches?: boolean;
      task?: string[];
      apply: boolean;
    },
  ) {
    if (values.task?.length && !values.heavyRuns && !values.activeCaches)
      throw new Error("--task requires --heavy-runs");
    if (
      values.activeCaches &&
      (values.heavyRuns || values.before !== undefined || values.runsOnly || values.auditTracesOnly)
    )
      throw new Error("--active-caches cannot be combined with another prune mode");
    if (values.heavyRuns || values.activeCaches) {
      if (values.before !== undefined || values.runsOnly || values.auditTracesOnly)
        throw new Error("--heavy-runs cannot be combined with another prune mode");
      const prune = values.activeCaches ? pruneActiveCaches : pruneHeavyRuns;
      const result = prune(ledger, Boolean(values.apply), values.task);
      console.log(JSON.stringify(result, null, 2));
      if (result.failed.length) process.exitCode = 1;
      return;
    }
    if (values.auditTracesOnly) {
      if (values.before !== undefined || values.runsOnly) throw new Error("Choose one prune mode");
      const days = loadWorkbenchConfig(ledger.workbenchRoot).ledger.retention_days;
      printArchiveResult(pruneAuditTraces(ledger, days, Boolean(values.apply)));
      return;
    }
    if (values.runsOnly) {
      if (values.before) throw new Error("--runs-only uses the configured ledger.retention_days");
      const days = loadWorkbenchConfig(ledger.workbenchRoot).ledger.retention_days;
      console.log(JSON.stringify(pruneTaskRuns(ledger, days, Boolean(values.apply)), null, 2));
      return;
    }
    if (!values.before) {
      throw new Error("Usage: forge ledger prune --before <days> [--apply]");
    }
    const days = Number(values.before.replace(/d$/i, ""));
    if (!Number.isFinite(days) || days < 0) {
      throw new Error(`Invalid --before days: ${values.before}`);
    }
    const res = ledger.prune({ beforeDays: days, apply: Boolean(values.apply) });
    console.log(JSON.stringify(res, null, 2));
  },
};
