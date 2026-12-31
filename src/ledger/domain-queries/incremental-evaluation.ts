import { readChangedCommitPaths } from "../../git/changed-paths";
import { isGitAncestor } from "../../git/range-changes";
import { matchesVerificationProfile } from "../../verification-contracts/verification-receipt";
import { verificationSelection } from "../../verification-runtime/execution/verification-selection";
import { resolveVerificationForRepo, type resolveInstance } from "../../workbench/instance";
import { verificationPolicyProofs } from "../../workflow/workflow-config";
import { verificationRetries } from "../../verification-contracts/verification-retries";
import { decodePhaseEvent } from "../phase-facts/phase-payload";
import { phaseEventTypes } from "../phase-facts/phase-types";
import type { TaskReadAccess } from "../base/types";
import type { incrementalVerificationEvents } from "./verification-reuse";
import {
  earlierPassObserver,
  verificationCompatibility,
  VerificationEnvironmentMismatch,
  type Rejection,
} from "./incremental-diagnostics";
import { verificationFreezeWindows } from "./verification-freeze-window";
import type { Origin, Receipt, Validated } from "./verification-origin";

type Config = ReturnType<typeof resolveInstance>;
export type IncrementalContext = {
  task: string;
  repo: string;
  branch: string;
  base: string | null;
  head: string;
  dir: string;
  freeze: number | null;
  floors: { test: number; lint: number };
  before: number;
  config: Config;
  profile?: string;
};
type Mount = { seq: number; event_type: string; payload_json: string };
type TaskEvent = ReturnType<TaskReadAccess["getTaskEvents"]>[number];
export type EvidenceRow = ReturnType<typeof incrementalVerificationEvents>[number];

type EvaluationInputs = Readonly<
  IncrementalContext & {
    ledger: TaskReadAccess;
    root: string;
    settings: ReturnType<typeof resolveVerificationForRepo>;
    alwaysStages: ReadonlySet<string>;
    dependencies: ReadonlyMap<string, string[]>;
    mount: Mount | null;
    attachmentFloor: number;
    floor: number;
    retries: ReturnType<typeof verificationRetries>;
    taskEvents: readonly TaskEvent[];
    attachmentEvent: TaskEvent | undefined;
    phaseEvents: readonly TaskEvent[];
    windows: ReturnType<typeof verificationFreezeWindows>;
  }
>;

type EvaluationCache = {
  policies: Map<string, ReturnType<typeof verificationPolicyProofs>>;
  validated: Map<number, Validated | undefined>;
  rejected: Map<number, Rejection>;
  selections: Map<string, ReturnType<typeof verificationSelection>["receipt"]>;
  differences: Map<string, string[]>;
  origins: Map<string, Origin>;
  earlierOriginalPass: ReturnType<typeof earlierPassObserver>;
  history?: EvidenceRow[];
  chain?: boolean;
  rows?: EvidenceRow[];
};

type EvaluationState = Readonly<{ inputs: EvaluationInputs; cache: EvaluationCache }>;
export type EvidenceEvaluation = EvaluationState & {
  readonly compatible: ReturnType<typeof verificationCompatibility>;
};

/** Capture one evaluation's inputs and allocate its exclusive lazy evidence caches. */
export function createEvidenceEvaluation(
  ledger: TaskReadAccess,
  context: IncrementalContext,
): EvidenceEvaluation {
  const { task, repo, branch, freeze, floors, before, config, profile } = context;
  const root = ledger.workbenchRoot;
  const settings = resolveVerificationForRepo(config, repo, profile);
  const alwaysStages = new Set(settings.stages.filter((id) => config.stages.get(id)!.value.always));
  const dependencies = new Map([...config.stages].map(([id, stage]) => [id, stage.value.depends_on ?? []]));
  const mount = ledger.db
    .query<{ seq: number; event_type: string; payload_json: string }, [string, string, string, number]>(
      `SELECT seq, event_type, payload_json FROM events WHERE task_id=? AND canonical_repo(repo)=canonical_repo(?) AND branch=?
    AND event_type IN ('REPO_ATTACHED','REPO_DETACHED') AND seq < ? ORDER BY seq DESC LIMIT 1`,
    )
    .get(task, repo, branch, before);
  const attachmentFloor = mount?.seq ?? 0;
  const floor = Math.max((freeze ?? 0) + 1, floors.test, floors.lint, attachmentFloor + 1);
  const policies = new Map<string, ReturnType<typeof verificationPolicyProofs>>();
  const retries = verificationRetries(config.stages);
  const validated = new Map<number, Validated | undefined>();
  const rejected = new Map<number, Rejection>();
  const taskEvents = ledger.getTaskEvents(task);
  const attachmentEvent = taskEvents.find((event) => event.seq === attachmentFloor);
  const phaseEvents = taskEvents.filter((event) => phaseEventTypes.some((type) => type === event.event_type));
  const selections = new Map<string, ReturnType<typeof verificationSelection>["receipt"]>();
  const differences = new Map<string, string[]>();
  const origins = new Map<string, Origin>();
  const windows = verificationFreezeWindows(taskEvents);
  const earlierOriginalPass = earlierPassObserver(task, windows, profile);
  const inputs: EvaluationInputs = {
    ...context,
    ledger,
    root,
    settings,
    alwaysStages,
    dependencies,
    mount,
    attachmentFloor,
    floor,
    retries,
    taskEvents,
    attachmentEvent,
    phaseEvents,
    windows,
  };
  const cache: EvaluationCache = {
    policies,
    validated,
    rejected,
    selections,
    differences,
    origins,
    earlierOriginalPass,
  };
  const state = { inputs, cache };
  const compatible = verificationCompatibility({
    root,
    repo,
    config,
    settings,
    windows,
    receiptFreeze: (receipt) => receiptFreeze(state, receipt),
    selection: (receipt) => selection(state, receipt),
    policy: (receipt) => policy(state, receipt),
    changedPaths: (from, to) => changedPaths(state, from, to),
  });
  return { ...state, compatible };
}

