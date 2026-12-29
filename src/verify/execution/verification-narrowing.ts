import { redactSecrets } from "../../shared/redact";
import { validNarrowingReason } from "../../verification-contracts/verification-receipt";
import type { resolveInstance } from "../../workbench/instance";

/** Parse only selected, non-mandatory stage declarations before checkout or commands. */
export function parseNarrowStages(
  values: string[],
  config: ReturnType<typeof resolveInstance>,
  selected: string[],
) {
  const requests = new Map<string, string>();
  const originals = new Map<string, string>();
  for (const value of values) {
    const separator = value.indexOf("=");
    const id = value.slice(0, separator);
    if (separator <= 0 || !selected.includes(id))
      throw new Error("--narrow-stage requires a selected stage ID followed by =reason");
    if (config.stages.get(id)?.value.always) throw new Error("Cannot narrow always stage " + id);
    const original = value.slice(separator + 1);
    const reason = original.trim();
    if (!validNarrowingReason(reason) || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(original))
      throw new Error("--narrow-stage requires a brief, single-line evidence-based reason for " + id);
    if (originals.has(id) && originals.get(id) !== reason)
      throw new Error("Conflicting narrowing reasons for " + id);
    originals.set(id, reason);
    requests.set(id, redactSecrets(reason));
  }
  return requests;
}
