import { isOid } from "../../git/git";
import type { FullVerificationMeta } from "../../verification-contracts/verification-receipt";
import {
  evidenceSource,
  type EventRecord,
  type TaskRecord,
  type TaskRepoRecord,
  type TaskSpecState,
} from "../base/types";
import { memoryText } from "./memory-text";

export type ReceiptStatus = "pass" | "fail" | "fallback" | "info" | "blocked" | "incomplete";
export type EvidencePayload = {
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
export type Fact = { event: EventRecord; payload: EvidencePayload };
export type Binding = {
  repo: TaskRepoRecord;
  task: TaskRecord;
  spec: TaskSpecState;
  generation: number | null;
};

export function recordedOid(value: unknown): string | null {
  return typeof value === "string" && /^[a-f0-9]{7,64}$/i.test(value) ? value : null;
}

/** Match recorded versions against the attachment, without checking Git or inferring an absent branch. */
export function bindingGap(
  { repo, spec, generation }: Binding,
  { event }: Fact,
  floor: number,
): string | null {
  if (!event.sha || !isOid(event.sha) || !repo.head_sha || !isOid(repo.head_sha)) return "missing_version";
  if (event.sha !== repo.head_sha) return "different_head";
  if (event.repo !== repo.repo || event.branch !== repo.branch) return "different_binding";
  if (generation === null || event.seq <= generation) return "different_attachment";
  if (spec.state === "AMENDED" || event.seq < floor) return "different_freeze";
  return null;
}

/** Expose receipt facts and their binding separately from readiness. Never publish receipt payloads. */
export function receipt(
  fact: Fact | undefined,
  kind: string,
  gap: string | null,
  note: string | null = null,
) {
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
