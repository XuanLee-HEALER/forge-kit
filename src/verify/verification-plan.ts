import type { IsolatedTreeEntry } from "../git/pinned-tree";
import { checkMigration } from "../assets/managed-assets";
import { checkoutEnvironment, runGit, runProcess, withGitReadScope } from "../git/git";
import { Ledger } from "../ledger/store";
import { findWorkbenchRoot } from "../workbench/config";
import { missingVerificationStages } from "../workbench/instance";
import { effectiveStageTimeout } from "../workbench/instance-verification";
import { verificationPolicyProofs } from "../workflow/workflow-config";
import { incrementalDecisions, observeIncrementalInputs } from "./execution/incremental-verification";
import { verificationCommandPlan } from "./execution/verification-command-plan";
import { parseNarrowStages } from "./execution/verification-narrowing";
import { fullScope } from "./execution/verification-phase";
import { preflightVerification } from "./execution/verification-preflight";
import { observeFixtureDigests } from "./isolation/verification-fixtures";
import { isolatedTreeModes, snapshotCheckoutGitlinks } from "./isolation/verification-gitlinks";
import {
  candidateReuseKey,
  findReusableReceipt,
  matchesFullScopeWitness,
  reusePolicy,
} from "./receipts/verification-receipt-reuse";
import { verificationOutput } from "./verification-output";
import { redactSecrets } from "../shared/redact";
import {
  verificationConfiguration,
  verificationSnapshot,
  verificationPhase,
  verificationEnvironment,
  verificationManifest,
  verificationPreparationActions,
  verificationForbiddenPaths,
  verificationBaseEnvironment,
  checkPinnedVerificationDirectories,
  verificationMetadata,
  type VerifyOptions,
} from "./execution/verification-preparation";

type StaticResult = { ok: true } | { ok: false; reason: string };

import type { NonInheritedDiagnostic } from "../verification-contracts/receipt-types";

interface StagePlan extends Partial<NonInheritedDiagnostic> {
  id: string;
  decision: "run" | "skip" | "reuse" | "blocked_preflight";
  timeout_ms: number;
  reason?: string;
  invalidation_reason?: string;
  reused_from_seq?: number;
  reused_from_sha?: string;
  prior_pass_seq?: number;
  prior_pass_sha?: string;
}

function preflight(check: () => void, diagnostic: ReturnType<typeof verificationOutput>): StaticResult {
  try {
    check();
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: diagnostic.error(error).message };
  }
}

