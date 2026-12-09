import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { canonicalRepoPath, loadShipPolicy } from "../workbench/config";
import { isOid } from "../git/git";
import { resolveVerificationForRepo, type VerificationEnvironment } from "../workbench/instance";
import {
  currentVerificationMeta,
  fullVerificationStatus,
  type FullVerificationMeta,
} from "../verify/verification-receipt";
import { installedInstance, verificationPolicy } from "../workbench/workflow-config";
import {
  listWaivers,
  targetedTestReceipt,
  waivedStageTargetedReceipt,
  waiverForEvidence,
  waiverReferenceValid,
  type WaiverReceipt,
} from "./baseline-waivers";
import type { TaskReader } from "./queries";
import { deploymentStages } from "./release-inspection";
import { checkReviewReadiness } from "./review-readiness";
import { getSpecState } from "./spec";
import {
  evidenceSource,
  EXECUTABLE_EVIDENCE,
  isRolloutEndpoint,
  usesV05,
  type EvidenceSource,
} from "./types";

export interface ReadinessParams {
  task_id: string;
  repo: string;
  head_sha: string;
  branch?: string;
  checkoutDir?: string;
  checkEndpoint?: boolean;
  requireDeploymentCi?: boolean;
}

type EvidenceResult = { seq: number; status: "pass" | "fail" };
const shellQuote = (value: string) =>
  /^[A-Za-z0-9._/-]+$/.test(value) ? value : "'" + value.replaceAll("'", "'\\''") + "'";
const shellOption = (name: string, value: string) =>
  name + (value.startsWith("-") ? "=" : " ") + shellQuote(value);

export interface RequiredEvidenceResult {
  repo: string;
  branch: string | null;
  head: string;
  kind: string;
  status: "pass" | "missing" | "fail" | "waived";
  receipt_seq?: number;
  receipt_status?: EvidenceResult["status"];
  waiver_id?: string;
}

export function requiresProductionCi(root: string, endpoint: string) {
  return (
    endpoint === "prod" &&
    existsSync(join(root, ".workbench/ship-policy.yaml")) &&
    loadShipPolicy(root).policy.require_ci_green_for_prod
  );
}

type Task = NonNullable<ReturnType<TaskReader["getTask"]>>;
type Gaps = { missing: string[]; hasExplicitFailure: boolean };
type Context = ReturnType<typeof readinessContext>;
type Payload = {
  source?: EvidenceSource;
  kind?: string;
  status?: string;
  meta?: FullVerificationMeta & {
    stage_receipts?: {
      stage: string;
      state: string;
      endpoint: string;
      versions: { repo: string; head: string }[];
    }[];
    pr_head_oid?: string;
    state?: string;
    base_branch?: string;
    target_oid?: string;
    pr_url?: string;
    delivery_endpoint?: string;
  };
};
type BranchEvidence = {
  checks: Map<string, string>;
  baselineWaivers?: WaiverReceipt[];
  needsTargetedTest?: boolean;
  unexecutedStages?: string[];
  endpoint?: string;
};

function checkBlockers(ledger: TaskReader, params: ReadinessParams, result: Gaps) {
  const openBlockers = ledger.getTaskBlockers(params.task_id).filter((b) => b.status === "OPEN");
  if (openBlockers.length > 0) {
    result.missing.push(
      `${openBlockers.length} open blocker(s): ${openBlockers.map((b) => b.blocker_id).join(", ")}`,
    );
  }
}

