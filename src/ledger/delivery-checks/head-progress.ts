import { isOid, runGit } from "../../git/git";
import { canonicalRepoPath } from "../../workbench/config";
import { resolveTaskCheckout } from "../task-checkout/checkout";
import { reviewAncestry, reviewBaseline } from "../review-facts/review-range";
import { getSpecState } from "../spec/spec-state";
import type { EvidenceSource, LedgerReader, TaskRepoRecord } from "../base/types";

export type EvidenceWriter = { kind: "commit" } | { kind: "review" | "verify"; freezeSeq: number | null };

interface EvidenceBinding {
  task_id: string;
  kind: string;
  source?: EvidenceSource;
  actor?: string;
  status: string;
  repo?: string | null;
  branch?: string | null;
  sha?: string | null;
}

const sources = { commit: "hook", review: "subagent", verify: "tool" } as const;

/** Find the exact attachment key only when the trusted receipt proves forward branch progress. */
export function evidenceHeadAdvance(
  ledger: LedgerReader,
  { task_id, kind, source, actor, status, repo, branch, sha }: EvidenceBinding,
  writer?: EvidenceWriter,
): TaskRepoRecord | undefined {
  if (
    !writer ||
    kind !== writer.kind ||
    source !== sources[writer.kind] ||
    actor !== source ||
    status !== "pass" ||
    !repo ||
    !branch ||
    !sha ||
    !isOid(sha)
  )
    return;
  if (writer.kind !== "commit") {
    const spec = getSpecState(ledger, task_id, { metadataOnly: true });
    if (spec.state !== "FROZEN" || writer.freezeSeq === null || writer.freezeSeq !== spec.freeze_seq) return;
  }
  const rows = ledger.db
    .query<TaskRepoRecord, [string, string, string]>(
      `SELECT * FROM task_repos
       WHERE task_id=? AND canonical_repo(repo)=canonical_repo(?) AND branch=? LIMIT 2`,
    )
    .all(task_id, repo, branch);
  const [row] = rows;
  if (rows.length !== 1 || !row.base_sha || row.head_sha === sha) return;
  try {
    const { dir } = resolveTaskCheckout(ledger.workbenchRoot, {
      ...row,
      repo: canonicalRepoPath(ledger.workbenchRoot, row.repo),
    });
    const tip = runGit(dir, [
      "--no-replace-objects",
      "show-ref",
      "--verify",
      "--hash",
      "refs/heads/" + branch,
    ]);
    const branchSha = tip.stdout.trim();
    if (tip.code || !isOid(branchSha) || branchSha !== reviewBaseline(dir, branchSha)) return;
    if (sha !== branchSha && reviewBaseline(dir, sha) !== sha) return;
    const ancestor = reviewAncestry(dir);
    if (
      ancestor(sha, branchSha) &&
      ancestor(reviewBaseline(dir, row.base_sha), sha) &&
      (row.head_sha === null || ancestor(reviewBaseline(dir, row.head_sha), sha))
    )
      return row;
  } catch {
    // A receipt can still be stored when its repository or history cannot be proved.
  }
}