/** Read execution-equivalent decisions without opening a lease or constructing a verification run. */
function readPlan(root: string, ledger: Ledger, values: VerifyOptions) {
  let checkoutBlock: unknown;
  const snap = verificationSnapshot(root, ledger, values, (error) => {
    checkoutBlock = error;
  });
  if (!snap.freeze_seq) throw new Error("Freeze the confirmed specification before verification");
  const { config, settings } = verificationConfiguration(root, snap.repo, values.profile);
  if (!settings.stages.length) throw new Error(missingVerificationStages(snap.repo));
  const phaseBinding = verificationPhase(ledger, snap, config, settings.stages, values);
  const scope = phaseBinding ? undefined : fullScope(ledger, snap);
  const environment = verificationEnvironment(values, settings);
  const manifest = verificationManifest(root, snap, config, settings, environment, phaseBinding);
  const selected = manifest.receipt.selected_stages;
  const narrowRequests = parseNarrowStages(values.narrowStage ?? [], config, selected);
  const prepare = verificationPreparationActions(environment, settings);
  const diagnostic = verificationOutput({ cwd: root, repo: snap.repo });
  let fixtures: Record<string, string> | undefined;
  let isolatedTree: ReadonlyMap<string, IsolatedTreeEntry> | undefined;
  let inputs = preflight(() => {
    if (checkoutBlock) throw checkoutBlock;
    preflightVerification(root, snap, config, selected, prepare, values.fixtureEnv);
    if (values.fixtureEnv?.length) fixtures = observeFixtureDigests(values.fixtureEnv);
    if (environment === "isolated") isolatedTree = isolatedTreeModes(snap.dir, snap.head, runGit);
  }, diagnostic);
  const forbidden = preflight(() => {
    verificationForbiddenPaths(
      snap.dir,
      settings.forbidden_paths,
      environment === "isolated" ? { head: snap.head, tree: isolatedTree } : undefined,
    );
  }, diagnostic);

  const observation = {
    root,
    ledger,
    snap,
    profile: values.profile,
    environment,
    phaseBinding,
    narrowRequests,
    phase: "",
  };
  let decisions: ReturnType<typeof incrementalDecisions> = [];
  let whole: ReturnType<typeof findReusableReceipt>;
  const offline = Boolean(values.offline);
  if (inputs.ok && forbidden.ok)
    inputs = preflight(() => {
      const baseEnv = verificationBaseEnvironment(environment);
      const checkout = {
        dir: snap.dir,
        baseEnv,
        worktreeGitlinks:
          environment === "worktree" ? snapshotCheckoutGitlinks(snap.dir, snap.head, runGit) : undefined,
      };
      const proofs = verificationPolicyProofs(
        root,
        snap.repo,
        snap.head,
        config,
        environment,
        snap.dir,
        values.profile,
      );
      const meta = verificationMetadata({
        selection: manifest.receipt,
        fullScope: scope,
        phaseBinding,
        profile: values.profile,
        environment,
        offline,
        fixtureDigests: fixtures,
        policyDigest: proofs.policy_sha256,
      });
      if (isolatedTree)
        checkPinnedVerificationDirectories(root, snap, config, prepare, selected, isolatedTree);
      const execution = verificationCommandPlan(
        observation,
        config,
        checkout,
        environment,
        prepare,
        selected,
        offline,
        true,
        isolatedTree,
      );
      const stable = observeIncrementalInputs(observation, checkout, offline);
      decisions = incrementalDecisions(
        observation,
        config,
        selected,
        meta,
        stable,
        execution,
        values.noReuse,
        proofs,
      );
      if (phaseBinding || narrowRequests.size || !execution.keys || values.noReuse) return;
      const stageProofs = new Map(
        decisions.flatMap((decision) => (decision.proof ? [[decision.id, decision.proof] as const] : [])),
      );
      const reuseKey = candidateReuseKey(
        snap,
        manifest.receipt,
        proofs.policy_sha256,
        checkout,
        offline,
        fixtures ?? {},
        execution.keys,
      );
      whole = findReusableReceipt(
        ledger,
        snap,
        environment,
        settings.stages,
        reusePolicy(
          root,
          snap,
          config,
          settings.environment,
          environment,
          proofs.policy_sha256,
          values.profile,
        ),
        reuseKey,
        manifest.receipt,
        config,
        stageProofs,
        values.profile,
      );
      if (whole && scope && !matchesFullScopeWitness(ledger, snap, whole.seq, values.profile))
        whole = undefined;
    }, diagnostic);
  const stages: StagePlan[] = settings.stages.map((id) => {
    const stage = config.stages.get(id)!.value;
    const common = { id: redactSecrets(id), timeout_ms: effectiveStageTimeout(stage, settings) };
    if (!selected.includes(id))
      return { ...common, decision: "skip", reason: phaseBinding ? "not_requested" : "no_matching_changes" };
    if (!inputs.ok || !forbidden.ok) {
      const reason = !forbidden.ok ? forbidden.reason : !inputs.ok ? inputs.reason : "";
      return { ...common, decision: "blocked_preflight", reason };
    }
    const decision = decisions.find((value) => value.id === id);
    const candidate = decision && "candidate" in decision ? decision.candidate : undefined;
    const narrowing = narrowRequests.get(id);
    if (narrowing !== undefined)
      return {
        ...common,
        decision: "skip",
        reason: diagnostic.error(narrowing).message,
        invalidation_reason: values.noReuse ? "no_reuse_flag" : "explicit_narrowing",
        ...(candidate && {
          prior_pass_seq: candidate.reused_from_seq,
          prior_pass_sha: candidate.reused_from_sha,
        }),
      };
    const batched = whole?.results.find((result) => result.stage === id);
    if (batched && whole)
      return {
        ...common,
        decision: "reuse",
        reused_from_seq: batched.reused_from_seq ?? whole.seq,
        reused_from_sha: batched.reused_from_sha ?? snap.head,
      };
    if (candidate)
      return {
        ...common,
        decision: "reuse",
        reused_from_seq: candidate.reused_from_seq,
        reused_from_sha: candidate.reused_from_sha,
      };
    return {
      ...common,
      decision: "run",
      ...(decision?.non_inherited_reason && {
        non_inherited_reason: decision.non_inherited_reason,
        ...(decision.non_inherited_detail && { non_inherited_detail: decision.non_inherited_detail }),
      }),
      invalidation_reason: values.noReuse
        ? "no_reuse_flag"
        : stage.always
          ? "always_stage"
          : (decision?.invalidation_reason ?? "inputs_changed"),
    };
  });
  return {
    ok: inputs.ok && forbidden.ok,
    repo: redactSecrets(snap.repo),
    base_sha: manifest.receipt.base_sha,
    head_sha: snap.head,
    profile: values.profile === undefined ? null : redactSecrets(values.profile),
    inputs,
    forbidden_paths: forbidden,
    stages,
  };
}

