import type { EventRecord } from "../../ledger/base/types";
import { recordedVerificationSelection } from "../../verification-contracts/verification-receipt";
import type { evidenceHistory } from "./task-evidence-history";

export function eventPayload(event: Pick<EventRecord, "payload_json">): Record<string, unknown> {
  try {
    const value = JSON.parse(event.payload_json);
    return object(value);
  } catch {
    return {};
  }
}

export function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
export const string = (value: unknown) => (typeof value === "string" ? value : null);
export const integer = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) ? value : null;

type Evidence = ReturnType<typeof evidenceHistory>;
type Verification = Evidence["verification"];

/** Group validated historical stage outcomes by original verification receipt, preserving failed rounds. */
export function workflowVerification(events: EventRecord[], { verification, milestones }: Evidence) {
  const summaries = new Map(milestones.map(({ seq, summary }) => [seq, summary]));
  const bySeq = new Map<number, Verification>();
  for (const row of verification) {
    const group = bySeq.get(row.seq);
    if (group) group.push(row);
    else bySeq.set(row.seq, [row]);
  }
  let freeze: number | null = null;
  const history = [];
  for (const event of events) {
    if (event.event_type === "SPEC_FROZEN") freeze = event.seq;
    if (event.event_type !== "EVIDENCE_CAPTURED") continue;
    const payload = eventPayload(event);
    if (payload.kind !== "verify") continue;
    const meta = object(payload.meta);
    const scope = string(meta.verification_scope);
    const profile = string(meta.verification_profile);
    const stages = [];
    const selection = [];
    const actual = Array.isArray(meta.stages) ? meta.stages.map(object) : [];
    for (const row of bySeq.get(event.seq) ?? []) {
      const execution = actual.find((item) => item.stage === row.stage);
      const fact = object(row);
      if (
        row.status === "skipped" ||
        row.status === "narrowed" ||
        (!execution &&
          Array.isArray(meta.narrowed_stages) &&
          meta.narrowed_stages.some((item) => item?.id === row.stage))
      ) {
        selection.push({
          stage: row.stage,
          status: row.status,
          reason: row.summary,
          duration_ms: integer(fact.duration_ms),
          prior_pass_seq: integer(fact.prior_pass_seq),
          prior_pass_sha: string(fact.prior_pass_sha),
        });
        continue;
      }
      if (!execution && row.status !== "blocked") continue;
      const status =
        row.status === "pass" && fact.flaky_recovered === true
          ? "retried"
          : row.status === "fail" &&
              execution &&
              integer(execution.exit_code) === null &&
              !execution.termination
            ? "unverifiable"
            : row.status;
      stages.push({
        stage: row.stage,
        status,
        reason:
          status === "unverifiable" ? "Verification stage evidence could not be validated." : row.summary,
        duration_ms: integer(fact.duration_ms),
        attempts: integer(fact.attempts),
        flaky_recovered: typeof fact.flaky_recovered === "boolean" ? fact.flaky_recovered : null,
        reused_from_sha: string(fact.reused_from_sha),
        reused_from_seq: integer(fact.reused_from_seq),
        blocked_by:
          Array.isArray(fact.blocked_by) && fact.blocked_by.every((item) => typeof item === "string")
            ? fact.blocked_by
            : null,
        waiver_id: string(fact.waiver_id),
        exit_code: integer(fact.exit_code),
        non_inherited_reason: string(fact.non_inherited_reason),
        non_inherited_detail: string(fact.non_inherited_detail),
        verification_scope: scope,
        verification_profile: profile,
      });
    }
    history.push({
      repo: event.repo,
      branch: event.branch,
      head_sha: event.sha,
      freeze_seq: integer(meta.freeze_seq) ?? freeze,
      seq: event.seq,
      ts: event.ts,
      status: string(payload.status),
      summary: summaries.get(event.seq) ?? null,
      verification_scope: scope,
      verification_profile: profile,
      stages,
      selected_stages:
        recordedVerificationSelection(meta)?.selected_stages ??
        (Array.isArray(meta.selected_stages) &&
        meta.selected_stages.every((value) => typeof value === "string")
          ? (meta.selected_stages as string[])
          : null),
      selection,
    });
  }
  history.reverse();
  return { latest: history[0] ?? null, history };
}
