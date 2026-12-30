import {
  evidenceBinding,
  type EvidenceGroup,
  type EvidenceHistories,
  type EvidenceKind,
} from "./evidence-history";
import { redactUiText } from "../../instance-registry/response-redaction";
import type { taskGates } from "./task-gates";
import type { GateOutcome } from "../../ledger/readiness/gate-snapshot";

type Current = ReturnType<typeof taskGates>["evidenceChecks"][number];
type GroupHistory = EvidenceHistories[EvidenceGroup];
type Fact = NonNullable<NonNullable<GroupHistory>["pass"]>;
type Reason =
  | "different_head"
  | "different_freeze"
  | "current_unverified"
  | "partial"
  | "failed"
  | "no_evidence";

function applicable(binding: Current, group: EvidenceGroup) {
  return group === "overall"
    ? [binding.review, binding.verify, ...(binding.fat ? [binding.fat] : [])]
    : binding[group]
      ? [binding[group]]
      : [];
}

function publicFact({ repo, branch, sha, ts, freeze_seq, role, stage_diagnostics }: Fact) {
  return { repo, branch, sha, ts, freeze_seq, role, ...(stage_diagnostics && { stage_diagnostics }) };
}

/** Keep a short receipt explanation alongside the live gate reason. Mask before clipping. */
function failureSummary(gate: string | undefined, summary: string | null) {
  const parts = new Set([gate, summary].filter((text): text is string => !!text).map(redactUiText));
  const limit = parts.size === 2 ? 158 : 320;
  return (
    [...parts].map((text) => (text.length > limit ? text.slice(0, limit - 1) + "…" : text)).join(" · ") ||
    null
  );
}

/** Describe what changed only when a verified live binding makes the comparison possible. */
function summarize(root: string, current: Current[], history: GroupHistory, group: EvidenceGroup) {
  const outcomes = current.flatMap((binding) => applicable(binding, group));
  const currentKnown = current.some(({ head_sha }) => head_sha !== null);
  const unknownApplicability = group === "fat" && current.some(({ fat }) => fat === null);
  const fresh =
    currentKnown &&
    !unknownApplicability &&
    outcomes.length > 0 &&
    outcomes.every((outcome) => outcome.state === "pass");
  const pass = history?.pass;
  const failure = history?.failure;
  const findBinding = (fact: Fact) => {
    const key = evidenceBinding(root, fact.repo, fact.branch);
    return current.find((binding) => evidenceBinding(root, binding.repo, binding.branch) === key);
  };
  const passBinding = pass && findBinding(pass);
  const failureBinding = failure && findBinding(failure);
  const failedOutcome =
    failure && failureBinding?.head_sha === failure.sha && failureBinding.freeze_seq === failure.freeze_seq
      ? failureBinding[failure.kind]
      : undefined;
  const currentFailure = failedOutcome?.state === "fail" ? failedOutcome : undefined;
  const partial =
    outcomes.some(({ state }) => state === "pass") ||
    ((group === "review" || group === "overall") &&
      current.some(({ head_sha, recordedRoles }) => head_sha !== null && recordedRoles.length > 0));

  let reason: Reason | null = null;
  if (!fresh) {
    if (pass && !currentKnown) reason = "current_unverified";
    else if (partial && (pass || currentKnown)) reason = "partial";
    else if (currentFailure) reason = "failed";
    else if (pass && passBinding?.head_sha && passBinding.head_sha !== pass.sha) reason = "different_head";
    else if (
      pass &&
      passBinding?.head_sha &&
      passBinding.freeze_seq !== null &&
      passBinding.freeze_seq !== pass.freeze_seq
    )
      reason = "different_freeze";
    else if (pass) reason = "current_unverified";
    else reason = failure ? "failed" : "no_evidence";
  }
  return {
    state: fresh ? ("fresh" as const) : pass ? ("stale" as const) : ("none" as const),
    pass_count: history?.count ?? 0,
    latest_pass: pass ? publicFact(pass) : null,
    latest_failure: failure
      ? { ...publicFact(failure), summary: failureSummary(currentFailure?.missing[0], failure.summary) }
      : null,
    reason,
  };
}

/** Combine current gate outcomes and receipt history without reevaluating the live checkout. */
export function evidenceSummary(root: string, current: Current[], history?: EvidenceHistories) {
  const group = (kind: EvidenceKind) => summarize(root, current, history?.[kind], kind);
  return {
    review: group("review"),
    verify: group("verify"),
    fat: group("fat"),
    overall: summarize(root, current, history?.overall, "overall"),
  };
}

const archivedStates = {
  pass: "passed",
  fail: "failed",
  unfrozen: "incomplete",
  in_progress: "incomplete",
  insufficient: "incomplete",
  not_applicable: "not_applicable",
} as const;

/** Combine recorded receipt history with the gate result captured at closure, when available. */
export function archivedEvidenceSummary(
  outcomes: Partial<Record<EvidenceGroup, GateOutcome>> | null,
  history?: EvidenceHistories,
) {
  function group(kind: EvidenceGroup) {
    const fact = history?.[kind];
    const outcome = outcomes?.[kind];
    return {
      state: outcome ? archivedStates[outcome.state] : ("archived" as const),
      pass_count: fact?.count ?? 0,
      latest_pass: fact?.pass ? publicFact(fact.pass) : null,
      latest_failure: fact?.failure
        ? { ...publicFact(fact.failure), summary: failureSummary(undefined, fact.failure.summary) }
        : null,
      reason: null,
    };
  }
  return { review: group("review"), verify: group("verify"), fat: group("fat"), overall: group("overall") };
}
