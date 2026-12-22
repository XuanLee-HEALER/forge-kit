import { isOid, runGit } from "./git";

export interface DiffAdvisory {
  repo: string;
  commit_count: number;
  file_count: number;
  changed_lines: number;
  guidance: string;
}

function count(value: string) {
  if (!/^\d+$/.test(value)) return;
  const parsed = Number(value);
  if (Number.isSafeInteger(parsed)) return parsed;
}

/** Count each NUL-terminated numstat record once, including files reported as binary. */
function diffCounts(output: string) {
  if (!output) return { file_count: 0, changed_lines: 0 };
  if (!output.endsWith("\0")) return;
  const rows = output.slice(0, -1).split("\0");
  let changed_lines = 0;
  for (const row of rows) {
    const first = row.indexOf("\t");
    const second = row.indexOf("\t", first + 1);
    if (first <= 0 || second <= first || second === row.length - 1) return;
    const added = row.slice(0, first);
    const deleted = row.slice(first + 1, second);
    if (added === "-" && deleted === "-") continue;
    const additions = count(added);
    const deletions = count(deleted);
    if (additions === undefined || deletions === undefined) return;
    changed_lines += additions + deletions;
    if (!Number.isSafeInteger(changed_lines)) return;
  }
  return { file_count: rows.length, changed_lines };
}

/** Suggest logical slices for a large pinned comparison. Unavailable Git statistics are advisory only. */
export function diffAdvisory(
  repo: string,
  dir: string,
  base: string | null,
  head: string,
): DiffAdvisory | undefined {
  if (!base || !isOid(base) || !isOid(head)) return;
  const range = base + ".." + head;
  try {
    const commits = runGit(dir, ["--no-replace-objects", "rev-list", "--count", range, "--"], 10_000, true);
    const commit_count = commits.code ? undefined : count(commits.stdout.trim());
    if (commit_count === undefined) return;
    const diff = runGit(
      dir,
      [
        "--no-replace-objects",
        "diff",
        "--numstat",
        "-z",
        "--no-renames",
        "--no-ext-diff",
        "--no-textconv",
        "--no-relative",
        "--ignore-submodules=none",
        "--submodule=short",
        range,
        "--",
      ],
      10_000,
      true,
    );
    const counts = diff.code ? undefined : diffCounts(diff.stdout);
    if (!counts) return;
    const { file_count, changed_lines } = counts;
    if (file_count > 80 || changed_lines > 8_000 || (commit_count === 1 && changed_lines > 3_000)) {
      return { repo, commit_count, ...counts, guidance: "Split the changes into logical slices." };
    }
  } catch {
    // A missing comparison cannot decide readiness or change a review receipt.
    return;
  }
}
