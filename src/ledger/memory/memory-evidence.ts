import { currentTaskCheckout } from "../task-checkout/checkout";
import { relative, resolve } from "node:path";
import { isOid } from "../../git/git";
import {
  completedVerificationStages,
  currentVerificationMeta,
  fullVerificationStatus,
  hasVerificationSelection,
  recordedVerificationSelection,
  type FullVerificationMeta,
} from "../../verification-contracts/verification-receipt";
import {
  attachmentGeneration,
  boundAbsorptions,
  verificationFloor,
} from "../absorb-facts/absorb-evidence-bindings";
import { memoryText } from "./memory-text";
import { roleReviewFloor } from "../spec/spec-state";
import { readReviewReceipt } from "../review-facts/review-receipt";
import {
  evidenceSource,
  isRolloutEndpoint,
  normalizeReviewRole,
  reviewFactKind,
  type EventRecord,
  type LedgerReader,
  type TaskRecord,
  type TaskRepoRecord,
  type TaskSpecState,
  type VerificationDepth,
} from "../base/types";

type ReceiptStatus = "pass" | "fail" | "fallback" | "info" | "blocked" | "incomplete";
type EvidencePayload = {
  kind?: string;
  status?: ReceiptStatus;
  source?: unknown;
  summary?: unknown;
  meta?: FullVerificationMeta & {
    role?: string;
    report_status?: string;
    base?: string;
    head?: string;
    delivery_endpoint?: string;
    stage_receipts?: unknown;
    exit_code?: unknown;
    termination?: unknown;
  };
};
type Fact = { event: EventRecord; payload: EvidencePayload };
type Binding = {
  repo: TaskRepoRecord;
  task: TaskRecord;
  spec: TaskSpecState;
  generation: number | null;
};

const verificationKinds = new Set(["verify", "lint", "test", "build", "hurl"]);
const receiptStatuses = new Set<ReceiptStatus>(["pass", "fail", "fallback", "info", "blocked", "incomplete"]);

function recordedOid(value: unknown): string | null {
  return typeof value === "string" && /^[a-f0-9]{7,64}$/i.test(value) ? value : null;
}

/** Parse only evidence with a known result status. Invalid rows do not attest a check. */
function readFact(event: EventRecord): Fact | undefined {
  try {
    const payload = JSON.parse(event.payload_json) as EvidencePayload | null;
    if (typeof payload?.kind === "string" && payload.status && receiptStatuses.has(payload.status))
      return { event, payload };
  } catch {
    // A malformed event cannot attest a result.
  }
}

/** Match recorded versions against the attachment, without checking Git or inferring an absent branch. */
function bindingGap({ repo, spec, generation }: Binding, { event }: Fact, floor: number): string | null {
  if (!event.sha || !isOid(event.sha) || !repo.head_sha || !isOid(repo.head_sha)) return "missing_version";
  if (event.sha !== repo.head_sha) return "different_head";
  if (event.repo !== repo.repo || event.branch !== repo.branch) return "different_binding";
  if (generation === null || event.seq <= generation) return "different_attachment";
  if (spec.state === "AMENDED" || event.seq < floor) return "different_freeze";
  return null;
}

/** Expose receipt facts and their binding separately from readiness. Never publish receipt payloads. */
function receipt(fact: Fact | undefined, kind: string, gap: string | null, note: string | null = null) {
  return {
    kind,
    seq: fact?.event.seq ?? null,
    sha: recordedOid(fact?.event.sha),
    status: fact?.payload.status ?? null,
    source: fact ? evidenceSource(fact.payload, fact.event.actor) : null,
    freshness: !fact ? ("missing" as const) : gap ? ("stale" as const) : ("fresh" as const),
    summary: memoryText(fact?.payload.summary),
    reason: gap ?? note,
  };
}

function reviewReceipt(ledger: LedgerReader, binding: Binding, fact: Fact, role: string) {
  const { event, payload } = fact;
  const review = readReviewReceipt(event, binding.spec, ledger);
  const source = evidenceSource(payload, event.actor);
  const reportStatus = payload.meta?.report_status;
  const gap =
    bindingGap(binding, fact, roleReviewFloor(binding.spec, role)) ??
    (!review && source === "subagent" ? "different_freeze" : null) ??
    (source === "hook" ? "observation_only" : null) ??
    (!review || source !== "subagent" ? "unconfirmed_review" : null);
  return {
    ...receipt(fact, "review", gap, "coverage_requires_readiness"),
    role: memoryText(role, 96),
    base_sha: recordedOid(payload.meta?.base),
    status:
      review?.status ??
      (reportStatus === "blocked" || reportStatus === "incomplete" ? reportStatus : (payload.status ?? null)),
  };
}

/** Publish only stage names and execution results; a recorded pass cannot prove current policy coverage. */
function stageResults(meta: EvidencePayload["meta"]) {
  if (!Array.isArray(meta?.stages)) return [];
  return meta.stages.flatMap(
    (stage: { stage?: unknown; exit_code?: unknown; termination?: unknown } | null) => {
      const name = memoryText(stage?.stage, 96);
      if (!name) return [];
      const code =
        typeof stage?.exit_code === "number" && Number.isInteger(stage.exit_code) ? stage.exit_code : null;
      return [
        {
          stage: name,
          exit_code: code,
          status: code === null ? "unknown" : code !== 0 || stage?.termination ? "fail" : "pass",
        },
      ];
    },
  );
}

