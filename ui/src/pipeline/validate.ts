import type { WorkflowData } from "./types";

type Check = (value: unknown) => boolean;
const str: Check = (value) => typeof value === "string";
const num: Check = (value) => typeof value === "number" && Number.isFinite(value);
const bool: Check = (value) => typeof value === "boolean";
const nullable =
  (check: Check): Check =>
  (value) =>
    value == null || check(value);
const array =
  (check: Check): Check =>
  (value) =>
    Array.isArray(value) && value.every(check);
const strings = array(str);
const any: Check = () => true;
const fields =
  (checks: Record<string, Check>): Check =>
  (value) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
    const record = value as Record<string, unknown>;
    return Object.entries(checks).every(([key, check]) => check(record[key]));
  };

const identity = { task_id: str, title: str, status: str };
const binding = {
  repo: nullable(str),
  branch: nullable(str),
  head_sha: nullable(str),
  freeze_seq: nullable(num),
};
const receipt = { ...binding, seq: num, ts: str, status: nullable(str) };
const target = { repo: str, branch: str, base_sha: str };
const waiver = fields({
  waiver_id: str,
  review_seq: num,
  role: str,
  status: str,
  disposition: nullable(str),
  risk: nullable(str),
  reason: nullable(str),
  revisit: nullable(str),
  approval_seq: nullable(num),
  effective: nullable(bool),
});
const review = fields({
  ...binding,
  required_roles: nullable(strings),
  recorded_roles: nullable(strings),
  rounds: nullable(
    array(
      fields({
        ...receipt,
        role: nullable(str),
        summary: nullable(str),
        report_status: nullable(str),
        open_issues: nullable(strings),
        blocker: any,
        review_waivers: nullable(array(waiver)),
      }),
    ),
  ),
});
const verifyRound = fields({
  ...receipt,
  summary: nullable(str),
  verification_scope: nullable(str),
  exit_criteria: nullable(strings),
  verification_profile: nullable(str),
  selected_stages: nullable(strings),
  stages: nullable(
    array(
      fields({
        stage: str,
        status: nullable(str),
        reason: nullable(str),
        duration_ms: nullable(num),
        attempts: nullable(num),
        flaky_recovered: nullable(bool),
        reused_from_sha: nullable(str),
        reused_from_seq: nullable(num),
        blocked_by: nullable(strings),
        waiver_id: nullable(str),
        exit_code: nullable(num),
        non_inherited_reason: nullable(str),
        non_inherited_detail: nullable(str),
        verification_scope: nullable(str),
        exit_criteria: nullable(strings),
        verification_profile: nullable(str),
      }),
    ),
  ),
  selection: nullable(
    array(
      fields({
        stage: str,
        status: nullable(str),
        reason: nullable(str),
        duration_ms: nullable(num),
        prior_pass_seq: nullable(num),
        prior_pass_sha: nullable(str),
      }),
    ),
  ),
});
const phaseRecord = fields({
  phase_id: str,
  title: str,
  scope: nullable(str),
  exit_criteria: nullable(strings),
  status: str,
  start_seq: num,
  checkpoint_seq: nullable(num),
  summary: nullable(str),
  next: nullable(str),
  freeze_seq: nullable(num),
  targets: array(fields(target)),
});
const evidenceReceipt = fields({
  repo: str,
  branch: str,
  sha: str,
  ts: str,
  role: nullable(str),
  freeze_seq: nullable(num),
  summary: nullable(str),
  stage_diagnostics: nullable(
    array(fields({ stage: str, non_inherited_reason: str, non_inherited_detail: nullable(str) })),
  ),
});
const evidenceHistory = fields({
  state: str,
  pass_count: num,
  latest_pass: nullable(evidenceReceipt),
  latest_failure: nullable(evidenceReceipt),
  reason: nullable(str),
});
const evidenceSummary = fields({
  review: evidenceHistory,
  verify: evidenceHistory,
  fat: evidenceHistory,
  overall: evidenceHistory,
});
const check = fields({
  task: fields({ ...identity, endpoint: str, parent_task_id: nullable(str) }),
  parent: nullable(fields(identity)),
  children: nullable(
    array(
      fields({
        ...identity,
        absorbed: strings,
        discarded: strings,
        pending: strings,
        pending_without_repos: bool,
      }),
    ),
  ),
  task_repos: nullable(array(fields({ ...binding, base_sha: nullable(str), source: str }))),
  readiness: nullable(
    fields({
      state: nullable(str),
      missing: nullable(strings),
      attachments: nullable(
        array(
          fields({
            ...binding,
            state: str,
            reason: nullable(str),
            result: nullable(fields({ missing: nullable(strings) })),
          }),
        ),
      ),
    }),
  ),
  stages: nullable(
    array(
      fields({
        id: str,
        state: str,
        missing: strings,
        attachments: array(fields({ ...binding, state: str, missing: strings })),
      }),
    ),
  ),
  evidence_summary: nullable(evidenceSummary),
  attachment_evidence: nullable(array(fields({ repo: str, branch: str, evidence_summary: evidenceSummary }))),
  closure: nullable(
    fields({
      status: str,
      captured_at: nullable(str),
      endpoint: nullable(str),
      force_incomplete: bool,
      force_reason: nullable(str),
    }),
  ),
  spec: nullable(
    fields({
      state: nullable(str),
      freeze_seq: nullable(num),
      drift_detected: nullable(bool),
      drifted_files: nullable(strings),
      drifted_locked_tests: nullable(strings),
      repos: nullable(
        array(
          fields({
            repo: str,
            branch: str,
            amend_seq: nullable(num),
            evidence_floor_seq: any,
            review_floor_seq: any,
          }),
        ),
      ),
    }),
  ),
  phase: nullable(
    fields({
      current: nullable(phaseRecord),
      history: nullable(array(phaseRecord)),
      targets: nullable(
        array(fields({ ...target, effective_base_sha: str, review_floor_seq: num, error: nullable(str) })),
      ),
      checkpoints: nullable(
        array(
          fields({
            ...target,
            phase_id: str,
            seq: num,
            freeze_seq: num,
            checkpoint_sha: str,
            valid: nullable(bool),
            reason: nullable(str),
            review_seqs: array(num),
            verification_seq: num,
          }),
        ),
      ),
      pivots: nullable(
        array(
          fields({
            from_phase_id: str,
            to_phase_id: str,
            reason: str,
            seq: num,
            superseded_decision_seqs: array(num),
            invalidate_checkpoints: bool,
          }),
        ),
      ),
    }),
  ),
  review: nullable(array(review)),
  verify: nullable(fields({ latest: nullable(verifyRound), history: nullable(array(verifyRound)) })),
  ship: nullable(
    fields({
      endpoint: nullable(str),
      stage: nullable(fields({ state: str, missing: nullable(strings) })),
      receipts: nullable(array(fields({ ...receipt, stage: str, summary: nullable(str) }))),
    }),
  ),
  gaps: nullable(
    fields({
      missing: nullable(strings),
      approvals: nullable(array(fields({ kind: str, id: str, status: str, title: str, ts: nullable(str) }))),
      blockers: nullable(
        array(fields({ blocker_id: str, status: str, summary: str, opened_at: nullable(str) })),
      ),
    }),
  ),
  freshness: nullable(fields({ stale: bool, refreshing: bool, refreshed_at: nullable(str) })),
});

/** Check nested view fields before rendering any workflow evidence. */
export function validateWorkflow(value: unknown): value is WorkflowData {
  return check(value);
}
