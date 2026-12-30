import { isOid } from "../../git/git";

interface WaivedStageSource {
  stage_id: string;
  waiver_id: string;
  waiver_approval_seq: number;
  targeted_seq: number;
}

export interface EvidenceSourceRecord {
  repo: string;
  branch: string;
  head: string;
  kind: string;
  verification_profile?: string;
  receipt_seq: number;
  source: "direct" | "advanced" | "child_direct" | "child_advanced";
  child_id?: string;
  advancement_seq?: number;
  waived_stages?: WaivedStageSource[];
}

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const nonempty = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const sequence = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/** Read only well-formed persisted source projections, including original approval and execution references. */
export function isEvidenceSourceRecord(value: unknown): value is EvidenceSourceRecord {
  if (
    !object(value) ||
    !nonempty(value.repo) ||
    !nonempty(value.branch) ||
    typeof value.head !== "string" ||
    !isOid(value.head) ||
    !nonempty(value.kind) ||
    !sequence(value.receipt_seq)
  )
    return false;
  if (
    value.verification_profile !== undefined &&
    (value.kind !== "verify" || value.source !== "direct" || !nonempty(value.verification_profile))
  )
    return false;
  const child = value.source === "child_direct" || value.source === "child_advanced";
  const advanced = value.source === "advanced" || value.source === "child_advanced";
  if (
    !(child || advanced || value.source === "direct") ||
    (child ? !nonempty(value.child_id) : value.child_id !== undefined) ||
    (advanced
      ? !sequence(value.advancement_seq) || value.advancement_seq <= value.receipt_seq
      : value.advancement_seq !== undefined)
  )
    return false;
  const receipt = value.receipt_seq;
  return (
    value.waived_stages === undefined ||
    (value.kind === "verify" &&
      value.source === "child_direct" &&
      Array.isArray(value.waived_stages) &&
      value.waived_stages.every(
        (stage: unknown) =>
          object(stage) &&
          nonempty(stage.stage_id) &&
          nonempty(stage.waiver_id) &&
          stage.waiver_id.startsWith("bw-") &&
          sequence(stage.waiver_approval_seq) &&
          sequence(stage.targeted_seq) &&
          stage.waiver_approval_seq < receipt &&
          stage.targeted_seq < receipt,
      ))
  );
}

/** Render the actual source behind a passing gate and any inherited baseline waiver references. */
export function evidenceSourceText(record: EvidenceSourceRecord) {
  const {
    source,
    child_id,
    repo,
    branch,
    head,
    kind,
    verification_profile,
    receipt_seq,
    advancement_seq,
    waived_stages,
  } = record;
  return [
    `Evidence ${kind}${verification_profile ? " profile " + verification_profile : ""} · ${repo}:${branch} @ ${head} · ${source}${child_id ? " · child " + child_id : ""} · receipt #${receipt_seq}${advancement_seq ? " · advancement #" + advancement_seq : ""}`,
    ...(waived_stages ?? []).map(
      ({ stage_id, waiver_id, waiver_approval_seq, targeted_seq }) =>
        `  ${stage_id} · ${waiver_id} · approval #${waiver_approval_seq} · targeted test #${targeted_seq}`,
    ),
  ].join("\n");
}
