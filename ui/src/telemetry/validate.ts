import type { ArchivedData, BlueprintData, HomeData, WorkspaceData } from "./types";

type Check = (value: unknown) => boolean;

const str: Check = (value) => typeof value === "string";
const num: Check = (value) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const bool: Check = (value) => typeof value === "boolean";
const nullable =
  (check: Check): Check =>
  (value) =>
    value == null || check(value);
const array =
  (check: Check): Check =>
  (value) =>
    Array.isArray(value) && value.every(check);
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const fields =
  (checks: Record<string, Check>): Check =>
  (value) =>
    record(value) && Object.entries(checks).every(([key, check]) => check(value[key]));
const dictionary =
  (check: Check): Check =>
  (value) =>
    record(value) && Object.values(value).every(check);
const strings = array(str);
const freshness = fields({ stale: bool, refreshing: bool, refreshed_at: nullable(str) });
const issue = fields({ level: str, check: str, message: str });
const health = fields({
  status: str,
  issue_count: nullable(num),
  hygiene_count: nullable(num),
  hooks_trusted: nullable(num),
  hooks_total: nullable(num),
  top_issue: nullable(issue),
  runs_bytes: nullable(num),
});
const identity = { task_id: str, title: str, status: str };
const instance = {
  id: str,
  name: str,
  root: str,
  online: nullable(bool),
  active_task_count: nullable(num),
  kit_version: nullable(str),
  unavailable_reason: nullable(str),
};
const phase = fields({
  phase_id: str,
  title: str,
  status: str,
  start_seq: num,
  checkpoint_seq: nullable(num),
});
const nodes = fields({
  spec: nullable(str),
  phase: nullable(str),
  review: nullable(str),
  verify: nullable(str),
  ship: nullable(str),
});
const task = {
  ...identity,
  endpoint: str,
  updated_at: str,
  open_blockers: nullable(num),
  gap_count: nullable(num),
  repos: array(fields({ repo: str, branch: str, head_sha: nullable(str) })),
  phase_summary: nullable(phase),
  nodes: nullable(nodes),
};
const receipt = fields({
  repo: nullable(str),
  branch: nullable(str),
  sha: str,
  ts: str,
  freeze_seq: nullable(num),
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
  latest_pass: nullable(receipt),
  latest_failure: nullable(receipt),
  reason: nullable(str),
});
const evidence = fields({ overall: history, review: history, verify: history, fat: history });
const extension = fields({ status: str });
const workspace = fields({
  instance: fields(instance),
  health,
  blueprint: nullable(
    fields({
      repositories: nullable(array(fields({ repo: str, verification_stage_count: num }))),
      extensions: nullable(dictionary(extension)),
    }),
  ),
  attention: nullable(
    array(fields({ kind: str, id: str, task_id: nullable(str), status: str, title: str, ts: nullable(str) })),
  ),
  active_tasks: nullable(
    array(
      fields({
        ...task,
        parent_task_id: nullable(str),
        verification_depth: str,
        child_count: num,
        open_child_count: num,
        pending_absorb_count: num,
        evidence_summary: nullable(evidence),
        parent: nullable(fields(identity)),
        children: array(fields(identity)),
      }),
    ),
  ),
  archived_count: nullable(num),
  freshness,
});
const home = fields({
  instances: array(
    fields({
      ...instance,
      binding: str,
      health,
      active_tasks: nullable(array(fields(task))),
      archived_count: nullable(num),
      attention_count: nullable(num),
      freshness,
    }),
  ),
});
const blueprint = fields({
  repositories: nullable(
    array(
      fields({
        repo: str,
        verification: fields({
          stages: array(
            fields({
              id: str,
              depends_on: strings,
              when_globs: strings,
              exclude_globs: strings,
              timeout_ms: num,
              flaky_retries: num,
              always: bool,
            }),
          ),
          profiles: record,
          required_profiles: strings,
        }),
      }),
    ),
  ),
  extensions: nullable(dictionary(extension)),
  hooks_trust: fields({ checked: bool, trustedCount: num, totalCount: num }),
  issues: array(issue),
  verification_hygiene: nullable(
    array(
      fields({
        code: str,
        repo: str,
        stage: nullable(str),
        reason: str,
        suggestion: str,
      }),
    ),
  ),
  runs: fields({
    total_bytes: nullable(num),
    incomplete: bool,
    heaviest_tasks: array(fields({ task_id: str, bytes: num, status: nullable(str) })),
  }),
  freshness,
});
const archived = fields({
  archived_tasks: array(
    fields({
      ...identity,
      parent: nullable(fields(identity)),
      endpoint: str,
      updated_at: str,
      closed_at: nullable(str),
      readiness: nullable(fields({ state: str })),
      evidence_summary: nullable(evidence),
      closure: nullable(
        fields({
          status: str,
          captured_at: nullable(str),
          endpoint: nullable(str),
          force_incomplete: bool,
          force_reason: nullable(str),
        }),
      ),
    }),
  ),
  total: num,
  next_cursor: nullable(num),
  freshness,
});

/** Validate the publicly projected shapes before views consume them. Identity bindings are checked by the client. */
export function validateHome(value: unknown): value is HomeData {
  return home(value);
}
export function validateWorkspace(value: unknown): value is WorkspaceData {
  return workspace(value);
}
export function validateBlueprint(value: unknown): value is BlueprintData {
  return blueprint(value);
}
export function validateArchived(value: unknown): value is ArchivedData {
  return archived(value);
}
