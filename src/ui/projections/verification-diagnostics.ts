import { basename, join } from "node:path";
import { canonicalRepoPath, parseYamlFile } from "../../workbench/config";
import {
  safeDiagnosticStageId,
  safeNonInheritedDiagnostic,
} from "../../verification-contracts/non-inherited-diagnostics";
import type { NonInheritedDiagnostic } from "../../verification-contracts/receipt-types";
import { hasReuseReference } from "../../verification-contracts/verification-receipt";

type StageDiagnostic = NonInheritedDiagnostic & { stage: string };

/** Identify known repository labels without requiring archived checkouts to exist. */
export function diagnosticRepositories(root: string, rows: readonly { repo: string | null }[]) {
  const repositories = new Set([basename(root)]);
  for (const { repo } of rows) if (repo && repo !== ".") repositories.add(repo);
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
export function actualStageDiagnostic(result: unknown, repositories: readonly string[]) {
  if (!result || typeof result !== "object") return;
  const stage = result as { stage?: unknown; exit_code?: unknown };
  if (typeof stage.stage !== "string" || !Number.isInteger(stage.exit_code)) return;
  if (hasReuseReference(result as Parameters<typeof hasReuseReference>[0])) return;
  return safeNonInheritedDiagnostic(result, repositories);
}

/** Keep summary labels bound to the stage that actually ran in the receipt. */
export function receiptStageDiagnostics(stages: unknown, repositories: readonly string[]) {
  const diagnostics: StageDiagnostic[] = [];
  if (!Array.isArray(stages)) return diagnostics;
  for (const result of stages) {
    const diagnostic = actualStageDiagnostic(result, repositories);
    if (!diagnostic) continue;
    const stage = safeDiagnosticStageId(result.stage, repositories) ?? "[redacted stage]";
    diagnostics.push({ stage, ...diagnostic });
  }
  return diagnostics;
}
