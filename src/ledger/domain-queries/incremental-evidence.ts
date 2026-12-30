import { readChangedCommitPaths } from "../../git/changed-paths";
import { isOid } from "../../git/git";
import { isGitAncestor } from "../../git/range-changes";
import { sha256Hex } from "../../shared/hash";
import {
  phaseStageClosure,
  hasConditionalVerificationStages,
} from "../../verification-contracts/stage-selection";
import {
  currentVerificationMeta,
  verificationEventResults,
  matchesVerificationSelection,
  hasVerificationSelection,
  hasReuseReference,
  validIncrementalProof,
  matchesVerificationProfile,
  type NarrowedStage,
  type FullVerificationMeta,
  type VerificationStageResult,
} from "../../verification-contracts/verification-receipt";
import { verificationSelection } from "../../verification-runtime/execution/verification-selection";
import { resolveVerificationForRepo, type resolveInstance } from "../../workbench/instance";
import { verificationPolicyProofs } from "../../workflow/workflow-config";
import { verificationRetries } from "../../verification-contracts/verification-retries";
import { decodePhaseEvent } from "../phase-facts/phase-payload";
import { phaseEventTypes } from "../phase-facts/phase-types";
import {
  listWaivers,
  waiverReferenceValid,
  waivedStageTargetedReceipt,
  priorTargetedTestReceipt,
} from "../review-facts/baseline-waivers-read";
import { computeEntryHash, type TaskReadAccess } from "../base/types";
import { verify } from "../base/chain-check";
import { incrementalVerificationEvents } from "./verification-reuse";
import { affectedVerificationInputs, requiredFixtures, sameFixtures } from "./incremental-inputs";
import { verificationFreezeWindows } from "./verification-freeze-window";
import {
  scanVerificationOrigin,
  originDecision,
  realPass,
  type Origin,
  type Receipt,
  type StageReceipt,
  type Validated,
} from "./verification-origin";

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
type StageProof = Pick<VerificationStageResult, "incremental_policy_sha256" | "incremental_execution_sha256">;

