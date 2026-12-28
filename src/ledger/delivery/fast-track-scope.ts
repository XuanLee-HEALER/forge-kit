import { deliveryStages, stagePin, type ExactPlan } from "../delivery-plan/ship-actions";
import { resolveInstance } from "../../workbench/instance";
import {
  childDeliveryApplies,
  requireChildDelivery,
  requireChildShipPlan,
  type DeliveryCaller,
} from "../child-policy/child-delivery";
import { loadShipPolicy, loadWorkbenchConfig, type ShipPolicy } from "../../workbench/config";
import { isOid, runGit } from "../../git/git";
import { resolveTaskCheckout } from "../task-checkout/checkout";
import type { ReleaseLedger } from "../release-checks/release-inspection";
import { canonicalJson, sha256String } from "../base/types";

export type Endpoint = ShipPolicy["max_endpoint"];
export interface Envelope {
  envelope_id: string;
  task_id: string;
  status: "PENDING" | "ACTIVE" | "DEGRADED" | "REVOKED" | "REDEEMED" | "EXPIRED";
  target_endpoint: Endpoint;
  allowed_repos_json: string;
  allowed_path_globs_json: string;
  spec_hashes_json: string;
  freeze_seq: number;
  base_shas_json: string;
  policy_hash: string;
  scope_hash: string;
  ttl_minutes: number;
  approved_session_id: string | null;
  approved_at: string | null;
  expires_at: string | null;
  run_token: string | null;
  degraded_reason: string | null;
  redeemed_runbook_id: string | null;
}

