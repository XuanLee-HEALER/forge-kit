import {
  type GateOutcome,
  type GateSnapshot,
  type GateSnapshotAttachment,
  type GateStage,
  type GateState,
  decodeGateSnapshot,
} from "../../ledger/readiness/gate-snapshot";
import {
  type AbsorbedLockUpdates,
  type LockedTestBaseline,
  applyLockedTestUpdates,
} from "../../ledger/spec/locked-test-updates";
import { latestSpecConfirmation } from "../../ledger/spec/spec-confirmation";
import type { EventRecord, SpecFrozenPayload, TaskRecord } from "../../ledger/types";
import { evidenceBinding, type EvidenceHistories } from "./evidence-history";
import { archivedEvidenceSummary } from "./evidence-summary";
import type { ReadLedger } from "./ledger-reader";

type CloseEvent = Pick<EventRecord, "task_id" | "seq" | "ts" | "payload_json">;
type Repo = Pick<GateSnapshotAttachment, "repo" | "branch">;
type History = { overall: EvidenceHistories; attachments: Map<string, EvidenceHistories> };

const stages = ["spec", "review", "verify", "ship"] as const satisfies readonly GateStage[];
const stateOrder = ["fail", "insufficient", "unfrozen", "in_progress", "pass", "not_applicable"] as const;
const notApplicable: GateOutcome = { state: "not_applicable", missing: [] };
const noAttachments: GateOutcome = { state: "insufficient", missing: ["Task has no attached repositories."] };

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function storedPayload(raw: string | undefined) {
  try {
    return raw ? object(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}

function isRepo(value: unknown): value is Repo {
  const repo = object(value);
  return typeof repo?.repo === "string" && typeof repo.branch === "string";
}

/** Select only the latest close event per closed task from the enclosing SQLite snapshot. */
export function latestCloseEvents(ledger: ReadLedger, taskId?: string) {
  const rows = ledger.db
    .query<CloseEvent, string[]>(
      `SELECT task_id, seq, ts, payload_json FROM events WHERE (task_id, seq) IN (
        SELECT task_id, (SELECT MAX(seq) FROM events WHERE task_id=tasks.task_id AND event_type='TASK_CLOSED')
        FROM tasks WHERE status='CLOSED'${taskId === undefined ? "" : " AND task_id=?"}
      )`,
    )
    .all(...(taskId === undefined ? [] : [taskId]));
  return new Map(rows.map((row) => [row.task_id, row]));
}

/** Read the stored close attachment scope, falling back to raw ledger rows for older events. */
export function storedTaskRepos(
  ledger: ReadLedger,
  taskId: string,
  close?: Pick<CloseEvent, "payload_json"> | null,
) {
  const recorded = storedPayload(close?.payload_json)?.closed_repos;
  if (Array.isArray(recorded) && recorded.every(isRepo))
    return recorded.map(({ repo, branch }) => ({ repo, branch }));
  return ledger.db
    .query<Repo, [string]>("SELECT repo, branch FROM task_repos WHERE task_id=? ORDER BY attached_at,rowid")
    .all(taskId);
}

function aggregate(outcomes: GateOutcome[]): GateOutcome {
  const states = new Set<GateState>(outcomes.map(({ state }) => state));
  return {
    state: stateOrder.find((state) => states.has(state)) ?? "not_applicable",
    missing: [...new Set(outcomes.flatMap(({ missing }) => missing))],
  };
}

function binding({ repo, branch, head_sha, freeze_seq }: GateSnapshotAttachment) {
  return { repo, branch, head_sha, freeze_seq };
}

/** Build the stage matrix from the captured outcomes and retain every captured mount. */
function closedStages(snapshot: GateSnapshot) {
  return stages.map((id) => {
    const attachments = snapshot.attachments.map((entry) => ({ ...binding(entry), ...entry.stages[id] }));
    if (id === "spec") return { id, ...snapshot.spec_stage, attachments };
    if (attachments.length) return { id, ...aggregate(attachments), attachments };
    const exempt = snapshot.endpoint === "investigation" || (id === "ship" && snapshot.endpoint === "local");
    return { id, ...(exempt ? notApplicable : noAttachments), attachments };
  });
}

/** Shared CLOSED summary for cockpit archives and task details, independent of live checkout inputs. */
export function closedGates(close: CloseEvent | undefined, history?: EvidenceHistories) {
  const decoded = close ? decodeGateSnapshot(close.payload_json, close.ts) : null;
  const snapshot = decoded?.snapshot ?? null;
  const stages = snapshot ? closedStages(snapshot) : [];
  const readiness = snapshot
    ? {
        ...snapshot.readiness,
        attachments: snapshot.attachments.map((entry) => ({
          ...binding(entry),
          state: entry.readiness.state,
          result: {
            ready: entry.readiness.state === "pass" || entry.readiness.state === "not_applicable",
            missing: entry.readiness.missing,
            hasExplicitFailure: entry.readiness.state === "fail",
            required_review_roles: entry.required_review_roles,
            recordedReviewRoles: entry.recorded_review_roles,
            baseline_waivers: entry.baseline_waivers,
            evidence_waivers: entry.evidence_waivers,
            ...(entry.evidence_advancements && { evidence_advancements: entry.evidence_advancements }),
            review_waivers: entry.review_waivers,
          },
          reason: null,
        })),
      }
    : null;
  const fat = snapshot?.attachments.flatMap(({ fat }) => (fat ? [fat] : [])) ?? [];
  const evidence_summary = archivedEvidenceSummary(
    snapshot
      ? {
          overall: snapshot.readiness,
          review: stages.find(({ id }) => id === "review"),
          verify: stages.find(({ id }) => id === "verify"),
          fat: fat.length
            ? aggregate(fat)
            : snapshot.endpoint === "investigation"
              ? notApplicable
              : undefined,
        }
      : null,
    history,
  );
  const closure = {
    status: decoded?.status ?? ("missing" as const),
    captured_at: snapshot?.captured_at ?? null,
    endpoint: snapshot?.endpoint ?? null,
    force_incomplete: decoded?.force_incomplete ?? false,
    force_reason: decoded?.force_reason ?? null,
  };
  return { snapshot, closure, readiness, stages, evidence_summary };
}

function attachmentEvidence(root: string, repos: Repo[], snapshot: GateSnapshot | null, history?: History) {
  const archived = new Map<string, Repo>();
  const captured = new Map(
    snapshot?.attachments.map((entry) => [evidenceBinding(root, entry.repo, entry.branch), entry]),
  );
  for (const { repo, branch } of repos) archived.set(evidenceBinding(root, repo, branch), { repo, branch });
  for (const [key, histories] of history?.attachments ?? []) {
    const fact = histories.overall?.pass ?? histories.overall?.failure;
    if (fact && !archived.has(key)) archived.set(key, { repo: fact.repo, branch: fact.branch });
  }
  return [...archived].map(([key, repo]) => {
    const entry = captured.get(key);
    return {
      ...repo,
      evidence_summary: archivedEvidenceSummary(
        entry
          ? {
              overall: entry.readiness,
              review: entry.stages.review,
              verify: entry.stages.verify,
              fat: entry.fat ?? (snapshot?.endpoint === "investigation" ? notApplicable : undefined),
            }
          : null,
        history?.attachments.get(key),
      ),
    };
  });
}

/** Read display metadata for the captured freeze through the close event, without resolving lock paths. */
function closedSpecMetadata(ledger: ReadLedger, close: CloseEvent | undefined, freeze: number | null) {
  let payload: Record<string, unknown> | null = null;
  let locks: LockedTestBaseline = { files: undefined, modes: undefined, blobs: {}, tracked: {} };
  let amended = false;
  let amend_reason: string | null = null;
  const staleStages = new Set<string>();
  if (close && freeze !== null) {
    const rows = ledger.db
      .query<
        Pick<EventRecord, "id" | "seq" | "event_type" | "payload_json">,
        [string, number, number, number]
      >(
        `SELECT id, seq, event_type, payload_json FROM events
         WHERE task_id=? AND seq<? AND (
           (seq=? AND event_type='SPEC_FROZEN') OR
           (seq>? AND event_type IN ('SPEC_AMENDED', 'CHILD_ABSORBED'))
         ) ORDER BY seq`,
      )
      .all(close.task_id, close.seq, freeze, freeze);
    for (const row of rows) {
      const data = storedPayload(row.payload_json);
      if (!data) continue;
      if (row.event_type === "SPEC_FROZEN") {
        payload = data;
        const frozen: Partial<SpecFrozenPayload> = data;
        locks = {
          files: object(frozen.locked_test_files) ? frozen.locked_test_files : undefined,
          modes: frozen.locked_test_modes,
          blobs: frozen.locked_test_blobs ?? {},
          tracked: frozen.tracked_locked_tests ?? {},
        };
      } else if (row.event_type === "SPEC_AMENDED") {
        amended = true;
        amend_reason = typeof data.reason === "string" ? data.reason : null;
        if (Array.isArray(data.stale_stages)) {
          for (const stage of data.stale_stages) if (typeof stage === "string") staleStages.add(stage);
        }
      } else if (payload && data.freeze_seq === freeze) {
        const absorbed = data as typeof data &
          AbsorbedLockUpdates & { new_mount_locks?: Partial<LockedTestBaseline> };
        const added = absorbed.new_mount_locks;
        if (added) {
          locks = {
            files: object(added.files) ? { ...added.files, ...locks.files } : locks.files,
            modes: { ...added.modes, ...locks.modes },
            blobs: { ...added.blobs, ...locks.blobs },
            tracked: { ...added.tracked, ...locks.tracked },
          };
        }
        if (amended) continue;
        try {
          locks = applyLockedTestUpdates(ledger, close.task_id, row, close.seq, absorbed, locks, "recorded");
        } catch {
          // Ignore malformed historical lock proofs.
        }
      }
    }
  }
  const receipt = close && latestSpecConfirmation(ledger, close.task_id, close.seq);
  return {
    spec: {
      ssot_confirmed: !!receipt,
      ssot_confirmed_seq: receipt?.seq ?? null,
      ssot_confirmed_sha256: receipt?.payload.doc_sha256 ?? null,
      locked_test_files: locks.files ?? {},
      amend_reason,
      stale_stages: [...staleStages],
    },
    assumptions: payload?.assumptions ?? null,
    tech_stack: payload?.tech_stack_checks ?? null,
  };
}

/** Expose captured versions and archived receipt summaries, including detached historical mounts. */
export function closedTaskDetail(
  ledger: ReadLedger,
  row: TaskRecord,
  close: CloseEvent | undefined,
  history?: History,
) {
  const { snapshot, ...gates } = closedGates(close, history?.overall);
  const repos = snapshot?.attachments ?? storedTaskRepos(ledger, row.task_id, close);
  const task_repos = snapshot
    ? snapshot.attachments.map(({ repo, branch, head_sha }) => ({
        repo,
        branch,
        head_sha,
        base_sha: null,
        worktree: null,
      }))
    : repos.map(({ repo, branch }) => ({ repo, branch, head_sha: null, base_sha: null, worktree: null }));
  const { spec, assumptions, tech_stack } = closedSpecMetadata(
    ledger,
    close,
    snapshot?.spec.freeze_seq ?? null,
  );
  return {
    ...gates,
    task_repos,
    attachment_evidence: attachmentEvidence(ledger.workbenchRoot, repos, snapshot, history),
    spec: snapshot ? { ...snapshot.spec, ...spec } : null,
    assumptions,
    tech_stack,
    reviewBindings: snapshot?.attachments ?? [],
  };
}
