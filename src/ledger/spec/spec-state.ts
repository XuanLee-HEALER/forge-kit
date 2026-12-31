import {
  aggregateReviewFloors,
  reviewAmendment,
  settleReviewFloors,
  uniformReviewSnapshot,
  type ReviewBinding,
} from "./review-floors";
import { relative, resolve } from "node:path";
import { reviewRoles, canonicalRepoPath } from "../../workbench/config";
import type { LockedTestCoverage } from "./locked-test-membership";
import { applyLockedTestUpdates, type AbsorbedLockUpdates } from "./locked-test-updates";
import { scanLockedTests } from "./locked-tests";
import { latestSpecConfirmation } from "./spec-confirmation";
import { findSpecDocumentDrift } from "./spec-documents";
import { readSpecOnce } from "./spec-read-scope";
import { frozenLockShapeSql, requireFrozenLockShape, resolveLockDocuments } from "./frozen-lock-validation";
import type {
  EventRecord,
  TaskReadAccess,
  LockedGitlinks,
  SpecAmendedPayload,
  SpecAmendScope,
  SpecFrozenPayload,
  TaskRepoRecord,
  TaskSpecState,
} from "../base/types";

export const VALID_SPEC_AMEND_SCOPES = new Set<string>([
  "requirement",
  "invariant",
  "tech_spec",
  "test_spec",
  "addendum",
]);

/** Decode a frozen event and normalize historical repository keys while preserving root-repository lock paths. */
export function readFrozenPayload(root: string, json: string) {
  return readSpecOnce(
    () => JSON.stringify(["payload", root, json]),
    () => decodeFrozenPayload(root, json),
  );
}

function decodeFrozenPayload(root: string, json: string) {
  const payload = JSON.parse(json) as Partial<SpecFrozenPayload>;
  const canonicalRepos = new Map<string, string>();
  const canonicalRepo = (repo: string) => {
    let canonical = canonicalRepos.get(repo);
    if (canonical === undefined) {
      canonical = canonicalRepoPath(root, repo);
      canonicalRepos.set(repo, canonical);
    }
    return canonical;
  };
  if (Array.isArray(payload.locked_test_coverage)) {
    payload.locked_test_coverage = payload.locked_test_coverage
      .filter(
        (scope) =>
          typeof scope?.repo === "string" &&
          typeof scope.branch === "string" &&
          typeof scope.checkout_sha256 === "string" &&
          Array.isArray(scope.skipped_paths_sha256) &&
          scope.skipped_paths_sha256.every((digest) => typeof digest === "string"),
      )
      .map((scope) => ({ ...scope, repo: canonicalRepo(scope.repo) }));
  } else delete payload.locked_test_coverage;
  const relativeKey = (path: string) => relative(resolve(root), resolve(root, path));
  const recordedRepos = Object.keys(payload.locked_test_revisions ?? {}).sort((a, b) => b.length - a.length);
  const repos = recordedRepos.map(relativeKey).sort((a, b) => b.length - a.length);
  for (const field of [
    "locked_test_files",
    "locked_test_blobs",
    "locked_test_modes",
    "tracked_locked_tests",
    "locked_test_revisions",
    "locked_gitlinks",
  ] as const) {
    const map = payload[field];
    if (!map) continue;
    for (const key of Object.keys(map)) {
      let normalized: string;
      if (field === "locked_gitlinks") {
        const tuple: unknown = JSON.parse(key);
        if (!Array.isArray(tuple) || tuple.length !== 3 || !tuple.every((part) => typeof part === "string"))
          throw new Error("Invalid recorded specification freeze");
        const [repo, path, oid] = tuple;
        normalized = JSON.stringify([canonicalRepo(repo), path, oid]);
      } else if (field === "locked_test_revisions") normalized = canonicalRepo(key);
      else {
        // Keys consist of a repository ID and a file path. Resolving both together
        // would erase the root repository ID in "./tests/contract.ts".
        normalized = relativeKey(key);
        const owner = recordedRepos.find((repo) => key.startsWith(repo + "/"));
        const repo = repos.find((r) => normalized.startsWith(r + "/"));
        if (owner === undefined ? key.startsWith("./") : relativeKey(owner) === "")
          normalized = "./" + normalized;
        else if (repo) normalized = canonicalRepo(repo) + normalized.slice(repo.length);
      }
      if (normalized !== key) {
        map[normalized] = map[key];
        delete map[key];
      }
    }
  }
  return payload;
}

