import { canonicalRepoPath } from "../../workbench/config";
import { reviewAliasHistory } from "../../ledger/spec/review-aliases";
import { recordedRepoPath } from "../../ledger/spec/review-floors";
import { ReviewHistory } from "../../ledger/spec/review-history";
import {
  readEvidenceHistoryEvents,
  readHistoryRepositoryLabels,
  waiverEventTypes,
  type HistoricalEvent,
} from "../../ledger/ui-queries/history";
export { evidenceHistoryEventTypes } from "../../ledger/ui-queries/history";
import { join } from "node:path";
import { isOid } from "../../git/git";
import { waiverReferenceValid } from "../../ledger/review-facts/baseline-waivers-read";
import { readReviewReceipt } from "../../ledger/review-facts/review-receipt";
import type { ReadLedger } from "./ledger-reader";
import { historicalReuse } from "./historical-verification-reuse";
import {
  diagnosticRepositories,
  liveDiagnosticRepositories,
  receiptStageDiagnostics,
} from "./verification-diagnostics";
import { evidenceSource, reviewFactKind } from "../../ledger/base/types";
import {
  currentVerificationMeta,
  fullVerificationStatus,
  hasReuseReference,
  hasVerificationSelection,
  recordedVerificationSelection,
  verificationStageFacts,
  type VerificationStageResult,
  type FullVerificationMeta,
} from "../../verification-contracts/verification-receipt";

export type EvidenceKind = "review" | "verify" | "fat";
export type EvidenceGroup = EvidenceKind | "overall";
type Waiver = Parameters<typeof waiverReferenceValid>[0][number];
type ReviewSpec = Parameters<typeof readReviewReceipt>[1];

type Payload = {
  kind?: string;
  status?: string;
  source?: unknown;
  summary?: unknown;
  endpoint?: string;
  workflow_version?: string;
  stale_stages?: unknown;
  base_sha?: unknown;
  meta?: FullVerificationMeta & {
    report_status?: string;
    backend?: unknown;
    attempts?: unknown;
    coverage?: { reused?: number };
    exit_code?: number;
    termination?: string;
    failed_phase?: string;
  };
};

type BoundEvent = HistoricalEvent & { repo: string; branch: string; sha: string };
type Fact = {
  seq: number;
  kind: EvidenceKind;
  repo: string;
  branch: string;
  sha: string;
  ts: string;
  freeze_seq: number | null;
  role: string | null;
  summary: string | null;
  stage_diagnostics?: ReturnType<typeof receiptStageDiagnostics>;
};
type History = { count: number; pass?: Fact; failure?: Fact };
export type EvidenceHistories = Partial<Record<EvidenceGroup, History>>;
type State = {
  spec: ReviewSpec;
  reviewHistory: ReviewHistory;
  stale: Set<string>;
  mounts: Map<string, Map<string, string | null>>;
  overall: EvidenceHistories;
  attachments: Map<string, EvidenceHistories>;
  modern: boolean;
  endpoint?: string;
  waivers: Map<string, Waiver>;
  targeted: Map<string, { seq: number; passed: boolean }>;
  waivedStages?: Map<number, Set<string>>;
  reusedStages?: Map<number, Set<string>>;
  retriedStages?: Map<number, Set<string>>;
  validatedStageFacts?: Set<number>;
};

export type HistoricalEvidence = Pick<
  State,
  "overall" | "attachments" | "waivedStages" | "reusedStages" | "retriedStages" | "validatedStageFacts"
>;

const floorKinds = ["lint", "test", "fat"] as const;
const executionKinds = new Set(["lint", "test", "build", "hurl"]);
const waiverTypes = new Set<string>(waiverEventTypes);

/** Match normalized repository paths and full branch names without reading a checkout. */
export function evidenceBinding(root: string, repo: string, branch: string) {
  return JSON.stringify([recordedRepoPath(root, repo), branch]);
}

function newState(taskId: string, includeStages: boolean, reviewHistory: ReviewHistory): State {
  return {
    reviewHistory,
    spec: {
      task_id: taskId,
      state: "NONE",
      freeze_seq: null,
      evidence_floor_seq: { lint: 0, test: 0, review: 0, fat: 0 },
    },
    stale: new Set(),
    mounts: new Map(),
    overall: {},
    attachments: new Map(),
    modern: false,
    waivers: new Map(),
    targeted: new Map(),
    waivedStages: includeStages ? new Map() : undefined,
    reusedStages: includeStages ? new Map() : undefined,
    retriedStages: includeStages ? new Map() : undefined,
    validatedStageFacts: includeStages ? new Set() : undefined,
  };
}

