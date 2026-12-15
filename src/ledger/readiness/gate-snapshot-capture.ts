import type { TaskRepoRecord, TaskSpecState } from "../types";
import type {
  GateOutcome,
  GateSnapshot,
  GateSnapshotAttachment,
  GateSnapshotSpec,
  GateState,
} from "./gate-snapshot";
import type { inspectReadiness } from "./readiness";
import type { Gaps } from "./readiness-gaps";

export type ReadinessInspection = Extract<ReturnType<typeof inspectReadiness>, { context: unknown }>;

const gate = (state: GateState, missing: string[] = []): GateOutcome => ({ state, missing });
const fromGaps = ({ missing, hasExplicitFailure }: Gaps) =>
  gate(hasExplicitFailure ? "fail" : missing.length ? "insufficient" : "pass", missing);

/** Retain the close-time freeze identity and drift facts without copying the lock payload. */
export function snapshotSpec(spec: TaskSpecState | null): GateSnapshotSpec {
  return {
    state: spec?.state ?? null,
    freeze_seq: spec?.freeze_seq ?? null,
    drift_detected: spec?.drift_detected ?? false,
    drifted_files: spec?.drifted_files ?? [],
    drifted_locked_tests: spec?.drifted_locked_tests ?? [],
  };
}

/** Metadata alone can establish an absent or amended specification, but cannot attest its locks. */
function specification(spec: GateSnapshotSpec, gaps?: Gaps): GateOutcome {
  if (gaps?.hasExplicitFailure) return fromGaps(gaps);
  if (spec.state === "NONE" || spec.state === "AMENDED")
    return gate(
      "unfrozen",
      gaps?.missing.length
        ? gaps.missing
        : [spec.state === "AMENDED" ? "Specification must be frozen again." : "Specification is not frozen."],
    );
  return gaps
    ? fromGaps(gaps)
    : gate("insufficient", ["The frozen specification locks could not be verified safely."]);
}

function binding(row: TaskRepoRecord, head_sha: string | null, spec: GateSnapshotSpec) {
  return { repo: row.repo, branch: row.branch, head_sha, freeze_seq: spec.freeze_seq, spec };
}

/** Project the exact inspection used by close, including separately configured evidence and endpoint checks. */
export function inspectedSnapshotAttachment(
  row: TaskRepoRecord,
  head: string,
  inspection: ReadinessInspection,
): GateSnapshotAttachment {
  const { result, context, review, verification, endpoint, baselineWaivers } = inspection;
  const spec = snapshotSpec(context.specState);
  const specStage = specification(spec, inspection.specification);
  const ship = context.task.endpoint === "local" ? gate("not_applicable") : fromGaps(endpoint);
  const requiredFat = result.required_evidence.find(({ kind }) => kind === "fat");
  const fat = requiredFat
    ? gate(
        requiredFat.status === "fail" ? "fail" : requiredFat.status === "missing" ? "insufficient" : "pass",
        verification.missing.filter((message) => message.includes('required evidence "fat"')),
      )
    : context.task.endpoint === "fat"
      ? ship
      : undefined;
  return {
    ...binding(row, head, spec),
    readiness: gate(
      result.ready
        ? "pass"
        : result.hasExplicitFailure
          ? "fail"
          : specStage.state === "unfrozen"
            ? "unfrozen"
            : "insufficient",
      result.missing,
    ),
    stages: {
      spec: specStage,
      review: gate(
        review.failed ? "fail" : review.missing ? "insufficient" : "pass",
        review.missing ? [review.missing] : [],
      ),
      verify: fromGaps(verification),
      ship,
    },
    ...(fat && { fat }),
    recorded_review_roles: result.recordedReviewRoles,
    required_review_roles: result.required_review_roles ?? null,
    baseline_waivers: baselineWaivers.map(({ stage_id, waiver_id }) => ({
      stage_id,
      waiver_id,
      status: "waived",
    })),
    evidence_waivers: result.required_evidence.flatMap(({ kind, waiver_id, status }) =>
      status === "waived" && waiver_id ? [{ kind, waiver_id, status }] : [],
    ),
  };
}

/** Keep an unreadable mount visible, with independently known freeze metadata and local delivery semantics. */
export function uncheckedSnapshotAttachment(
  row: TaskRepoRecord,
  head: string | null,
  spec: GateSnapshotSpec,
  endpoint: string,
  reason: string,
): GateSnapshotAttachment {
  const exempt = endpoint === "investigation";
  const unverified = exempt ? gate("not_applicable") : gate("insufficient", [reason]);
  const specStage = exempt ? unverified : specification(spec);
  return {
    ...binding(row, head, spec),
    readiness:
      specStage.state === "unfrozen" ? gate("insufficient", [reason, ...specStage.missing]) : unverified,
    stages: {
      spec: specStage,
      review: unverified,
      verify: unverified,
      ship: endpoint === "local" ? gate("not_applicable") : unverified,
    },
    ...(endpoint === "fat" && { fat: unverified }),
    recorded_review_roles: [],
    required_review_roles: null,
    baseline_waivers: [],
    evidence_waivers: [],
  };
}

/** Summarize saved outcomes while retaining the highest-priority unresolved state and all distinct gaps. */
function aggregate(outcomes: GateOutcome[], taskGaps: string[] = []): GateOutcome {
  const missing = new Set(taskGaps);
  for (const outcome of outcomes) for (const gap of outcome.missing) missing.add(gap);
  const precedence: GateState[] = ["fail", "insufficient", "unfrozen", "in_progress"];
  const state =
    precedence.find((state) => outcomes.some((outcome) => outcome.state === state)) ??
    (missing.size || !outcomes.length ? "insufficient" : "pass");
  return gate(state, [...missing]);
}

/** Build one historical snapshot, retaining task-level facts when no attachment was checked. */
export function captureGateSnapshot(
  identity: Pick<GateSnapshot, "captured_at" | "endpoint" | "force_incomplete" | "force_reason">,
  attachments: GateSnapshotAttachment[],
  metadata: GateSnapshotSpec,
  taskGaps: string[],
): GateSnapshot {
  const exempt = identity.endpoint === "investigation";
  const specStage = exempt
    ? gate("not_applicable")
    : attachments.length
      ? aggregate(attachments.map(({ stages }) => stages.spec))
      : specification(metadata);
  const driftedFiles = new Set<string>();
  const driftedTests = new Set<string>();
  const readiness: GateOutcome[] = [];
  for (const mount of attachments) {
    for (const path of mount.spec.drifted_files) driftedFiles.add(path);
    for (const path of mount.spec.drifted_locked_tests) driftedTests.add(path);
    readiness.push(mount.readiness);
  }
  return {
    ...identity,
    readiness: exempt
      ? gate("not_applicable")
      : aggregate(
          readiness,
          !attachments.length && specStage.state === "unfrozen"
            ? [...taskGaps, ...specStage.missing]
            : taskGaps,
        ),
    spec: {
      ...metadata,
      drift_detected: driftedFiles.size + driftedTests.size > 0,
      drifted_files: [...driftedFiles],
      drifted_locked_tests: [...driftedTests],
    },
    spec_stage: specStage,
    attachments,
  };
}
