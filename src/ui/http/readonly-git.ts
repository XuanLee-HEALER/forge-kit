import { withGitReadScope, withinProcessDeadline } from "../../git/git";
import { ChangeGit } from "../../git/read-changes";
import { GitRead, type GitAttachment } from "../../git/read-policy";
import type { TaskRepoRecord } from "../../ledger/base/types";
import { observeGitLayout, observeGitTree } from "../projections/projection-witness";

export { ChangeGit } from "../../git/read-changes";
export { changePath, GitReadUnavailable, patchLimit } from "../../git/read-inputs";

const observer = { observeGitTree, observeGitLayout };

/** Run synchronous projection reads with the shared offline Git isolation and a bound checkout policy. */
export function withTaskGit<T>(root: string, rows: readonly GitAttachment[], read: () => T): T {
  const scope = new GitRead(root, rows, observer);
  return withGitReadScope(scope, () => {
    const result = read();
    scope.finish();
    return result;
  });
}

/** Limit change queries to one selected attachment and use the existing readiness dispatcher for probes. */
export function withChangeGit<T>(root: string, row: TaskRepoRecord, read: (git: ChangeGit) => T): T {
  const scope = new GitRead(root, [row], observer);
  return withinProcessDeadline(Date.now() + 8000, () =>
    withGitReadScope(scope, () => {
      const result = read(new ChangeGit(scope, root, row));
      scope.finish();
      return result;
    }),
  );
}
