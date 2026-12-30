import { verificationRetries } from "../../verification-contracts/verification-retries";
import {
  fullReceiptStillValid,
  incrementalReceiptVerifier,
  incrementalNarrowingVerifier,
} from "../domain-queries/incremental-verification";
import type { VerificationEnvironment } from "../../workbench/instance";
import { verificationPolicy } from "../../workflow/workflow-config";
import {
  hasConditionalVerificationStages,
  type VerificationSelection,
} from "../../verification-contracts/stage-selection";
import { verificationSelection } from "../../verification-runtime/execution/verification-selection";
import {
  completedVerificationStages,
  currentVerificationMeta,
  fullVerificationStatus,
  hasVerificationSelection,
  verificationReceiptStages,
  type FullVerificationMeta,
} from "../../verification-contracts/verification-receipt";
import {
  isPhaseVerificationReceipt,
  manualEvidenceStatus,
  requiredEvidenceStatus,
} from "./readiness-evidence";
import type { Context } from "./readiness-context";
import { evidenceSource, EXECUTABLE_EVIDENCE, type EventRecord } from "../base/types";
import {
  listWaivers,
  targetedTestReceipt,
  waivedStageTargetedReceipt,
  waiverReferenceValid,
} from "../review-facts/baseline-waivers-read";
import type { AdvancePolicy } from "../advancement-facts/projection";

type ReceiptPayload = {
  kind?: string;
  status?: string;
  source?: unknown;
  summary?: string;
  meta?: FullVerificationMeta & {
    delivery_endpoint?: string;
    stage_receipts?: unknown;
    runbook_id?: unknown;
    action_id?: unknown;
    waiver_id?: unknown;
  };
};

const deliveryKinds = new Set([
  "approval",
  "approve",
  "commit",
  "deploy",
  "merge",
  "note",
  "pr",
  "prod",
  "push",
  "review",
  "review_selection",
  "rollout",
  "ship",
  "waiver",
]);

/** Parse old event JSON without granting malformed records any evidence authority. */
export function eventPayload<T extends object>(event: EventRecord): Partial<T> {
  try {
    const value: unknown = JSON.parse(event.payload_json);
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Partial<T>) : {};
  } catch {
    return {};
  }
}

export type ReceiptRuleContext = Pick<
  Context,
  "instance" | "verification" | "floors" | "params" | "requiredKinds"
> & {
  ledger: import("../base/types").TaskReadAccess;
  specState: Pick<
    Context["specState"],
    "task_id" | "state" | "freeze_seq" | "drift_detected" | "evidence_floor_seq" | "review_floor_seq"
  >;
};