function applyWaiver(state: State, event: HistoricalEvent, data: Waiver) {
  if (typeof data.waiver_id !== "string") return;
  const existing = state.waivers.get(data.waiver_id);
  if (event.event_type === "BASELINE_WAIVER_CREATED")
    state.waivers.set(data.waiver_id, {
      ...data,
      task_id: event.task_id,
      created_seq: event.seq,
      status: "PENDING",
    });
  else if (existing?.created_seq === data.created_seq) {
    if (event.event_type === "BASELINE_WAIVER_APPROVED" && existing.status === "PENDING") {
      existing.status = "APPROVED";
      existing.approval_seq = event.seq;
    } else if (event.event_type === "BASELINE_WAIVER_REVOKED") {
      existing.status = "REVOKED";
    }
  }
}

/** Validate original execution against the recorded policy and waiver state at that event. */
function fullVerification(ledger: ReadLedger, state: State, event: BoundEvent, data: Payload, key: string) {
  const { spec } = state;
  if (
    spec.state !== "FROZEN" ||
    event.seq <
      Math.max(spec.evidence_floor_seq.lint, spec.evidence_floor_seq.test, (spec.freeze_seq ?? 0) + 1)
  )
    return;
  const meta = currentVerificationMeta(
    data.meta,
    event.task_id,
    spec.freeze_seq,
    true,
    data.meta?.verification_profile,
  );
  if (!meta || (data.status !== "pass" && data.status !== "fail")) return;
  const policy =
    typeof meta.policy_sha256 === "string" && /^[a-f0-9]{64}$/.test(meta.policy_sha256)
      ? meta.policy_sha256
      : undefined;
  if (!policy && !(data.status === "fail" && meta.startup_failure === true && !meta.policy_sha256)) return;

  const stages: string[] = [];
  const names = new Set<string>();
  if (Array.isArray(meta.stages)) {
    for (const result of meta.stages) {
      if (typeof result?.stage !== "string" || !result.stage || names.has(result.stage)) return "fail";
      names.add(result.stage);
      stages.push(result.stage);
    }
  }
  const selection = hasVerificationSelection(meta) ? recordedVerificationSelection(meta) : undefined;
  const acceptsWaiver = (result: VerificationStageResult) => {
    const reference = result.waiver_id && state.waivers.get(result.waiver_id);
    const binding = {
      task_id: event.task_id,
      repo: event.repo,
      branch: event.branch,
      head: event.sha,
      freeze_seq: spec.freeze_seq,
    };
    if (!reference || !waiverReferenceValid([reference], binding, result, event.seq, meta)) return false;
    const targeted = state.targeted.get(key);
    return (
      !!targeted?.passed &&
      (result.targeted_seq === undefined
        ? !("failure_fingerprint" in reference)
        : targeted.seq === result.targeted_seq)
    );
  };
  const recordWaived = (results?: VerificationStageResult[]) => {
    if (!state.waivedStages || !results) return;
    const waived = new Set(
      results
        .filter(
          (result) =>
            Number.isInteger(result.exit_code) &&
            result.exit_code !== 0 &&
            !result.termination &&
            acceptsWaiver(result),
        )
        .map((result) => result.stage),
    );
    if (waived.size) state.waivedStages.set(event.seq, waived);
  };
  const directed = meta.verification_scope === "phase";
  const mixed = Array.isArray(meta.stages) && meta.stages.some(hasReuseReference);
  const retried =
    Array.isArray(meta.stages) &&
    meta.stages.some(
      (stage) => stage && (Object.hasOwn(stage, "attempts") || Object.hasOwn(stage, "flaky_recovered")),
    );
  // Only reference-based and retry claims need historical Git/configuration proof.
  const requiresProof = mixed || retried || meta.narrowed_stages !== undefined;
  if (directed && !requiresProof) return;
  if (
    (requiresProof || meta.selection_version !== undefined || meta.verification_profile !== undefined) &&
    data.source !== "tool"
  )
    return;
  let status: "pass" | "fail" | undefined;
  if (requiresProof) {
    const base = state.mounts.get(event.repo)?.get(event.branch);
    if (!base || spec.freeze_seq === null) return;
    const historical = historicalReuse(
      ledger,
      {
        task: event.task_id,
        repo: event.repo,
        branch: event.branch,
        base,
        head: event.sha,
        dir: join(ledger.workbenchRoot, event.repo),
        before: event.seq,
        freeze: spec.freeze_seq,
        floors: spec.evidence_floor_seq,
      },
      meta,
      data.status,
      acceptsWaiver,
    );
    recordWaived(historical?.waiverResults);
    if (!historical || (data.status === "pass" && historical.status !== "pass")) return;
    status = historical.status === "pass" || historical.status === "fail" ? historical.status : undefined;
    if (status && historical.reused.size) state.reusedStages?.set(event.seq, historical.reused);
    if (historical.retried.size) state.retriedStages?.set(event.seq, historical.retried);
    if (historical.results) state.validatedStageFacts?.add(event.seq);
  } else {
    if (selection || !hasVerificationSelection(meta))
      recordWaived(verificationStageFacts(data.status, meta, selection?.selected_stages ?? stages));
    status = fullVerificationStatus(data.status, meta, selection?.ids ?? stages, policy, acceptsWaiver, {
      selection,
    });
  }
  if (directed || meta.verification_profile !== undefined) return;
  if (data.status === "fail" && status) return "fail";
  if (status) return status;
}

