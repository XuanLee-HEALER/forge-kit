import { basename } from "node:path";
import { redactAuditText, sensitiveRuntimeKey } from "../shared/redact";
import type { NonInheritedDiagnostic, NonInheritedReason } from "./receipt-types";

const reasons = new Set<NonInheritedReason>([
  "no_reuse_flag",
  "always_stage",
  "no_prior_receipt",
  "no_prior_receipt_in_freeze",
  "dependency_reexecuted",
  "affected_paths_changed",
  "unconditional_cross_commit",
  "policy_or_execution_changed",
  "prior_stage_not_passed",
  "history_or_scope_ineligible",
]);

/** Only unambiguous relative paths or identifiers may leave the diagnostic boundary. */
export function safeDiagnosticSample(value: string, repositories: readonly string[] = [], path = true) {
  if (!value || value.length > 160 || !/^[\p{L}\p{N}_. /-]+$/u.test(value)) return false;
  if (!path && !/^[\p{L}\p{N}_.-]+$/u.test(value)) return false;
  const components = value.split("/");
  if (
    components.some(
      (part) =>
        !part ||
        part.trim() !== part ||
        part === "." ||
        part === ".." ||
        sensitiveRuntimeKey(part) ||
        /^(?:\.env(?:rc|\.|$)|\.git(?:config|$)|\.(?:ssh|gnupg|aws|azure|kube|docker|config|npmrc|netrc|pypirc)$|id_(?:rsa|ed25519|ecdsa)|private(?:[._-]|$)|key(?:s|[._-]|$)|.*\.(?:pem|key|pfx|p12|kdbx)$)/i.test(
          part,
        ),
    )
  )
    return false;
  if (redactAuditText(value) !== value) return false;
  for (const repo of repositories) {
    if (!repo || repo === ".") continue;
    for (const name of [repo, basename(repo)]) {
      if (!name) continue;
      const escaped = name.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&");
      if (new RegExp("(?<![A-Za-z0-9])" + escaped + "(?![A-Za-z0-9])", "u").test(value)) return false;
    }
  }
  return true;
}

/** Validate a stage identifier for diagnostic display. */
export function safeDiagnosticStageId(value: unknown, repositories: readonly string[] = []) {
  return typeof value === "string" && safeDiagnosticSample(value, repositories, false) ? value : undefined;
}

/** Sanitize optional explanations from a receipt; reasons are stable enumerated values. */
export function safeNonInheritedDiagnostic(
  value: unknown,
  repositories: readonly string[] = [],
): NonInheritedDiagnostic | undefined {
  if (!value || typeof value !== "object") return;
  const { non_inherited_reason: reason, non_inherited_detail: detail } =
    value as Partial<NonInheritedDiagnostic>;
  if (!reason || !reasons.has(reason)) return;
  const result: NonInheritedDiagnostic = { non_inherited_reason: reason };
  if (typeof detail !== "string" || !detail || detail.length > 160) return result;
  if (reason === "dependency_reexecuted" && detail.startsWith("depends_on: ")) {
    if (safeDiagnosticStageId(detail.slice("depends_on: ".length), repositories))
      result.non_inherited_detail = detail;
  } else if (reason === "affected_paths_changed") {
    const samples = detail.split(", ");
    if (samples.length <= 3 && samples.every((sample) => safeDiagnosticSample(sample, repositories)))
      result.non_inherited_detail = detail;
  }
  return result;
}
