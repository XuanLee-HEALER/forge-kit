import { resolveVerificationForRepo, type resolveInstance } from "../../workbench/instance";
import { installedInstance } from "../../workflow/workflow-config";
import { applyAdvancements } from "../readiness/advancements";
import { readinessContext } from "../readiness/readiness-context";
import { collectEvidence } from "../readiness/readiness-evidence";
import {
  checkRequiredEvidence,
  requiredEvidenceHint,
  type Gaps,
  type RequiredEvidenceResult,
} from "../readiness/readiness-gaps";
import type { TaskQueryReader } from "../base/read-queries";
import { canonicalJson, type TaskRepoRecord } from "../base/types";
import type { ClosedEvidence, RequiredEvidenceProof } from "../absorb-facts/absorb-evidence-bindings";

import { closedRequiredEvidence } from "../readiness/absorb-required-evidence";
export { recordAbsorbedRequiredEvidence } from "../readiness/absorb-required-evidence";

type Child = ClosedEvidence["closed_repos"][number];
type Instance = ReturnType<typeof resolveInstance>;

/** Plan per-kind inheritance from a normal close and retain the exact underlying event identity. */
export function planAbsorbedRequiredEvidence(
  ledger: TaskQueryReader,
  parent: TaskRepoRecord,
  child: Child,
  close: ClosedEvidence,
  closeSeq: number,
  head: string,
  dir: string,
  instance: Instance | undefined,
  { eligible, existing }: { eligible: boolean; existing: boolean },
) {
  const verification = instance && resolveVerificationForRepo(instance, child.repo);
  const requiredKinds = new Set(verification?.required_evidence);
  const inherited =
    eligible && instance && requiredKinds.size
      ? closedRequiredEvidence(ledger, child, close, closeSeq, dir, instance, requiredKinds)
      : new Map<string, RequiredEvidenceProof>();
  const gaps: string[] = [];
  const next_steps: string[] = [];
  if (requiredKinds.size) {
    const params = { task_id: parent.task_id, repo: parent.repo, branch: parent.branch, head_sha: head };
    let outcomes: Pick<RequiredEvidenceResult, "kind" | "status">[];
    if (existing) {
      const ctx = readinessContext(
        ledger,
        { ...params, checkoutDir: dir, specLockScope: "attachment" },
        ledger.getTask(parent.task_id)!,
        false,
      );
      const evidence = collectEvidence(ctx);
      applyAdvancements(ctx, evidence);
      const readiness: Gaps = { missing: [], hasExplicitFailure: false };
      outcomes = checkRequiredEvidence(ctx, evidence.latestRequired, readiness);
    } else {
      outcomes = [...requiredKinds].map((kind) => ({ kind, status: "missing" }));
    }
    for (const { kind, status } of outcomes) {
      if (status === "pass" || status === "waived" || (status === "missing" && inherited.has(kind))) continue;
      gaps.push(
        (status === "fail" ? "Latest required evidence" : "Missing required evidence") +
          ` "${kind}"${status === "fail" ? " failed" : ""} for ${parent.repo}@${head}`,
      );
      next_steps.push(requiredEvidenceHint(params, parent.branch, kind));
    }
  }
  return {
    ...(inherited.size && { required_evidence: [...inherited.values()] }),
    gaps,
    next_steps,
    recheck() {
      if (!requiredKinds.size) return;
      const current = installedInstance(ledger.workbenchRoot);
      if (
        !current ||
        canonicalJson(resolveVerificationForRepo(current, child.repo)) !== canonicalJson(verification)
      )
        throw new Error("Required evidence policy changed during absorb: " + child.repo);
    },
  };
}