function readinessContext(ledger: TaskReader, params: ReadinessParams, task: Task, closing: boolean) {
  const currentWorkflow = usesV05(ledger, params.task_id);
  const instance = installedInstance(ledger.workbenchRoot);
  const config = currentWorkflow ? instance : undefined;
  // Standalone historical ledgers retain their original verification contract.
  const requireFullVerification = currentWorkflow || instance !== undefined;
  const verification = instance && resolveVerificationForRepo(instance, params.repo);
  const rolloutStages =
    currentWorkflow && isRolloutEndpoint(task.endpoint) ? deploymentStages(config, task.endpoint) : [];
  const repoAttachments = ledger.getTaskRepos(params.task_id).filter((r) => r.repo === params.repo);
  const attachments = repoAttachments.filter((r) =>
    params.branch
      ? r.branch === params.branch
      : repoAttachments.length === 1 || r.head_sha === params.head_sha,
  );
  const registeredTree = attachments.length === 1 ? attachments[0].worktree : undefined;
  const policyCheckout =
    params.checkoutDir ?? (registeredTree && existsSync(registeredTree) ? registeredTree : undefined);
  const policies = new Map<VerificationEnvironment, string | undefined>();
  function expectedPolicy(environment: string | undefined) {
    if (
      !instance ||
      !verification?.stages.length ||
      (environment !== "isolated" && environment !== verification.environment)
    )
      return undefined;
    if (!policies.has(environment)) {
      try {
        policies.set(
          environment,
          verificationPolicy(
            ledger.workbenchRoot,
            params.repo,
            params.head_sha,
            instance,
            environment,
            policyCheckout,
          ),
        );
      } catch {
        // The current inputs cannot attest a previous receipt.
        policies.set(environment, undefined);
      }
    }
    return policies.get(environment);
  }
  const specState = getSpecState(ledger, params.task_id, { delivery: params, closing });
  const waiverBinding = attachments.length === 1 && {
    task_id: params.task_id,
    repo: params.repo,
    head: params.head_sha,
    branch: attachments[0].branch,
    freeze_seq: specState.freeze_seq,
  };
  const requiredKinds = new Set(verification?.required_evidence ?? []);
  let waivers: ReturnType<typeof listWaivers> | undefined;
  let targeted: number | undefined;
  function getWaivers(forVerification = false) {
    if (!waivers) {
      waivers = listWaivers(ledger, { task: params.task_id });
      if (forVerification && waiverBinding && waivers.length)
        targeted = targetedTestReceipt(ledger, waiverBinding, specState.evidence_floor_seq.test);
    }
    return waivers;
  }
  return {
    ledger,
    params,
    task,
    currentWorkflow,
    instance,
    config,
    attachments,
    policyCheckout,
    verification,
    requireFullVerification,
    rolloutStages,
    specState,
    floors: specState.evidence_floor_seq,
    waiverBinding,
    requiredKinds,
    expectedPolicy,
    getWaivers,
    get targeted() {
      return targeted;
    },
  };
}

function checkSpecification({ specState, requireFullVerification, params }: Context, result: Gaps) {
  if (requireFullVerification && specState.state === "NONE")
    result.missing.push("A confirmed frozen specification is required for delivery");
  if (specState.drifted_locked_tests.length) {
    result.hasExplicitFailure = true;
    result.missing.push(
      "冻结测试文件发生漂移 (" +
        specState.drifted_locked_tests.join(", ") +
        ")，请恢复测试文件或执行 forge ledger amend " +
        params.task_id +
        " --scope test_spec --reason <原因> 后重新运行 forge ledger freeze " +
        params.task_id,
    );
  }
  if (specState.state === "AMENDED") {
    result.missing.push(
      `spec is in AMENDED state (scope=${specState.amend_scope ?? "unknown"}); finish revisions and run \`forge ledger freeze ${params.task_id}\` before delivery`,
    );
  } else if (specState.state === "FROZEN" && specState.drifted_files.length > 0) {
    result.hasExplicitFailure = true;
    result.missing.push(
      `frozen spec drifted on disk (${specState.drifted_files.join(", ")}); restore files or run \`forge ledger amend ${params.task_id} --scope ... --reason "..."\` then re-freeze`,
    );
  }
}

function readEvents({ ledger, params }: Context) {
  return ledger.db
    .query(
      `SELECT seq, actor, repo, branch, sha, event_type, payload_json FROM events
       WHERE task_id = ? AND canonical_repo(repo) = canonical_repo(?)
         AND (event_type IN ('REPO_ATTACHED','REPO_DETACHED') OR (event_type='EVIDENCE_CAPTURED' AND sha=?))
       ORDER BY seq ASC`,
    )
    .all(params.task_id, params.repo, params.head_sha) as Array<{
    seq: number;
    event_type: string;
    repo: string | null;
    branch: string | null;
    sha: string | null;
    actor: string;
    payload_json: string;
  }>;
}
type ReceiptEvent = ReturnType<typeof readEvents>[number];

