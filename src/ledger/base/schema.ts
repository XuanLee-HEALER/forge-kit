import type { Database } from "bun:sqlite";
import { withImmediateTx } from "./transactions";
import { readLedgerSchemaVersion, SCHEMA_VERSION } from "./schema-version";
export { verify } from "./chain-check";

export function ensureInitialized(db: Database): void {
  const version = readLedgerSchemaVersion(db);
  if (version === SCHEMA_VERSION) return;
  // v7 and v8 already selected its journal mode. Reconfiguring it can race with another
  // initializer's immediate transaction before SQLite can wait for that writer.
  if (version !== 7 && version !== 8) db.run("PRAGMA journal_mode = WAL;");
  db.run("PRAGMA synchronous = NORMAL;");
  db.run("PRAGMA foreign_keys = OFF");
  try {
    withImmediateTx(db, () => {
      const { user_version } = db.query("PRAGMA user_version").get() as { user_version: number };
      if (user_version === SCHEMA_VERSION) return;
      if (user_version > SCHEMA_VERSION) throw new Error("Unsupported newer ledger schema");
      if (
        user_version < 4 &&
        db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tasks'").get()
      ) {
        createTasks(db, "tasks_v4");
        const columns =
          "task_id,title,status,endpoint,verification_depth,open_blockers,last_verified_sha,tip_hash,created_at,updated_at,closed_at";
        db.run(`INSERT INTO tasks_v4(rowid,${columns}) SELECT rowid,${columns} FROM tasks;
                 DROP TABLE tasks; ALTER TABLE tasks_v4 RENAME TO tasks`);
      } else if (user_version < 4) createTasks(db, "tasks");
      if (user_version < 8) initSchema(db);
      if (user_version < 7) {
        db.run("ALTER TABLE tasks ADD COLUMN parent_task_id TEXT REFERENCES tasks(task_id)");
        db.run("CREATE INDEX idx_tasks_parent ON tasks(parent_task_id)");
      }
      if (user_version < 8) initBreakGlassSchema(db);
      createTasks(db, "tasks_v9");
      db.run("ALTER TABLE tasks_v9 ADD COLUMN parent_task_id TEXT REFERENCES tasks(task_id)");
      const columns =
        "task_id,title,status,endpoint,verification_depth,open_blockers,last_verified_sha,tip_hash,created_at,updated_at,closed_at,parent_task_id";
      db.run(`INSERT INTO tasks_v9(rowid,${columns}) SELECT rowid,${columns} FROM tasks;
               DROP TABLE tasks; ALTER TABLE tasks_v9 RENAME TO tasks;
               CREATE INDEX idx_tasks_parent ON tasks(parent_task_id)`);
      if (db.query("PRAGMA foreign_key_check").get())
        throw new Error("Ledger migration failed foreign_key_check");
      db.run(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    });
  } finally {
    db.run("PRAGMA foreign_keys = ON");
  }
}

function createTasks(db: Database, name: "tasks" | "tasks_v4" | "tasks_v9") {
  db.run(`CREATE TABLE ${name} (
        task_id            TEXT PRIMARY KEY,
        title              TEXT NOT NULL,
        status             TEXT NOT NULL CHECK (status IN ('OPEN','HANDED_OFF','CLOSED','CANCELLED','ABANDONED')),
        endpoint           TEXT NOT NULL,
        verification_depth TEXT NOT NULL,
        open_blockers      INTEGER NOT NULL DEFAULT 0,
        last_verified_sha  TEXT,
        tip_hash           TEXT NOT NULL,
        created_at         TEXT NOT NULL,
        updated_at         TEXT NOT NULL,
        closed_at          TEXT
      );`);
}

function initSchema(db: Database): void {
  db.run(`
      CREATE TABLE IF NOT EXISTS fast_track_envelopes (
        envelope_id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
        status TEXT NOT NULL CHECK(status IN ('PENDING','ACTIVE','REDEEMED','DEGRADED','REVOKED','EXPIRED')),
        target_endpoint TEXT NOT NULL CHECK(target_endpoint IN ('fat','pr','prod')),
        allowed_repos_json TEXT NOT NULL, allowed_path_globs_json TEXT NOT NULL, spec_hashes_json TEXT NOT NULL,
        freeze_seq INTEGER NOT NULL, base_shas_json TEXT NOT NULL, policy_hash TEXT NOT NULL, scope_hash TEXT NOT NULL,
        run_token TEXT, ttl_minutes INTEGER NOT NULL, approved_session_id TEXT, approved_at TEXT, expires_at TEXT, degraded_reason TEXT,
        redeemed_at TEXT, redeemed_runbook_id TEXT REFERENCES runbooks(runbook_id), created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS exact_ship_envelopes (
        envelope_id TEXT PRIMARY KEY REFERENCES fast_track_envelopes(envelope_id),
        runbook_id TEXT NOT NULL UNIQUE REFERENCES runbooks(runbook_id),
        actions_hash TEXT NOT NULL, endpoint TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ship_action_receipts (
        envelope_id TEXT NOT NULL REFERENCES exact_ship_envelopes(envelope_id),
        action_index INTEGER NOT NULL, action_hash TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('claimed','confirmed')), owner_pid INTEGER NOT NULL,
        created_at TEXT NOT NULL, confirmed_at TEXT, observation TEXT,
        PRIMARY KEY(envelope_id,action_index)
      );
      CREATE TABLE IF NOT EXISTS task_handoffs (
        task_id TEXT PRIMARY KEY REFERENCES tasks(task_id) ON DELETE CASCADE,
        handed_off_at TEXT NOT NULL, ledger_tip TEXT NOT NULL, items_json TEXT NOT NULL,
        sql_files_json TEXT NOT NULL, rollback_plan TEXT
      );
      CREATE TABLE IF NOT EXISTS releases (
        release_id TEXT PRIMARY KEY, title TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('DRAFT','VERIFIED','APPROVED','COMPLETED','CANCELLED')),
        runbook_id TEXT, sql_files_json TEXT NOT NULL, rollback_plan TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, completed_at TEXT
      );
      CREATE TABLE IF NOT EXISTS release_items (
        release_id TEXT NOT NULL REFERENCES releases(release_id) ON DELETE CASCADE,
        task_id TEXT NOT NULL REFERENCES tasks(task_id), repo TEXT NOT NULL, branch TEXT NOT NULL, base_branch TEXT NOT NULL,
        pr_number INTEGER NOT NULL, pr_url TEXT NOT NULL, expected_head_sha TEXT NOT NULL,
        verified_head_sha TEXT, ledger_tip TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('PENDING','VERIFIED','STALE_PR','MERGED')),
        merge_order INTEGER NOT NULL, PRIMARY KEY(release_id,task_id,repo,pr_number)
      );
      CREATE TABLE IF NOT EXISTS task_repos (
        repo        TEXT NOT NULL,
        branch      TEXT NOT NULL,
        worktree    TEXT,
        task_id     TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
        base_sha    TEXT,
        head_sha    TEXT,
        attached_at TEXT NOT NULL,
        PRIMARY KEY (repo, branch, task_id)
      );
      CREATE INDEX IF NOT EXISTS idx_task_repos_lookup ON task_repos(repo, branch);
      CREATE INDEX IF NOT EXISTS idx_task_repos_head ON task_repos(repo, head_sha);

      CREATE TABLE IF NOT EXISTS task_blockers (
        task_id    TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
        blocker_id TEXT NOT NULL,
        status     TEXT NOT NULL CHECK (status IN ('OPEN','CLOSED')),
        summary    TEXT NOT NULL,
        opened_at  TEXT NOT NULL,
        closed_at  TEXT,
        PRIMARY KEY (task_id, blocker_id)
      );

      CREATE TABLE IF NOT EXISTS events (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id      TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
        seq          INTEGER NOT NULL,
        ts           TEXT NOT NULL,
        event_type   TEXT NOT NULL,
        actor        TEXT NOT NULL,
        session_id   TEXT,
        tool_use_id  TEXT,
        repo         TEXT,
        branch       TEXT,
        sha          TEXT,
        payload_json TEXT NOT NULL,
        prev_hash    TEXT NOT NULL,
        entry_hash   TEXT NOT NULL,
        UNIQUE(task_id, seq)
      );
      CREATE INDEX IF NOT EXISTS idx_events_task_seq ON events(task_id, seq);
      CREATE INDEX IF NOT EXISTS idx_events_type_sha ON events(task_id, event_type, sha);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_events_tool_use_idemp
        ON events(task_id, tool_use_id) WHERE tool_use_id IS NOT NULL;

      CREATE TRIGGER IF NOT EXISTS trg_events_no_update
      BEFORE UPDATE ON events
      BEGIN
        SELECT RAISE(ABORT, 'ledger events are immutable');
      END;

      CREATE TABLE IF NOT EXISTS exemptions (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        repo       TEXT NOT NULL,
        branch     TEXT NOT NULL,
        head_sha   TEXT,
        reason     TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_exemptions_lookup ON exemptions(repo, branch);

      CREATE TABLE IF NOT EXISTS runbooks (
        runbook_id          TEXT PRIMARY KEY,
        task_id             TEXT,
        title               TEXT NOT NULL,
        status              TEXT NOT NULL CHECK (status IN ('PENDING','APPROVED','COMPLETED','REVOKED')),
        actions_json        TEXT NOT NULL,
        actions_hash        TEXT NOT NULL,
        created_at          TEXT NOT NULL,
        approved_at         TEXT,
        approved_session_id TEXT,
        expires_at          TEXT,
        completed_at        TEXT,
        revoked_at          TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_runbooks_status_session
        ON runbooks(status, approved_session_id);

      CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
        task_id,
        event_type,
        payload_json,
        content='events',
        content_rowid='id'
      );

      CREATE TRIGGER IF NOT EXISTS trg_events_ai AFTER INSERT ON events BEGIN
        INSERT INTO events_fts(rowid, task_id, event_type, payload_json)
        VALUES (new.id, new.task_id, new.event_type, new.payload_json);
      END;

      CREATE TRIGGER IF NOT EXISTS trg_events_ad AFTER DELETE ON events BEGIN
        INSERT INTO events_fts(events_fts, rowid, task_id, event_type, payload_json)
        VALUES ('delete', old.id, old.task_id, old.event_type, old.payload_json);
      END;
    `);
}

/** Keep the global mode and its audit independent of task lifecycle and event history. */
function initBreakGlassSchema(db: Database): void {
  db.run(`
    CREATE TABLE break_glass (
      break_glass_id TEXT PRIMARY KEY,
      reason TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('PREPARED','ACTIVE','CLOSED','REVOKED')),
      session_id TEXT,
      ttl_minutes INTEGER NOT NULL CHECK(ttl_minutes BETWEEN 1 AND 60),
      prepared_at TEXT NOT NULL,
      activated_at TEXT,
      expires_at TEXT,
      exited_at TEXT,
      exit_summary TEXT
    );
    CREATE UNIQUE INDEX idx_break_glass_unsettled ON break_glass((1))
      WHERE status IN ('PREPARED','ACTIVE');
    CREATE TABLE break_glass_commands (
      id INTEGER PRIMARY KEY,
      break_glass_id TEXT NOT NULL REFERENCES break_glass(break_glass_id),
      session_id TEXT NOT NULL,
      tool_use_id TEXT,
      command TEXT NOT NULL,
      cwd TEXT NOT NULL,
      ts TEXT NOT NULL,
      returned_at TEXT,
      exit_code INTEGER
    );
    CREATE INDEX idx_break_glass_commands_order ON break_glass_commands(break_glass_id,id);
    CREATE INDEX idx_break_glass_commands_pending ON break_glass_commands(session_id,id)
      WHERE returned_at IS NULL;
    CREATE UNIQUE INDEX idx_break_glass_commands_event ON break_glass_commands(session_id,tool_use_id)
      WHERE tool_use_id IS NOT NULL;
  `);
}