function record(histories: EvidenceHistories, category: EvidenceGroup, status: "pass" | "fail", fact: Fact) {
  const history = (histories[category] ??= { count: 0 });
  if (status === "pass") {
    if (history.pass?.seq === fact.seq) return;
    history.count++;
    history.pass = fact;
  } else history.failure = fact;
}

/** Store only accepted facts, keyed by their event-time branch and spec binding. */
function applyEvidence(
  ledger: ReadLedger,
  state: State,
  original: HistoricalEvent,
  data: Payload,
  repo: string,
  repositories: () => readonly string[],
) {
  if (!original.sha || !isOid(original.sha) || !data.kind || state.spec.state === "AMENDED") return;
  const branches = state.mounts.get(repo);
  const branch = original.branch ?? (branches?.size === 1 ? branches.keys().next().value : undefined);
  if (!branches || !branch || !branches.has(branch)) return;
  const event = { ...original, repo, branch, sha: original.sha };
  const { spec } = state;
  const source = evidenceSource(data, event.actor);
  const key = JSON.stringify([repo, branch]);
  const verifyKey = JSON.stringify([repo, branch, event.sha, spec.freeze_seq]);
  const tool = event.actor === "tool" && source === "tool";
  const meta = data.meta;
  const boundExecution =
    spec.freeze_seq !== null &&
    meta?.review_task_id === event.task_id &&
    meta.freeze_seq === spec.freeze_seq &&
    event.seq >= Math.max(spec.freeze_seq + 1, spec.evidence_floor_seq.test);
  if (
    data.kind === "test" &&
    original.branch &&
    tool &&
    data.source === "tool" &&
    boundExecution &&
    meta?.mode === "targeted"
  ) {
    state.targeted.set(verifyKey, {
      seq: event.seq,
      passed:
        data.status === "pass" &&
        meta.exit_code === 0 &&
        meta.termination === "" &&
        !meta.startup_failure &&
        !meta.failed_phase,
    });
  }

  const attachment = state.attachments.get(key) ?? {};
  function add(category: EvidenceKind, status: "pass" | "fail", role: string | null = null) {
    const diagnostics =
      category === "verify" && data.kind === "verify"
        ? receiptStageDiagnostics(meta?.stages, repositories)
        : [];
    const fact = {
      seq: event.seq,
      kind: category,
      repo,
      branch: event.branch,
      sha: event.sha,
      ts: event.ts,
      freeze_seq: spec.freeze_seq,
      role,
      summary: typeof data.summary === "string" ? data.summary : null,
      ...(diagnostics.length && { stage_diagnostics: diagnostics }),
    };
    record(attachment, category, status, fact);
    record(state.overall, category, status, fact);
    record(attachment, "overall", status, fact);
    record(state.overall, "overall", status, fact);
    state.attachments.set(key, attachment);
  }

  if (original.branch && source === "subagent" && reviewFactKind(data) === "review") {
    const review = readReviewReceipt({ ...event, repo }, spec, undefined, state.reviewHistory.bindings);
    if (review) add("review", review.status === "pass" ? "pass" : "fail", review.role);
  }

  if (data.kind === "verify" && original.branch && tool) {
    const status = fullVerification(ledger, state, event, data, verifyKey);
    if (status) add("verify", status);
  } else if (
    // A targeted failure still blocks a modern checkout. Only full verification earns a pass.
    (!state.modern || data.status === "fail") &&
    executionKinds.has(data.kind) &&
    source !== "manual" &&
    (data.status === "pass" || data.status === "fail") &&
    event.seq >= (data.kind === "lint" ? spec.evidence_floor_seq.lint : spec.evidence_floor_seq.test) &&
    (meta?.review_task_id === undefined || meta.review_task_id === event.task_id) &&
    (meta?.freeze_seq === undefined || meta.freeze_seq === spec.freeze_seq) &&
    (data.status === "fail" ||
      (!meta?.termination &&
        !meta?.startup_failure &&
        !meta?.failed_phase &&
        (meta?.exit_code === undefined || meta.exit_code === 0)))
  )
    add("verify", data.status);

  if (
    (data.kind === "fat" || (data.kind === "hurl" && source === "hook" && state.endpoint === "fat")) &&
    (data.status === "pass" || data.status === "fail") &&
    event.seq >= spec.evidence_floor_seq.fat &&
    (meta?.freeze_seq === undefined || meta.freeze_seq === spec.freeze_seq)
  )
    add("fat", data.status);
}