/** A verifier instance is bound to one ledger snapshot and never reused across publication. */
export function incrementalEvidence(ledger: TaskReadAccess, context: IncrementalContext) {
  const { task, repo, branch, base, dir, freeze, floors, before, config, profile } = context;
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
  const taskEvents = ledger.getTaskEvents(task);
  const attachmentEvent = taskEvents.find((event) => event.seq === attachmentFloor);
  const phaseEvents = taskEvents.filter((event) => phaseEventTypes.some((type) => type === event.event_type));
  const selections = new Map<string, ReturnType<typeof verificationSelection>["receipt"]>();
  const differences = new Map<string, string[]>();
  const origins = new Map<string, Origin>();
  const windows = verificationFreezeWindows(taskEvents);
  const receiptFreeze = (receipt: Receipt) => receipt.meta.freeze_seq ?? freeze;
  let history: ReturnType<typeof incrementalVerificationEvents> | undefined;
  let chain: boolean | undefined;
  let rows: ReturnType<typeof incrementalVerificationEvents> | undefined;
  function policy(receipt: Receipt) {
    const environment = receipt.meta.environment;
    if (environment !== "isolated" && environment !== settings.environment)
      throw new Error("Invalid verification environment");
    const key = JSON.stringify([receipt.sha, environment]);
    if (!policies.has(key))
      policies.set(key, verificationPolicyProofs(root, repo, receipt.sha, config, environment, dir, profile));
    return policies.get(key)!;
  }
  function selection(receipt: Receipt) {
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
      const target = decoded.payload.targets.find(
        (target) => target.repo === repo && target.branch === branch,
      );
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
  function changedPaths(from: string, to: string) {
    const key = JSON.stringify([from, to]);
    if (!differences.has(key)) differences.set(key, readChangedCommitPaths(dir, from, to));
    return differences.get(key)!;
  }
  function compatible(source: StageReceipt, target: StageReceipt) {
    const { result, meta } = source;
    const closure = phaseStageClosure(config, settings.stages, [result.stage]);
    return (
      source.seq < target.seq &&
      (receiptFreeze(source) === receiptFreeze(target) ||
        (source.sha === target.sha &&
          meta.policy_sha256 === target.meta.policy_sha256 &&
          windows.crosses(source.seq, target.seq, receiptFreeze(target)))) &&
      matchesVerificationSelection(meta, selection(source)) &&
      selection(source).base_sha === selection(target).base_sha &&
      (source.sha !== target.sha ||
        selection(source).changed_files_sha256 === selection(target).changed_files_sha256) &&
      !config.stages.get(result.stage)?.value.always &&
      (meta.environment === target.meta.environment ||
        (meta.environment === "isolated" && target.meta.environment === "worktree")) &&
      typeof meta.offline === "boolean" &&
      meta.offline === target.meta.offline &&
      sameFixtures(meta, target.meta) &&
      requiredFixtures(config, settings, source.meta, selection(source).selected_stages) &&
      requiredFixtures(config, settings, target.meta, selection(target).selected_stages) &&
      validIncrementalProof(result) &&
      validIncrementalProof(target.result) &&
      // Only a selected dependency closure can supply complete runtime command bindings.
      closure.every((id) => selection(source).selected_stages.includes(id)) &&
      closure.every((id) => selection(target).selected_stages.includes(id)) &&
      result.incremental_execution_sha256 === target.result.incremental_execution_sha256 &&
      result.incremental_policy_sha256 === target.result.incremental_policy_sha256 &&
      policy(source).policy_sha256 === meta.policy_sha256 &&
      policy(target).policy_sha256 === target.meta.policy_sha256 &&
      policy(source).incrementalPolicies.get(result.stage) === result.incremental_policy_sha256 &&
      policy(target).incrementalPolicies.get(result.stage) === target.result.incremental_policy_sha256 &&
      (source.sha === target.sha ||
        !affectedVerificationInputs(
          root,
          repo,
          config,
          settings,
          closure,
          changedPaths(source.sha, target.sha),
          target.meta.environment === "isolated" || source.meta.environment === "isolated"
            ? "isolated"
            : "worktree",
        ))
    );
  }

  /** Memoize origin checks within this snapshot, including negative evidence. */
  function find(target: StageReceipt, narrowing = false): Origin {
    const { seq, sha, meta, result } = target;
    const key = JSON.stringify([
      seq,
      receiptFreeze(target),
      sha,
      result.stage,
      result.incremental_policy_sha256,
      result.incremental_execution_sha256,
      meta.environment,
      meta.policy_sha256,
      meta.verification_scope,
      meta.phase_id,
      meta.phase_start_seq,
      narrowing,
      meta.offline,
      meta.fixture_sha256,
      meta.base_sha,
      meta.changed_files_sha256,
      meta.selected_stages,
      meta.requested_stages,
    ]);
    if (origins.has(key)) return origins.get(key)!;
    const origin = scanOrigin(target, narrowing);
    origins.set(key, origin);
    return origin;
  }

  function eventRows(checkChain = true) {
    if (
      freeze === null ||
      !mount ||
      !attachmentEvent ||
      computeEntryHash(attachmentEvent) !== attachmentEvent.entry_hash ||
      mount.event_type !== "REPO_ATTACHED" ||
      JSON.parse(mount.payload_json).base_sha !== base ||
      (checkChain && !(chain ??= verify(ledger, task).ok))
    )
      throw new Error("Invalid verification evidence snapshot");
    return (rows ??= incrementalVerificationEvents(ledger.db, task, repo, branch, floor, before));
  }

  function validate(row: ReturnType<typeof eventRows>[number]) {
    if (validated.has(row.seq)) return validated.get(row.seq);
    const payload = JSON.parse(row.payload_json);
    const sourceFreeze = windows.activeAt(row.seq);
    if (row.seq >= floor && sourceFreeze !== freeze) return;
    const meta = currentVerificationMeta(payload.meta, task, sourceFreeze, true, profile);
    if (
      payload.source !== "tool" ||
      row.actor !== "tool" ||
      payload.kind !== "verify" ||
      !meta ||
      meta.startup_failure ||
      meta.failed_phase ||
      !isOid(row.sha) ||
      (meta.offline !== undefined && typeof meta.offline !== "boolean")
    )
      return;
    const receipt = { seq: row.seq, sha: row.sha, meta };
    const expected = selection(receipt);
    if (!sameFixtures(meta, meta) || !requiredFixtures(config, settings, meta, expected.selected_stages))
      return;
    const conditional =
      meta.verification_scope === "phase" || hasConditionalVerificationStages(config, settings.stages);
    if (hasVerificationSelection(meta) && !matchesVerificationSelection(meta, expected)) return;
    const binding = { task_id: task, repo, branch, head: row.sha, freeze_seq: sourceFreeze };
    const results = verificationEventResults(
      payload.status,
      meta,
      settings.stages,
      policy(receipt).policy_sha256,
      {
        conditional,
        alwaysStages,
        acceptsNarrowing: (entry) => acceptsNarrowing(receipt, entry),
        selection: expected,
        dependencies,
        retries,
        failFast: settings.fail_fast,
        acceptsWaiver: (result) => {
          if (meta.verification_scope === "phase") return false;
          const waiver = waiverReferenceValid(
            listWaivers(ledger, { task, before }),
            binding,
            result,
            row.seq,
            meta,
          );
          if (!waiver) return false;
          // An approved exact-binding waiver can continue execution before a targeted pass.
          // A failed batch can lack that witness; full-pass consumers still require a targeted pass.
          if (
            payload.status === "fail" &&
            !("failure_fingerprint" in waiver) &&
            result.targeted_seq === undefined
          )
            return true;
          // Historical witnesses belong to their original freeze; revocation still uses the snapshot above.
          const [testFloor, testBefore] =
            sourceFreeze === freeze
              ? [floors.test, before]
              : [Math.max(sourceFreeze ?? 0, attachmentFloor + 1), row.seq];
          const targeted = priorTargetedTestReceipt(ledger, binding, testBefore, testFloor, testBefore);
          return (
            waivedStageTargetedReceipt(
              ledger,
              waiver,
              binding,
              result,
              row.seq,
              testFloor,
              targeted,
              testBefore,
            ) !== undefined
          );
        },
        acceptsReuse: (result) => {
          if (meta.verification_scope === "phase") return false;
          const { source: origin } = find({ ...receipt, result });
          return !!origin && result.reused_from_seq === origin.seq && result.reused_from_sha === origin.sha;
        },
      },
    );
    const bound = results?.every((result) => {
      if (
        validIncrementalProof(result) &&
        policy(receipt).incrementalPolicies.get(result.stage) !== result.incremental_policy_sha256
      )
        return false;
      if (hasReuseReference(result) || !Object.hasOwn(meta, "offline")) return true;
      const stage = config.stages.get(result.stage)!.value;
      const action = config.actions.get(stage.action)!.value;
      return (
        result.action === stage.action &&
        result.options_sha256 === sha256Hex(JSON.stringify([action, stage.options]))
      );
    });
    const verified = results && bound ? { receipt, results, selected: expected.selected_stages } : undefined;
    validated.set(row.seq, verified);
    return verified;
  }

  function ignorable(row: ReturnType<typeof eventRows>[number]) {
    const payload = JSON.parse(row.payload_json);
    if (payload.kind === "verify" && payload.meta && !matchesVerificationProfile(payload.meta, profile))
      return true;
    if (profile !== undefined && payload.kind !== "verify") return true;
    return (
      row.actor !== "tool" &&
      (payload.source === "manual" || (payload.kind === "verify" && payload.source !== "tool"))
    );
  }

  function scanOrigin(target: StageReceipt, narrowing: boolean): Origin {
    const targetFreeze = receiptFreeze(target);
    const targetFloor = targetFreeze === freeze ? floor : (targetFreeze ?? 0) + 1;
    if (
      target.seq < targetFloor ||
      (target.meta.verification_scope === "phase" && !narrowing) ||
      !selection(target).selected_stages.includes(target.result.stage) ||
      !matchesVerificationSelection(target.meta, selection(target))
    )
      return { reason: "inputs_changed" };
    eventRows();
    return scanVerificationOrigin(
      (history ??= incrementalVerificationEvents(ledger.db, task, repo, branch, attachmentFloor + 1, before)),
      target,
      targetFloor,
      windows,
      targetFreeze,
      ignorable,
      validate,
      compatible,
      (id) => phaseStageClosure(config, settings.stages, [id]),
    );
  }

  function invalidation(seq: number, selectedStages: readonly string[]) {
    const candidate = eventRows().find((entry) => entry.seq === seq);
    if (!candidate || candidate.sha !== context.head || !validate(candidate)) return "verify";
    return subsequentInvalidation(seq, selectedStages);
  }

  /** Shared cutoff scan, including historical checkpoints whose direct receipt was already validated. */
  function subsequentInvalidation(seq: number, selectedStages: readonly string[]) {
    const candidate = eventRows().find((entry) => entry.seq === seq);
    if (!candidate || candidate.sha !== context.head) return "verify";
    for (const row of eventRows()) {
      if (row.seq <= seq) break;
      if (ignorable(row)) continue;
      const event = validate(row);
      if (!event) {
        const payload = JSON.parse(row.payload_json);
        if (
          row.sha === context.head &&
          row.actor === "tool" &&
          payload.source === "tool" &&
          payload.status === "fail" &&
          payload.meta?.mode === "targeted" &&
          typeof payload.kind === "string" &&
          ["lint", "test", "build", "hurl"].includes(payload.kind)
        )
          return payload.kind;
        return "verify";
      }
      for (const id of selectedStages) {
        if (!event.selected.includes(id)) continue;
        const narrowed = event.receipt.meta.narrowed_stages?.find((entry) => entry.id === id);
        if (narrowed?.prior_pass_seq) continue;
        const result = event.results.find((entry) => entry.stage === id);
        if (!result || !realPass(result)) return "verify";
      }
    }
  }

  /** A new independent audit record may cite an intact execution after damaged older history. */
  function independentAuditReceipt(seq: number) {
    const candidate = eventRows(false).find((entry) => entry.seq === seq);
    const raw = taskEvents.find((event) => event.seq === seq);
    if (
      !candidate ||
      candidate.sha !== context.head ||
      !raw ||
      computeEntryHash(raw) !== raw.entry_hash ||
      raw.prev_hash !== taskEvents.find((event) => event.seq === seq - 1)?.entry_hash ||
      ledger.getTask(task)?.tip_hash !== taskEvents.at(-1)?.entry_hash ||
      eventRows(false).some((row) => row.seq > seq && !ignorable(row))
    )
      return false;
    const verified = validate(candidate);
    return (
      !!verified &&
      verified.receipt.meta.verification_scope !== "phase" &&
      !verified.receipt.meta.narrowed_stages?.length &&
      verified.results.every((result) => realPass(result) && !hasReuseReference(result))
    );
  }

  function acceptsNarrowing(receipt: Receipt, entry: NarrowedStage) {
    if (!entry.prior_pass_seq || !entry.prior_pass_sha) return false;
    const result = {
      stage: entry.id,
      exit_code: 0,
      incremental_policy_sha256: entry.incremental_policy_sha256,
      incremental_execution_sha256: entry.incremental_execution_sha256,
    };
    const { source: origin } = find({ ...receipt, result }, true);
    return !!origin && origin.seq === entry.prior_pass_seq && origin.sha === entry.prior_pass_sha;
  }

  const decision = originDecision(find, before, context.head, alwaysStages);

  return {
    acceptsNarrowing(meta: FullVerificationMeta, entry: NarrowedStage) {
      try {
        return acceptsNarrowing({ seq: before, sha: context.head, meta }, entry);
      } catch {
        return false;
      }
    },
    invalidation,
    subsequentInvalidation,
    independentAuditReceipt,
    validReceipt(seq: number) {
      const row = eventRows().find((entry) => entry.seq === seq);
      return !!row && row.sha === context.head && !!validate(row);
    },
    decision,
    /** Return a reference to the original real execution, or require a fresh run. */
    candidate(
      id: string,
      proof: StageProof,
      meta: FullVerificationMeta,
      narrowing = false,
    ): VerificationStageResult | undefined {
      return decision(id, proof, meta, narrowing).candidate;
    },
    /** Recompute origin and compare the reference, rather than trusting producer claims. */
    accepts(meta: FullVerificationMeta, result: VerificationStageResult) {
      try {
        const { source: origin } = find({ seq: before, sha: context.head, meta, result });
        return !!origin && result.reused_from_seq === origin.seq && result.reused_from_sha === origin.sha;
      } catch {
        return false;
      }
    },
  };
}
