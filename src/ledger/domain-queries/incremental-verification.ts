import type { TaskReadAccess } from "../base/types";
import type {
  FullVerificationMeta,
  VerificationStageResult,
  NarrowedStage,
} from "../../verification-contracts/verification-receipt";
import { incrementalEvidence, type IncrementalContext } from "./incremental-evidence";

export { incrementalEvidence, type IncrementalContext } from "./incremental-evidence";

/** Verify narrowing against the same historical evidence snapshot as automatic inheritance. */
export function incrementalNarrowingVerifier(
  ledger: TaskReadAccess,
  context: IncrementalContext,
  meta: FullVerificationMeta,
) {
  let evidence: ReturnType<typeof incrementalEvidence> | undefined;
  return (entry: NarrowedStage) => {
    try {
      return (evidence ??= incrementalEvidence(ledger, context)).acceptsNarrowing(meta, entry);
    } catch {
      return false;
    }
  };
}

/** Provide an explicit, lazy verifier for mixed full receipts. */
export function incrementalReceiptVerifier(
  ledger: TaskReadAccess,
  context: IncrementalContext,
  meta: FullVerificationMeta,
) {
  let evidence: ReturnType<typeof incrementalEvidence> | undefined;
  return (result: VerificationStageResult) => {
    try {
      return (evidence ??= incrementalEvidence(ledger, context)).accepts(meta, result);
    } catch {
      return false;
    }
  };
}

/** Recheck all subsequent related attempts before using a previously passing full batch. */
export function fullReceiptStillValid(
  ledger: TaskReadAccess,
  context: IncrementalContext,
  seq: number,
  stages: readonly string[],
) {
  return fullReceiptInvalidation(ledger, context, seq, stages) === undefined;
}

/** Report the check that invalidated a full receipt for readiness diagnostics. */
export function fullReceiptInvalidation(
  ledger: TaskReadAccess,
  context: IncrementalContext,
  seq: number,
  stages: readonly string[],
) {
  try {
    return incrementalEvidence(ledger, context).invalidation(seq, stages);
  } catch {
    return "verify";
  }
}

/** Verify a recorded event's immutable selection, actual stage shape and referenced origins. */
export function receiptStructurallyValid(ledger: TaskReadAccess, context: IncrementalContext, seq: number) {
  try {
    return incrementalEvidence(ledger, context).validReceipt(seq);
  } catch {
    return false;
  }
}

/** Source check for an explicit audit advancement only. Readiness and replay require the full chain. */
export function auditIndependentFullReceipt(
  ledger: TaskReadAccess,
  context: IncrementalContext,
  seq: number,
  stages: readonly string[],
) {
  if (fullReceiptStillValid(ledger, context, seq, stages)) return true;
  try {
    return incrementalEvidence(ledger, context).independentAuditReceipt(seq);
  } catch {
    return false;
  }
}