/** Keep Git inspection offline and non-mutating alongside the readonly ledger. */
export function verifyPlanCli(values: VerifyOptions, forwarded?: string[]) {
  if (values.kind !== undefined || forwarded !== undefined || values.replace)
    throw new Error(
      "--plan requires configured verification stages and cannot be combined with --kind, a custom command or --replace",
    );
  if (values.mode !== undefined && values.mode !== "all")
    throw new Error("Use --mode all for configured verification stages");
  const root = findWorkbenchRoot(values.cwd);
  checkMigration(root);
  const ledger = new Ledger(root, { readonly: true });
  try {
    return withGitReadScope(
      {
        prepare: (dir, args, invocation) => {
          if (args[0] !== "status") return invocation;
          const configEnv = checkoutEnvironment();
          // Read only the effective excludes value, without enabling other Git
          // configuration during the restricted status inspection.
          for (const key of Object.keys(configEnv)) {
            if (/^GIT_(?:TRACE|REDIRECT_|TEST_)/.test(key) || key === "GIT_CONFIG") delete configEnv[key];
          }
          const excludes = runProcess(["git", "-C", dir, "config", "--path", "--get", "core.excludesFile"], {
            env: configEnv,
            timeoutMs: 10_000,
          });
          if (excludes.code === 1) return invocation;
          if (excludes.code !== 0) throw new Error("Cannot inspect effective Git excludes file");
          const path = excludes.stdout.replace(/\n$/, "");
          const argv = [...invocation.argv];
          argv.splice(argv.length - args.length, 0, "-c", "core.excludesFile=" + path);
          return { ...invocation, argv: argv as [string, ...string[]] };
        },
        run: (_dir, _args, invocation, timeoutMs, stdin) =>
          runProcess(invocation.argv, { env: invocation.env, timeoutMs, stdin }),
      },
      () => readPlan(root, ledger, values),
    );
  } catch (error) {
    throw verificationOutput({ cwd: root }).error(error);
  } finally {
    ledger.closeDb();
  }
}

/** Render the same sanitized plan used for JSON output. */
export function formatVerificationPlan(plan: ReturnType<typeof verifyPlanCli>) {
  return [
    "Verification plan",
    "Repository " + plan.repo + " · profile " + (plan.profile ?? "default"),
    "Base " + plan.base_sha + " · HEAD " + plan.head_sha,
    "inputs: " + (plan.inputs.ok ? "ok" : plan.inputs.reason),
    "forbidden_paths: " + (plan.forbidden_paths.ok ? "ok" : plan.forbidden_paths.reason),
    ...plan.stages.map(
      (stage) =>
        stage.id +
        ": " +
        stage.decision +
        " (timeout_ms=" +
        stage.timeout_ms +
        ")" +
        (stage.reused_from_seq !== undefined
          ? " from seq " + stage.reused_from_seq + " " + stage.reused_from_sha
          : "") +
        (stage.prior_pass_seq !== undefined
          ? " prior pass seq " + stage.prior_pass_seq + " " + stage.prior_pass_sha
          : "") +
        (stage.invalidation_reason ? " " + stage.invalidation_reason : "") +
        (stage.non_inherited_reason ? " " + stage.non_inherited_reason : "") +
        (stage.non_inherited_detail ? " (" + stage.non_inherited_detail + ")" : "") +
        (stage.reason ? " " + stage.reason : ""),
    ),
  ].join("\n");
}