export function envelope(ledger: ReleaseLedger, id: string) {
  const row = ledger.db
    .query<Envelope, [string]>("SELECT * FROM fast_track_envelopes WHERE envelope_id=?")
    .get(id);
  if (!row) throw new Error("Unknown fast-track envelope: " + id);
  return row;
}
export interface Binding {
  runbook_id: string;
  actions_hash: string;
  endpoint: string;
}
export function findExactBinding(ledger: ReleaseLedger, id: string) {
  return ledger.db
    .query<Binding, [string]>(
      "SELECT runbook_id, actions_hash, endpoint FROM exact_ship_envelopes WHERE envelope_id=?",
    )
    .get(id);
}
export function exactBinding(ledger: ReleaseLedger, id: string) {
  const binding = findExactBinding(ledger, id);
  if (!binding)
    throw new Error(
      "Missing exact actions for this legacy envelope; create a new runbook and request human approval",
    );
  return binding;
}
export function exactRunbook(ledger: ReleaseLedger, e: Envelope) {
  const binding = exactBinding(ledger, e.envelope_id);
  const rb = ledger.getRunbook(binding.runbook_id);
  if (
    !rb ||
    rb.task_id !== e.task_id ||
    rb.actions_hash !== binding.actions_hash ||
    sha256String(rb.actions_json) !== binding.actions_hash
  )
    throw new Error("Registered runbook contents or task changed");
  const plan: ExactPlan = JSON.parse(rb.actions_json).exact;
  if (!plan || plan.endpoint !== binding.endpoint || !plan.actions?.length || !plan.ci || !plan.stages)
    throw new Error("Runbook missing exact action or endpoint bindings");
  return { rb, plan, binding };
}
export function scopeHash(
  e: Pick<
    Envelope,
    | "task_id"
    | "target_endpoint"
    | "spec_hashes_json"
    | "freeze_seq"
    | "allowed_repos_json"
    | "allowed_path_globs_json"
    | "policy_hash"
  >,
  binding: Binding,
) {
  return sha256String(
    canonicalJson([
      e.task_id,
      e.target_endpoint,
      JSON.parse(e.spec_hashes_json),
      e.freeze_seq,
      JSON.parse(e.allowed_repos_json),
      JSON.parse(e.allowed_path_globs_json),
      e.policy_hash,
      binding.runbook_id,
      binding.actions_hash,
      binding.endpoint,
    ]),
  );
}
export function taskSnapshot(ledger: ReleaseLedger, id: string) {
  if (ledger.getTask(id)?.status !== "OPEN" || !ledger.verify(id).ok)
    throw new Error("Expected an OPEN task with a valid ledger chain");
  const rows = ledger.getTaskRepos(id);
  if (!rows.length) throw new Error("No attached repositories");
  if (rows.some(({ repo }) => repo === ".." || repo.startsWith("../")))
    throw new Error("Invalid attached repository");
  const spec = ledger.getSpecState(id);
  if (spec.state !== "FROZEN" || spec.drift_detected || !spec.freeze_seq || !spec.hashes)
    throw new Error("A drift-free frozen specification is required");
  const bases = rows
    .map((r) => {
      if (!r.base_sha || !isOid(r.base_sha)) throw new Error("Invalid attached base SHA");
      const { dir } = resolveTaskCheckout(ledger.workbenchRoot, r);
      if (runGit(dir, ["cat-file", "-t", r.base_sha]).stdout.trim() !== "commit")
        throw new Error("Missing base commit for " + r.repo);
      const remotes = [false, true].map((push) => {
        const result = runGit(dir, ["remote", "get-url", ...(push ? ["--push"] : []), "--all", "origin"]);
        return result.code ? null : result.stdout.trim();
      });
      return {
        repo: r.repo,
        branch: r.branch,
        base_sha: r.base_sha,
        origin_hash: sha256String(canonicalJson(remotes)),
      };
    })
    .sort((a, b) => a.repo.localeCompare(b.repo) || a.branch.localeCompare(b.branch));
  return {
    spec_hashes_json: canonicalJson(spec.hashes),
    freeze_seq: spec.freeze_seq,
    base_shas_json: canonicalJson(bases),
    repos: [...new Set(bases.map((r) => r.repo))].sort(),
  };
}
export function ceiling(policy: ShipPolicy, to: string) {
  const levels = ["fat", "pr", "prod"];
  if (
    !policy.enabled ||
    !levels.includes(to) ||
    levels.indexOf(to) > levels.indexOf(policy.max_endpoint) ||
    (to === "prod" && !policy.allow_prod)
  )
    throw new Error("Fast-track disabled or endpoint exceeds policy ceiling");
}
export function validateActionCeiling(policy: ShipPolicy, endpoint: Endpoint, plan: ExactPlan) {
  ceiling(policy, endpoint);
  if (endpoint === "fat" || plan.actions.some((a) => !["pr", "push", "stage", "tag", "sql"].includes(a.kind)))
    throw new Error("Retired delivery action; register a supported instance stage");
  // Instance stages run arbitrary delivery writers with an independent target observer.
  if (endpoint !== "prod" && plan.actions.some((a) => ["stage", "tag", "sql"].includes(a.kind)))
    throw new Error("Deployment, tag or database writes require a production delivery endpoint");
  if (policy.forbid_db_rw && plan.actions.some((a) => a.kind === "sql"))
    throw new Error("Policy forbids database writes");
}
export function frontDefinition(
  ledger: ReleaseLedger,
  task: string,
  endpoint: string,
  legacy = false,
  session?: string,
) {
  const cfg = resolveInstance(ledger.workbenchRoot);
  if (
    ledger.getTask(task)?.endpoint !== endpoint ||
    cfg.delivery.value.endpoint !== endpoint ||
    endpoint === "push"
  )
    throw new Error("Scope approval requires the registered task endpoint; use an exact runbook for push");
  const stages = deliveryStages(cfg);
  const commands = stages.filter((s) => !s.core).map((s) => stagePin(ledger.workbenchRoot, s.id, legacy));
  requireChildDelivery(ledger, [task], {
    endpoint,
    session,
    production: stages.some((stage) => stage.core),
    stages: commands.map((action) => action.stage),
  });
  if (endpoint !== "pr" && !commands.length) throw new Error("Named endpoint requires a target observer");
  if (!legacy) return { endpoint, stages, commands };
  const { protected_branches, allow_protected_ff } = loadWorkbenchConfig(ledger.workbenchRoot).guard;
  return { endpoint, stages, commands, protected_branches, allow_protected_ff };
}
interface PreparedAnchor extends Binding {
  envelope_id: string;
  scope_hash: string;
  base_shas_json: string;
  ttl_minutes: number;
  mode?: string;
  node_authorization?: true;
  max_files_changed?: number;
  max_lines_changed?: number;
}
export function taskPreparations(ledger: ReleaseLedger, task: string) {
  const events = ledger.db
    .query<{ seq: number; payload_json: string }, [string]>(
      "SELECT seq,payload_json FROM events WHERE task_id=? AND event_type='FAST_TRACK_PREPARED' ORDER BY seq",
    )
    .all(task);
  const prepared = new Map<string, { record: { seq: number }; anchor: PreparedAnchor }>();
  for (const record of events) {
    const anchor: PreparedAnchor = JSON.parse(record.payload_json);
    if (!prepared.has(anchor.envelope_id)) prepared.set(anchor.envelope_id, { record, anchor });
  }
  return prepared;
}
export function preparedScope(ledger: ReleaseLedger, e: Envelope) {
  const prepared = taskPreparations(ledger, e.task_id).get(e.envelope_id);
  if (!prepared) throw new Error("Missing original envelope preparation");
  return prepared;
}