/** Advance event-time eligibility before recording facts, preserving prior rounds in the summary. */
function applyEvent(
  ledger: ReadLedger,
  state: State,
  event: HistoricalEvent,
  repositories: () => readonly string[],
) {
  const root = ledger.workbenchRoot;
  const mountRepo = state.reviewHistory.apply(event);
  const data = JSON.parse(event.payload_json) as Payload | null;
  if (!data || typeof data !== "object" || Array.isArray(data)) return;
  switch (event.event_type) {
    case "TASK_OPENED":
      state.modern = data.workflow_version === "0.5";
      if (typeof data.endpoint === "string") state.endpoint = data.endpoint;
      break;
    case "TASK_REOPENED":
    case "TASK_RETARGETED":
    case "ENDPOINT_UPDATED":
      if (typeof data.endpoint === "string") state.endpoint = data.endpoint;
      break;
    case "REPO_ATTACHED":
    case "REPO_DETACHED": {
      if (!event.repo || !event.branch) break;
      const repo = mountRepo ?? recordedRepoPath(root, event.repo);
      const branches = state.mounts.get(repo) ?? new Map<string, string | null>();
      if (event.event_type === "REPO_ATTACHED")
        branches.set(
          event.branch,
          typeof data.base_sha === "string" && isOid(data.base_sha) ? data.base_sha : null,
        );
      else branches.delete(event.branch);
      state.mounts.set(repo, branches);
      break;
    }
    case "SPEC_FROZEN":
      for (const kind of floorKinds)
        if (state.spec.freeze_seq === null || state.stale.has(kind))
          state.spec.evidence_floor_seq[kind] = event.seq;
      state.spec.evidence_floor_seq.review = state.reviewHistory.floor;
      state.spec.state = "FROZEN";
      state.spec.freeze_seq = event.seq;
      state.stale.clear();
      break;
    case "SPEC_AMENDED":
      state.spec.state = "AMENDED";
      if (Array.isArray(data.stale_stages))
        for (const kind of data.stale_stages) if (typeof kind === "string") state.stale.add(kind);
      break;
    case "EVIDENCE_CAPTURED":
      if (event.repo)
        applyEvidence(
          ledger,
          state,
          event,
          data,
          state.reviewHistory.repoForEvidence(event.repo, event.branch),
          repositories,
        );
      break;
    default:
      if (waiverTypes.has(event.event_type)) applyWaiver(state, event, data as unknown as Waiver);
  }
}

/** Buffer one task's ordered stream so recorded legacy identities can resolve earlier facts. */
function* taskHistoryGroups(rows: Iterable<HistoricalEvent>) {
  let group: HistoricalEvent[] = [];
  for (const row of rows) {
    if (group.length && group[0].task_id !== row.task_id) {
      yield group;
      group = [];
    }
    group.push(row);
  }
  if (group.length) yield group;
}

/** Fold ordered ledger history for an overview or detail, checking Git only for mixed receipts. */
export function evidenceHistory(ledger: ReadLedger, taskId?: string) {
  const rows = readEvidenceHistoryEvents(ledger.db, taskId);
  let configured: string[] | undefined;
  const histories = new Map<string, HistoricalEvidence>();
  for (const events of taskHistoryGroups(rows)) {
    const id = events[0].task_id;
    const live = liveDiagnosticRepositories(ledger.getTask(id)?.status);
    const review = new ReviewHistory(
      ledger.workbenchRoot,
      reviewAliasHistory(ledger.workbenchRoot, events),
      live ? (repo) => canonicalRepoPath(ledger.workbenchRoot, repo) : undefined,
    );
    const state = newState(id, taskId !== undefined, review);
    let labels: string[] | undefined;
    const repositories = () => {
      if (labels) return labels;
      const recorded = readHistoryRepositoryLabels(ledger.db, id);
      const known = diagnosticRepositories(ledger.workbenchRoot, recorded, false);
      if (!live) return (labels = known);
      configured ??= diagnosticRepositories(ledger.workbenchRoot, [], true);
      return (labels = [...new Set([...known, ...configured])]);
    };
    histories.set(id, {
      overall: state.overall,
      attachments: state.attachments,
      waivedStages: state.waivedStages,
      reusedStages: state.reusedStages,
      retriedStages: state.retriedStages,
      validatedStageFacts: state.validatedStageFacts,
    });
    for (const event of events) {
      try {
        applyEvent(ledger, state, event, repositories);
      } catch {
        // A malformed event cannot attest historical evidence.
      }
    }
  }
  return histories;
}
