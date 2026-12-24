import type { Database } from "bun:sqlite";
const schemaObjects = [
  "tasks",
  "task_repos",
  "task_blockers",
  "events",
  "events_fts",
  "runbooks",
  "fast_track_envelopes",
  "exact_ship_envelopes",
  "ship_action_receipts",
  "task_handoffs",
  "releases",
  "release_items",
];

/** Probe the expected table and parent-column shape without reading event contents. */
export function matchesUiSchema(db: Database, parentSchema: boolean): boolean {
  const hasParent = db.query("SELECT 1 FROM pragma_table_info('tasks') WHERE name='parent_task_id'").get();
  if (Boolean(hasParent) !== parentSchema) return false;
  const placeholders = schemaObjects.map(() => "?").join(",");
  const row = db
    .query<{ count: number }, string[]>(
      `SELECT COUNT(*) AS count FROM sqlite_schema WHERE type='table' AND name IN (${placeholders})`,
    )
    .get(...schemaObjects);
  return row?.count === schemaObjects.length;
}
