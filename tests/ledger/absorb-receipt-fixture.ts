import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { join } from "node:path";
import { computeEntryHash, type EventRecord } from "../../src/ledger/base/types";
import { type AbsorbFixture, type AbsorbRepo, child } from "./absorb-fixture";

/** Locate the most recent configured child verify receipt, optionally scoped to a repo. */
export function verificationReceipt(f: AbsorbFixture, repo?: AbsorbRepo) {
  const receipt = f
    .status(child)
    .events.findLast(
      (event) =>
        (!repo || event.repo === repo.name) &&
        event.event_type === "EVIDENCE_CAPTURED" &&
        JSON.parse(event.payload_json).kind === "verify",
    );
  expect(receipt).toBeDefined();
  return receipt!;
}

/** Change one fixture event and rechain its suffix so persisted event references can be re-bound. */
export function rewriteFixtureHistory<T>(
  f: AbsorbFixture,
  target: EventRecord,
  edit: (payload: T) => void,
): string {
  const db = new Database(join(f.s.work, ".workbench/ledger/ledger.sqlite"));
  try {
    return db.transaction(() => {
      const trigger = db
        .query<{ sql: string }, []>("SELECT sql FROM sqlite_schema WHERE name='trg_events_no_update'")
        .get()!;
      db.run("DROP TRIGGER trg_events_no_update");
      const suffix = db
        .query<EventRecord, [string, number]>("SELECT * FROM events WHERE task_id=? AND seq>=? ORDER BY seq")
        .all(target.task_id, target.seq);
      let previousHash = target.prev_hash;
      for (const event of suffix) {
        if (event.seq === target.seq) {
          const payload = JSON.parse(event.payload_json) as T;
          edit(payload);
          event.payload_json = JSON.stringify(payload);
        }
        event.prev_hash = previousHash;
        previousHash = computeEntryHash(event);
        db.run("UPDATE events SET payload_json=?, prev_hash=?, entry_hash=? WHERE task_id=? AND seq=?", [
          event.payload_json,
          event.prev_hash,
          previousHash,
          event.task_id,
          event.seq,
        ]);
      }
      db.run("UPDATE tasks SET tip_hash=? WHERE task_id=?", [previousHash, target.task_id]);
      db.run(trigger.sql);
      return previousHash;
    })();
  } finally {
    db.close();
  }
}

/** Recreate the pre-selection receipt schema for regressions that exercise historical inheritance. */
export function useHistoricalReceipt(f: AbsorbFixture, event: EventRecord) {
  rewriteFixtureHistory<{ meta: Record<string, unknown> }>(f, event, ({ meta }) => {
    for (const key of [
      "selection_version",
      "base_sha",
      "changed_files_sha256",
      "selected_stages",
      "skipped_stages",
    ])
      delete meta[key];
  });
}

/** Execute the child checks, then preserve their result in the historical receipt schema. */
export function verifyHistoricalChild(f: AbsorbFixture, repo: AbsorbRepo, ...options: string[]) {
  f.verify("child", repo, ...options);
  useHistoricalReceipt(f, verificationReceipt(f, repo));
}
