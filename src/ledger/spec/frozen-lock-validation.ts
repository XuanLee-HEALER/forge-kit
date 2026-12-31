import { matchesGlob } from "../../shared/path";
import type { SpecFrozenPayload } from "../base/types";
import { lockedMemberOwners } from "./locked-test-membership";

// Validate the stored JSON before projection or normalization can erase its types.
// Missing legacy fields are resolved separately against the preceding freeze.
const stringMaps =
  "'files','hashes','locked_test_files','locked_test_blobs','locked_test_modes','tracked_locked_tests'";
const arrayMaps = "'locked_test_revisions','locked_gitlinks'";
const memberMetadata = "'locked_test_blobs','locked_test_modes','tracked_locked_tests'";

export const frozenLockShapeSql = `CASE WHEN json_valid(payload_json)
  AND json_type(payload_json)='object' THEN
  NOT EXISTS (SELECT 1 FROM json_tree(payload_json) GROUP BY parent,key HAVING count(*) > 1)
  AND NOT EXISTS (
    SELECT 1 FROM json_each(payload_json) field WHERE
      (field.key='spec_dir' AND (field.type!='text' OR field.value=''))
      OR (field.key IN (${stringMaps},${arrayMaps}) AND field.type!='object')
      OR (field.key IN (${stringMaps}) AND EXISTS (
        SELECT 1 FROM json_each(field.value) item WHERE item.type!='text' OR item.value=''))
      OR (field.key IN (${arrayMaps}) AND EXISTS (
        SELECT 1 FROM json_each(field.value) item WHERE item.type!='array'))
      OR (field.key='locked_test_revisions' AND EXISTS (
        SELECT 1 FROM json_each(field.value) item, json_each(item.value) revision
        WHERE revision.type!='text'))
      OR (field.key='locked_gitlinks' AND EXISTS (
        SELECT 1 FROM json_each(field.value) item, json_each(item.value) entry
        WHERE CASE WHEN entry.type='object' THEN
          json_type(entry.value,'$.path') IS NOT 'text'
          OR json_type(entry.value,'$.mode') IS NOT 'text'
          OR json_type(entry.value,'$.oid') IS NOT 'text'
        ELSE 1 END))
      OR (field.key='locked_test_globs' AND (field.type!='array' OR EXISTS (
        SELECT 1 FROM json_each(field.value) item WHERE item.type!='text' OR item.value='')))
      OR (field.key='locked_test_coverage' AND (field.type!='array' OR EXISTS (
        SELECT 1 FROM json_each(field.value) scope WHERE CASE WHEN scope.type='object' THEN
          json_type(scope.value,'$.repo') IS NOT 'text'
          OR json_type(scope.value,'$.branch') IS NOT 'text'
          OR json_type(scope.value,'$.checkout_sha256') IS NOT 'text'
          OR json_type(scope.value,'$.skipped_paths_sha256') IS NOT 'array'
          OR EXISTS (SELECT 1 FROM json_each(scope.value,'$.skipped_paths_sha256') digest
            WHERE digest.type!='text')
        ELSE 1 END)))
  )
  AND NOT EXISTS (
    SELECT item.key FROM json_each(payload_json) field JOIN json_each(field.value) item
    WHERE field.key IN (${memberMetadata})
    EXCEPT SELECT key FROM json_each(payload_json,'$.locked_test_files')
  )
  ELSE 0 END`;

/** Decode the recorded repository, path and commit identity shared by lock and review history. */
export function readGitlinkIdentity(key: string): [string, string, string] {
  const tuple: unknown = JSON.parse(key);
  if (!Array.isArray(tuple) || tuple.length !== 3 || !tuple.every((part) => typeof part === "string"))
    throw new Error("Invalid recorded specification freeze");
  return [tuple[0], tuple[1], tuple[2]];
}

export function requireFrozenLockShape(valid: number) {
  if (!valid) throw new Error("Invalid recorded specification freeze");
}

type LockDocuments = {
  spec_dir: string | null;
  files: Record<string, string> | null;
  locked_test_globs: string[];
};

/** Resolve only historically inheritable fields and require a usable physical lock. */
export function resolveLockDocuments(
  payload: Partial<SpecFrozenPayload>,
  previous?: LockDocuments,
  attachedRepos: string[] = [],
): LockDocuments & { spec_dir: string; files: Record<string, string> } {
  const spec_dir = payload.spec_dir ?? previous?.spec_dir ?? null;
  const files = payload.files ?? previous?.files ?? null;
  const locked_test_globs = payload.locked_test_globs ?? previous?.locked_test_globs ?? [];
  if (
    (!payload.files && !Object.keys(payload.hashes ?? {}).length) ||
    !spec_dir ||
    !files ||
    !(files.scope || (files.ssot && files.tech_spec && files.test_spec)) ||
    ((!locked_test_globs.length || !payload.locked_test_files) &&
      (payload.locked_test_coverage?.length ?? 0) > 0)
  )
    throw new Error("Invalid recorded specification freeze");
  const repos = new Set([
    ...Object.keys(payload.locked_test_revisions ?? {}),
    ...(payload.locked_test_coverage ?? []).map((scope) => scope.repo),
    ...attachedRepos,
  ]);
  for (const member of Object.keys(payload.locked_test_files ?? {})) {
    const valid = lockedMemberOwners(member, repos).some((repo) =>
      locked_test_globs.some((glob) => matchesGlob(member.slice(repo.length + 1), glob)),
    );
    if (!valid) throw new Error("Invalid recorded specification freeze");
  }
  return { spec_dir, files, locked_test_globs };
}
