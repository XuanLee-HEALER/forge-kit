import { verify } from "../../ledger/base/chain-check";
import { verificationRetries } from "../../verification-contracts/verification-retries";
import {
  fullReceiptStillValid,
  incrementalReceiptVerifier,
} from "../../ledger/domain-queries/incremental-verification";
import { finalVerificationWitness } from "../../ledger/phase/verification-witness";
import { verificationReuseEvents } from "../../ledger/domain-queries/verification-reuse";
import {
  listWaivers,
  targetedTestReceipt,
  waivedStageTargetedReceipt,
  waiverReferenceValid,
} from "../../ledger/review/baseline-waivers";
import { recheckExecution, type executionSnapshot } from "../../ledger/delivery-checks/execution";
import type { TaskReadAccess } from "../../ledger/base/types";
import { withImmediateTx } from "../../ledger/base/transactions";
import { evidenceSource } from "../../ledger/base/types";
import {
  resolveVerificationForRepo,
  type VerificationEnvironment,
  type resolveInstance,
} from "../../workbench/instance";
import { verificationPolicy } from "../../workflow/workflow-config";
import {
  currentVerificationMeta,
  recordedVerificationSelection,
  fullVerificationStatus,
  type FullVerificationMeta,
  type VerificationStageResult,
} from "../../verification-contracts/verification-receipt";
import { verificationReuseKey } from "./verification-reuse";
import type { VerificationCheckout } from "../isolation/verification-checkout";
import type { VerificationSelection } from "../../verification-contracts/stage-selection";
import type { VerificationRun } from "../execution/verification-run";

/** Scan newest receipts first, stopping at tool failures that invalidate earlier reuse candidates. */
export function findReusableReceipt(
  ledger: TaskReadAccess,
  snap: ReturnType<typeof executionSnapshot>,
  environment: VerificationEnvironment,
  stages: string[],
  expectedPolicy: (environment?: string) => string | undefined,
  reuseKey: string,
  selection: VerificationSelection,
  config: ReturnType<typeof resolveInstance>,
  proofs: ReadonlyMap<
    string,
    Pick<VerificationStageResult, "incremental_policy_sha256" | "incremental_execution_sha256">
  >,
  profile?: string,
) {
  if (selection.selected_stages.some((id) => config.stages.get(id)?.value.always)) return;
  const waivers = listWaivers(ledger, { task: snap.task_id });
  const targeted = waivers.length ? targetedTestReceipt(ledger, snap, snap.floors.test) : undefined;
  const rows = verificationReuseEvents(
    ledger.db,
    snap.task_id,
    snap.repo,
    snap.branch,
    snap.head,
    Math.max((snap.freeze_seq ?? 0) + 1, snap.floors.lint, snap.floors.test),
  );
  for (const row of rows) {
    const receipt = JSON.parse(row.payload_json) as {
      kind: string;
      status: string;
      source?: string;
      meta?: FullVerificationMeta;
    };
    const source = evidenceSource(receipt, row.actor);
    if (receipt.kind !== "verify") {
      if (profile !== undefined) continue;
      if (source !== "manual") return undefined;
      continue;
    }
    if (row.actor !== "tool" || source !== "tool") continue;
    const meta = currentVerificationMeta(receipt.meta, snap.task_id, snap.freeze_seq, false, profile);
    if (!meta) continue;
    // The new selection must fully match the old receipt's actual coverage.
    // A historical narrowed run is not a whole-execution cache entry.
    if (meta.narrowed_stages?.length) return;
    const recorded = recordedVerificationSelection(meta);
    if (!recorded || JSON.stringify(recorded.selected_stages) !== JSON.stringify(selection.selected_stages))
      return;
    const expectedSelection =
      meta.selection_version === undefined ? { ...selection, selection_version: undefined } : selection;
    const sameExecution = meta.environment === environment && meta.reuse_key === reuseKey;
    let fingerprintsUsed = false;
    const status = fullVerificationStatus(
      receipt.status,
      meta,
      stages,
      expectedPolicy(meta.environment),
      (result) => {
        const waiver = waiverReferenceValid(waivers, snap, result, row.seq, meta);
        if (waiver && "failure_fingerprint" in waiver) fingerprintsUsed = true;
        return (
          !!waiver &&
          waivedStageTargetedReceipt(ledger, waiver, snap, result, row.seq, snap.floors.test, targeted) !==
            undefined
        );
      },
      {
        conditional: true,
        retries: verificationRetries(config.stages),
        dependencies: new Map([...config.stages].map(([id, stage]) => [id, stage.value.depends_on ?? []])),
        selection: expectedSelection,
        failFast: resolveVerificationForRepo(config, snap.repo, profile).fail_fast,
        acceptsReuse: incrementalReceiptVerifier(
          ledger,
          {
            task: snap.task_id,
            repo: snap.repo,
            branch: snap.branch,
            base: snap.base,
            head: snap.head,
            dir: snap.dir,
            freeze: snap.freeze_seq,
            floors: snap.floors,
            before: row.seq,
            config,
            profile,
          },
          meta,
        ),
      },
    );
    if (status === "fail") return undefined;
    // A waived failure can change under the same HEAD and policy. Run the
    // candidate again to collect its current fingerprint before accepting it.
    if (status === "pass" && sameExecution) {
      if (
        fingerprintsUsed ||
        !Array.isArray(meta.stages) ||
        meta.stages.some((result) => {
          const proof = proofs.get(result.stage);
          return (
            !proof ||
            !proof.incremental_execution_sha256 ||
            !proof.incremental_policy_sha256 ||
            result.incremental_execution_sha256 !== proof.incremental_execution_sha256 ||
            result.incremental_policy_sha256 !== proof.incremental_policy_sha256
          );
        }) ||
        !verify(ledger, snap.task_id).ok ||
        !fullReceiptStillValid(
          ledger,
          {
            task: snap.task_id,
            repo: snap.repo,
            branch: snap.branch,
            base: snap.base,
            head: snap.head,
            dir: snap.dir,
            freeze: snap.freeze_seq,
            floors: snap.floors,
            before: Number.MAX_SAFE_INTEGER,
            config,
            profile,
          },
          row.seq,
          selection.selected_stages,
        )
      )
        return;
      return { seq: row.seq, results: meta.stages };
    }
  }
}

