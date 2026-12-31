import type { EventRecord, SpecAmendedPayload } from "../base/types";
import { recordedRepoPath, reviewAmendment } from "./review-floors";

export type ReviewHistoryEvent = Pick<EventRecord, "seq" | "event_type" | "repo" | "branch" | "payload_json">;
export type ReviewRepoAlias = { attach_seq: number; repo: string };

/** Resolve recorded legacy aliases by attachment generation, independently of today's checkout. */
export function reviewAliasHistory(root: string, events: Iterable<ReviewHistoryEvent>) {
  const attached = new Map<number, { repo: string; branch: string }>();
  const latestMount = new Map<string, number>();
  const aliases = new Map<number, string>();
  const invalid = new Set<number>();
  const key = (repo: string, branch: string) => JSON.stringify([repo, branch]);
  for (const event of events) {
    if (event.event_type === "REPO_ATTACHED" || event.event_type === "REPO_DETACHED") {
      if (!event.repo || !event.branch) continue;
      const repo = recordedRepoPath(root, event.repo);
      latestMount.set(key(repo, event.branch), event.seq);
      if (event.event_type === "REPO_ATTACHED") attached.set(event.seq, { repo, branch: event.branch });
      continue;
    }
    if (event.event_type !== "SPEC_AMENDED") continue;
    try {
      const payload = JSON.parse(event.payload_json) as Partial<SpecAmendedPayload>;
      if (!payload || !Object.hasOwn(payload, "review_repo_aliases")) continue;
      const entries = payload.review_repo_aliases;
      if (
        !Array.isArray(entries) ||
        !entries.length ||
        !Array.isArray(payload.repos) ||
        !payload.repos.length
      )
        throw new Error("Invalid recorded repository aliases");
      if (
        !reviewAmendment(root, payload, new Set(payload.repos)) ||
        (payload.stale_stages !== undefined && !Array.isArray(payload.stale_stages))
      )
        throw new Error("Invalid recorded repository alias amendment");
      const additions = new Map<number, string>();
      for (const entry of entries) {
        const mount = attached.get(entry?.attach_seq);
        if (
          !mount ||
          typeof entry.repo !== "string" ||
          !entry.repo.trim() ||
          entry.repo.includes("\0") ||
          recordedRepoPath(root, entry.repo) !== entry.repo ||
          !payload.repos.includes(entry.repo) ||
          mount.repo === entry.repo ||
          latestMount.get(key(mount.repo, mount.branch)) !== entry.attach_seq ||
          (latestMount.get(key(entry.repo, mount.branch)) ?? 0) > entry.attach_seq ||
          aliases.has(entry.attach_seq) ||
          additions.has(entry.attach_seq)
        )
          throw new Error("Invalid recorded repository alias");
        additions.set(entry.attach_seq, entry.repo);
      }
      const selected = new Set(payload.repos);
      for (const [seq, mount] of attached) {
        const repo = additions.get(seq) ?? aliases.get(seq) ?? mount.repo;
        if (
          latestMount.get(key(mount.repo, mount.branch)) === seq &&
          (latestMount.get(key(repo, mount.branch)) ?? 0) <= seq
        )
          selected.delete(repo);
      }
      if (selected.size) throw new Error("Invalid recorded repository alias selection");
      for (const [seq, repo] of additions) aliases.set(seq, repo);
    } catch {
      invalid.add(event.seq);
    }
  }
  return { aliases, invalid };
}
