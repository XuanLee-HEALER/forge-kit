import { isOid } from "../git/git";
import type { VerificationSelection } from "./stage-selection";
import type { FullVerificationMeta } from "./receipt-types";

/** Recognize partial new records so they cannot fall back to historical rules. */
export function hasVerificationSelection(meta: FullVerificationMeta) {
  return ["selection_version", "base_sha", "changed_files_sha256", "selected_stages", "skipped_stages"].some(
    (key) => Object.hasOwn(meta, key),
  );
}

/** Check the recorded choice and immutable path binding against the independently resolved policy input. */
export function matchesVerificationSelection(
  meta: FullVerificationMeta,
  expected: VerificationSelection | undefined,
) {
  const { selected_stages, skipped_stages } = meta;
  return (
    !!expected &&
    meta.selection_version === expected.selection_version &&
    meta.base_sha === expected.base_sha &&
    meta.changed_files_sha256 === expected.changed_files_sha256 &&
    Array.isArray(selected_stages) &&
    selected_stages.length === expected.selected_stages.length &&
    expected.selected_stages.every((id, index) => selected_stages[index] === id) &&
    Array.isArray(skipped_stages) &&
    skipped_stages.length === expected.skipped_stages.length &&
    expected.skipped_stages.every(({ id, reason }, index) => {
      const entry = skipped_stages[index];
      return entry?.id === id && entry.reason === reason && validSkippedTiming(entry);
    })
  );
}

/** Parse the recorded selection for history display. This does not attest it against the current Git input. */
export function recordedVerificationSelection(meta: FullVerificationMeta) {
  const { base_sha, changed_files_sha256, selected_stages, skipped_stages } = meta;
  if (
    (meta.selection_version !== undefined && meta.selection_version !== 2) ||
    typeof base_sha !== "string" ||
    !isOid(base_sha) ||
    typeof changed_files_sha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(changed_files_sha256) ||
    !Array.isArray(selected_stages) ||
    !Array.isArray(skipped_stages) ||
    !selected_stages.every((id) => typeof id === "string" && id) ||
    !skipped_stages.every(
      (entry) =>
        typeof entry?.id === "string" &&
        entry.id &&
        entry.reason === "no_matching_changes" &&
        validSkippedTiming(entry),
    )
  )
    return;
  const ids = [...selected_stages, ...skipped_stages.map(({ id }) => id)];
  if (ids.length && new Set(ids).size === ids.length)
    return {
      ...(meta.selection_version === 2 && { selection_version: 2 as const }),
      base_sha,
      changed_files_sha256,
      selected_stages,
      skipped_stages,
      ids,
    };
}

/** Duration is optional in historical selections and zero for a skipped stage. */
function validSkippedTiming(entry: VerificationSelection["skipped_stages"][number]) {
  return (
    (entry.duration_ms === undefined || entry.duration_ms === 0) &&
    Object.keys(entry).every((key) => ["id", "reason", "duration_ms"].includes(key))
  );
}
