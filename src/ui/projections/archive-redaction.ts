import { type ArchiveIdentifiers, redactArchivedUiValue } from "../../instance-registry/response-redaction";

const identifier = "identifier";
const identifierKeys = "identifier_keys";
const binding = { repo: identifier, branch: identifier } as const;
const drift = {
  drifted_files: [identifier],
  drifted_locked_tests: [identifier],
} satisfies ArchiveIdentifiers;
const proof = {
  ...binding,
  diff_files: [identifier],
  policy: { non_advanceable_globs: [identifier] },
} satisfies ArchiveIdentifiers;
const capturedProofs = { evidence_advancements: [proof] } satisfies ArchiveIdentifiers;
const receipts = { latest_pass: binding, latest_failure: binding };
const evidence = { review: receipts, verify: receipts, fat: receipts, overall: receipts };
const gates = {
  stages: [{ attachments: [binding] }],
  readiness: { attachments: [{ ...binding, result: capturedProofs }] },
  evidence_summary: evidence,
} satisfies ArchiveIdentifiers;
const detail = {
  ...gates,
  ...capturedProofs,
  phase: {
    current: { targets: [binding] },
    history: [{ targets: [binding] }],
    targets: [{ ...binding, chain: [binding] }],
    pivots: [{ targets: [binding] }],
  },
  task_repos: [binding],
  attachment_evidence: [{ ...binding, evidence_summary: evidence }],
  spec: { ...drift, locked_test_files: identifierKeys },
  reviews: [{ ...binding, result: [binding] }],
  verification: [binding],
  delivery: [binding],
  milestones: [binding],
  children: [{ absorbed: [identifier], discarded: [identifier], pending: [identifier] }],
} satisfies ArchiveIdentifiers;

const disposition = {
  repos: [identifier],
  results: [{ ...binding, child_branch: identifier }],
  new_mount_locks: {
    files: identifierKeys,
    modes: identifierKeys,
    blobs: identifierKeys,
    gitlinks: identifierKeys,
    revisions: identifierKeys,
    tracked: identifierKeys,
  },
} satisfies ArchiveIdentifiers;
const eventPayloads: Readonly<Record<string, ArchiveIdentifiers>> = {
  TASK_CLOSED: {
    closed_repos: [binding],
    gate_snapshot: { spec: drift, attachments: [{ ...binding, spec: drift, ...capturedProofs }] },
  },
  EVIDENCE_ADVANCED: proof,
  SHIP_ACTION_CONFIRMED: capturedProofs,
  FAST_TRACK_REDEEMED: capturedProofs,
  FAST_TRACK_DEGRADED: capturedProofs,
  SPEC_CONFIRMED: { spec_dir: identifier, doc_path: identifier },
  SPEC_FROZEN: {
    spec_dir: identifier,
    files: { scope: identifier, ssot: identifier, tech_spec: identifier, test_spec: identifier },
    locked_test_globs: [identifier],
    locked_test_files: identifierKeys,
    locked_test_modes: identifierKeys,
    locked_test_blobs: identifierKeys,
    locked_gitlinks: identifierKeys,
    locked_test_revisions: identifierKeys,
    tracked_locked_tests: identifierKeys,
  },
  PHASE_STARTED: { targets: [binding] },
  PHASE_CHECKPOINTED: { targets: [binding] },
  PHASE_PIVOTED: { targets: [binding] },
  CHILD_ABSORBED: disposition,
  CHILD_DISCARDED: disposition,
  HANDOFF_RECORDED: { items: [{ ...binding, base_branch: identifier }] },
};

/** Preserve relative identifiers only at known locations in the closed task projections. */
export function redactClosedTask<T>(root: string, value: T, view: "overview" | "detail"): T {
  return redactArchivedUiValue(root, value, view === "overview" ? gates : detail);
}

/** Raw payloads use the recorded event type to identify known bindings. Other strings and keys are prose. */
export function redactClosedEvent<T extends { event_type: string }>(root: string, event: T): T {
  return redactArchivedUiValue(
    root,
    event,
    Object.hasOwn(eventPayloads, event.event_type)
      ? { ...binding, payload: eventPayloads[event.event_type] }
      : binding,
  );
}
