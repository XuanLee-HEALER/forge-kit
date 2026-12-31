import type { AppliedReviewWaiver } from "../../ledger/review-facts/risk-waivers-read";
import { readEventPayload } from "../../ledger/ui-queries/history";
import { readEndpointEvents } from "../../ledger/ui-queries/endpoint";
import { readinessCheckout } from "../../ledger/readiness/readiness-checkout";
import { hasLocalPushCommit } from "../../git/push-refs";
import { inspectReadiness, requiresProductionCi } from "../../ledger/readiness/readiness";
import type { Context } from "../../ledger/readiness/readiness-context";
import { type BranchEvidence, recordEndpoint } from "../../ledger/readiness/readiness-evidence";
import { checkEndpoint } from "../../ledger/readiness/readiness-gaps";
import { findSpecDocumentDrift } from "../../ledger/spec/spec-documents";
import { readFrozenPayload } from "../../ledger/spec/spec-state";
import { getSpecState } from "../../ledger/spec/spec-state";
import type { ReadLedger } from "./ledger-reader";
import { incompleteRead } from "../../shared/read-observer";
import {
  evidenceSource,
  EXECUTABLE_EVIDENCE,
  type TaskRecord,
  type TaskRepoRecord,
  type TaskSpecState,
} from "../../ledger/base/types";
import { withAttachmentInputs } from "./projection-witness";
import { GitReadUnavailable, withTaskGit } from "../http/readonly-git";

type StageState = "unfrozen" | "in_progress" | "pass" | "fail" | "insufficient";
type StageId = "spec" | "review" | "verify" | "ship";
type StageOutcome = { state: StageState; missing: string[] };
type Binding = { repo: string; branch: string; head_sha: string | null; freeze_seq: number | null };
type Check = ReturnType<typeof inspectReadiness>["result"];
type Readiness = Binding & {
  state: StageState;
  result:
    | (Omit<Check, "required_review_roles"> & {
        required_review_roles: Check["required_review_roles"] | null;
        review_waivers: AppliedReviewWaiver[];
      })
    | null;
  reason: string | null;
};
type Attachment = {
  readiness: Readiness;
  spec?: TaskSpecState;
  stages: Record<StageId, StageOutcome>;
  fat?: StageOutcome | null;
};
const stages: StageId[] = ["spec", "review", "verify", "ship"];
const noAttachments = "Task has no attached repositories.";
const disposition = (state: StageState, missing: string[] = []): StageOutcome => ({ state, missing });
const gaps = () => ({ missing: [] as string[], hasExplicitFailure: false });
const outcome = (result: ReturnType<typeof gaps>) =>
  disposition(
    result.hasExplicitFailure ? "fail" : result.missing.length ? "insufficient" : "pass",
    result.missing,
  );

/** Preserve failure and unknown bindings when summarizing stages across repositories. */
function aggregate(outcomes: StageState[]): StageState {
  if (outcomes.includes("fail")) return "fail";
  if (outcomes.includes("insufficient") || !outcomes.length) return "insufficient";
  if (outcomes.includes("unfrozen")) return "unfrozen";
  if (outcomes.includes("in_progress")) return "in_progress";
  return "pass";
}

function specOutcome(spec: TaskSpecState) {
  if (spec.drift_detected)
    return disposition(
      "fail",
      [...spec.drifted_files, ...spec.drifted_locked_tests].map((path) => "Frozen lock drift: " + path),
    );
  if (spec.state !== "FROZEN")
    return disposition("unfrozen", [
      spec.state === "AMENDED" ? "Specification must be frozen again." : "Specification is not frozen.",
    ]);
  if (
    !spec.files ||
    !spec.hashes ||
    !Object.keys(spec.files).length ||
    Object.keys(spec.files).some((name) => typeof spec.hashes?.[name] !== "string")
  )
    return disposition("insufficient", ["Frozen specification document locks are missing."]);
  return disposition("pass");
}

/** Recognize only exact receipts within the current attached and frozen revision. */
function endpointStatus(context: Context) {
  const { params, specState, ledger } = context;
  const rows = readEndpointEvents(
    ledger.db,
    params.task_id,
    params.repo,
    params.branch!,
    params.head_sha,
    specState.freeze_seq ?? 0,
  );
  const received: BranchEvidence = { checks: new Map() };
  for (const row of rows) {
    let payload: Parameters<typeof recordEndpoint>[1];
    try {
      payload = JSON.parse(row.payload_json);
    } catch {
      continue;
    }
    if (
      payload?.kind &&
      payload.status &&
      (!context.acceptsPushReceipt || payload.kind === "push") &&
      !(EXECUTABLE_EVIDENCE.has(payload.kind) && evidenceSource(payload, row.actor) === "manual")
    ) {
      try {
        recordEndpoint(context, payload, row, received);
      } catch {
        // Malformed historical receipt metadata cannot attest this binding.
      }
    }
  }
  return received.endpoint;
}

