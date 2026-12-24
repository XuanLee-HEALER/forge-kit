import { archivedReviewWaivers } from "./review-waivers";
import { advancementHistory } from "../../ledger/advance/history";
import { decodeGateSnapshot } from "../../ledger/readiness/gate-snapshot";
import { isEvidenceSourceRecord } from "../../ledger/readiness/evidence-sources";
import { redactAuditText } from "../../shared/redact";
import { redactAuditArguments, redactAuditRuntimeCommand } from "./runtime-query";
import type { RolloutInputs } from "../rollout/rollout-files";
import type { RolloutPrefixObserver } from "../rollout/rollout-prefixes";
import { readRollouts, type RolloutRefresh } from "../rollout/rollout";
import { usageIdentityKey } from "../rollout/rollout-requests";
import { time, type Evidence } from "./summary-evidence";
import { stageClassifier } from "./summary-stages";
import {
  accountingRoles,
  roles,
  stages,
  sumUsage,
  tokenFields,
  usageBuckets,
  type Usage,
} from "../cost/usage";

function activeDuration(intervals: [number, number][]) {
  let end = -Infinity;
  let duration = 0;
  const valid = intervals.filter(
    ([start, finish]) => Number.isFinite(start) && Number.isFinite(finish) && finish >= start,
  );
  for (const [start, finish] of valid.sort(([startA], [startB]) => startA - startB)) {
    duration += Math.max(0, finish - Math.max(start, end));
    end = Math.max(end, finish);
  }
  return valid.length ? duration : null;
}

