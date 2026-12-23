/** Stable evidence projection shared by advance, readiness and delivery witnesses. */
export interface EvidenceAdvancement {
  seq: number;
  task_id: string;
  repo: string | null;
  branch: string | null;
  sha: string | null;
  kind?: string;
  freeze_seq?: number;
  policy?: AdvancePolicy;
  carried_from_sha?: string;
  carried_from_seq?: number;
  root_receipt_seq?: number;
  check_seq?: number;
  reason?: string;
  diff_files?: string[];
  diff_stat?: AdvanceDiffStat;
  valid: boolean;
  accepted: boolean;
  invalid_reason?: string;
}

export interface AdvanceDiffStat {
  files: number;
  added: number;
  deleted: number;
  binary: number;
}

export type AdvancePolicy =
  | {
      rule: "verify";
      non_advanceable_globs: string[];
      environment: string;
      policy_sha256: string;
      stages: string[];
    }
  | {
      rule: "versioned_evidence";
      non_advanceable_globs: string[];
      source: string;
      version: "exact";
      evidence_floor_seq: number;
    };

export interface AdvancePayload {
  kind: string;
  freeze_seq: number;
  policy: AdvancePolicy;
  carried_from_sha: string;
  carried_from_seq: number;
  root_receipt_seq: number;
  check_seq: number;
  batch_index: number;
  reason: string;
  diff_files: string[];
  diff_stat: AdvanceDiffStat;
}

/** A direct exact-version receipt beside the advancement history for a readiness candidate. */
export interface EvidenceMeasurement {
  repo: string;
  branch: string;
  sha: string;
  kind: string;
  seq: number;
  status: "pass" | "fail";
}

/** Display full provenance and complete changed paths with unambiguous path quoting. */
export function advancementText(record: EvidenceAdvancement) {
  const status = record.valid ? (record.accepted ? "valid, accepted" : "valid") : "invalid";
  const diff = record.diff_stat;
  return [
    `Advanced #${record.seq} ${record.kind ?? "unknown"} · ${record.repo}:${record.branch} · ${record.carried_from_sha ?? "unknown"} → ${record.sha ?? "unknown"} · ${status}`,
    `  Source #${record.carried_from_seq ?? "unknown"} · original receipt #${record.root_receipt_seq ?? "unknown"} · freeze #${record.freeze_seq ?? "unknown"} · check #${record.check_seq ?? "unknown"}`,
    ...(record.reason ? [`  Reason ${JSON.stringify(record.reason)}`] : []),
    ...(record.policy ? [`  Policy ${JSON.stringify(record.policy)}`] : []),
    ...(diff
      ? [
          `  Diff ${diff.files} files · +${diff.added}/-${diff.deleted} · ${diff.binary} binary`,
          `  Paths ${JSON.stringify(record.diff_files)}`,
        ]
      : []),
    ...(record.invalid_reason ? [`  ${record.invalid_reason}`] : []),
  ].join("\n");
}
