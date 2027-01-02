import { verify as verifyChain } from "../base/chain-check";
import { redactSecrets } from "../../shared/redact";
import { trimUtf8 } from "../base/text";
import { getSpecState } from "../spec/spec-state";
import { currentTaskCheckout } from "../task-checkout/checkout";
import type { TaskRepoRecord, TaskReadAccess } from "../base/types";

import { relayEventType } from "../base/memory-events";
export { relayEventType } from "../base/memory-events";

export type RelaySnapshot = {
  summary: string;
  next: string;
  completed: string[];
  remaining: string[];
  risk: string[];
  freeze_seq: number | null;
  repos: { repo: string; branch: string; head: string }[];
};

type RecordedRelay = RelaySnapshot & { seq: number };
type Relay = RecordedRelay & { stale: boolean; stale_reasons: string[] };

export type RelayBinding = { attachment: TaskRepoRecord; liveHead: string | null };

/** Inspect the raw attachment identity and live checkout once for all memory projections. */
export function relayBindings(ledger: TaskReadAccess, taskId: string): RelayBinding[] {
  return ledger
    .getTaskRepos(taskId)
    .sort((a, b) =>
      a.repo < b.repo ? -1 : a.repo > b.repo ? 1 : a.branch < b.branch ? -1 : a.branch > b.branch ? 1 : 0,
    )
    .map((attachment) => {
      try {
        return {
          attachment,
          liveHead: currentTaskCheckout(ledger.workbenchRoot, attachment, "projection").head,
        };
      } catch {
        return { attachment, liveHead: null };
      }
    });
}

/** Keep command whitespace visible in Markdown and escape controls that could alter the display. */
function nextRow(value: string): string {
  const next = redactSecrets(value);
  const controls = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/u;
  if (controls.test(next)) {
    const json = Array.from(JSON.stringify(next), (character) =>
      controls.test(character) ? "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0") : character,
    ).join("");
    return "Next (JSON string): " + json;
  }
  if (!/[^\S ]| {2}/u.test(next)) return "Next: " + next;
  const fenceLength = (next.match(/~+/g) ?? []).reduce((length, run) => Math.max(length, run.length + 1), 3);
  const fence = "~".repeat(fenceLength);
  return `Next:\n\n${fence}\n${next}\n${fence}`;
}

/** Keep the next step whole so a partial command cannot be mistaken for the recorded action. */
export function fitRelayRow(row: string, bytes: number): string {
  if (Buffer.byteLength(row) <= bytes) return row;
  if (row.startsWith("Next:") || row.startsWith("Next (JSON string):")) return "Next: …";
  return trimUtf8(row, bytes - 3) + "…";
}

/** Present the recorded facts in order of recovery priority, preserving every recorded SHA. */
export function relayRows(
  relay: RecordedRelay & Partial<Pick<Relay, "stale" | "stale_reasons">>,
  display: (value: string, bytes: number) => string | null = (value) => value,
): string[] {
  if (relay.stale) {
    return [`[STALE] Relay #${relay.seq} · Read current task state.`];
  }
  return [
    `Relay #${relay.seq} · ${relay.freeze_seq === null ? "No freeze" : "freeze #" + relay.freeze_seq}`,
    "Summary: " + display(relay.summary, Infinity),
    nextRow(relay.next),
    ...relay.repos.map(
      ({ repo, branch, head }) =>
        `Recorded HEAD ${head} · ${display(repo, Infinity)}:${display(branch, Infinity)}`,
    ),
    ...relay.risk.map((risk) => "Risk: " + display(risk, Infinity)),
    ...relay.completed.map((item) => "Completed: " + display(item, Infinity)),
    ...relay.remaining.map((item) => "Remaining: " + display(item, Infinity)),
  ];
}

/** Return the latest relay within the caller's OPEN-task read snapshot. */
export function latestRelay(
  ledger: TaskReadAccess,
  taskId: string,
  freezeSeq?: number | null,
  bindings?: RelayBinding[],
): Relay | undefined {
  const row = ledger.db
    .query<{ seq: number; payload_json: string }, [string, string]>(
      "SELECT seq, payload_json FROM events WHERE task_id=? AND event_type=? ORDER BY seq DESC LIMIT 1",
    )
    .get(taskId, relayEventType);
  if (!row) return;
  const relay = JSON.parse(row.payload_json) as RelaySnapshot;
  const currentFreeze =
    freezeSeq === undefined ? getSpecState(ledger, taskId, { metadataOnly: true }).freeze_seq : freezeSeq;
  const reasons: string[] = [];
  if (currentFreeze !== null && currentFreeze !== relay.freeze_seq) reasons.push("freeze_changed");
  const changes = ledger.db
    .query<{ seq: number; event_type: string }, [string, number]>(
      `SELECT seq, event_type FROM events WHERE task_id=? AND seq>? AND event_type IN
    ('SPEC_AMENDED','SPEC_FROZEN','SPEC_CONFIRMED','DECISION_LOCKED','DECISION_SUPERSEDED','PHASE_STARTED','PHASE_CHECKPOINTED','PHASE_PIVOTED') ORDER BY seq`,
    )
    .all(taskId, row.seq);
  reasons.push(...changes.map(({ seq, event_type }) => `event:${event_type}#${seq}`));
  const current = bindings ?? relayBindings(ledger, taskId);
  for (const { repo, branch, head } of [...relay.repos].sort((a, b) =>
    a.repo < b.repo ? -1 : a.repo > b.repo ? 1 : a.branch < b.branch ? -1 : a.branch > b.branch ? 1 : 0,
  )) {
    const binding = current.find(
      ({ attachment }) =>
        redactSecrets(attachment.repo) === repo && redactSecrets(attachment.branch) === branch,
    );
    const target = `${repo}:${branch}`;
    if (!binding) {
      reasons.push("attachment_missing:" + target);
      continue;
    }
    if (binding.attachment.head_sha && binding.attachment.head_sha !== head)
      reasons.push("bound_head_changed:" + target);
    if (binding.liveHead && binding.liveHead !== head) reasons.push("live_head_changed:" + target);
  }
  return { ...relay, seq: row.seq, stale: reasons.length > 0, stale_reasons: reasons };
}

/** Read an intact, current relay in a single ledger snapshot for external consumers. */
export function currentRelay(ledger: TaskReadAccess, taskId: string, expected?: number): number | null {
  return ledger.db
    .transaction(() => {
      if (ledger.getTask(taskId)?.status !== "OPEN" || !verifyChain(ledger, taskId).ok) return null;
      const bindings = relayBindings(ledger, taskId);
      const relay = latestRelay(ledger, taskId, undefined, bindings);
      if (!relay || relay.stale || (expected !== undefined && relay.seq !== expected)) return null;
      if (bindings.length !== relay.repos.length || bindings.some(({ liveHead }) => !liveHead)) return null;
      return relay.seq;
    })
    .deferred();
}