/** Reconstruct evidence history from frozen witnesses and redact its free text before publishing. */
function auditedAdvancements({ task, events }: Evidence) {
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
function auditedSources({ task, events }: Evidence) {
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

/** Build an archive and trace together, optionally continuing a prepared refresh inventory. */
export function buildAudit(
  evidence: Evidence,
  includeTrace: boolean,
  inputs?: RolloutInputs,
  prefixes?: RolloutPrefixObserver,
  refresh?: RolloutRefresh,
) {
  const captured = Date.now();
  const { task } = evidence;
  const rollout = readRollouts(evidence, captured, includeTrace, inputs, prefixes, refresh);
  inputs?.checkpoint();
  const classify = stageClassifier(evidence, rollout.sessions, rollout.session_intervals, captured);
  const increments = rollout.increments;
  const values = increments.map((increment) => increment.usage);
  const roleKeys = increments.map(
    (increment) => accountingRoles.find((role) => role === increment.role) ?? "other",
  );
  const stageKeys = increments.map(({ ts, from_ts, workflow_stage, session_id }, index) => {
    inputs?.checkpoint();
    return classify(
      ts,
      from_ts,
      rollout.conflictingRoles.has(session_id) ? "other" : roleKeys[index],
      workflow_stage,
    );
  });
  const modelKeys = increments.map(({ model }) => (model && model === redactAuditText(model) ? model : ""));
  const modelNames = [...new Set(modelKeys)].sort();
  const usageMissing = tokenFields.filter(
    (field) => !values.length || values.some((value) => value[field] === null),
  );
  const active = activeDuration(rollout.intervals);
  const wall = time(task.closed_at ?? captured) - time(task.created_at);
  const warnings = [...evidence.warnings, ...rollout.warnings];
  if (!evidence.anchors.length) warnings.push("The task has no known rollout session anchors.");
  if (!rollout.sessions.length) warnings.push("No matching rollout sessions were available.");
  if (active === null && rollout.sessions.length) warnings.push("No complete turn interval was observed.");
  if (!Number.isFinite(wall) || wall < 0) warnings.push("The task wall clock duration is unavailable.");
  if (rollout.sessions.length && usageMissing.length)
    warnings.push("Token coverage is incomplete for " + usageMissing.join(", ") + ".");
  if (modelNames.includes("")) warnings.push("Some token usage has no identifiable model.");
  const evidence_advancements = auditedAdvancements(evidence);
  const evidence_sources = auditedSources(evidence);
  const review_waivers = archivedReviewWaivers(evidence.events);
  const summary = {
    schema_version: 1,
    task_id: redactAuditText(task.task_id),
    status: task.status,
    endpoint: redactAuditText(task.endpoint),
    created_at: redactAuditText(task.created_at),
    closed_at: task.closed_at === null ? null : redactAuditText(task.closed_at),
    captured_at: new Date(captured).toISOString(),
    wall_clock_ms: Number.isFinite(wall) && wall >= 0 ? wall : null,
    active_ms: active,
    archive_status: (!rollout.sessions.length ? "no_rollout" : warnings.length ? "partial" : "complete") as
      | "no_rollout"
      | "partial"
      | "complete",
    warnings: [...new Set(warnings.map(redactAuditText))],
    shared_session: rollout.shared,
    overlapping_tasks: rollout.overlapping,
    // Retain only accounting fields. A task sharing this root may be archived later.
    usage_entries: increments.map((inc, i) => ({
      key: usageIdentityKey(inc.session_id, inc.identity),
      session_id: inc.session_id,
      ts: inc.ts,
      role: roleKeys[i],
      stage: stageKeys[i],
      model: modelKeys[i],
      usage: inc.usage,
    })),
    ...(review_waivers.length && { review_waivers }),
    ...(Array.isArray(evidence.baselineWaivers) && { baseline_waivers: evidence.baselineWaivers }),
    ...(evidence_advancements.length && { evidence_advancements }),
    ...(evidence_sources.length && { evidence_sources }),
    sessions: rollout.sessions.map((item) => ({
      session_id: item.session_id,
      parent_session_id: item.parent_session_id,
      turns: item.turns,
      encrypted_count: item.encrypted_count,
      role: item.role === null ? null : redactAuditText(item.role),
      model: item.model === null ? null : redactAuditText(item.model),
      effort: item.effort === null ? null : redactAuditText(item.effort),
      started_at: item.started_at,
      ended_at: item.ended_at,
      tool_calls: item.tool_calls,
      usage: item.usage,
      ...(item.usage_by_model && { usage_by_model: item.usage_by_model }),
    })),
    usage: sumUsage(values),
    usage_missing: usageMissing,
    billing_usage_incomplete:
      !values.length ||
      values.some(
        (usage) =>
          usage.uncached_input_tokens === null ||
          usage.cached_input_tokens === null ||
          usage.output_tokens === null,
      ) ||
      rollout.usage_incomplete,
    by_role: usageBuckets(
      roleKeys.includes("review-controller") ? accountingRoles : roles,
      values,
      (index) => roleKeys[index],
    ),
    by_stage: usageBuckets(stages, values, (index) => stageKeys[index]),
    by_model: usageBuckets(modelNames, values, (index) => modelKeys[index]),
    rework: evidence.rework,
  };
  return { summary, trace: rollout.trace };
}

export type Summary = ReturnType<typeof buildAudit>["summary"];
export type Rework = Summary["rework"];

function cell(value: string | number | null) {
  return String(value ?? "—")
    .replace(/[\r\n]/g, " ")
    .replace(/\|/g, "\\|");
}

export function summaryMarkdown(summary: Summary) {
  const {
    usage_entries,
    overlapping_tasks,
    shared_session,
    baseline_waivers,
    review_waivers,
    evidence_advancements,
    evidence_sources,
    task_id,
    usage,
    by_role,
    by_stage,
    by_model,
    sessions,
    rework,
    warnings,
    usage_missing,
    billing_usage_incomplete,
    ...metadata
  } = summary;
  const columns = [...tokenFields, "cache_hit_rate"] as const;
  const header = (fields: readonly string[]) => [
    "| " + fields.join(" | ") + " |",
    "| " + fields.map(() => "---").join(" | ") + " |",
  ];
  const row = (fields: (string | number | null)[]) => "| " + fields.map(cell).join(" | ") + " |";
  const usageRow = (value: Usage) => columns.map((field) => value[field]);
  const result = [
    "# Audit " + cell(task_id),
    "",
    ...header(["Field", "Value"]),
    row(["shared_session", String(shared_session)]),
    row(["overlapping_tasks", overlapping_tasks.join(", ")]),
    ...Object.entries(metadata).map(([key, value]) => row([key, value])),
    "",
    "## Token usage",
    "",
    ...header(["Group", ...columns]),
    row(["Total", ...usageRow(usage)]),
    ...Object.entries(by_role).map(([key, value]) => row(["Role " + key, ...usageRow(value)])),
    ...Object.entries(by_stage).map(([key, value]) => row(["Stage " + key, ...usageRow(value)])),
    ...Object.entries(by_model).map(([key, value]) => row(["Model " + (key || "—"), ...usageRow(value)])),
    "",
    "## Sessions",
    "",
    ...header(["ID", "Role", "Model", "Effort", "Started", "Ended", "Tool calls", ...columns]),
    ...sessions.map((item) =>
      row([
        item.session_id,
        item.role,
        item.model,
        item.effort,
        item.started_at,
        item.ended_at,
        item.tool_calls,
        ...usageRow(item.usage),
      ]),
    ),
    "",
    "## Rework",
    "",
    ...header(["Metric", "Count"]),
    ...Object.entries(rework).map(([key, value]) => row([key, value])),
    "",
  ];
  if (review_waivers?.length) {
    result.push("## Accepted review dispositions", "", ...header(["Waiver", "Disposition"]));
    for (const record of review_waivers) result.push(row([record.waiver_id, JSON.stringify(record)]));
    result.push("");
  }
  if (evidence_sources?.length) {
    result.push("", "## Evidence sources", "", ...header(["Receipt", "Source"]));
    for (const record of evidence_sources) result.push(row([record.receipt_seq, JSON.stringify(record)]));
  }
  if (evidence_advancements?.length) {
    result.push("## Evidence advancement", "", ...header(["Record", "Proof"]));
    for (const proof of evidence_advancements) result.push(row([proof.seq, JSON.stringify(proof)]));
    result.push("");
  }
  if (warnings.length) result.push("## Warnings", "", ...warnings.map((warning) => "- " + cell(warning)), "");
  return result.join("\n");
}
