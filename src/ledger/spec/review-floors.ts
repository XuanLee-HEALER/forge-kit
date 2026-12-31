import { relative, resolve } from "node:path";
import { reviewRoles, type ReviewRole } from "../../workbench/config";
import type { ReviewFloors, SpecAmendedPayload, SpecAmendScope, TaskSpecState } from "../base/types";

export type ReviewBinding = {
  floor: number;
  roles?: ReviewFloors;
  overrides?: ReadonlyMap<string, ReviewFloors>;
  until: number;
};

export type ReviewFloorSnapshot = {
  defaults: ReviewFloors;
  overrides: ReadonlyMap<string, ReviewFloors>;
};

export function uniformReviewFloors(seq: number): ReviewFloors {
  return { business: seq, quality: seq, comments: seq, simplify: seq };
}

export function nextReviewFloors(prior: ReviewFloors, scopes: Iterable<SpecAmendScope>, seq: number) {
  const amendments = new Set(scopes);
  if (amendments.has("requirement") || amendments.has("invariant")) return uniformReviewFloors(seq);
  if (amendments.has("tech_spec")) return { ...prior, quality: seq, simplify: seq };
  return { ...prior };
}

function maximum(a: ReviewFloors, b: ReviewFloors): ReviewFloors {
  return {
    business: Math.max(a.business, b.business),
    quality: Math.max(a.quality, b.quality),
    comments: Math.max(a.comments, b.comments),
    simplify: Math.max(a.simplify, b.simplify),
  };
}

export function uniformReviewSnapshot(seq: number): ReviewFloorSnapshot {
  return { defaults: uniformReviewFloors(seq), overrides: new Map() };
}

export function snapshotRoles(snapshot: ReviewFloorSnapshot, repo: string): ReviewFloors {
  const local = snapshot.overrides.get(repo);
  return local ? maximum(snapshot.defaults, local) : snapshot.defaults;
}

export function bindingRoles(binding: ReviewBinding, repo: string | null | undefined) {
  const local = repo ? binding.overrides?.get(repo) : undefined;
  return local && binding.roles ? maximum(binding.roles, local) : binding.roles;
}

export function aggregateReviewFloors(snapshot: ReviewFloorSnapshot, repos: Iterable<string>) {
  let aggregate = snapshot.defaults;
  for (const repo of repos) aggregate = maximum(aggregate, snapshotRoles(snapshot, repo));
  return aggregate;
}

type PendingAmendment = Pick<SpecAmendedPayload, "scope" | "repos">;

/** Normalize recorded repository identities lexically so historical reads never probe today's checkout. */
export function recordedRepoPath(root: string, repo: string) {
  return relative(resolve(root), resolve(root, repo)) || ".";
}

/** Validate explicit historical selections against the mounts at the amendment boundary. */
export function reviewAmendment(
  root: string,
  payload: Partial<SpecAmendedPayload>,
  repos: ReadonlySet<string>,
): PendingAmendment | undefined {
  if (
    !payload.scope ||
    !["requirement", "invariant", "tech_spec", "test_spec", "addendum"].includes(payload.scope)
  )
    return;
  if (payload.repos === undefined) return { scope: payload.scope };
  if (!Array.isArray(payload.repos) || !payload.repos.length) return;
  const selected: string[] = [];
  for (const value of payload.repos) {
    if (typeof value !== "string" || !value.trim() || value.includes("\0")) return;
    const repo = recordedRepoPath(root, value);
    if (repo !== value || !repos.has(repo)) return;
    selected.push(repo);
  }
  return { scope: payload.scope, repos: selected };
}

/** Settle paired amendments using immutable snapshots; global floors also apply to future mounts. */
export function settleReviewFloors(
  prior: ReviewFloorSnapshot,
  pending: readonly PendingAmendment[],
  seq: number,
): ReviewFloorSnapshot {
  if (!prior.defaults.business) return uniformReviewSnapshot(seq);
  let defaults = prior.defaults;
  const overrides = new Map(prior.overrides);
  for (const amendment of pending) {
    if (!amendment.repos) defaults = nextReviewFloors(defaults, [amendment.scope], seq);
    else
      for (const repo of amendment.repos) {
        overrides.set(repo, nextReviewFloors(overrides.get(repo) ?? defaults, [amendment.scope], seq));
      }
  }
  return { defaults, overrides };
}

type FloorSpec = Pick<TaskSpecState, "evidence_floor_seq"> &
  Partial<Pick<TaskSpecState, "review_floor_seq" | "freeze_seq">>;

export function roleReviewFloor(
  spec: FloorSpec,
  role: string,
  repo?: string | null,
  bindings?: ReadonlyMap<number, ReviewBinding>,
) {
  const binding = typeof spec.freeze_seq === "number" ? bindings?.get(spec.freeze_seq) : undefined;
  const roles = binding ? bindingRoles(binding, repo) : spec.review_floor_seq;
  return roles?.[role as ReviewRole] ?? (binding ? spec.freeze_seq! : spec.evidence_floor_seq.review);
}

export function minimumReviewFloor(
  spec: FloorSpec,
  repo?: string | null,
  bindings?: ReadonlyMap<number, ReviewBinding>,
) {
  return Math.min(...reviewRoles.map((role) => roleReviewFloor(spec, role, repo, bindings)));
}
