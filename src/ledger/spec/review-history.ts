import { readGitlinkIdentity } from "./frozen-lock-validation";
import { reviewRoles } from "../../workbench/config";
import type { EventRecord, SpecAmendedPayload, SpecFrozenPayload } from "../base/types";
import {
  aggregateReviewFloors,
  recordedRepoPath,
  reviewAmendment,
  settleReviewFloors,
  uniformReviewSnapshot,
  type ReviewBinding,
} from "./review-floors";

type ReviewEvent = Pick<EventRecord, "seq" | "event_type" | "repo" | "branch" | "payload_json">;

/** Fold the review portion of ordered specification history without checkout or lock inspection. */
export class ReviewHistory {
  readonly bindings = new Map<number, ReviewBinding>();
  snapshot = uniformReviewSnapshot(0);
  readonly pending: NonNullable<ReturnType<typeof reviewAmendment>>[] = [];
  invalid = false;
  private freeze: number | null = null;
  floor = 0;
  private stale = false;
  private readonly mounts = new Map<string, Set<string>>();

  constructor(
    private readonly root: string,
    private readonly resolveLegacyRepo?: (repo: string) => string,
  ) {}

  private mountedRepos() {
    return new Set([...this.mounts].filter(([, branches]) => branches.size).map(([repo]) => repo));
  }

  aggregate() {
    return aggregateReviewFloors(this.snapshot, this.mountedRepos());
  }

  apply(row: ReviewEvent) {
    if (row.event_type === "REPO_ATTACHED" || row.event_type === "REPO_DETACHED") {
      if (!row.repo || !row.branch) return;
      let repo = recordedRepoPath(this.root, row.repo);
      if (row.event_type === "REPO_DETACHED" && !this.mounts.get(repo)?.has(row.branch)) {
        // Legacy detach writers could persist the original alias. The recorded
        // checkout may identify the original canonical attachment without I/O.
        try {
          const canonical = this.resolveLegacyRepo?.(row.repo);
          if (canonical && this.mounts.get(canonical)?.has(row.branch)) repo = canonical;
          else {
            const payload = JSON.parse(row.payload_json) as { worktree?: unknown };
            if (typeof payload?.worktree === "string") {
              const checkout = recordedRepoPath(this.root, payload.worktree);
              if (this.mounts.get(checkout)?.has(row.branch)) repo = checkout;
            }
          }
        } catch {
          // An unresolved historical alias cannot remove an unrelated mount.
        }
      }
      const branches = this.mounts.get(repo) ?? new Set<string>();
      if (row.event_type === "REPO_ATTACHED") branches.add(row.branch);
      else branches.delete(row.branch);
      this.mounts.set(repo, branches);
      return;
    }
    if (row.event_type !== "SPEC_FROZEN" && row.event_type !== "SPEC_AMENDED") return;
    const previous = this.freeze === null ? undefined : this.bindings.get(this.freeze);
    if (previous) previous.until = Math.min(previous.until, row.seq);
    try {
      if (row.event_type === "SPEC_AMENDED") {
        const payload = JSON.parse(row.payload_json) as Partial<SpecAmendedPayload>;
        if (!payload || typeof payload !== "object" || Array.isArray(payload))
          throw new Error("Invalid amendment");
        if (payload.stale_stages !== undefined && !Array.isArray(payload.stale_stages))
          throw new Error("Invalid amendment stages");
        const amendment = reviewAmendment(this.root, payload, this.mountedRepos());
        if (amendment) this.pending.push(amendment);
        else this.invalid = true;
        if (payload.stale_stages?.includes("review")) this.stale = true;
        return;
      }
      const payload = JSON.parse(row.payload_json) as Partial<SpecFrozenPayload>;
      if (!payload || typeof payload !== "object" || Array.isArray(payload))
        throw new Error("Invalid freeze");
      // Preserve conservative replay for corrupt recorded lock-link identities.
      for (const key of Object.keys(payload.locked_gitlinks ?? {})) readGitlinkIdentity(key);
      if (!this.floor || this.stale) this.floor = row.seq;
      this.freeze = row.seq;
      const expected = settleReviewFloors(this.snapshot, this.pending, row.seq);
      const aggregate = aggregateReviewFloors(expected, this.mountedRepos());
      const valid =
        !this.invalid &&
        payload.review_floor_seq &&
        reviewRoles.every((role) => payload.review_floor_seq?.[role] === aggregate[role]);
      this.snapshot = valid ? expected : uniformReviewSnapshot(row.seq);
      if (!this.invalid && (!Object.hasOwn(payload, "review_floor_seq") || valid))
        this.bindings.set(row.seq, {
          floor: this.floor,
          roles: valid ? expected.defaults : undefined,
          overrides: valid ? expected.overrides : undefined,
          until: Infinity,
        });
      this.pending.length = 0;
      this.invalid = false;
      this.stale = false;
    } catch {
      if (row.event_type === "SPEC_FROZEN") this.freeze = row.seq;
      this.invalid = true;
    }
  }
}
