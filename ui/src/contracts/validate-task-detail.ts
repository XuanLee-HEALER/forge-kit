import type { TaskDetail } from "./task-evidence";

type Check = (value: unknown) => boolean;
const str: Check = (value) => typeof value === "string";
const num: Check = (value) => typeof value === "number" && Number.isFinite(value);
const bool: Check = (value) => typeof value === "boolean";
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const nullable =
  (check: Check): Check =>
  (value) =>
    value == null || check(value);
const array =
  (check: Check): Check =>
  (value) =>
    Array.isArray(value) && value.every(check);
const fields =
  (checks: Record<string, Check>): Check =>
  (value) =>
    record(value) && Object.entries(checks).every(([key, check]) => check(value[key]));
const strings = array(str);

const identity = { task_id: str, title: str, status: str };
const binding = {
  repo: nullable(str),
  branch: nullable(str),
  head_sha: nullable(str),
  freeze_seq: nullable(num),
};
const stage = { state: str, missing: strings };
const receipt = fields({
  ...binding,
  sha: str,
  ts: str,
  role: nullable(str),
  summary: nullable(str),
  stage_diagnostics: nullable(
    array(
      fields({
        stage: str,
        non_inherited_reason: str,
        non_inherited_detail: nullable(str),
      }),
    ),
  ),
});
const history = fields({
  state: str,
  pass_count: num,
  reason: nullable(str),
  latest_pass: nullable(receipt),
  latest_failure: nullable(receipt),
});
const evidenceSummary = fields({ overall: history, review: history, verify: history, fat: history });
const phaseTarget = { repo: str, branch: str, base_sha: str };
const phaseRecord = fields({
  phase_id: str,
  title: str,
  status: str,
  scope: nullable(str),
  exit_criteria: strings,
  targets: array(fields(phaseTarget)),
  summary: nullable(str),
  next: nullable(str),
});
const evidence = fields({
  ...binding,
  stage: str,
  status: nullable(str),
  seq: num,
  ts: str,
  summary: nullable(str),
  verification_profile: nullable(str),
  non_inherited_reason: nullable(str),
  non_inherited_detail: nullable(str),
  blocked_by: nullable(strings),
  reused: nullable(bool),
  reused_from_seq: nullable(num),
  reused_from_sha: nullable(str),
  prior_pass_seq: nullable(num),
  prior_pass_sha: nullable(str),
  waiver_id: nullable(str),
  exit_code: nullable(num),
  duration_ms: nullable(num),
});
const check = fields({
  task: fields({
    ...identity,
    parent_task_id: nullable(str),
    endpoint: str,
    verification_depth: str,
    open_blockers: num,
    created_at: str,
    updated_at: str,
    closed_at: nullable(str),
  }),
  parent: nullable(fields(identity)),
  children: array(
    fields({
      ...identity,
      endpoint: str,
      created_at: str,
      closed_at: nullable(str),
      absorbed: strings,
      discarded: strings,
      pending: strings,
      pending_without_repos: bool,
    }),
  ),
  closure: nullable(
    fields({
      status: str,
      captured_at: nullable(str),
      endpoint: nullable(str),
      force_incomplete: bool,
      force_reason: nullable(str),
    }),
  ),
  task_repos: array(fields({ ...binding, base_sha: nullable(str), worktree: nullable(str) })),
  evidence_summary: evidenceSummary,
  attachment_evidence: array(fields({ repo: str, branch: str, evidence_summary: evidenceSummary })),
  readiness: nullable(
    fields({
      ...stage,
      attachments: array(
        fields({
          ...binding,
          state: str,
          reason: nullable(str),
          result: nullable(fields({ missing: strings })),
        }),
      ),
    }),
  ),
  spec: nullable(
    fields({
      state: nullable(str),
      freeze_seq: nullable(num),
      drift_detected: bool,
      drifted_files: strings,
      drifted_locked_tests: strings,
      locked_test_files: record,
      ssot_confirmed: nullable(bool),
      ssot_confirmed_seq: nullable(num),
      ssot_confirmed_sha256: nullable(str),
      amend_reason: nullable(str),
      stale_stages: strings,
    }),
  ),
  phase: nullable(
    fields({
      current: phaseRecord,
      history: array(phaseRecord),
      targets: array(
        fields({
          ...phaseTarget,
          effective_base_sha: str,
          chain: array(
            fields({
              ...phaseTarget,
              phase_id: str,
              seq: num,
              checkpoint_sha: str,
              valid: bool,
              reason: nullable(str),
            }),
          ),
        }),
      ),
      pivots: array(
        fields({
          from_phase_id: str,
          to_phase_id: str,
          reason: str,
          superseded_decision_seqs: array(num),
          invalidate_checkpoints: bool,
          seq: num,
        }),
      ),
    }),
  ),
  evidence_advancements: nullable(
    array(
      fields({
        seq: num,
        kind: nullable(str),
        witness: str,
        valid: nullable(bool),
        accepted: nullable(bool),
        carried_from_sha: nullable(str),
        sha: nullable(str),
        invalid_reason: nullable(str),
      }),
    ),
  ),
  stages: array(fields({ ...stage, id: str, attachments: array(fields({ ...binding, ...stage })) })),
  reviews: array(
    fields({
      ...binding,
      required: nullable(strings),
      recorded: nullable(strings),
      result: nullable(array(fields({ ...binding, role: nullable(str) }))),
      review_waivers: nullable(array(fields({ waiver_id: str, review_seq: num, role: str, status: str }))),
    }),
  ),
  verification: array(evidence),
  delivery: array(evidence),
  approvals: array(fields({ kind: str, id: str, status: str, title: str, ts: nullable(str) })),
  milestones: array(
    fields({
      task_id: str,
      seq: num,
      event_type: str,
      kind: nullable(str),
      status: nullable(str),
      ts: str,
      repo: nullable(str),
      branch: nullable(str),
      sha: nullable(str),
      summary: nullable(str),
    }),
  ),
});

/** Validate the legacy evidence fields before any task detail panel can consume them. */
export function validateTaskDetail(value: unknown): value is TaskDetail {
  return check(value);
}
