export type Commit = { oid: string; parents: string[]; tree: string };
export type ScopedCommit = Commit & { patch_id?: string };

export interface PrScope {
  fork: string;
  head: string;
  tree_diff_sha256: string;
  commits: ScopedCommit[];
}
