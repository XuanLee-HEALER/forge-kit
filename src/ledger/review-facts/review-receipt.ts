import { historicalReviewBindings, roleReviewFloor, type ReviewBinding } from "../spec/spec-state";
import { bindingRoles } from "../spec/review-floors";
import { canonicalRepoPath, reviewRoles, type ReviewRole } from "../../workbench/config";
import { isOid } from "../../git/git";
import { reviewFactKind, type EventRecord, type TaskSpecState, type TaskReadAccess } from "../base/types";

type ReviewEvent = Pick<EventRecord, "seq" | "sha" | "event_type" | "actor" | "payload_json"> &
  Partial<Pick<EventRecord, "repo" | "task_id">>;

interface ReviewPayload {
  kind?: string;
  source?: string;
  status?: string;
  summary?: string;
  meta?: {
    role?: string;
    base?: string;
    head?: string;
    report_status?: string;
    report_path?: string;
    report_sha256?: string;
    freeze_seq?: number;
    review_task_id?: string;
    review_floor_seq?: number;
    risk?: string;
    open_issues?: unknown;
  };
}

export interface ReviewReceipt {
  base: string;
  head: string;
  role: string;
  status: "pass" | "blocked" | "incomplete";
  summary: string;
  report_sha256: string;
  risk?: string;
  native: boolean;
}

type ReceiptSpec = Pick<TaskSpecState, "task_id" | "state" | "freeze_seq" | "evidence_floor_seq"> &
  Partial<Pick<TaskSpecState, "review_floor_seq">>;

/** Read a review eligible for frozen-specification evidence. */
export function readReviewReceipt(
  event: ReviewEvent,
  spec: ReceiptSpec,
  ledger?: TaskReadAccess,
  bindings?: ReadonlyMap<number, ReviewBinding>,
): ReviewReceipt | undefined {
  if (spec.state !== "FROZEN") return;
  return readBoundReviewReceipt(event, spec, ledger, bindings);
}

/** Match issuance and role floor independently of pending amendments; this does not establish coverage. */
export function readBoundReviewReceipt(
  event: ReviewEvent,
  spec: ReceiptSpec,
  ledger?: TaskReadAccess,
  bindings?: ReadonlyMap<number, ReviewBinding>,
): ReviewReceipt | undefined {
  if (event.event_type !== "EVIDENCE_CAPTURED" || spec.freeze_seq === null || !event.sha || !isOid(event.sha))
    return;
  try {
    const payload = JSON.parse(event.payload_json) as ReviewPayload | null;
    const freeze = payload?.meta?.freeze_seq;
    const role = payload?.meta?.role;
    if (event.task_id !== undefined && event.task_id !== spec.task_id) return;
    const repo = event.repo && ledger ? canonicalRepoPath(ledger.workbenchRoot, event.repo) : event.repo;
    bindings ??= ledger ? historicalReviewBindings(ledger, spec.task_id) : undefined;
    if (bindings && !bindings.has(spec.freeze_seq)) return;
    if (
      typeof freeze !== "number" ||
      !role ||
      freeze > spec.freeze_seq ||
      event.seq <= freeze ||
      event.seq < roleReviewFloor(spec, role, repo, bindings)
    )
      return;
    const binding = bindings
      ? bindings.get(freeze)
      : freeze === spec.freeze_seq
        ? { floor: spec.evidence_floor_seq.review, roles: spec.review_floor_seq, until: Infinity }
        : undefined;
    if (!binding || event.seq >= binding.until || (binding.overrides?.size && !repo)) return;
    const floor = bindingRoles(binding, repo)?.[role as ReviewRole] ?? binding.floor;
    if (event.seq < floor) return;
    const receipt = parseReceipt(event, payload, spec.task_id, freeze, floor);
    return binding.roles && !receipt?.native ? undefined : receipt;
  } catch {
    return;
  }
}

/** Validate the original freeze and report identity for a native historical registration. */
export function readHistoricalReviewReceipt(
  event: EventRecord,
  bindings: ReadonlyMap<number, ReviewBinding>,
  repo = event.repo,
): (ReviewReceipt & { open_issues?: unknown }) | undefined {
  if (
    event.event_type !== "EVIDENCE_CAPTURED" ||
    event.actor !== "subagent" ||
    !event.sha ||
    !isOid(event.sha)
  )
    return;
  const payload = JSON.parse(event.payload_json) as ReviewPayload | null;
  const freeze = payload?.meta?.freeze_seq;
  if (typeof freeze !== "number") return;
  const binding = bindings.get(freeze);
  if (!binding || event.seq <= freeze || event.seq >= binding.until) return;
  const floor = bindingRoles(binding, repo)?.[payload?.meta?.role as ReviewRole] ?? binding.floor;
  if (event.seq < floor) return;
  const receipt = parseReceipt(event, payload, event.task_id, freeze, floor);
  if (!receipt?.native || !receipt.summary.trim()) return;
  // Older native registrations could record a blocked review without risk.
  if (receipt.risk !== undefined) {
    if (receipt.status !== "blocked") return;
    if (receipt.risk !== "L1" && receipt.risk !== "L2" && receipt.risk !== "L3") return;
  }
  const issues = payload?.meta?.open_issues;
  return issues === undefined ? receipt : { ...receipt, open_issues: issues };
}

function parseReceipt(
  event: ReviewEvent,
  payload: ReviewPayload | null,
  taskId: string,
  freeze: number,
  floor: number,
): ReviewReceipt | undefined {
  const meta = payload?.meta;
  if (
    !meta ||
    !event.sha ||
    meta.freeze_seq !== freeze ||
    meta.review_floor_seq !== floor ||
    meta.review_task_id !== taskId ||
    meta.head !== event.sha ||
    typeof meta.base !== "string" ||
    !isOid(meta.base) ||
    !meta.role ||
    !reviewRoles.some((role) => role === meta.role) ||
    typeof meta.report_path !== "string" ||
    !meta.report_path ||
    typeof meta.report_sha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(meta.report_sha256)
  )
    return;

  const status = meta.report_status;
  if (
    !(
      (payload.status === "pass" && status === "pass") ||
      (payload.status === "fail" && (status === "blocked" || status === "incomplete"))
    )
  )
    return;

  return {
    base: meta.base,
    head: event.sha,
    role: meta.role,
    status,
    summary: typeof payload.summary === "string" ? payload.summary : "",
    report_sha256: meta.report_sha256,
    risk: meta.risk,
    // Historical readiness accepts legacy receipts. Risk controls require the native actor as well.
    native:
      event.actor === "subagent" && payload.source === "subagent" && reviewFactKind(payload) === "review",
  };
}