/** Check executable source and recorded execution depth before using a verification receipt. */
function verificationReceipt(binding: Binding, fact: Fact | undefined) {
  const meta = fact?.payload.meta;
  const stages = stageResults(meta);
  const kind = fact?.payload.kind ?? "verify";
  const selection = kind === "verify" && meta ? recordedVerificationSelection(meta) : undefined;
  let depth: VerificationDepth | null = null;
  let gap: string | null = null;
  let note: string | null = null;
  if (fact) {
    const { event, payload } = fact;
    const { spec, task } = binding;
    gap = bindingGap(
      binding,
      fact,
      kind === "lint" ? spec.evidence_floor_seq.lint : verificationFloor(spec.evidence_floor_seq),
    );
    const source = evidenceSource(payload, event.actor);
    if (source !== "tool" || event.actor !== "tool")
      gap ??= source === "hook" ? "observation_only" : "unconfirmed_execution";
    else if (kind === "verify") {
      const current = currentVerificationMeta(meta, spec.task_id, spec.freeze_seq);
      if (!current || spec.state !== "FROZEN" || event.seq <= (spec.freeze_seq ?? 0))
        gap ??= "different_freeze";
      if (meta?.mode === "all" && (stages.length || meta.startup_failure || selection)) depth = "full";
      const recordedStages = Array.isArray(current?.stages)
        ? current.stages.flatMap((stage) =>
            typeof stage?.stage === "string" && stage.stage ? [stage.stage] : [],
          )
        : [];
      if (
        payload.status === "pass" &&
        (!current?.policy_sha256 ||
          !/^[a-f0-9]{64}$/.test(current.policy_sha256) ||
          current.startup_failure ||
          (hasVerificationSelection(current)
            ? fullVerificationStatus(
                "pass",
                current,
                selection?.ids ?? [],
                current.policy_sha256,
                undefined,
                { selection },
              ) !== "pass"
            : !completedVerificationStages(current.stages, recordedStages, current)))
      )
        gap ??= "incomplete_stages";
      note = "policy_requires_readiness";
    } else {
      if (kind === "test" || kind === "hurl") {
        if (meta?.mode === "targeted") depth = "targeted";
      } else gap ??= kind === "build" ? "compile_only" : "lint_only";
      if (
        meta?.review_task_id !== task.task_id ||
        meta?.freeze_seq !== spec.freeze_seq ||
        spec.freeze_seq === null ||
        event.seq <= spec.freeze_seq
      )
        gap ??= "different_freeze";
      if (!depth || depth !== task.verification_depth) gap ??= "insufficient_depth";
      if (payload.status === "pass" && (meta?.exit_code !== 0 || meta.termination))
        gap ??= "unconfirmed_execution";
    }
    if (payload.status !== "pass" && payload.status !== "fail") gap ??= "unconfirmed_execution";
  }
  return {
    ...receipt(fact, kind, gap, note),
    depth,
    stages,
    ...(selection && {
      skipped_stages: selection.skipped_stages.map(({ id, reason }) => ({
        id: memoryText(id, 96) ?? "",
        reason,
      })),
    }),
  };
}

/** Check the version binding and recorded target confirmations without looking up live delivery state. */
function deliveryReceipt(binding: Binding, fact: Fact | undefined, category: "fat" | "deployment") {
  if (!fact) return receipt(undefined, category, null);
  const { event, payload } = fact;
  const { repo, task, spec } = binding;
  const source = evidenceSource(payload, event.actor);
  const endpoint = payload.meta?.delivery_endpoint;
  const kind = payload.kind ?? category;
  let gap = bindingGap(binding, fact, spec.evidence_floor_seq.fat);
  if (
    spec.freeze_seq !== null &&
    (event.seq <= spec.freeze_seq ||
      (payload.meta?.freeze_seq !== undefined && payload.meta.freeze_seq !== spec.freeze_seq))
  )
    gap ??= "different_freeze";
  if (source === "hook") gap ??= "observation_only";
  if (payload.status !== "pass" && payload.status !== "fail") gap ??= "unconfirmed_delivery";
  if (endpoint && endpoint !== (category === "fat" ? "fat" : task.endpoint)) gap ??= "different_endpoint";
  if (category === "deployment" && kind === "prod" && !isRolloutEndpoint(task.endpoint))
    gap ??= "different_endpoint";
  if (kind === "prod" && task.endpoint !== "prod" && (source !== "tool" || endpoint !== task.endpoint))
    gap ??= "unconfirmed_delivery";
  const stages = payload.meta?.stage_receipts;
  if (
    stages !== undefined &&
    (source !== "tool" ||
      !Array.isArray(stages) ||
      stages.length === 0 ||
      !stages.every(
        (stage) =>
          stage?.state === "completed" &&
          stage.endpoint === endpoint &&
          Array.isArray(stage.versions) &&
          stage.versions.some(
            (version: { repo?: string; head?: string } | null) =>
              version?.repo === repo.repo && version.head === repo.head_sha,
          ),
      ))
  )
    gap ??= "unconfirmed_delivery";
  return receipt(fact, kind, gap, category === "deployment" ? "delivery_requires_readiness" : null);
}