function recordVerification(ctx: Context, p: Payload, ev: ReceiptEvent, evidence: BranchEvidence) {
  const {
    requireFullVerification,
    params,
    specState,
    floors,
    verification,
    expectedPolicy,
    waiverBinding,
    ledger,
  } = ctx;
  if (
    requireFullVerification &&
    p.status &&
    p.kind === "verify" &&
    ev.actor === "tool" &&
    evidenceSource(p, ev.actor) === "tool" &&
    ev.seq >= Math.max(floors.lint, floors.test, (specState.freeze_seq ?? 0) + 1)
  ) {
    const meta = currentVerificationMeta(p.meta, params.task_id, specState.freeze_seq);
    if (meta) {
      const references: WaiverReceipt[] = [];
      let needsTargetedTest = false;
      const status = fullVerificationStatus(
        p.status,
        meta,
        verification?.stages ?? [],
        expectedPolicy(meta.environment),
        (result) => {
          if (!waiverBinding || ev.branch !== waiverBinding.branch) return false;
          const waivers = ctx.getWaivers(true);
          const waiver = waiverReferenceValid(waivers, waiverBinding, result, ev.seq, meta);
          if (!waiver) return false;
          const targetedSeq = waivedStageTargetedReceipt(
            ledger,
            waiver,
            waiverBinding,
            result,
            ev.seq,
            floors.test,
            ctx.targeted,
          );
          if (targetedSeq === undefined) {
            needsTargetedTest = true;
            return false;
          }
          references.push({
            repo: params.repo,
            head: params.head_sha,
            stage_id: result.stage,
            waiver_id: waiver.waiver_id,
            verification_seq: ev.seq,
            targeted_seq: targetedSeq,
          });
          return true;
        },
      );
      if (status === "fail") {
        evidence.checks.set("verify", "fail");
        evidence.baselineWaivers = undefined;
        evidence.needsTargetedTest = needsTargetedTest;
        const executed = new Set(
          Array.isArray(meta.stages) ? meta.stages.map((result) => result?.stage) : [],
        );
        evidence.unexecutedStages = verification?.stages.filter((stage) => !executed.has(stage));
      }
      if (status === "pass" && waiverBinding && ev.branch === waiverBinding.branch) {
        evidence.checks.set("verify", "pass");
        evidence.baselineWaivers = references;
        evidence.needsTargetedTest = false;
        evidence.unexecutedStages = undefined;
      }
    }
  }
}

function recordEndpoint(
  { task, attachments, rolloutStages, currentWorkflow, config, params, floors }: Context,
  p: Payload,
  ev: ReceiptEvent,
  evidence: BranchEvidence,
) {
  if (
    (task.endpoint === "pr" &&
      p.kind === "pr" &&
      attachments.length === 1 &&
      ev.branch === attachments[0].branch) ||
    (task.endpoint === "fat" &&
      !rolloutStages.length &&
      (p.kind === "fat" || (p.kind === "hurl" && evidenceSource(p, ev.actor) === "hook"))) ||
    (isRolloutEndpoint(task.endpoint) &&
      p.kind === "prod" &&
      (task.endpoint === "prod" ||
        (evidenceSource(p, ev.actor) === "tool" && p.meta?.delivery_endpoint === task.endpoint)))
  ) {
    if (
      currentWorkflow &&
      p.kind === "prod" &&
      p.status === "pass" &&
      task.endpoint !== "prod" &&
      config?.delivery.value.endpoint !== task.endpoint
    )
      return;
    if (
      p.kind === "prod" &&
      p.status === "pass" &&
      rolloutStages.length &&
      (evidenceSource(p, ev.actor) !== "tool" ||
        p.meta?.delivery_endpoint !== task.endpoint ||
        !rolloutStages.every((id) =>
          p.meta?.stage_receipts?.some(
            (receipt) =>
              receipt.stage === id &&
              receipt.state === "completed" &&
              receipt.endpoint === task.endpoint &&
              receipt.versions.some(
                (version) => version.repo === params.repo && version.head === params.head_sha,
              ),
          ),
        ))
    )
      return;
    if (p.kind === "pr" && p.status === "pass" && (p.meta?.pr_head_oid !== params.head_sha || !p.meta.pr_url))
      return;
    if (currentWorkflow && p.kind === "pr" && p.status === "pass") {
      if (evidenceSource(p, ev.actor) !== "tool") return;
      if (p.meta?.state !== "MERGED" || p.meta.base_branch !== "main" || !isOid(p.meta.target_oid ?? "")) {
        evidence.endpoint = undefined;
        return;
      }
    }
    const endpointFloor = task.endpoint === "fat" && !rolloutStages.length ? floors.fat : 0;
    if (ev.seq >= endpointFloor && (p.status === "pass" || p.status === "fail")) {
      evidence.endpoint = p.status;
    }
  }
}

