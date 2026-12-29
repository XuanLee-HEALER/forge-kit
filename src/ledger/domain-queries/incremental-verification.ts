import { isAbsolute, join } from "node:path";
import { interpreterScript } from "../../command-analysis/action-program";
import { readChangedCommitPaths } from "../../git/changed-paths";
import { isOid } from "../../git/git";
import { isGitAncestor } from "../../git/range-changes";
import { sha256Hex } from "../../shared/hash";
import { validFixtureName } from "../../shared/fixture-name";
import { matchesGlob } from "../../shared/path";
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
  type FullVerificationMeta,
  type VerificationStageResult,
} from "../../verification-contracts/verification-receipt";
import { verificationSelection } from "../../verification-runtime/execution/verification-selection";
import {
  resolveVerificationForRepo,
  verificationDirectory,
  type resolveInstance,
} from "../../workbench/instance";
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
};
type Receipt = { seq: number; sha: string; meta: FullVerificationMeta };
type StageProof = Pick<VerificationStageResult, "incremental_policy_sha256" | "incremental_execution_sha256">;
type StageReceipt = Receipt & { result: VerificationStageResult };

function sameFixtures(a: FullVerificationMeta, b: FullVerificationMeta) {
  const entries = (value: FullVerificationMeta["fixture_sha256"]) => {
    if (value === undefined) return [];
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid fixture proof");
    const pairs = Object.entries(value).sort();
    if (
      pairs.some(
        ([key, digest]) =>
          !validFixtureName(key) || typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest),
      )
    )
      throw new Error("Invalid fixture proof");
    return pairs;
  };
  return JSON.stringify(entries(a.fixture_sha256)) === JSON.stringify(entries(b.fixture_sha256));
}