/** Bind evidence rules to the supplied live or historical freeze and mount. */
export function receiptRules(
  ctx: ReceiptRuleContext,
  dir: string,
  attachmentFloor: number,
  base: string | null,
) {
  const { instance, verification, specState, floors, params, requiredKinds, ledger } = ctx;
  const freeze = specState.freeze_seq ?? 0;
  const non_advanceable_globs = verification?.non_advanceable_globs ?? [];
  const policies = new Map<string, string>();
  const choices = new Map<string, VerificationSelection | undefined>();
  const conditional = !!(
    instance &&
    verification &&
    hasConditionalVerificationStages(instance, verification.stages)
  );

  /** Admit a source only when its selection is bound to the original base and head. */
  function selectionAt(head: string, meta: FullVerificationMeta) {
    const version = meta.selection_version === 2 ? 2 : 1;
    const key = head + ":" + version + ":" + meta.environment;
    if (!choices.has(key)) {
      try {
        choices.set(
          key,
          verificationSelection(dir, base, head, instance!, verification!.stages, undefined, {
            root: ledger.workbenchRoot,
            repo: params.repo,
            settings: verification!,
            version,
            environment: meta.environment,
          }).receipt,
        );
      } catch {
        choices.set(key, undefined);
      }
    }
    return choices.get(key);
  }

  function assertKind(kind: string) {
    if (
      !kind ||
      deliveryKinds.has(kind) ||
      (kind !== "verify" && kind !== "manual" && kind !== "fat" && !requiredKinds.has(kind))
    )
      throw new Error(`kind "${kind}" is not eligible version-bound verification evidence`);
  }

  function evidenceFloor(kind: string) {
    const floor =
      kind === "verify"
        ? Math.max(floors.lint, floors.test)
        : kind === "lint"
          ? floors.lint
          : kind === "fat"
            ? floors.fat
            : EXECUTABLE_EVIDENCE.has(kind)
              ? floors.test
              : 0;
    return Math.max(freeze + 1, attachmentFloor, floor);
  }

  function definition(event: EventRecord, payload: Partial<ReceiptPayload>, kind: string) {
    if (
      event.seq < evidenceFloor(kind) ||
      isPhaseVerificationReceipt(payload, event.actor) ||
      (payload.meta?.freeze_seq !== undefined && payload.meta.freeze_seq !== freeze) ||
      (payload.meta?.review_task_id !== undefined && payload.meta.review_task_id !== params.task_id)
    )
      return;
    const source = evidenceSource(payload, event.actor);
    if (kind === "verify") {
      const meta = currentVerificationMeta(payload.meta, params.task_id, freeze);
      if (event.actor === "tool" && source === "tool" && meta && meta.verification_profile === undefined)
        return { source, meta };
      return;
    }
    if (kind === "manual" && source !== "manual") return;
    if (source === "subagent") return;
    if ((source === "tool" || source === "hook") && event.actor !== source) return;
    if (EXECUTABLE_EVIDENCE.has(kind) && source === "manual") return;
    return { source, meta: payload.meta };
  }

  function policyAt(sha: string, environment: VerificationEnvironment) {
    const key = environment + ":" + sha;
    const cached = policies.get(key);
    if (cached !== undefined) return cached;
    const policy = verificationPolicy(ledger.workbenchRoot, params.repo, sha, instance!, environment, dir);
    policies.set(key, policy);
    return policy;
  }

  function passPolicy(
    event: EventRecord,
    payload: Partial<ReceiptPayload>,
    kind: string,
    head: string,
    before: number,
    verifySource = fullReceiptStillValid,
  ): AdvancePolicy | undefined {
    const binding = definition(event, payload, kind);
    if (
      !binding ||
      payload.status !== "pass" ||
      payload.meta?.waiver_id !== undefined ||
      payload.meta?.delivery_endpoint !== undefined ||
      payload.meta?.stage_receipts !== undefined ||
      payload.meta?.runbook_id !== undefined ||
      payload.meta?.action_id !== undefined
    )
      return;
    if (kind !== "verify")
      return {
        rule: "versioned_evidence",
        non_advanceable_globs,
        source: binding.source,
        version: "exact",
        evidence_floor_seq: evidenceFloor(kind),
      };

    const { meta } = binding;
    const environment = meta?.environment;
    if (
      !event.sha ||
      !instance ||
      !verification ||
      !environment ||
      !meta.policy_sha256 ||
      meta.startup_failure ||
      meta.narrowed_stages !== undefined
    )
      return;
    if (event.sha !== head && verification.stages.some((id) => instance.stages.get(id)?.value.always)) return;
    if (environment !== "isolated" && environment !== verification.environment)
      throw new Error("verification policy environment changed; rerun forge verify");
    const fromPolicy = policyAt(event.sha, environment);
    const toPolicy = policyAt(head, environment);
    if (meta.policy_sha256 !== fromPolicy || toPolicy !== fromPolicy)
      throw new Error(
        `verification policy or ordered stages changed from ${event.sha} to ${head}; rerun forge verify`,
      );
    const retries = verificationRetries(instance.stages);
    const executedStages = verificationReceiptStages(meta, verification.stages, {
      conditional,
      retries,
      selection: hasVerificationSelection(meta) ? selectionAt(event.sha, meta) : undefined,
    });
    if (
      meta.failed_phase ||
      executedStages?.length !== verification.stages.length ||
      !completedVerificationStages(meta.stages, verification.stages, meta, retries) ||
      (meta.stages as Record<string, unknown>[]).some((stage) =>
        ["waiver_id", "waiver_approval_seq", "targeted_seq"].some((key) => Object.hasOwn(stage, key)),
      )
    )
      return;
    if (!event.branch) return;
    if (
      !verifySource(
        ledger,
        {
          task: params.task_id,
          repo: params.repo,
          branch: event.branch,
          base,
          head: event.sha,
          dir,
          freeze,
          floors,
          before,
          config: instance,
        },
        event.seq,
        executedStages,
      )
    )
      throw new Error("verification source has failed or unverifiable evidence; collect fresh evidence");
    return {
      rule: "verify",
      non_advanceable_globs,
      environment,
      policy_sha256: fromPolicy,
      stages: verification.stages,
    };
  }

  /** Exact failures take precedence even if their metadata bars carrying a positive receipt. */
  function isFailure(event: EventRecord, payload: Partial<ReceiptPayload>, kind: string) {
    if (event.seq < evidenceFloor(kind) || isPhaseVerificationReceipt(payload, event.actor)) return false;
    if (kind === "verify" && payload.status === "pass") {
      const meta = definition(event, payload, kind)?.meta;
      const environment = meta?.environment;
      if (
        !meta ||
        !instance ||
        !verification ||
        !event.sha ||
        !event.branch ||
        (environment !== "isolated" && environment !== verification.environment)
      )
        return false;
      let policy: string;
      try {
        policy = policyAt(event.sha, environment);
      } catch {
        return false;
      }
      const binding = {
        task_id: params.task_id,
        repo: params.repo,
        head: event.sha,
        branch: event.branch,
        freeze_seq: freeze,
      };
      let waivers: ReturnType<typeof listWaivers> | undefined;
      return (
        fullVerificationStatus(
          "pass",
          meta,
          verification.stages,
          policy,
          (result) => {
            const waiver = waiverReferenceValid(
              (waivers ??= listWaivers(ledger, { task: params.task_id })),
              binding,
              result,
              event.seq,
              meta,
            );
            return (
              !!waiver &&
              waivedStageTargetedReceipt(
                ledger,
                waiver,
                binding,
                result,
                event.seq,
                floors.test,
                targetedTestReceipt(ledger, binding, floors.test),
              ) !== undefined
            );
          },
          {
            conditional,
            retries: verificationRetries(instance.stages),
            selection: hasVerificationSelection(meta) ? selectionAt(event.sha, meta) : undefined,
            alwaysStages: new Set(verification.stages.filter((id) => instance.stages.get(id)?.value.always)),
            acceptsNarrowing: incrementalNarrowingVerifier(
              ledger,
              {
                task: params.task_id,
                repo: params.repo,
                branch: event.branch,
                base,
                head: event.sha,
                dir,
                freeze,
                floors,
                before: event.seq,
                config: instance,
              },
              meta,
            ),
            acceptsReuse: incrementalReceiptVerifier(
              ledger,
              {
                task: params.task_id,
                repo: params.repo,
                branch: event.branch,
                base,
                head: event.sha,
                dir,
                freeze,
                floors,
                before: event.seq,
                config: instance,
              },
              meta,
            ),
          },
        ) === "fail"
      );
    }
    if (payload.status !== "fail") return false;
    return (
      manualEvidenceStatus(specState.freeze_seq, event, payload) === "fail" ||
      requiredEvidenceStatus(ctx, event, payload) === "fail" ||
      !!definition(event, payload, kind)
    );
  }

  /** A later exact success can resolve a target failure independently of carry eligibility. */
  function resolvesFailure(
    event: EventRecord,
    payload: Partial<ReceiptPayload>,
    kind: string,
    head: string,
    before: number,
  ) {
    if (event.seq < evidenceFloor(kind) || payload.status !== "pass") return false;
    return (
      manualEvidenceStatus(specState.freeze_seq, event, payload) === "pass" ||
      (kind !== "verify" && requiredEvidenceStatus(ctx, event, payload) === "pass") ||
      !!passPolicy(event, payload, kind, head, before)
    );
  }

  return { assertKind, isFailure, non_advanceable_globs, passPolicy, resolvesFailure };
}