function key(repo: string, branch: string) {
  return JSON.stringify([repo, branch]);
}

/** Select the last registered facts by repository, branch and category before checking any bindings. */
function latestFacts(ledger: LedgerReader, task: string, repos: TaskRepoRecord[]) {
  const mounted = new Map<string, TaskRepoRecord[]>();
  for (const repo of repos) {
    const branches = mounted.get(repo.repo) ?? [];
    branches.push(repo);
    mounted.set(repo.repo, branches);
  }
  const facts = new Map<string, Map<string, Fact>>();
  for (const event of ledger.db
    .query<EventRecord, [string]>(
      "SELECT * FROM events WHERE task_id=? AND event_type='EVIDENCE_CAPTURED' ORDER BY seq",
    )
    .iterate(task)) {
    if (!event.repo) continue;
    const branches = mounted.get(
      relative(ledger.workbenchRoot, resolve(ledger.workbenchRoot, event.repo)) || ".",
    );
    if (!branches) continue;
    const matches = branches.filter((repo) =>
      event.branch !== null
        ? repo.branch === event.branch
        : branches.length === 1 || repo.head_sha === event.sha,
    );
    if (matches.length !== 1) continue;
    const fact = readFact(event);
    if (!fact) continue;
    const { payload } = fact;
    const kind = payload.kind!;
    const category =
      reviewFactKind(payload) === "review"
        ? "review:" + normalizeReviewRole(typeof payload.meta?.role === "string" ? payload.meta.role : null)
        : kind === "fat" ||
            (kind === "hurl" && evidenceSource(payload, event.actor) === "hook") ||
            (kind === "prod" && payload.meta?.delivery_endpoint === "fat")
          ? "fat"
          : kind === "deploy" || kind === "prod"
            ? "deployment"
            : verificationKinds.has(kind)
              ? "verification"
              : null;
    if (!category) continue;
    const target = key(matches[0].repo, matches[0].branch);
    const byCategory = facts.get(target) ?? new Map<string, Fact>();
    byCategory.set(category, fact);
    facts.set(target, byCategory);
  }
  return facts;
}

/** Read current Git independently from the ledger's evidence binding. */
function liveHead(ledger: LedgerReader, repo: TaskRepoRecord): string | null {
  try {
    return currentTaskCheckout(ledger.workbenchRoot, repo).head;
  } catch {
    return null;
  }
}

/** Read each attachment's latest evidence and retain bound child evidence as a separate fact. */
export function memoryRepos(
  ledger: LedgerReader,
  task: TaskRecord,
  spec: TaskSpecState,
  includeLiveHeads = false,
) {
  const repos = ledger
    .getTaskRepos(task.task_id)
    .sort((a, b) =>
      a.repo < b.repo ? -1 : a.repo > b.repo ? 1 : a.branch < b.branch ? -1 : a.branch > b.branch ? 1 : 0,
    );
  const facts = latestFacts(ledger, task.task_id, repos);
  return repos.map((repo) => {
    const binding = { repo, task, spec, generation: attachmentGeneration(ledger, repo) };
    const latest = facts.get(key(repo.repo, repo.branch));
    const reviews = [...(latest?.entries() ?? [])]
      .filter(([category]) => category.startsWith("review:"))
      .sort((a, b) => a[1].event.seq - b[1].event.seq)
      .map(([category, fact]) => reviewReceipt(ledger, binding, fact, category.slice("review:".length)));
    const inheritedReview = boundAbsorptions(ledger, repo, spec, "review").at(-1);
    const inheritedVerification = boundAbsorptions(ledger, repo, spec, "verify").at(-1);
    return {
      repo: memoryText(repo.repo, 256) ?? "",
      branch: memoryText(repo.branch, 256) ?? "",
      base_sha: recordedOid(repo.base_sha),
      head_sha: recordedOid(repo.head_sha),
      ...(includeLiveHeads ? { live_head_sha: liveHead(ledger, repo) } : {}),
      reviews,
      verification: verificationReceipt(binding, latest?.get("verification")),
      fat: deliveryReceipt(binding, latest?.get("fat"), "fat"),
      deployment: deliveryReceipt(binding, latest?.get("deployment"), "deployment"),
      inherited: {
        review: inheritedReview
          ? {
              seq: inheritedReview.seq,
              sha: recordedOid(inheritedReview.proof.new_head),
              reason: "coverage_requires_readiness",
            }
          : null,
        verification: inheritedVerification
          ? {
              seq: inheritedVerification.seq,
              sha: recordedOid(inheritedVerification.proof.new_head),
              reason:
                memoryText(inheritedVerification.proof.verification.reason) ?? "policy_requires_readiness",
            }
          : null,
      },
    };
  });
}