/** Legacy receipts use the evaluation freeze when the receipt omits it. */
export function receiptFreeze({ inputs: { freeze } }: EvaluationState, receipt: Receipt) {
  return receipt.meta.freeze_seq ?? freeze;
}

/** Lazily resolve policy proof for a receipt's commit and environment. */
export function policy({ inputs, cache }: EvaluationState, receipt: Receipt) {
  const { root, repo, config, settings, dir, profile } = inputs;
  const { policies } = cache;
  const environment = receipt.meta.environment;
  if (environment !== "isolated" && environment !== settings.environment) {
    if (environment === "worktree")
      throw new VerificationEnvironmentMismatch("Invalid verification environment");
    throw new Error("Invalid verification environment");
  }
  const key = JSON.stringify([receipt.sha, environment]);
  if (!policies.has(key))
    policies.set(key, verificationPolicyProofs(root, repo, receipt.sha, config, environment, dir, profile));
  return policies.get(key)!;
}

/** Resolve a receipt's selection after checking scope, ancestry and historical version. */
export function selection({ inputs, cache }: EvaluationState, receipt: Receipt) {
  const { base, phaseEvents, attachmentFloor, repo, branch, dir, profile, config, settings, root } = inputs;
  const { selections } = cache;
  if (!base) throw new Error("Missing attachment base");
  const { meta, seq, sha } = receipt;
  let selectedBase = base;
  let requested: string[] | undefined;
  if (meta.verification_scope === "phase") {
    const event = phaseEvents.findLast((entry) => entry.seq < seq);
    if (!event || event.seq <= attachmentFloor || event.seq !== meta.phase_start_seq)
      throw new Error("Invalid phase verification start");
    const decoded = decodePhaseEvent(event);
    if (decoded.kind === "checkpoint") throw new Error("Phase verification after checkpoint");
    const id = decoded.kind === "start" ? decoded.payload.phase_id : decoded.payload.to_phase_id;
    const target = decoded.payload.targets.find((target) => target.repo === repo && target.branch === branch);
    requested = meta.requested_stages;
    if (
      !target ||
      id !== meta.phase_id ||
      target.base_sha !== meta.base_sha ||
      !Array.isArray(requested) ||
      !requested.length ||
      new Set(requested).size !== requested.length
    )
      throw new Error("Invalid phase verification binding");
    selectedBase = target.base_sha;
    if (!isGitAncestor(dir, selectedBase, sha) || !isGitAncestor(dir, base, selectedBase))
      throw new Error("Phase verification is outside the attachment ancestry");
  } else if (
    (meta.verification_scope !== undefined && meta.verification_scope !== "full") ||
    ["phase_id", "phase_start_seq", "requested_stages"].some((key) => Object.hasOwn(meta, key))
  ) {
    throw new Error("Invalid full verification binding");
  }
  if (
    !matchesVerificationProfile(meta, profile) ||
    (meta.selection_version !== 2 &&
      (Object.hasOwn(meta, "selection_version") ||
        profile !== undefined ||
        Object.hasOwn(meta, "narrowed_stages") ||
        settings.stages.some((id) => config.stages.get(id)!.value.exclude_globs)))
  )
    throw new Error("Invalid verification selection version");
  const key = JSON.stringify([sha, selectedBase, requested, meta.selection_version, meta.environment]);
  if (!selections.has(key))
    selections.set(
      key,
      verificationSelection(dir, selectedBase, sha, config, settings.stages, requested, {
        root,
        repo,
        settings,
        version: meta.selection_version === 2 ? 2 : 1,
        environment: meta.environment,
      }).receipt,
    );
  return selections.get(key)!;
}
function changedPaths(
  { inputs: { dir }, cache: { differences } }: EvaluationState,
  from: string,
  to: string,
) {
  const key = JSON.stringify([from, to]);
  if (!differences.has(key)) differences.set(key, readChangedCommitPaths(dir, from, to));
  return differences.get(key)!;
}
