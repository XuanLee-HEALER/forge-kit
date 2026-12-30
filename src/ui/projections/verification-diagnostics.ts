import { basename, join } from "node:path";
import { canonicalRepoPath, parseYamlFile } from "../../workbench/config";
import {
  safeDiagnosticStageId,
  safeNonInheritedDiagnostic,
} from "../../verification-contracts/non-inherited-diagnostics";
import type { TaskStatus } from "../../ledger/base/types";
import type { NonInheritedDiagnostic } from "../../verification-contracts/receipt-types";
import { hasReuseReference } from "../../verification-contracts/verification-receipt";

type StageDiagnostic = NonInheritedDiagnostic & { stage: string };

/** Archived tasks use only recorded identifiers; live tasks may also use current configuration. */
export function liveDiagnosticRepositories(status: TaskStatus | undefined) {
  return status === "OPEN" || status === "HANDED_OFF";
}

/** Identify known repository labels without probing archived checkouts or configuration. */
export function diagnosticRepositories(
  root: string,
  rows: readonly { repo: string | null }[],
  includeConfigured: boolean,
) {
  const repositories = new Set([basename(root)]);
  for (const { repo } of rows) if (repo && repo !== ".") repositories.add(repo);
  if (!includeConfigured) return [...repositories];
  try {
    const configured = parseYamlFile<{ repos?: unknown }>(join(root, ".workbench", "workbench.yaml"));
    for (const repo of Array.isArray(configured?.repos) ? configured.repos : []) {
      if (typeof repo !== "string" || repo === ".") continue;
      repositories.add(repo);
      try {
        repositories.add(canonicalRepoPath(root, repo));
      } catch {
        // Retain the configured alias even when its canonical path is unavailable.
      }
    }
  } catch {
    // Missing configuration must not suppress otherwise readable historical receipts.
  }
  return [...repositories];
}

/** Only actual stage outcomes may carry a diagnosis; historical detail is untrusted. */
export function actualStageDiagnostic(result: unknown, repositories: () => readonly string[]) {
  if (!result || typeof result !== "object") return;
  const stage = result as { stage?: unknown; exit_code?: unknown };
  if (typeof stage.stage !== "string" || !Number.isInteger(stage.exit_code)) return;
  if (hasReuseReference(result as Parameters<typeof hasReuseReference>[0])) return;
  if (!Object.hasOwn(result, "non_inherited_reason")) return;
  return safeNonInheritedDiagnostic(result, repositories());
}

/** Keep summary labels bound to the stage that actually ran in the receipt. */
export function receiptStageDiagnostics(stages: unknown, repositories: () => readonly string[]) {
  const diagnostics: StageDiagnostic[] = [];
  if (!Array.isArray(stages)) return diagnostics;
  for (const result of stages) {
    const diagnostic = actualStageDiagnostic(result, repositories);
    if (!diagnostic) continue;
    const stage = safeDiagnosticStageId(result.stage, repositories()) ?? "[redacted stage]";
    diagnostics.push({ stage, ...diagnostic });
  }
  return diagnostics;
}
