import { isAbsolute, join } from "node:path";
import { interpreterScript } from "../../command-analysis/action-program";
import { readChangedCommitPaths } from "../../git/changed-paths";
import { isOid } from "../../git/git";
import { validFixtureName } from "../../shared/fixture-name";
import { matchesGlob } from "../../shared/path";
import { phaseStageClosure } from "../../verification-contracts/stage-selection";
import {
  currentVerificationMeta,
  fullVerificationStatus,
  hasReuseReference,
  validIncrementalProof,
  verificationStageResults,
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
import type { TaskReadAccess } from "../base/types";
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
  function selection(sha: string) {
    if (!base) throw new Error("Missing attachment base");
    if (!selections.has(sha))
      selections.set(sha, verificationSelection(dir, base, sha, config, settings.stages).receipt);
    return selections.get(sha)!;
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

  function requiredFixtures(receipt: StageReceipt) {
    const required = new Set<string>();
    const actions = [...(receipt.meta.environment === "isolated" ? settings.prepare : [])];
    for (const id of selection(receipt.sha).selected_stages) {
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
      source.sha !== target.sha &&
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
      closure.every((id) => selection(source.sha).selected_stages.includes(id)) &&
      closure.every((id) => selection(target.sha).selected_stages.includes(id)) &&
      result.incremental_execution_sha256 === target.result.incremental_execution_sha256 &&
      result.incremental_policy_sha256 === target.result.incremental_policy_sha256 &&
      policy(source).policy_sha256 === meta.policy_sha256 &&
      policy(target).policy_sha256 === target.meta.policy_sha256 &&
      policy(source).incrementalPolicies.get(result.stage) === result.incremental_policy_sha256 &&
      policy(target).incrementalPolicies.get(result.stage) === target.result.incremental_policy_sha256 &&
      !affected(result.stage, source.sha, target.sha)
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
    ]);
    if (origins.has(key)) return origins.get(key);
    const origin = scanOrigin(target);
    origins.set(key, origin);
    return origin;
  }

  /** Find the latest real execution without crossing a failed or unverifiable attempt. */
  function scanOrigin(target: StageReceipt): StageReceipt | undefined {
    if (
      freeze === null ||
      target.seq < floor ||
      (target.meta.verification_scope !== undefined && target.meta.verification_scope !== "full") ||
      !selection(target.sha).selected_stages.includes(target.result.stage)
    )
      return;
    if (!mount || mount.event_type !== "REPO_ATTACHED" || JSON.parse(mount.payload_json).base_sha !== base)
      return;
    if (!(chain ??= verify(ledger, task).ok)) return;
    const intervening: StageReceipt[] = [];
    for (const row of (rows ??= incrementalVerificationEvents(
      ledger.db,
      task,
      repo,
      branch,
      floor,
      before,
    ))) {
      if (row.seq >= target.seq) continue;
      const payload = JSON.parse(row.payload_json) as {
        source?: string;
        kind: string;
        status: string;
        meta?: FullVerificationMeta;
      };
      if (payload.source !== "tool" || row.actor !== "tool") {
        if (payload.kind === "verify" && (row.actor === "tool" || payload.source === "tool")) return;
        if (payload.kind !== "verify" && payload.source !== "manual") return;
        continue;
      }
      if (payload.kind !== "verify") return;
      const meta = currentVerificationMeta(payload.meta, task, freeze, true);
      if (!meta || meta.startup_failure || meta.failed_phase || !isOid(row.sha)) return;
      if (meta.verification_scope === "phase") {
        if (
          payload.status !== "pass" ||
          !Array.isArray(meta.stages) ||
          (Array.isArray(meta.stages) && meta.stages.some((result) => result?.stage === target.result.stage))
        )
          return;
        continue;
      }
      if (
        (meta.verification_scope !== undefined && meta.verification_scope !== "full") ||
        ["phase_id", "phase_start_seq", "requested_stages"].some((key) => Object.hasOwn(meta, key))
      )
        return;
      const expected = selection(row.sha);
      const expectation = {
        conditional: true,
        selection: expected,
        dependencies,
        failFast: settings.fail_fast,
      };
      const results = verificationStageResults(meta, expected.selected_stages, expectation);
      if (
        !results ||
        fullVerificationStatus(
          payload.status,
          meta,
          settings.stages,
          policy({ ...row, meta }).policy_sha256,
          undefined,
          {
            ...expectation,
            acceptsReuse: (result) => {
              if (result.stage === target.result.stage) return true;
              const origin = find({ seq: row.seq, sha: row.sha, meta, result });
              return (
                !!origin && result.reused_from_seq === origin.seq && result.reused_from_sha === origin.sha
              );
            },
          },
        ) !== "pass"
      )
        return;
      const result = results.find((stage) => stage.stage === target.result.stage);
      if (!result) {
        if (expected.skipped_stages.some((stage) => stage.id === target.result.stage)) continue;
        return;
      }
      const candidate = { seq: row.seq, sha: row.sha, meta, result };
      if (hasReuseReference(result)) {
        intervening.push(candidate);
        continue;
      }
      if (!compatible(candidate, target)) return;
      if (
        !intervening.every(
          (entry) =>
            entry.result.reused_from_seq === candidate.seq &&
            entry.result.reused_from_sha === candidate.sha &&
            compatible(candidate, entry),
        )
      )
        return;
      return candidate;
    }
  }

  return {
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