/** Use core gate checkers for the exact live attachment, keeping ship separate from general readiness. */
function readAttachment(
  ledger: ReadLedger,
  task: TaskRecord,
  row: TaskRepoRecord,
  repos: TaskRepoRecord[],
  spec: TaskSpecState,
): Attachment {
  let binding: Binding = { repo: row.repo, branch: row.branch, head_sha: null, freeze_seq: spec.freeze_seq };
  try {
    function read(specLockScope?: "attachment"): Attachment {
      const candidate = readinessCheckout(ledger, row, task.endpoint);
      if (!hasLocalPushCommit(candidate.dir, candidate.head))
        throw new GitReadUnavailable("The attached commit is unavailable locally.");
      const params = {
        task_id: task.task_id,
        repo: candidate.repo,
        branch: candidate.branch,
        head_sha: candidate.head,
        checkoutDir: candidate.dir,
        postPush: !candidate.registered,
        checkEndpoint: true,
        requireDeploymentCi: requiresProductionCi(ledger.workbenchRoot, task.endpoint),
      };
      binding = { ...binding, head_sha: candidate.head };
      const checked = inspectReadiness(ledger, { ...params, specLockScope }, false);
      const { result, context, review, verification } = checked;
      if (!context || !checked.specification || !review || !verification)
        throw new Error("The attached readiness context could not be resolved.");
      const { specState } = context;
      const specification = specOutcome(specState);
      if (checked.specification.missing.length) specification.missing = checked.specification.missing;
      const endpoint = endpointStatus(context);
      const ship = gaps();
      checkEndpoint(context, endpoint, ship);
      if (!endpoint && !ship.missing.length)
        ship.missing.push(
          task.endpoint === "local"
            ? "本地终点不适用外部交付回执，交付阶段不标记为通过。"
            : "No applicable delivery receipt is recorded.",
        );
      const delivery =
        ship.hasExplicitFailure || specification.state === "pass"
          ? outcome(ship)
          : disposition(specification.state, specification.missing);
      const live = readinessCheckout(ledger, row, task.endpoint);
      if (
        live.dir !== candidate.dir ||
        live.head !== candidate.head ||
        live.registered !== candidate.registered ||
        live.branchExists !== candidate.branchExists
      )
        throw new Error("The attached checkout changed during the read.");

      const eligible = (stage: StageOutcome) =>
        stage.state === "pass" && specification.state !== "pass"
          ? disposition("insufficient", ["The current specification lock must be verified."])
          : stage;
      const verifyStage = eligible(outcome(verification));
      const reviewStage = eligible(
        disposition(
          review.failed ? "fail" : review.missing ? "insufficient" : "pass",
          review.missing ? [review.missing] : [],
        ),
      );
      const requiredFat = result.required_evidence.find(({ kind }) => kind === "fat");
      const fatRequirement =
        requiredFat &&
        eligible(
          disposition(
            requiredFat.status === "pass" ? "pass" : requiredFat.status === "fail" ? "fail" : "insufficient",
            verification.missing.filter((message) => message.includes('required evidence "fat"')),
          ),
        );
      const fat =
        context.task.endpoint === "fat" && !context.rolloutStages.length
          ? fatRequirement?.state === "pass"
            ? fatRequirement
            : delivery
          : fatRequirement;
      return {
        spec: specState,
        fat,
        readiness: {
          ...binding,
          state: result.hasExplicitFailure
            ? "fail"
            : result.ready && specification.state === "pass" && delivery.state === "pass"
              ? "pass"
              : "insufficient",
          result: {
            ...result,
            required_review_roles: result.required_review_roles ?? null,
            review_waivers: review.waivers,
          },
          reason: null,
        },
        stages: {
          spec: specification,
          review: reviewStage,
          verify: verifyStage,
          ship: delivery,
        },
      };
    }
    const attachment = JSON.stringify([row.task_id, row.repo, row.branch]);
    return withAttachmentInputs(attachment, () => {
      try {
        return withTaskGit(ledger.workbenchRoot, repos, () => read());
      } catch (error) {
        if (repos.length < 2) throw error;
        // The CLI checks task-wide locks. If those inputs cannot be read, retain independent
        // observations for the readable attachment without caching the degraded result.
        incompleteRead();
        return withTaskGit(ledger.workbenchRoot, repos, () => read("attachment"));
      }
    });
  } catch (error) {
    const reason =
      error instanceof GitReadUnavailable
        ? error.message
        : "The attached checkout or its locked inputs could not be verified safely.";
    const unknown = disposition("insufficient", [reason]);
    const specStage = specOutcome(spec);
    return {
      readiness: { ...binding, state: "insufficient", result: null, reason },
      fat: task.endpoint === "fat" ? unknown : null,
      stages: {
        spec: specStage.state === "unfrozen" ? specStage : unknown,
        review: unknown,
        verify: unknown,
        ship: unknown,
      },
    };
  }
}

