import { advancementHistory } from "../advancement-facts/history";
import { decodeGateSnapshot } from "../readiness/gate-snapshot";
import { isEvidenceSourceRecord } from "../readiness/evidence-sources";
import { redactAuditText } from "../../shared/redact";
import { redactAuditArguments, redactAuditRuntimeCommand } from "../trace/runtime-query";
import type { Evidence } from "../archive-facts/summary-evidence";

/** Reconstruct evidence history from frozen witnesses and redact its free text before publishing. */
export function auditedAdvancements({ task, events }: Evidence) {
  const safeProse = (value: string) => redactAuditText(redactAuditRuntimeCommand(value));
  const close = task.status === "CLOSED" && events.findLast(({ event_type }) => event_type === "TASK_CLOSED");
  const snapshot = close ? decodeGateSnapshot(close.payload_json, close.ts).snapshot : null;
  return advancementHistory(
    events,
    snapshot?.attachments.flatMap(({ evidence_advancements }) => evidence_advancements ?? []),
    "close",
  ).map(({ task_id, repo, branch, kind, reason, invalid_reason, diff_files, policy, ...record }) => ({
    ...record,
    task_id: redactAuditText(task_id),
    repo: repo === null ? null : redactAuditText(repo),
    branch: branch === null ? null : redactAuditText(branch),
    ...(kind !== undefined && { kind: safeProse(kind) }),
    ...(reason !== undefined && { reason: safeProse(reason) }),
    ...(invalid_reason !== undefined && { invalid_reason: safeProse(invalid_reason) }),
    ...(diff_files && { diff_files: diff_files.map(redactAuditText) }),
    ...(policy && {
      policy: {
        ...policy,
        non_advanceable_globs: redactAuditArguments(policy.non_advanceable_globs),
        ...(policy.rule === "verify"
          ? { environment: safeProse(policy.environment), stages: redactAuditArguments(policy.stages) }
          : { source: safeProse(policy.source) }),
      },
    }),
  }));
}

/** Disclose the persisted source projection at the witnessed revision with audit text redaction. */
export function auditedSources({ task, events }: Evidence) {
  const close = task.status === "CLOSED" && events.findLast(({ event_type }) => event_type === "TASK_CLOSED");
  const snapshot = close ? decodeGateSnapshot(close.payload_json, close.ts).snapshot : null;
  const delivered = events.findLast(({ event_type }) => event_type === "FAST_TRACK_REDEEMED");
  let records: unknown;
  try {
    records = snapshot
      ? snapshot.attachments.flatMap(({ evidence_sources }) => evidence_sources ?? [])
      : delivered && JSON.parse(delivered.payload_json).evidence_sources;
  } catch {
    return [];
  }
  if (!Array.isArray(records)) return [];
  return records.filter(isEvidenceSourceRecord).map((record) => {
    const { repo, branch, kind, child_id, waived_stages, head, source, receipt_seq, advancement_seq } =
      record;
    return {
      repo: redactAuditText(repo),
      branch: redactAuditText(branch),
      kind: redactAuditText(kind),
      head,
      source,
      receipt_seq,
      ...(advancement_seq !== undefined && { advancement_seq }),
      ...(child_id && { child_id: redactAuditText(child_id) }),
      ...(waived_stages && {
        waived_stages: waived_stages.map(({ stage_id, waiver_id, waiver_approval_seq, targeted_seq }) => ({
          stage_id: redactAuditText(stage_id),
          waiver_id: redactAuditText(waiver_id),
          waiver_approval_seq,
          targeted_seq,
        })),
      }),
    };
  });
}
