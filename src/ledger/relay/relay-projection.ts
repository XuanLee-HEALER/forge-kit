import { redactSecrets } from "../../shared/redact";
import { trimUtf8 } from "../base/text";
import type { TaskReadAccess } from "../base/types";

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

type Relay = RelaySnapshot & { seq: number };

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
  relay: Relay,
  display: (value: string, bytes: number) => string | null = (value) => value,
): string[] {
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
export function latestRelay(ledger: TaskReadAccess, taskId: string): Relay | undefined {
  const row = ledger.db
    .query<{ seq: number; payload_json: string }, [string, string]>(
      "SELECT seq, payload_json FROM events WHERE task_id=? AND event_type=? ORDER BY seq DESC LIMIT 1",
    )
    .get(taskId, relayEventType);
  if (!row) return;
  return { ...(JSON.parse(row.payload_json) as RelaySnapshot), seq: row.seq };
}