/** Read a specification without crediting locks whose Git binding cannot be established. */
export function taskGates(ledger: ReadLedger, task: TaskRecord, repos: TaskRepoRecord[]) {
  const id = task.task_id;
  const metadata = getSpecState(ledger, id, { metadataOnly: true });
  const attachments = repos.map((row) => readAttachment(ledger, task, row, repos, metadata));
  const known = attachments.flatMap(({ spec }) => (spec ? [spec] : []));
  const files = new Set(known.flatMap(({ drifted_files }) => drifted_files));
  const locks = new Set(known.flatMap(({ drifted_locked_tests }) => drifted_locked_tests));
  // Unavailable checkouts still permit a direct check of frozen workbench documents.
  if (!known.length && metadata.state === "FROZEN" && metadata.files && metadata.hashes) {
    const frozen = readEventPayload(ledger.db, id, metadata.freeze_seq!);
    try {
      const specsOnly =
        frozen && readFrozenPayload(ledger.workbenchRoot, frozen.payload_json).specs_only === true;
      for (const path of findSpecDocumentDrift(
        ledger.workbenchRoot,
        metadata.spec_dir,
        !!specsOnly,
        metadata.files,
        metadata.hashes,
      ))
        files.add(path);
    } catch {
      // An unreadable spec never earns a pass.
    }
  }
  const spec = {
    ...metadata,
    drifted_files: [...files],
    drifted_locked_tests: [...locks],
    drift_detected: files.size + locks.size > 0,
  };
  const readinessAttachments = attachments.map(({ readiness }) => readiness);
  const stageResults = stages.map((id) => {
    const mounts = attachments.map(({ readiness: { repo, branch, head_sha, freeze_seq }, stages }) => ({
      repo,
      branch,
      head_sha,
      freeze_seq,
      ...stages[id],
    }));
    const together = id === "spec" ? specOutcome(spec) : disposition("insufficient", [noAttachments]);
    if (!mounts.length && together.state === "pass")
      return { id, ...disposition("insufficient", [noAttachments]), attachments: mounts };
    return {
      id,
      state: mounts.length
        ? aggregate([
            ...mounts.map(({ state }) => state),
            ...(id === "spec" && spec.drift_detected ? ["fail" as const] : []),
          ])
        : together.state,
      missing: mounts.length
        ? [
            ...new Set([
              ...mounts.flatMap(({ missing }) => missing),
              ...(id === "spec" && spec.drift_detected ? together.missing : []),
            ]),
          ]
        : together.missing,
      attachments: mounts,
    };
  });
  const missing = attachments.flatMap(({ readiness, stages }) => {
    const gaps = new Set([
      ...(readiness.reason ? [readiness.reason] : (readiness.result?.missing ?? [])),
      ...stages.spec.missing,
      ...stages.ship.missing,
    ]);
    return [...gaps].map((gap) => `${readiness.repo}:${readiness.branch} · ${gap}`);
  });
  if (!repos.length) missing.push(noAttachments);
  return {
    spec,
    evidenceChecks: attachments.map(({ readiness, stages, fat }) => ({
      repo: readiness.repo,
      branch: readiness.branch,
      head_sha: readiness.result ? readiness.head_sha : null,
      freeze_seq: readiness.freeze_seq,
      review: stages.review,
      verify: stages.verify,
      fat,
      recordedRoles: readiness.result?.recordedReviewRoles ?? [],
    })),
    readiness: {
      state: aggregate(readinessAttachments.map(({ state }) => state)),
      missing,
      attachments: readinessAttachments,
    },
    stages: stageResults,
  };
}