/** Read the frozen coverage of this task, including its subsequently absorbed mounts. */
export function lockedTestCoverage(ledger: TaskReadAccess, task_id: string) {
  return readSpecEvents(ledger, task_id).coverage;
}

function readSpecEvents(
  ledger: Pick<TaskReadAccess, "db" | "workbenchRoot" | "getTask">,
  task_id: string,
  before = Infinity,
) {
  return readSpecOnce(
    () => JSON.stringify(["events", ledger.workbenchRoot, task_id, before]),
    () => replaySpecEvents(ledger, task_id, before),
  );
}

export { minimumReviewFloor, roleReviewFloor, uniformReviewFloors, nextReviewFloors } from "./review-floors";
export type { ReviewBinding } from "./review-floors";

/** Replay the immutable freeze and amendment events in the enclosing ledger snapshot. */
export function replaySpecEvents(
  ledger: Pick<TaskReadAccess, "db" | "workbenchRoot" | "getTask">,
  task_id: string,
  before: number,
  first = 0,
  attachedRepos?: string[],
) {
  const lockOnly = attachedRepos !== undefined;
  const rows = ledger.db
    .query(
      `SELECT id, seq, event_type, payload_json, repo, branch,
         ${lockOnly ? `CASE WHEN event_type='SPEC_FROZEN' THEN ${frozenLockShapeSql} ELSE 1 END` : "1"} AS valid FROM events
         WHERE task_id = ? AND seq < ? AND seq >= ? AND event_type IN ('SPEC_FROZEN', 'SPEC_AMENDED', 'CHILD_ABSORBED'${lockOnly ? "" : ", 'REPO_ATTACHED', 'REPO_DETACHED'"})
         ORDER BY seq ASC`,
    )
    .all(task_id, before, first) as (Pick<
    EventRecord,
    "id" | "seq" | "event_type" | "payload_json" | "repo" | "branch"
  > & {
    valid: number;
  })[];
  const reviewBindings = new Map<number, ReviewBinding>();
  let freezeSeq: number | null = null;
  let amendSeq: number | null = null;
  let specDir: string | null = null;
  let specsOnly = false;
  let files: Record<string, string> | null = null;
  let hashes: Record<string, string> | null = null;
  let lockedFiles: Record<string, string> | undefined;
  let coverage: LockedTestCoverage[] = [];
  let gitlinks: LockedGitlinks = {};
  let freezeRefs: Record<string, string[]> = {};
  let frozenModes: Record<string, string> | undefined;
  let frozenOids: Record<string, string> = {};
  let trackedFiles: Record<string, string> = {};
  let lockedTestGlobs: string[] = [];
  let amendScope: SpecAmendScope | null = null;
  let amendReason: string | null = null;
  let firstFreezeSeen = false;
  let pendingAmendScopes = new Set<SpecAmendScope>();
  let pendingStaleStages = new Set<string>();
  let reviewSnapshot = uniformReviewSnapshot(0);
  const mounts = new Map<string, Set<string>>();
  const mountedRepos = () =>
    new Set([...mounts].filter(([, branches]) => branches.size).map(([repo]) => repo));
  const pendingReviewAmendments: NonNullable<ReturnType<typeof reviewAmendment>>[] = [];
  let invalidReviewAmendment = false;
  const floors = { lint: 0, test: 0, review: 0, fat: 0 };
  for (const row of rows) {
    try {
      if (row.event_type === "REPO_ATTACHED" || row.event_type === "REPO_DETACHED") {
        if (lockOnly || !row.repo || !row.branch) continue;
        const repo = canonicalRepoPath(ledger.workbenchRoot, row.repo);
        const branches = mounts.get(repo) ?? new Set<string>();
        if (row.event_type === "REPO_ATTACHED") branches.add(row.branch);
        else branches.delete(row.branch);
        mounts.set(repo, branches);
      } else if (row.event_type === "SPEC_FROZEN") {
        if (lockOnly) requireFrozenLockShape(row.valid);
        const p = readFrozenPayload(ledger.workbenchRoot, row.payload_json);
        if (lockOnly) {
          resolveLockDocuments(
            p,
            { spec_dir: specDir, files, locked_test_globs: lockedTestGlobs },
            attachedRepos,
          );
        }
        const previous = freezeSeq === null ? undefined : reviewBindings.get(freezeSeq);
        if (previous) previous.until = Math.min(previous.until, row.seq);
        freezeSeq = row.seq;
        specDir = p.spec_dir ?? specDir;
        specsOnly = p.specs_only === true;
        if (p.files) files = p.files;
        lockedFiles = p.locked_test_files;
        coverage = lockedFiles ? (p.locked_test_coverage ?? []) : [];
        gitlinks = p.locked_gitlinks ?? {};
        freezeRefs = p.locked_test_revisions ?? {};
        frozenModes = p.locked_test_modes;
        frozenOids = p.locked_test_blobs ?? {};
        trackedFiles = p.tracked_locked_tests ?? {};
        if (p.hashes) hashes = p.hashes;
        if (Array.isArray(p.locked_test_globs)) lockedTestGlobs = p.locked_test_globs.map(String);
        if (!lockOnly) {
          if (!firstFreezeSeen) {
            firstFreezeSeen = true;
            floors.lint = Math.max(floors.lint, row.seq);
            floors.test = Math.max(floors.test, row.seq);
            floors.review = Math.max(floors.review, row.seq);
            floors.fat = Math.max(floors.fat, row.seq);
          } else {
            if (pendingStaleStages.has("lint")) floors.lint = Math.max(floors.lint, row.seq);
            if (pendingStaleStages.has("test")) floors.test = Math.max(floors.test, row.seq);
            if (pendingStaleStages.has("review")) floors.review = Math.max(floors.review, row.seq);
            if (pendingStaleStages.has("fat")) floors.fat = Math.max(floors.fat, row.seq);
          }
          const expected = settleReviewFloors(reviewSnapshot, pendingReviewAmendments, row.seq);
          const aggregate = aggregateReviewFloors(expected, mountedRepos());
          const valid =
            !invalidReviewAmendment &&
            p.review_floor_seq &&
            reviewRoles.every((role) => p.review_floor_seq?.[role] === aggregate[role]);
          reviewSnapshot = valid ? expected : uniformReviewSnapshot(row.seq);
          if (!invalidReviewAmendment && (!Object.hasOwn(p, "review_floor_seq") || valid))
            reviewBindings.set(row.seq, {
              floor: floors.review,
              roles: valid ? expected.defaults : undefined,
              overrides: valid ? expected.overrides : undefined,
              until: Number.POSITIVE_INFINITY,
            });
          pendingReviewAmendments.length = 0;
          invalidReviewAmendment = false;
        }
        pendingStaleStages = new Set<string>();
        pendingAmendScopes = new Set<SpecAmendScope>();
      } else if (row.event_type === "CHILD_ABSORBED") {
        const payload = JSON.parse(row.payload_json) as AbsorbedLockUpdates & {
          freeze_seq: number | null;
          new_mount_locks?: ReturnType<typeof scanLockedTests>;
        };
        if (!freezeSeq || payload.freeze_seq !== freezeSeq) continue;
        const locks = payload.new_mount_locks;
        if (locks) {
          lockedFiles = { ...locks.files, ...lockedFiles };
          coverage = [...coverage, ...(locks.coverage ?? [])];
          frozenModes = { ...locks.modes, ...frozenModes };
          frozenOids = { ...locks.blobs, ...frozenOids };
          trackedFiles = { ...locks.tracked, ...trackedFiles };
          freezeRefs = { ...locks.revisions, ...freezeRefs };
          gitlinks = { ...locks.gitlinks, ...gitlinks };
        }
        if (amendSeq !== null && amendSeq > freezeSeq) continue;
        const effective = applyLockedTestUpdates(ledger, task_id, row, before, payload, {
          files: lockedFiles,
          modes: frozenModes,
          blobs: frozenOids,
          tracked: trackedFiles,
        });
        lockedFiles = effective.files;
        frozenOids = effective.blobs;
        frozenModes = effective.modes;
        trackedFiles = effective.tracked;
      } else if (row.event_type === "SPEC_AMENDED") {
        const p = JSON.parse(row.payload_json) as Partial<SpecAmendedPayload>;
        amendSeq = row.seq;
        const previous = freezeSeq === null ? undefined : reviewBindings.get(freezeSeq);
        if (previous) previous.until = Math.min(previous.until, row.seq);
        if (p.scope && VALID_SPEC_AMEND_SCOPES.has(p.scope)) {
          amendScope = p.scope;
          pendingAmendScopes.add(p.scope);
        }
        if (!lockOnly) {
          try {
            const amendment = reviewAmendment(ledger.workbenchRoot, p, mountedRepos());
            if (amendment) pendingReviewAmendments.push(amendment);
            else invalidReviewAmendment = true;
          } catch {
            invalidReviewAmendment = true;
          }
        }
        amendReason = p.reason ?? null;
        for (const st of lockOnly ? [] : (p.stale_stages ?? [])) {
          pendingStaleStages.add(String(st));
        }
      }
    } catch (error) {
      if (lockOnly) throw error;
      if (row.event_type === "SPEC_AMENDED" || row.event_type === "SPEC_FROZEN") {
        const previous = freezeSeq === null ? undefined : reviewBindings.get(freezeSeq);
        if (previous) previous.until = Math.min(previous.until, row.seq);
        if (row.event_type === "SPEC_AMENDED") amendSeq = row.seq;
        else freezeSeq = row.seq;
        invalidReviewAmendment = true;
      }
      // Historical evidence consumers retain the existing best-effort replay.
    }
  }
  return {
    freezeSeq,
    amendSeq,
    specDir,
    specsOnly,
    files,
    hashes,
    lockedFiles,
    coverage,
    gitlinks,
    freezeRefs,
    frozenModes,
    frozenOids,
    trackedFiles,
    lockedTestGlobs,
    amendScope,
    amendReason,
    pendingAmendScopes,
    pendingStaleStages,
    floors,
    reviewFloors: aggregateReviewFloors(reviewSnapshot, mountedRepos()),
    reviewSnapshot,
    pendingReviewAmendments,
    invalidReviewAmendment,
    reviewBindings,
  };
}

