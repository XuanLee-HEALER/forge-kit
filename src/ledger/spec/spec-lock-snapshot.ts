import type { TaskReadAccess } from "../base/types";
import { frozenLockShapeSql, requireFrozenLockShape, resolveLockDocuments } from "./frozen-lock-validation";
import { readFrozenPayload, replaySpecEvents } from "./spec-state";

type FreezeProjection = {
  spec_dir: string;
  files: Record<string, string>;
  locked_test_globs: string[];
  locked_test_files: Record<string, string>;
  absorbed: boolean;
};

/** Find the latest recorded freeze without reading its payload. */
export function latestFreezeSeq(ledger: TaskReadAccess, taskId: string): number | null {
  const latest = ledger.db
    .query<{ seq: number }, [string]>(
      "SELECT seq FROM events WHERE task_id=? AND event_type='SPEC_FROZEN' ORDER BY seq DESC LIMIT 1",
    )
    .get(taskId);
  return latest?.seq ?? null;
}

/** Project the latest freeze without transferring its hash maps or skipped-path proofs. */
export function latestLockProjection(
  ledger: TaskReadAccess,
  taskId: string,
  seq: number,
  attachedRepos: string[],
): {
  seq: number;
  projection: FreezeProjection | null;
} {
  const row = ledger.db
    .query(
      `SELECT ${frozenLockShapeSql} AS valid,
        json_extract(payload_json,'$.spec_dir') AS spec_dir,
        json_extract(payload_json,'$.files') AS files,
        json_extract(payload_json,'$.locked_test_globs') AS globs,
        json_type(payload_json,'$.locked_test_files') AS members_type,
        (SELECT json_group_array(key) FROM json_each(payload_json,'$.locked_test_files')) AS members,
        (SELECT json_group_array(key) FROM json_each(payload_json,'$.locked_test_revisions')) AS repos,
        (SELECT json_group_array(key) FROM json_each(payload_json,'$.locked_gitlinks')) AS gitlinks,
        (SELECT json_group_array(json_extract(value,'$.repo'))
          FROM json_each(payload_json,'$.locked_test_coverage') WHERE type='object') AS coverage_repos,
        EXISTS(SELECT 1 FROM events later WHERE later.task_id=events.task_id
          AND later.seq>events.seq AND later.event_type='CHILD_ABSORBED') AS absorbed
       FROM events WHERE task_id=? AND seq=?`,
    )
    .get(taskId, seq) as {
    valid: number;
    spec_dir: string | null;
    files: string | null;
    globs: string | null;
    members_type: string | null;
    members: string;
    repos: string;
    gitlinks: string;
    coverage_repos: string;
    absorbed: number;
  } | null;
  requireFrozenLockShape(row?.valid ?? 0);
  if (!row) throw new Error("Missing recorded specification freeze");
  // Only absent historically inherited fields require a replay. Invalid fields throw.
  if (row.spec_dir === null || row.files === null || row.globs === null) return { seq, projection: null };

  const keyMap = (json: string) => Object.fromEntries((JSON.parse(json) as string[]).map((key) => [key, ""]));
  const projected = readFrozenPayload(
    ledger.workbenchRoot,
    JSON.stringify({
      spec_dir: row.spec_dir,
      files: JSON.parse(row.files),
      locked_test_globs: JSON.parse(row.globs),
      ...(row.members_type && { locked_test_files: keyMap(row.members) }),
      locked_test_revisions: keyMap(row.repos),
      locked_gitlinks: keyMap(row.gitlinks),
      locked_test_coverage: (JSON.parse(row.coverage_repos) as string[]).map((repo) => ({
        repo,
        branch: "",
        checkout_sha256: "",
        skipped_paths_sha256: [],
      })),
    }),
  );
  const documents = resolveLockDocuments(projected, undefined, attachedRepos);
  return {
    seq,
    projection: {
      spec_dir: documents.spec_dir,
      files: documents.files,
      locked_test_globs: documents.locked_test_globs,
      locked_test_files: projected.locked_test_files ?? {},
      absorbed: Boolean(row.absorbed),
    },
  };
}

/** Read a recorded physical lock and its coverage, failing on damaged freeze records. */
export function readPhysicalLock(
  ledger: TaskReadAccess,
  taskId: string,
  latest: ReturnType<typeof latestLockProjection>,
  attachedRepos: string[],
) {
  const first = latest.projection ? latest.seq : 0;
  const state = replaySpecEvents(ledger, taskId, Infinity, first, attachedRepos);
  if (state.freezeSeq !== latest.seq) throw new Error("Unable to recover recorded specification freeze");
  const amended = state.amendSeq !== null && state.amendSeq > state.freezeSeq;
  return {
    task_id: taskId,
    state: amended ? "AMENDED" : "FROZEN",
    spec_dir: state.specDir,
    files: state.files,
    locked_test_globs: state.lockedTestGlobs,
    locked_test_files: state.lockedFiles ?? {},
    amend_scopes: amended ? [...state.pendingAmendScopes] : [],
    coverage: state.coverage,
  };
}
