import { realpathSync } from "node:fs";
import type { CodexHookInput } from "../hook-protocol/hook-io";
import { approvalFingerprint, type ApprovalCheck } from "../ledger/base/approval-facts";
import { readBreakGlassFromDb } from "../ledger/break-glass";
import { claimBinding, completeBinding } from "./binding-store";
import { parseNativeDirective } from "./native-directive";
import { rootCodexIdentity } from "./process-identity";

/** Consume a matching native submission once; leave all other human prompt paths unchanged. */
export function withNativePromptBinding(
  root: string,
  input: CodexHookInput,
  handle: (check?: ApprovalCheck) => string | undefined,
): string | undefined {
  const directive = parseNativeDirective(input.prompt);
  const block = process.env.REX_BLOCK;
  const session = input.session_id;
  if (!directive || !block || !session || input.agent_id || input.agent_type) return handle();

  const refusal =
    "Native approval could not be verified. Inspect the ledger and terminal for pending input before manually confirming again.";
  let binding: ReturnType<typeof claimBinding>;
  try {
    binding = claimBinding(directive.line, realpathSync.native(root), session, block, rootCodexIdentity);
  } catch {
    return refusal;
  }
  if (!binding) return handle();
  try {
    const check: ApprovalCheck = (kind, facts, db) => {
      if (
        binding.deadline <= Date.now() ||
        kind !== binding.kind ||
        approvalFingerprint(kind, facts) !== binding.fingerprint
      )
        throw new Error("Native approval content changed or expired; review the current item again.");
      if (kind !== "break_glass" && readBreakGlassFromDb(db)?.status === "ACTIVE")
        throw new Error("Native approval refused because emergency mode is active.");
    };
    const result = handle(check);
    completeBinding(binding.token);
    return result;
  } catch {
    return refusal;
  }
}