/** Compute the persisted aggregate using the same replay and settlement as historical reads. */
export function nextFrozenReviewFloors(
  ledger: TaskReadAccess,
  taskId: string,
  seq: number,
  repos: Iterable<string>,
) {
  const state = readSpecEvents(ledger, taskId);
  if (state.invalidReviewAmendment) throw new Error("Invalid recorded specification amendment");
  return aggregateReviewFloors(
    settleReviewFloors(state.reviewSnapshot, state.pendingReviewAmendments, seq),
    repos,
  );
}

/** Recover original review bindings for historical diagnostics without extending evidence validity. */
export function historicalReviewBindings(
  ledger: Pick<TaskReadAccess, "db" | "workbenchRoot" | "getTask">,
  task_id: string,
) {
  return readSpecEvents(ledger, task_id).reviewBindings;
}

/** Return effective test locks at the given event boundary without scanning test paths. */
export function effectiveTestBaseline(ledger: TaskReadAccess, taskId: string, before = Infinity) {
  const { freezeSeq, amendSeq, lockedFiles, frozenModes, frozenOids, trackedFiles } = readSpecEvents(
    ledger,
    taskId,
    before,
  );
  if (freezeSeq === null) return;
  return {
    freezeSeq,
    amended: amendSeq !== null && amendSeq > freezeSeq,
    files: lockedFiles,
    modes: frozenModes,
    blobs: frozenOids,
    tracked: trackedFiles,
  };
}

