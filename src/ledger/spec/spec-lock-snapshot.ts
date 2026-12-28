import type { TaskReadAccess } from "../base/types";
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
  includeMembers: boolean,
): {
  seq: number;
  projection: FreezeProjection | null;
} {
  // Incomplete or malformed snapshots may inherit earlier locks. Keep them on the replay path.
  try {
    const row = ledger.db
      .query(
        `SELECT json_extract(payload_json,'$.spec_dir') AS spec_dir,
        json_extract(payload_json,'$.files') AS files,
        json_extract(payload_json,'$.locked_test_globs') AS globs,
        json_type(payload_json,'$.files') AS files_type,
        json_type(payload_json,'$.locked_test_globs') AS globs_type,
        CASE WHEN ? THEN
          (SELECT json_group_array(key) FROM json_each(payload_json,'$.locked_test_files')) ELSE '[]'
        END AS members,
        (SELECT json_group_array(key) FROM json_each(payload_json,'$.locked_test_revisions')) AS repos,
        (SELECT json_group_array(key) FROM json_each(payload_json,'$.locked_gitlinks')) AS gitlinks,
        (SELECT json_group_array(json_extract(value,'$.repo'))
          FROM json_each(payload_json,'$.locked_test_coverage') WHERE type='object') AS coverage_repos,
        EXISTS(SELECT 1 FROM events later WHERE later.task_id=events.task_id
          AND later.seq>events.seq AND later.event_type='CHILD_ABSORBED') AS absorbed
       FROM events WHERE task_id=? AND seq=? AND json_valid(payload_json)
         AND NOT EXISTS (SELECT 1 FROM json_each(payload_json)
           GROUP BY key HAVING count(*) > 1)
         AND NOT EXISTS (SELECT 1 FROM json_each(payload_json)
           WHERE key IN ('locked_test_files','locked_test_revisions','locked_test_blobs',
             'locked_test_modes','tracked_locked_tests','locked_gitlinks')
           AND type NOT IN ('object','null'))`,
      )
      .get(includeMembers ? 1 : 0, taskId, seq) as {
      spec_dir: unknown;
      files: string;
      globs: string;
      files_type: string;
      globs_type: string;
      members: string;
      repos: string;
      gitlinks: string;
      coverage_repos: string;
      absorbed: number;
    } | null;
    if (
      !row ||
      typeof row.spec_dir !== "string" ||
      !row.spec_dir ||
      row.files_type !== "object" ||
      row.globs_type !== "array"
    )
      return { seq, projection: null };
    const files = JSON.parse(row.files);
    const globs = JSON.parse(row.globs);
    if (
      !Object.values(files).every((file) => typeof file === "string" && file.length > 0) ||
      !globs.every((glob: unknown) => typeof glob === "string")
    )
      return { seq, projection: null };
    const keyMap = (json: string) =>
      Object.fromEntries(
        (JSON.parse(json) as unknown[]).map((key) => {
          if (typeof key !== "string") throw new Error("Invalid frozen key");
          return [key, ""];
        }),
      );
    const projected = readFrozenPayload(
      ledger.workbenchRoot,
      JSON.stringify({
        locked_test_files: keyMap(row.members),
        locked_test_revisions: keyMap(row.repos),
        locked_gitlinks: keyMap(row.gitlinks),
        locked_test_coverage: (JSON.parse(row.coverage_repos) as unknown[]).map((repo) => ({
          repo,
          branch: "",
          checkout_sha256: "",
          skipped_paths_sha256: [],
        })),
      }),
    );
    return {
      seq,
      projection: {
        spec_dir: row.spec_dir,
        files,
        locked_test_globs: globs,
        locked_test_files: projected.locked_test_files ?? {},
        absorbed: Boolean(row.absorbed),
      },
    };
  } catch {
    return { seq, projection: null };
  }
}

/** Read a recorded physical lock and its coverage; fail if even historical replay cannot recover it. */
export function readPhysicalLock(
  ledger: TaskReadAccess,
  taskId: string,
  latest: ReturnType<typeof latestLockProjection>,
) {
  const first = latest.projection ? latest.seq : 0;
  let state = replaySpecEvents(ledger, taskId, Infinity, first, true);
  // The latest row can still be rejected by the historical decoder. Recover prior locks when that happens.
  if (first && state.freezeSeq === null) state = replaySpecEvents(ledger, taskId, Infinity, 0, true);
  if (state.freezeSeq === null) throw new Error("Unable to recover recorded specification freeze");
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
