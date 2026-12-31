import { lifecycleSession } from "../../ledger/base/session";
import { notifyRex } from "../../rex/notify";
import { canonicalRepoPath } from "../../workbench/config";
import { isOid } from "../../git/git";
import { resolveVerificationForRepo } from "../../workbench/instance";
import { installedInstance } from "../../workflow/workflow-config";
import { syncPr } from "../../ledger/delivery/delivery-tools";
import { syncPush } from "../../ledger/delivery/push-sync";
import { recordReview } from "../../ledger/review/review-record";
import type { Ledger } from "../../ledger/store";
import { withImmediateTx } from "../../ledger/base/transactions";
import { evidenceSource, reviewFactKind } from "../../ledger/base/types";

export const evidenceCommands = {
  decide(
    ledger: Ledger,
    task_id: string | undefined,
    values: {
      key?: string;
      summary?: string;
      supersedes?: string;
      actor: string;
    },
  ) {
    if (!task_id || !values.key || !values.summary) {
      throw new Error("Usage: forge ledger decide <task_id> --key <k> --summary <text>");
    }
    const ev = ledger.recordDecision({
      task_id,
      key: values.key,
      summary: values.summary,
      supersedes_seq: values.supersedes ? Number(values.supersedes) : undefined,
      actor: values.actor,
      session_id: lifecycleSession(),
    });
    console.log(JSON.stringify(ev, null, 2));
  },

  blocker(
    ledger: Ledger,
    task_id: string | undefined,
    action: string | undefined,
    values: {
      id?: string;
      summary?: string;
      actor: string;
    },
  ) {
    if (!task_id || (action !== "open" && action !== "close") || !values.id || !values.summary) {
      throw new Error("Usage: forge ledger blocker <task_id> <open|close> --id <bid> --summary <text>");
    }
    const ev = ledger.recordBlocker({
      task_id,
      action,
      blocker_id: values.id,
      summary: values.summary,
      actor: values.actor,
      session_id: lifecycleSession(),
    });
    console.log(JSON.stringify(ev, null, 2));
  },

  reviews(ledger: Ledger, taskId: string | undefined) {
    if (taskId === undefined || !ledger.getTask(taskId)) throw new Error("Expected an existing task ID");
    const records = ledger.getTaskEvents(taskId).flatMap((event) => {
      if (event.event_type !== "EVIDENCE_CAPTURED") return [];
      const evidence = JSON.parse(event.payload_json);
      const kind = reviewFactKind(evidence);
      if (!kind) return [];
      const meta = evidence.meta ?? {};
      const model = typeof meta.model === "string" ? meta.model : meta.model?.model;
      const effort = meta.effort ?? meta.model?.effort;
      return [
        {
          kind,
          seq: event.seq,
          repo: event.repo,
          branch: event.branch,
          base: meta.base,
          head: event.sha,
          role: meta.role,
          status: meta.report_status ?? evidence.status,
          risk: meta.risk,
          backend: meta.backend,
          attempts: meta.attempts,
          coverage: meta.coverage,
          scheduling: meta.scheduling,
          limitations: meta.limitations,
          missing_materials: meta.missing_materials,
          source: evidenceSource(evidence, event.actor),
          summary: evidence.summary,
          report_path: meta.report_path,
          report_sha256: meta.report_sha256,
          session_id: meta.session_id,
          ...(typeof meta.started_at === "string" &&
            typeof meta.completed_at === "string" &&
            typeof meta.duration_ms === "number" && {
              started_at: meta.started_at,
              completed_at: meta.completed_at,
              duration_ms: meta.duration_ms,
            }),
          model,
          effort,
        },
      ];
    });
    console.log(JSON.stringify(records, null, 2));
    return;
  },

  "pr-sync"(
    ledger: Ledger,
    task: string | undefined,
    values: { repo?: string; pr?: string; branch?: string },
  ) {
    if (!task || !values.repo) throw new Error("Expected task ID and --repo");
    console.log(syncPr(ledger, task, values.repo, values.pr, values.branch).payload_json);
  },

  "push-sync"(
    ledger: Ledger,
    task: string | undefined,
    values: { repo?: string; branch?: string; ref?: string },
  ) {
    if (!task || !values.repo) throw new Error("Expected task ID and --repo");
    console.log(syncPush(ledger, task, values.repo, values.ref, values.branch).payload_json);
  },

  "review-record"(
    ledger: Ledger,
    task: string | undefined,
    values: {
      repo?: string;
      branch?: string;
      role?: string;
      base?: string;
      head?: string;
      status?: string;
      risk?: string;
      openIssues?: string;
      report?: string;
      summary?: string;
      sessionId?: string;
      model?: string;
      effort?: string;
    },
  ) {
    if (!task) throw new Error("Expected a task ID");
    const { sessionId, ...review } = values;
    const options = sessionId === undefined ? review : { ...review, "session-id": sessionId };
    const result = recordReview(ledger, task, options);
    console.log(JSON.stringify(result, null, 2));
    if (result.circuit_breaker?.triggered === true) notifyRex("blocked", "permission");
    else if (values.status === "pass") notifyRex("working");
  },

  record(
    ledger: Ledger,
    task_id: string | undefined,
    values: {
      kind?: string;
      status: string;
      summary?: string;
      repo?: string;
      branch?: string;
      sha?: string;
      meta?: string;
    },
  ) {
    if (!task_id || !values.kind || !values.summary) {
      throw new Error("Usage: forge ledger record <task_id> --kind <k> --status <s> --summary <text>");
    }
    const { kind, summary, branch, sha } = values;
    const manualKinds = ["prod", "verify", "deploy", "smoke", "manual", "note"];
    const parsedMeta = values.meta ? JSON.parse(values.meta) : {};
    const params = {
      task_id,
      kind,
      source: "manual" as const,
      session_id: lifecycleSession(),
      status: values.status as "pass" | "fail" | "fallback" | "info",
      summary,
      repo: values.repo,
      branch,
      sha,
      meta: Object.keys(parsedMeta).length > 0 ? parsedMeta : undefined,
    };
    let ev: ReturnType<Ledger["recordEvidence"]>;
    if (manualKinds.includes(kind)) {
      const attestation =
        ["deploy", "smoke", "manual"].includes(kind) &&
        (values.status === "pass" || values.status === "fail") &&
        branch &&
        sha &&
        isOid(sha);
      const repo =
        attestation && values.repo ? canonicalRepoPath(ledger.workbenchRoot, values.repo) : values.repo;
      ev = ledger.recordEvidence({ ...params, repo });
    } else {
      const root = ledger.workbenchRoot;
      const repo = values.repo && canonicalRepoPath(root, values.repo);
      const config = repo && installedInstance(root);
      if (!config || !repo || !resolveVerificationForRepo(config, repo).required_evidence.includes(kind))
        throw new Error(
          "forge ledger record accepts manual attestations only; use --repo for a configured evidence kind. Run the actual verification tool for executable evidence. Register native review reports with forge ledger review-record.",
        );
      if (!branch) throw new Error("Configured evidence requires the task's attached --repo and --branch");
      if (!sha || !isOid(sha)) throw new Error("Configured evidence requires a full commit SHA in --sha");
      if (values.status !== "pass" && values.status !== "fail")
        throw new Error("Configured evidence requires --status pass or fail");
      if (!summary.trim()) throw new Error("Configured evidence requires a nonempty --summary");
      ev = withImmediateTx(ledger.db, () => {
        if (!ledger.getTaskRepos(task_id).some((row) => row.repo === repo && row.branch === branch))
          throw new Error("Configured evidence requires the task's attached --repo and --branch");
        return ledger.recordEvidence({ ...params, repo });
      });
    }
    console.log(JSON.stringify(ev, null, 2));
  },

  exempt(
    ledger: Ledger,
    values: { repo?: string; branch?: string; reason?: string; sha?: string; ttlHours: string },
  ) {
    if (!values.repo || !values.branch || !values.reason) {
      throw new Error("Usage: forge ledger exempt --repo <r> --branch <b> --reason <text>");
    }
    const rec = ledger.addExemption({
      repo: values.repo,
      branch: values.branch,
      reason: values.reason,
      head_sha: values.sha,
      ttl_hours: Number(values.ttlHours),
    });
    console.log(JSON.stringify(rec, null, 2));
  },
};