/** Replay freeze and amendment events in sequence, then check recorded paths unless metadata-only rules apply. */
export function getSpecState(
  ledger: TaskReadAccess,
  task_id: string,
  options: {
    metadataOnly?: boolean;
    freshDocuments?: boolean;
    closing?: boolean;
    delivery?: { repo: string; head_sha: string; checkoutDir?: string };
    lockAttachment?: Pick<TaskRepoRecord, "repo" | "branch">;
  } = {},
): TaskSpecState {
  const {
    freezeSeq,
    amendSeq,
    specDir,
    specsOnly,
    files,
    hashes,
    lockedFiles,
    coverage,
    gitlinks,
    freezeRefs,
    frozenModes,
    frozenOids,
    trackedFiles,
    lockedTestGlobs,
    amendScope,
    amendReason,
    pendingAmendScopes,
    pendingStaleStages,
    floors,
    reviewFloors,
  } = readSpecEvents(ledger, task_id);
  const confirmation = latestSpecConfirmation(ledger, task_id);
  const confirmationState = {
    ssot_confirmed: confirmation !== null,
    ssot_confirmed_seq: confirmation?.seq ?? null,
    ssot_confirmed_sha256: confirmation?.payload.doc_sha256 ?? null,
  };
  if (freezeSeq === null) {
    return {
      ...confirmationState,
      task_id,
      state: "NONE",
      freeze_seq: null,
      amend_seq: null,
      spec_dir: null,
      files: null,
      hashes: null,
      locked_test_globs: [],
      locked_test_files: {},
      drifted_locked_tests: [],
      drift_detected: false,
      amend_scope: null,
      amend_scopes: [],
      amend_reason: null,
      stale_stages: [],
      drifted_files: [],
      evidence_floor_seq: floors,
      review_floor_seq: reviewFloors,
    };
  }

  const isAmended = amendSeq !== null && amendSeq > freezeSeq;
  const driftedFiles =
    !options.metadataOnly && !isAmended && files && hashes
      ? findSpecDocumentDrift(ledger.workbenchRoot, specDir, specsOnly, files, hashes, options.freshDocuments)
      : [];

  const unlocked = isAmended && (pendingAmendScopes.has("test_spec") || pendingAmendScopes.has("invariant"));
  const driftedTests =
    options.metadataOnly || unlocked || !lockedTestGlobs.length
      ? []
      : lockedFiles
        ? scanLockedTests(ledger, task_id, lockedTestGlobs, {
            frozen: lockedFiles,
            frozenCoverage: coverage,
            frozenBlobs: trackedFiles,
            delivery: options.delivery,
            closing: options.closing,
            frozenModes,
            frozenOids,
            freezeRefs,
            gitlinks,
            lockAttachment: options.lockAttachment,
          }).drift
        : ["legacy snapshot missing"];
  return {
    task_id,
    state: isAmended ? "AMENDED" : "FROZEN",
    ...confirmationState,
    freeze_seq: freezeSeq,
    amend_seq: amendSeq,
    spec_dir: specDir,
    files,
    hashes,
    locked_test_globs: lockedTestGlobs,
    locked_test_files: lockedFiles ?? {},
    drifted_locked_tests: driftedTests,
    drift_detected: Boolean(driftedTests.length || driftedFiles.length),
    amend_scope: isAmended ? amendScope : null,
    amend_scopes: isAmended ? [...pendingAmendScopes] : [],
    amend_reason: isAmended ? amendReason : null,
    stale_stages: isAmended ? [...pendingStaleStages] : [],
    drifted_files: driftedFiles,
    evidence_floor_seq: floors,
    review_floor_seq: reviewFloors,
  };
}

/** List task IDs whose specification locks are still active under task lifecycle rules. */
export function activeSpecTaskIds(ledger: TaskReadAccess) {
  return ledger.db
    .query<{ task_id: string }, []>("SELECT task_id FROM tasks WHERE status IN ('OPEN','HANDED_OFF')")
    .all();
}

/** Return frozen or amended specifications for active tasks, optionally skipping drift reads. */
export function listActiveSpecLocks(ledger: TaskReadAccess, metadataOnly = false): TaskSpecState[] {
  const open = activeSpecTaskIds(ledger);
  const out: TaskSpecState[] = [];
  for (const t of open) {
    const st = getSpecState(ledger, t.task_id, { metadataOnly });
    if (st.state !== "NONE") out.push(st);
  }
  return out;
}
