import type { FullVerificationMeta } from "../../verification-contracts/verification-receipt";
import type { EvidenceSource } from "../base/types";
import type { WaiverReceipt } from "../review-facts/baseline-waivers-read";
import type { EvidenceSourceRecord } from "./evidence-sources";

export type EvidenceResult = {
  seq: number;
  status: "pass" | "fail";
  source?: Exclude<EvidenceSourceRecord["source"], "direct">;
  root_receipt_seq?: number;
  advancement_seq?: number;
  child_id?: string;
};

export type Payload = {
  source?: EvidenceSource;
  kind?: string;
  status?: string;
  summary?: string;
  meta?: FullVerificationMeta & {
    stage_receipts?: {
      stage: string;
      state: string;
      endpoint: string;
      versions: { repo: string; head: string }[];
    }[];
    pr_head_oid?: string;
    state?: string;
    base_branch?: string;
    target_oid?: string;
    pr_url?: string;
    delivery_endpoint?: string;
    remote?: unknown;
    remote_ref?: unknown;
    remote_oid?: unknown;
    pushed_head?: unknown;
  };
};
export type BranchEvidence = {
  checks: Map<string, string>;
  baselineWaivers?: WaiverReceipt[];
  needsTargetedTest?: boolean;
  unexecutedStages?: string[];
  endpoint?: string;
  absorptionVerificationGap?: string;
  verificationReceipt?: EvidenceResult;
  verificationInvalidatedBy?: string;
  carriedVerification?: EvidenceSourceRecord;
  hasWaivableVerificationFailure?: boolean;
};

export type ReceiptEvent = {
  seq: number;
  event_type: string;
  repo: string | null;
  branch: string | null;
  sha: string | null;
  actor: string;
  payload_json: string;
};