/** Reject out-of-scope child delivery before reserving a runner or resolving a pending plan. */
export function requireChildEnvelope(ledger: ReleaseLedger, e: Envelope, caller: DeliveryCaller = {}) {
  const tasks = [e.task_id];
  if (!childDeliveryApplies(ledger, tasks, caller)) return;
  if (findExactBinding(ledger, e.envelope_id))
    requireChildShipPlan(ledger, e.task_id, exactRunbook(ledger, e).plan, caller);
  else
    requireChildDelivery(ledger, tasks, {
      ...caller,
      endpoint: preparedScope(ledger, e).anchor.endpoint,
      pendingStages: true,
    });
}
/** Check the live scope and return the same verified delivery definition for disclosure. */
export function validatedScope(ledger: ReleaseLedger, e: Envelope, session?: string) {
  const { policy, hash } = loadShipPolicy(ledger.workbenchRoot);
  const { record, anchor } = preparedScope(ledger, e);
  const front = anchor.mode === "frozen-scope-v1";
  let binding: Binding;
  let definition: ReturnType<typeof frontDefinition> | ExactPlan;
  if (front) {
    ceiling(policy, e.target_endpoint);
    definition = frontDefinition(ledger, e.task_id, anchor.endpoint, !anchor.node_authorization, session);
    binding = {
      endpoint: anchor.endpoint,
      runbook_id: "",
      actions_hash: sha256String(canonicalJson(definition)),
    };
    const bound = ledger.db
      .query("SELECT 1 FROM exact_ship_envelopes WHERE envelope_id=?")
      .get(e.envelope_id);
    const event = ledger
      .getTaskEvents(e.task_id)
      .find(
        (ev) =>
          ev.event_type === "SHIP_PLAN_BOUND" && JSON.parse(ev.payload_json).envelope_id === e.envelope_id,
      );
    if (bound || event) {
      const realized = exactRunbook(ledger, e);
      const proof = event && JSON.parse(event.payload_json);
      if (
        !proof ||
        realized.binding.actions_hash !== proof.actions_hash ||
        realized.binding.runbook_id !== proof.runbook_id ||
        realized.plan.endpoint !== anchor.endpoint ||
        proof.endpoint !== anchor.endpoint ||
        realized.plan.actions.some((a) => a.kind !== "pr" && a.kind !== "stage")
      )
        throw new Error("Resolved plan differs from its scope receipt");
      validateActionCeiling(policy, e.target_endpoint, realized.plan);
      requireChildShipPlan(ledger, e.task_id, realized.plan, { session });
    }
  } else {
    const exact = exactRunbook(ledger, e);
    validateActionCeiling(policy, e.target_endpoint, exact.plan);
    requireChildShipPlan(ledger, e.task_id, exact.plan, { session });
    binding = exact.binding;
    definition = exact.plan;
  }
  const snap = taskSnapshot(ledger, e.task_id);
  const events = ledger.getTaskEvents(e.task_id);
  if (
    hash !== e.policy_hash ||
    scopeHash(e, binding) !== e.scope_hash ||
    (!front && e.freeze_seq !== snap.freeze_seq) ||
    e.spec_hashes_json !== snap.spec_hashes_json ||
    e.base_shas_json !== snap.base_shas_json ||
    anchor.runbook_id !== binding.runbook_id ||
    anchor.actions_hash !== binding.actions_hash ||
    anchor.endpoint !== binding.endpoint ||
    anchor.scope_hash !== e.scope_hash ||
    anchor.base_shas_json !== e.base_shas_json ||
    anchor.ttl_minutes !== e.ttl_minutes ||
    events.some((ev) => {
      if (ev.seq <= record.seq) return false;
      if (ev.event_type === "ENDPOINT_UPDATED" || ev.event_type === "TASK_RETARGETED") {
        const change = JSON.parse(ev.payload_json);
        return change.prev_endpoint !== change.endpoint || change.prev_depth !== change.depth;
      }
      return [
        "TASK_CLOSED",
        "TASK_CANCELLED",
        "TASK_ABANDONED",
        "HANDOFF_RECORDED",
        "TASK_RESUMED",
        "SPEC_AMENDED",
        "REPO_ATTACHED",
        "REPO_DETACHED",
      ].includes(ev.event_type);
    })
  )
    throw new Error("Policy, frozen scope, endpoint or attachment bases changed");
  if (front && snap.freeze_seq !== e.freeze_seq) {
    const freezes = events.filter((ev) => ev.event_type === "SPEC_FROZEN" && ev.seq >= e.freeze_seq);
    if (!freezes.length || freezes[0].seq !== e.freeze_seq || freezes.at(-1)!.seq !== snap.freeze_seq)
      throw new Error("Missing frozen scope history");
    let prior = JSON.parse(freezes[0].payload_json);
    for (const ev of freezes.slice(1)) {
      const next = JSON.parse(ev.payload_json);
      if (
        canonicalJson(next.hashes) !== e.spec_hashes_json ||
        canonicalJson(next.files) !== canonicalJson(prior.files) ||
        next.spec_dir !== prior.spec_dir ||
        (next.locked_test_globs.length === prior.locked_test_globs.length &&
          Object.keys(next.locked_test_files).length === Object.keys(prior.locked_test_files).length) ||
        prior.locked_test_globs.some((glob: string) => !next.locked_test_globs.includes(glob)) ||
        [
          "locked_test_files",
          "locked_test_modes",
          "locked_test_blobs",
          "tracked_locked_tests",
          "locked_gitlinks",
        ].some((key) =>
          Object.entries(prior[key] ?? {}).some(
            ([path, value]) =>
              !Object.hasOwn(next[key] ?? {}, path) ||
              canonicalJson(next[key][path]) !== canonicalJson(value),
          ),
        )
      )
        throw new Error("Frozen specification or existing test lock changed");
      prior = next;
    }
  }
  return { policy, definition };
}

export function validateScope(ledger: ReleaseLedger, e: Envelope, session?: string) {
  return validatedScope(ledger, e, session).policy;
}