/** Use the same candidate and checkout observations for planning and execution reuse keys. */
export function candidateReuseKey(
  snap: ReturnType<typeof executionSnapshot>,
  selection: VerificationSelection,
  policyDigest: string,
  checkout: Pick<VerificationCheckout, "dir" | "worktreeGitlinks">,
  offline: boolean,
  fixtures: Record<string, string>,
  executionKeys?: unknown[],
) {
  return verificationReuseKey(
    policyDigest,
    { repo: snap.repo, base: selection.base_sha, head: snap.head, sha256: selection.changed_files_sha256 },
    offline,
    fixtures,
    checkout.worktreeGitlinks && { checkout: checkout.dir, gitlinks: checkout.worktreeGitlinks },
    executionKeys,
  );
}

/** Resolve policy fingerprints lazily, retaining the observed proof for the actual environment. */
export function reusePolicy(
  root: string,
  snap: ReturnType<typeof executionSnapshot>,
  config: ReturnType<typeof resolveInstance>,
  configuredEnvironment: VerificationEnvironment,
  actualEnvironment: VerificationEnvironment,
  policyDigest: string,
  profile?: string,
) {
  const policies = new Map<VerificationEnvironment, string>([[actualEnvironment, policyDigest]]);
  return (candidate?: string) => {
    if (candidate !== "isolated" && candidate !== configuredEnvironment) return undefined;
    if (!policies.has(candidate))
      policies.set(
        candidate,
        verificationPolicy(root, snap.repo, snap.head, config, candidate, snap.dir, profile),
      );
    return policies.get(candidate);
  };
}

/** The final phase witness must still identify the whole reusable receipt. */
export function matchesFullScopeWitness(
  ledger: TaskReadAccess,
  snap: ReturnType<typeof executionSnapshot>,
  seq: number,
  profile?: string,
) {
  const attachment = ledger
    .getTaskRepos(snap.task_id)
    .find((row) => row.repo === snap.repo && row.branch === snap.branch);
  return (
    !!attachment &&
    finalVerificationWitness(
      ledger,
      snap.task_id,
      attachment,
      snap.dir,
      snap.head,
      snap.freeze_seq,
      profile,
    ) === seq
  );
}

/** Bind the invocation to a reuse key and accept a receipt only after the live inputs are rechecked. */
export function reuseVerification(
  run: VerificationRun,
  config: ReturnType<typeof resolveInstance>,
  configuredEnvironment: VerificationEnvironment,
  actualEnvironment: VerificationEnvironment,
  stages: string[],
  policyDigest: string,
  checkout: VerificationCheckout,
  offline: boolean,
  noReuse = false,
) {
  const { root, snap, schedule, fixtures, selection } = run;
  if (!selection) return;
  const ledger = run.ledger;
  run.phase = "receipt reuse";
  const expectedPolicy = reusePolicy(
    root,
    snap,
    config,
    configuredEnvironment,
    actualEnvironment,
    policyDigest,
    run.profile,
  );
  const currentReuseKey = () =>
    candidateReuseKey(
      snap,
      selection,
      policyDigest,
      checkout,
      offline,
      fixtures?.digests ?? {},
      run.execution!.keys,
    );
  const candidateKey = currentReuseKey();
  run.reuseKey = candidateKey;
  const recheckReuseKey = () => {
    if (currentReuseKey() !== candidateKey)
      throw new Error("Verification reuse inputs changed during verification");
  };
  run.recheckReuseKey = recheckReuseKey;
  if (noReuse) return;
  const receipt = ledger.db
    .transaction(() => {
      schedule?.checkpoint();
      const candidate = findReusableReceipt(
        ledger,
        snap,
        actualEnvironment,
        stages,
        expectedPolicy,
        candidateKey,
        selection,
        config,
        run.incrementalProofs,
        run.profile,
      );
      if (!candidate) return;
      if (run.fullScope && !matchesFullScopeWitness(ledger, snap, candidate.seq, run.profile)) return;
      fixtures?.verify();
      run.checkForbiddenPaths?.();
      run.recheckCheckout?.();
      recheckExecution(ledger, snap);
      run.recheckPolicy();
      run.execution?.recheck();
      run.recheckManifest();
      run.recheckIncrementalInputs?.();
      recheckReuseKey();
      return candidate;
    })
    .deferred();
  if (receipt) {
    withImmediateTx(ledger.db, () => schedule?.complete());
    return {
      ok: true,
      reused: true,
      receipt_seq: receipt.seq,
      task_id: snap.task_id,
      head: snap.head,
      results: receipt.results.map(({ non_inherited_reason, non_inherited_detail, ...result }) => ({
        ...result,
        duration_ms: 0,
      })),
      ...(run.profile !== undefined && { verification_profile: run.profile }),
    };
  }
}
