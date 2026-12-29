import { isOid } from "../git/git";
import type { FullVerificationMeta } from "./receipt-types";

export interface NarrowedStage {
  id: string;
  reason: string;
  prior_pass_seq?: number;
  prior_pass_sha?: string;
  incremental_policy_sha256?: string;
  incremental_execution_sha256?: string;
}

/** A narrowing reason is short, nonempty single-line evidence text. */
export function validNarrowingReason(reason: unknown): reason is string {
  return (
    typeof reason === "string" &&
    reason.trim() === reason &&
    reason.length > 0 &&
    reason.length <= 512 &&
    !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(reason)
  );
}

/** Check ordered narrowing records independently of their claimed historical source. */
export function recordedNarrowedStages(
  meta: FullVerificationMeta,
  selected: string[],
  always?: ReadonlySet<string>,
): NarrowedStage[] | undefined {
  if (!Object.hasOwn(meta, "narrowed_stages")) return [];
  const narrowed = meta.narrowed_stages;
  if (meta.selection_version !== 2 || !Array.isArray(narrowed) || !narrowed.length) return;
  let previous = -1;
  for (const entry of narrowed) {
    if (!entry || typeof entry !== "object") return;
    const position = selected.indexOf(entry.id);
    if (position <= previous || always?.has(entry.id) || !validNarrowingReason(entry.reason)) return;
    previous = position;
    const reference = Object.hasOwn(entry, "prior_pass_seq") || Object.hasOwn(entry, "prior_pass_sha");
    const proof =
      Object.hasOwn(entry, "incremental_policy_sha256") ||
      Object.hasOwn(entry, "incremental_execution_sha256");
    if (
      reference &&
      (!Number.isSafeInteger(entry.prior_pass_seq) ||
        entry.prior_pass_seq! <= 0 ||
        typeof entry.prior_pass_sha !== "string" ||
        !isOid(entry.prior_pass_sha) ||
        !proof)
    )
      return;
    if (
      proof &&
      ![entry.incremental_policy_sha256, entry.incremental_execution_sha256].every(
        (digest) => typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest),
      )
    )
      return;
    if (
      !Object.keys(entry).every((key) =>
        [
          "id",
          "reason",
          "prior_pass_seq",
          "prior_pass_sha",
          "incremental_policy_sha256",
          "incremental_execution_sha256",
        ].includes(key),
      )
    )
      return;
  }
  return narrowed;
}