function collectEvidence(ctx: Context) {
  const { params, ledger, requiredKinds, waiverBinding, floors, specState } = ctx;
  const requiredRepoPath = resolve(ledger.workbenchRoot, params.repo);
  const latestRequired = new Map<string, EvidenceResult>();
  const byBranch = new Map<string | null, BranchEvidence>();
  const attachedAtEvent = new Set<string>();
  for (const ev of readEvents(ctx)) {
    if (ev.event_type === "REPO_ATTACHED" || ev.event_type === "REPO_DETACHED") {
      if (ev.branch) {
        if (ev.event_type === "REPO_ATTACHED") attachedAtEvent.add(ev.branch);
        else attachedAtEvent.delete(ev.branch);
      }
      continue;
    }
    const branch =
      ev.branch ?? (attachedAtEvent.size === 1 ? (attachedAtEvent.keys().next().value ?? null) : null);
    if (params.branch && branch && branch !== params.branch) continue;
    let evidence = byBranch.get(branch);
    if (!evidence) {
      evidence = { checks: new Map() };
      byBranch.set(branch, evidence);
    }
    try {
      const p = JSON.parse(ev.payload_json) as Payload;
      if (!p.kind || !p.status) continue;
      if (EXECUTABLE_EVIDENCE.has(p.kind) && evidenceSource(p, ev.actor) === "manual") continue;
      // Legacy evidence may store a repo alias. Its current symlink target cannot attest the candidate.
      if (
        requiredKinds.has(p.kind) &&
        ev.repo &&
        resolve(ledger.workbenchRoot, ev.repo) === requiredRepoPath &&
        waiverBinding &&
        ev.branch === waiverBinding.branch &&
        (p.kind === "fat"
          ? ev.seq >= floors.fat
          : specState.freeze_seq !== null && ev.seq > specState.freeze_seq) &&
        (p.status === "pass" || p.status === "fail")
      ) {
        latestRequired.set(p.kind, { seq: ev.seq, status: p.status });
      }
      recordVerification(ctx, p, ev, evidence);
      if (p.kind === "lint") {
        if (ev.seq >= floors.lint) evidence.checks.set("lint", p.status);
      } else if (p.kind === "test" || p.kind === "build") {
        if (ev.seq >= floors.test) evidence.checks.set(p.kind, p.status);
      } else if (p.kind === "hurl") {
        if (ev.seq >= floors.test) evidence.checks.set("hurl", p.status);
      }
      recordEndpoint(ctx, p, ev, evidence);
    } catch {
      // Ignore malformed payload
    }
  }

  return { byBranch, latestRequired };
}

function summarizeBranches(
  byBranch: Map<string | null, BranchEvidence>,
  attachments: Context["attachments"],
) {
  // A detached merge must honor failures at its own SHA before trying a verified parent.
  // Positive evidence is credited only to the selected attachment or its unambiguous legacy receipts.
  const failedKinds = new Set<string>();
  const latestByKind = new Map<string, string>();
  let latestEndpointStatus: string | undefined;
  for (const [branch, evidence] of byBranch) {
    const eligible = attachments.length === 1 && branch === attachments[0].branch;
    for (const [kind, status] of evidence.checks) {
      if (status === "fail") failedKinds.add(kind);
      if (eligible && status === "pass") latestByKind.set(kind, status);
    }
    if (evidence.endpoint === "fail" || (eligible && latestEndpointStatus !== "fail" && evidence.endpoint)) {
      latestEndpointStatus = evidence.endpoint;
    }
  }
  const hasPassingVerify = [...latestByKind.values()].some((st) => st === "pass");
  const hasPassingExecVerify = ["test", "build", "hurl"].some((kind) => latestByKind.get(kind) === "pass");
  const hasFullReceipt = latestByKind.get("verify") === "pass";

  return {
    failedKinds,
    latestByKind,
    latestEndpointStatus,
    hasPassingVerify,
    hasPassingExecVerify,
    hasFullReceipt,
  };
}
type Summary = ReturnType<typeof summarizeBranches>;