/** A verifier instance is bound to one ledger snapshot and never reused across publication. */
export function incrementalEvidence(ledger: TaskReadAccess, context: IncrementalContext) {
  const { task, repo, branch, base, dir, freeze, floors, before, config } = context;
  const root = ledger.workbenchRoot;
  const settings = resolveVerificationForRepo(config, repo);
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
  const validated = new Map<
    number,
    { receipt: Receipt; results: VerificationStageResult[]; selected: string[] } | undefined
  >();
  const taskEvents = ledger.getTaskEvents(task);
  const attachmentEvent = taskEvents.find((event) => event.seq === attachmentFloor);
  const phaseEvents = taskEvents.filter((event) => phaseEventTypes.some((type) => type === event.event_type));
  const selections = new Map<string, ReturnType<typeof verificationSelection>["receipt"]>();
  const differences = new Map<string, string[]>();
  const origins = new Map<string, StageReceipt | undefined>();
  let chain: boolean | undefined;
  let rows: ReturnType<typeof incrementalVerificationEvents> | undefined;
  function policy(receipt: Receipt) {
    const environment = receipt.meta.environment;
    if (environment !== "isolated" && environment !== settings.environment)
      throw new Error("Invalid verification environment");
    const key = JSON.stringify([receipt.sha, environment]);
    if (!policies.has(key))
      policies.set(key, verificationPolicyProofs(root, repo, receipt.sha, config, environment, dir));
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
    const key = JSON.stringify([sha, selectedBase, requested]);
    if (!selections.has(key))
      selections.set(
        key,
        verificationSelection(dir, selectedBase, sha, config, settings.stages, requested).receipt,
      );
    return selections.get(key)!;
  }
  function changedPaths(from: string, to: string) {
    const key = JSON.stringify([from, to]);
    if (!differences.has(key)) differences.set(key, readChangedCommitPaths(dir, from, to));
    return differences.get(key)!;
  }
  function affected(id: string, from: string, to: string) {
    const closure = phaseStageClosure(config, settings.stages, [id]);
    const paths = changedPaths(from, to);
    const actions: [string, string[]][] = [];
    for (const stageId of closure) {
      const stage = config.stages.get(stageId)!.value;
      if (
        !stage.when_globs?.length ||
        stage.when_globs.some((glob) =>
          paths.some((path) => matchesGlob(path, glob, true, { posixPath: true, matchNewlines: true })),
        )
      )
        return true;
      actions.push([stage.action, [...config.actions.get(stage.action)!.value.argv, ...stage.options]]);
      if (stage.failure_parser)
        actions.push([stage.failure_parser, config.actions.get(stage.failure_parser)!.value.argv]);
    }
    for (const id of settings.prepare) {
      const action = config.actions.get(id)!.value;
      if (
        !action.inputs?.length &&
        !interpreterScript(action.argv) &&
        (!action.argv[0].includes("/") || isAbsolute(action.argv[0]))
      )
        return true;
      actions.push([id, action.argv]);
    }
    for (const [actionId, argv] of actions) {
      const action = config.actions.get(actionId)!.value;
      const directory = verificationDirectory(root, repo, action.cwd, config.repos);
      if (directory.target !== "checkout") continue;
      const inputs = [...(action.inputs ?? [])];
      if (argv[0].includes("/")) inputs.push(argv[0]);
      const script = interpreterScript(argv);
      if (script) inputs.push(script);
      for (const input of inputs) {
        if (isAbsolute(input)) continue;
        const relative = join(directory.path, input);
        if (relative === "." || relative.startsWith("../")) return true;
        if (
          paths.some(
            (path) => path === relative || relative.startsWith(path + "/") || path.startsWith(relative + "/"),
          )
        )
          return true;
      }
    }
    return false;
  }

  function requiredFixtures(receipt: Receipt) {
    const required = new Set<string>();
    const actions = [...(receipt.meta.environment === "isolated" ? settings.prepare : [])];
    for (const id of selection(receipt).selected_stages) {
      const stage = config.stages.get(id)!.value;
      for (const name of stage.required_fixture_env ?? []) required.add(name);
      actions.push(stage.action);
    }
    for (const id of actions)
      for (const name of config.actions.get(id)!.value.required_fixture_env ?? []) required.add(name);
    return [...required].every((name) => Object.hasOwn(receipt.meta.fixture_sha256 ?? {}, name));
  }
  function compatible(source: StageReceipt, target: StageReceipt) {
    const { result, meta } = source;
    const closure = phaseStageClosure(config, settings.stages, [result.stage]);
    return (
      source.seq < target.seq &&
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
      requiredFixtures(source) &&
      requiredFixtures(target) &&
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
      (source.sha === target.sha || !affected(result.stage, source.sha, target.sha))
    );
  }

  /** Memoize origin checks within this snapshot, including negative evidence. */
  function find(target: StageReceipt): StageReceipt | undefined {
    const { seq, sha, meta, result } = target;
    const key = JSON.stringify([
      seq,
      sha,
      result.stage,
      result.incremental_policy_sha256,
      result.incremental_execution_sha256,
      meta.environment,
      meta.policy_sha256,
      meta.verification_scope,
      meta.offline,
      meta.fixture_sha256,
      meta.base_sha,
      meta.changed_files_sha256,
      meta.selected_stages,
      meta.requested_stages,
    ]);
    if (origins.has(key)) return origins.get(key);
    const origin = scanOrigin(target);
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
    const meta = currentVerificationMeta(payload.meta, task, freeze, true);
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
    if (!sameFixtures(meta, meta) || !requiredFixtures(receipt)) return;
    const conditional =
      meta.verification_scope === "phase" || hasConditionalVerificationStages(config, settings.stages);
    if (hasVerificationSelection(meta) && !matchesVerificationSelection(meta, expected)) return;
    const binding = { task_id: task, repo, branch, head: row.sha, freeze_seq: freeze };
    const results = verificationEventResults(
      payload.status,
      meta,
      settings.stages,
      policy(receipt).policy_sha256,
      {
        conditional,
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
          const targeted = priorTargetedTestReceipt(ledger, binding, before, floors.test, before);
          return (
            !!waiver &&
            waivedStageTargetedReceipt(
              ledger,
              waiver,
              binding,
              result,
              row.seq,
              floors.test,
              targeted,
              before,
            ) !== undefined
          );
        },
        acceptsReuse: (result) => {
          if (meta.verification_scope === "phase") return false;
          const origin = find({ ...receipt, result });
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
    return (
      row.actor !== "tool" &&
      (payload.source === "manual" || (payload.kind === "verify" && payload.source !== "tool"))
    );
  }

  function realPass(result: VerificationStageResult) {
    return result.exit_code === 0 && !result.termination && !result.waiver_id;
  }

  /** Find the latest real execution without crossing a failed or unverifiable attempt. */
  function scanOrigin(target: StageReceipt): StageReceipt | undefined {
    if (
      target.seq < floor ||
      target.meta.verification_scope === "phase" ||
      !selection(target).selected_stages.includes(target.result.stage) ||
      !matchesVerificationSelection(target.meta, selection(target))
    )
      return;
    for (const row of eventRows()) {
      if (row.seq >= target.seq || ignorable(row)) continue;
      const event = validate(row);
      if (!event) return;
      if (!event.selected.includes(target.result.stage)) continue;
      const result = event.results.find((stage) => stage.stage === target.result.stage);
      if (!result || !realPass(result)) return;
      if (hasReuseReference(result)) continue;
      const candidate = { ...event.receipt, result };
      if (!compatible(candidate, target)) return;
      return candidate;
    }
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
      verified.results.every((result) => realPass(result) && !hasReuseReference(result))
    );
  }

  return {
    invalidation,
    subsequentInvalidation,
    independentAuditReceipt,
    validReceipt(seq: number) {
      const row = eventRows().find((entry) => entry.seq === seq);
      return !!row && row.sha === context.head && !!validate(row);
    },
    /** Return a reference to the original real execution, or require a fresh run. */
    candidate(
      id: string,
      proof: StageProof,
      meta: FullVerificationMeta,
    ): VerificationStageResult | undefined {
      const result = { stage: id, exit_code: 0, ...proof };
      try {
        const origin = find({ seq: before, sha: context.head, meta, result });
        if (origin)
          return { ...result, reused: true, reused_from_sha: origin.sha, reused_from_seq: origin.seq };
      } catch {
        // Unreadable or ambiguous evidence requires an actual execution.
      }
    },
    /** Recompute origin and compare the reference, rather than trusting producer claims. */
    accepts(meta: FullVerificationMeta, result: VerificationStageResult) {
      try {
        const origin = find({ seq: before, sha: context.head, meta, result });
        return !!origin && result.reused_from_seq === origin.seq && result.reused_from_sha === origin.sha;
      } catch {
        return false;
      }
    },
  };
}

/** Provide an explicit, lazy verifier for mixed full receipts. */
export function incrementalReceiptVerifier(
  ledger: TaskReadAccess,
  context: IncrementalContext,
  meta: FullVerificationMeta,
) {
  let evidence: ReturnType<typeof incrementalEvidence> | undefined;
  return (result: VerificationStageResult) => {
    try {
      return (evidence ??= incrementalEvidence(ledger, context)).accepts(meta, result);
    } catch {
      return false;
    }
  };
}

/** Recheck all subsequent related attempts before using a previously passing full batch. */
export function fullReceiptStillValid(
  ledger: TaskReadAccess,
  context: IncrementalContext,
  seq: number,
  stages: readonly string[],
) {
  return fullReceiptInvalidation(ledger, context, seq, stages) === undefined;
}

/** Report the check that invalidated a full receipt for readiness diagnostics. */
export function fullReceiptInvalidation(
  ledger: TaskReadAccess,
  context: IncrementalContext,
  seq: number,
  stages: readonly string[],
) {
  try {
    return incrementalEvidence(ledger, context).invalidation(seq, stages);
  } catch {
    return "verify";
  }
}

/** Verify a recorded event's immutable selection, actual stage shape and referenced origins. */
export function receiptStructurallyValid(ledger: TaskReadAccess, context: IncrementalContext, seq: number) {
  try {
    return incrementalEvidence(ledger, context).validReceipt(seq);
  } catch {
    return false;
  }
}

/** Source check for an explicit audit advancement only. Readiness and replay require the full chain. */
export function auditIndependentFullReceipt(
  ledger: TaskReadAccess,
  context: IncrementalContext,
  seq: number,
  stages: readonly string[],
) {
  if (fullReceiptStillValid(ledger, context, seq, stages)) return true;
  try {
    return incrementalEvidence(ledger, context).independentAuditReceipt(seq);
  } catch {
    return false;
  }
}
