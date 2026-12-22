import type { TaskReadAccess } from "../types";

export const relayEventType = "SESSION_RELAY_RECORDED";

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

/** Present the recorded facts in order of recovery priority, preserving every recorded SHA. */
export function relayRows(
  relay: Relay,
  display: (value: string, bytes: number) => string | null = (value) => value,
): string[] {
  return [
    `Relay #${relay.seq} · ${relay.freeze_seq === null ? "No freeze" : "freeze #" + relay.freeze_seq}`,
    "Summary: " + display(relay.summary, Infinity),
    "Next: " + display(relay.next, Infinity),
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