function checkVerification(
  { task, params, requireFullVerification, waiverBinding }: Context,
  byBranch: Map<string | null, BranchEvidence>,
  summary: Summary,
  result: Gaps,
) {
  const { failedKinds, latestByKind, hasPassingVerify, hasPassingExecVerify, hasFullReceipt } = summary;
  if (failedKinds.size > 0) {
    result.hasExplicitFailure = true;
    result.missing.push(
      `latest ${[...failedKinds].join("/")} failed for ${params.repo}@${params.head_sha.slice(0, 8)}`,
    );
  }
  if (requireFullVerification) {
    if (!hasFullReceipt) {
      result.missing.push(
        `Missing completed verification for the configured environment and stages; run forge verify --task ${params.task_id} --repo ${Bun.$.escape(params.repo)}`,
      );
      const evidence = waiverBinding && byBranch.get(waiverBinding.branch);
      if (evidence && evidence.unexecutedStages?.length)
        result.missing.push(
          "Required verification stages not executed: " + evidence.unexecutedStages.join(", "),
        );
      if (evidence && evidence.needsTargetedTest)
        result.missing.push(
          `Baseline waiver requires a passing targeted test; run forge verify --task ${params.task_id} --repo ${Bun.$.escape(params.repo)} --kind test -- <command>`,
        );
    }
  } else if (failedKinds.size === 0 && task.verification_depth === "full") {
    if (latestByKind.get("lint") !== "pass") {
      result.missing.push(
        `full verification requires passing static check (lint) evidence for ${params.repo}@${params.head_sha.slice(0, 8)}`,
      );
    }
    if (!hasPassingExecVerify) {
      result.missing.push(
        `no passing build/test/hurl evidence recorded for ${params.repo}@${params.head_sha.slice(0, 8)}`,
      );
    }
  } else if (failedKinds.size === 0 && !hasPassingVerify) {
    result.missing.push(
      `no passing build/test/lint/hurl evidence recorded for ${params.repo}@${params.head_sha.slice(0, 8)}`,
    );
  }
}

function checkDeploymentCi(
  { params, requireFullVerification }: Context,
  { latestByKind, hasFullReceipt }: Summary,
  result: Gaps,
) {
  if (params.requireDeploymentCi) {
    if (requireFullVerification && !hasFullReceipt)
      result.missing.push(
        "Production CI requires passing configured verification for " + params.repo + "@" + params.head_sha,
      );
    if (
      !requireFullVerification &&
      !(
        latestByKind.get("lint") === "pass" &&
        (latestByKind.get("test") === "pass" || latestByKind.get("hurl") === "pass")
      )
    )
      result.missing.push(
        "Production CI requires passing configured verification or static and executed test receipts for " +
          params.repo +
          "@" +
          params.head_sha,
      );
  }
}

function checkRequiredEvidence(
  { params, requiredKinds, waiverBinding, specState, getWaivers }: Context,
  latestRequired: Map<string, EvidenceResult>,
  result: Gaps,
) {
  const required_evidence: RequiredEvidenceResult[] = [];
  for (const kind of requiredKinds) {
    const receipt = latestRequired.get(kind);
    const branch = waiverBinding ? waiverBinding.branch : null;
    const waiver =
      receipt?.status !== "pass" &&
      waiverBinding &&
      specState.state === "FROZEN" &&
      waiverForEvidence(getWaivers(), waiverBinding, kind);
    const status = waiver ? "waived" : (receipt?.status ?? "missing");
    required_evidence.push({
      repo: params.repo,
      branch,
      head: params.head_sha,
      kind,
      status,
      ...(receipt && { receipt_seq: receipt.seq, receipt_status: receipt.status }),
      ...(waiver && { waiver_id: waiver.waiver_id }),
    });
    if (status === "missing" || status === "fail") {
      result.hasExplicitFailure ||= status === "fail";
      const gap =
        status === "fail"
          ? `Latest required evidence "${kind}" failed`
          : `Missing required evidence "${kind}"`;
      const hint = branch
        ? `; run forge ledger record ${shellQuote(params.task_id)} ${shellOption("--repo", params.repo)} ${shellOption("--branch", branch)} --sha ${shellQuote(params.head_sha)} --kind ${shellQuote(kind)} --status pass --summary '<验收结果>'`
        : "; specify one attached branch";
      result.missing.push(`${gap} for ${params.repo}@${params.head_sha}${hint}`);
    }
  }

  return required_evidence;
}

