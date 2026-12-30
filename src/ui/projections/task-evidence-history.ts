import { readMilestones } from "../../ledger/ui-queries/history";
import {
  hasReuseReference,
  recordedBlockedStages,
  recordedVerificationSelection,
  verificationStageFacts,
} from "../../verification-contracts/verification-receipt";
import { isOid } from "../../git/git";
import type { ReadLedger } from "./ledger-reader";
import { EXECUTABLE_EVIDENCE, isRolloutEndpoint, type TaskRecord } from "../../ledger/base/types";
import type { HistoricalEvidence } from "./evidence-history";
import {
  actualStageDiagnostic,
  diagnosticRepositories,
  liveDiagnosticRepositories,
} from "./verification-diagnostics";

function payload(raw: string): Record<string, unknown> {
  try {
    const data = JSON.parse(raw);
    return data && typeof data === "object" ? data : {};
  } catch {
    return {};
  }
}

const string = (value: unknown) => (typeof value === "string" ? value : null);
const number = (value: unknown) => (typeof value === "number" && Number.isSafeInteger(value) ? value : null);

export function evidenceHistory(
  ledger: ReadLedger,
  task: TaskRecord,
  history?: Pick<
    HistoricalEvidence,
    "waivedStages" | "reusedStages" | "retriedStages" | "validatedStageFacts"
  >,
) {
  const rows = readMilestones(ledger.db, task.task_id);
  let labels: string[] | undefined;
  const repositories = () =>
    (labels ??= diagnosticRepositories(ledger.workbenchRoot, rows, liveDiagnosticRepositories(task.status)));
  const verification = [];
  const delivery = [];
  const reviewEvents = [];
  const milestones = [];
  let freeze: number | null = null;
  for (const { seq, task_id, ts, event_type, repo, branch, sha, payload_json } of rows) {
    const data = payload(payload_json);
    const status = string(data.status);
    const kind = string(data.kind);
    const summary = string(data.summary) ?? string(data.reason) ?? string(data.title);
    if (event_type === "SPEC_FROZEN") freeze = seq;
    milestones.push({
      task_id,
      seq,
      event_type,
      kind: event_type === "EVIDENCE_CAPTURED" ? kind : null,
      status,
      ts,
      repo,
      branch,
      sha,
      summary,
    });
    if (event_type !== "EVIDENCE_CAPTURED" || !repo || !branch || !sha || !kind || !status) continue;
    const meta = data.meta && typeof data.meta === "object" ? (data.meta as Record<string, unknown>) : {};
    const entry = {
      repo,
      branch,
      head_sha: sha,
      freeze_seq: number(meta.freeze_seq) ?? freeze,
      stage: kind,
      ...(kind === "verify" &&
        typeof meta.verification_profile === "string" && { verification_profile: meta.verification_profile }),
      status,
      seq,
      ts,
      summary,
    };
    if (kind === "review") reviewEvents.push({ ...entry, role: string(meta.role) });
    if (kind === "verify" || (kind !== "review" && kind !== "pr" && EXECUTABLE_EVIDENCE.has(kind))) {
      if (kind === "verify" && Array.isArray(meta.stages) && meta.stages.length) {
        for (const result of meta.stages) {
          if (typeof result?.stage !== "string") continue;
          const duration = number(result.duration_ms);
          const timing = duration !== null && duration >= 0 ? { duration_ms: duration } : {};
          if (hasReuseReference(result)) {
            verification.push({
              ...entry,
              stage: result.stage,
              status: history?.reusedStages?.get(seq)?.has(result.stage) ? "reused" : "unverifiable",
              reused: true,
              ...timing,
              ...(typeof result.reused_from_sha === "string" &&
                isOid(result.reused_from_sha) && {
                  reused_from_sha: result.reused_from_sha,
                }),
              ...(Number.isSafeInteger(result.reused_from_seq) &&
                result.reused_from_seq > 0 && {
                  reused_from_seq: result.reused_from_seq,
                }),
            });
            continue;
          }
          const retryClaimed = Object.hasOwn(result, "attempts") || Object.hasOwn(result, "flaky_recovered");
          const retryValid = retryClaimed && history?.retriedStages?.get(seq)?.has(result.stage);
          const stageStatus =
            retryClaimed && !retryValid
              ? "unverifiable"
              : result.termination || result.exit_code !== 0
                ? "fail"
                : "pass";
          const waiverId = stageStatus === "fail" ? string(result.waiver_id) : null;
          const waived = waiverId && history?.waivedStages?.get(seq)?.has(result.stage);
          verification.push({
            ...entry,
            stage: result.stage,
            status: waived ? "waived" : stageStatus,
            ...timing,
            ...actualStageDiagnostic(result, repositories),
            ...(waiverId && { waiver_id: waiverId, exit_code: number(result.exit_code) }),
            ...(retryValid && {
              attempts: result.attempts,
              ...(result.flaky_recovered === true && { flaky_recovered: true }),
            }),
          });
        }
      } else if (!Array.isArray(meta.narrowed_stages) || !meta.narrowed_stages.length) {
        const duration = number(meta.stage_duration_ms);
        verification.push({
          ...entry,
          ...(kind !== "verify" && duration !== null && duration >= 0 && { duration_ms: duration }),
        });
      }
      if (kind === "verify") {
        if (Array.isArray(meta.narrowed_stages)) {
          for (const item of meta.narrowed_stages)
            if (typeof item?.id === "string" && typeof item.reason === "string")
              verification.push({
                ...entry,
                stage: item.id,
                status: history?.validatedStageFacts?.has(seq) ? "narrowed" : "unverifiable",
                summary: item.reason,
                ...(item.duration_ms === 0 && { duration_ms: 0 }),
                ...(history?.validatedStageFacts?.has(seq) &&
                  Number.isSafeInteger(item.prior_pass_seq) &&
                  item.prior_pass_seq > 0 &&
                  typeof item.prior_pass_sha === "string" &&
                  isOid(item.prior_pass_sha) && {
                    prior_pass_seq: item.prior_pass_seq,
                    prior_pass_sha: item.prior_pass_sha,
                  }),
              });
        }
        const selection = recordedVerificationSelection(meta);
        for (const { id, reason, duration_ms } of selection?.skipped_stages ?? [])
          verification.push({
            ...entry,
            stage: id,
            status: "skipped",
            summary: reason,
            ...(duration_ms === 0 && { duration_ms }),
          });
        if (
          selection &&
          (history?.validatedStageFacts?.has(seq) ||
            verificationStageFacts(status, meta, selection.selected_stages))
        ) {
          for (const { id, reason, blocked_by, duration_ms } of recordedBlockedStages(
            meta,
            selection.selected_stages,
          ) ?? [])
            verification.push({
              ...entry,
              stage: id,
              status: "blocked",
              summary: reason,
              blocked_by,
              ...(duration_ms === 0 && { duration_ms }),
            });
        }
      }
    }
    if (["pr", "fat", "prod", "push"].includes(kind) || kind === task.endpoint) {
      delivery.push({
        ...entry,
        stage:
          kind === "prod" && isRolloutEndpoint(task.endpoint)
            ? (string(meta.delivery_endpoint) ?? kind)
            : kind,
      });
    }
  }
  return {
    verification: verification.reverse(),
    delivery: delivery.reverse(),
    reviewEvents,
    milestones: milestones.reverse(),
  };
}