function checkEndpoint(
  { params, task, currentWorkflow, attachments }: Context,
  latestEndpointStatus: string | undefined,
  result: Gaps,
) {
  if (
    params.checkEndpoint &&
    (task.endpoint === "pr" || task.endpoint === "fat" || isRolloutEndpoint(task.endpoint))
  ) {
    const syncPr = `forge ledger pr-sync ${params.task_id} --repo ${params.repo}`;
    const prHint =
      task.endpoint !== "pr"
        ? ""
        : currentWorkflow
          ? `; after the PR is merged into remote main, run ${syncPr} --branch ${attachments.length === 1 ? Bun.$.escape(attachments[0].branch) : "<attached-branch>"} --pr <number-or-url> to verify the merged revision. After local branch deletion, the recorded head must remain reachable from the origin feature or default-branch tracking ref`
          : `; run ${syncPr} to verify the remote PR head`;
    if (latestEndpointStatus === "fail") {
      result.hasExplicitFailure = true;
      result.missing.push(
        `latest ${task.endpoint} delivery verification failed for ${params.repo}@${params.head_sha.slice(0, 8)}` +
          (currentWorkflow ? prHint : ""),
      );
    } else if (latestEndpointStatus !== "pass") {
      result.missing.push(
        `endpoint "${task.endpoint}" requires recorded ${task.endpoint} delivery evidence for ${params.repo}@${params.head_sha.slice(0, 8)}` +
          prHint,
      );
    }
  }
}

export function checkReadiness(ledger: TaskReader, params: ReadinessParams, closing: boolean) {
  const task = ledger.getTask(params.task_id);
  if (!task) {
    return {
      ready: false,
      missing: [`Task ${params.task_id} not found`],
      hasExplicitFailure: false,
      recordedReviewRoles: [],
      required_review_roles: undefined,
      baseline_waivers: [] as WaiverReceipt[],
      required_evidence: [] as RequiredEvidenceResult[],
    };
  }

  const result: Gaps = { missing: [], hasExplicitFailure: false };
  checkBlockers(ledger, params, result);
  params = { ...params, repo: canonicalRepoPath(ledger.workbenchRoot, params.repo) };
  const ctx = readinessContext(ledger, params, task, closing);
  const { attachments, specState, instance, policyCheckout, waiverBinding } = ctx;
  checkSpecification(ctx, result);
  const review =
    attachments.length === 1
      ? checkReviewReadiness(
          ledger,
          attachments[0],
          params.head_sha,
          specState,
          task.verification_depth,
          instance?.review?.value,
          policyCheckout,
        )
      : {
          roles: [],
          requiredRoles: undefined,
          failed: false,
          missing: "Specify one attached branch to verify delivery evidence",
        };
  const { byBranch, latestRequired } = collectEvidence(ctx);
  const summary = summarizeBranches(byBranch, attachments);
  checkVerification(ctx, byBranch, summary, result);
  checkDeploymentCi(ctx, summary, result);
  if (review.missing) result.missing.push(review.missing);
  result.hasExplicitFailure ||= review.failed;
  const required_evidence = checkRequiredEvidence(ctx, latestRequired, result);
  checkEndpoint(ctx, summary.latestEndpointStatus, result);
  const { missing, hasExplicitFailure } = result;
  return {
    ready: missing.length === 0,
    missing,
    hasExplicitFailure,
    recordedReviewRoles: review.roles,
    required_review_roles: review.requiredRoles,
    baseline_waivers:
      missing.length === 0 && waiverBinding
        ? (byBranch.get(waiverBinding.branch)?.baselineWaivers ?? [])
        : [],
    required_evidence,
  };
}
