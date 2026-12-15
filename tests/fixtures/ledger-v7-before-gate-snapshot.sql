-- Written by the v0.12.0 baseline CLI at 77f48e8380f3ae399ae59032d9c5d2e9fe43bebd.
PRAGMA user_version=7;
PRAGMA foreign_keys=OFF;
BEGIN TRANSACTION;
CREATE TABLE tasks (
        task_id            TEXT PRIMARY KEY,
        title              TEXT NOT NULL,
        status             TEXT NOT NULL CHECK (status IN ('OPEN','HANDED_OFF','CLOSED','CANCELLED')),
        endpoint           TEXT NOT NULL,
        verification_depth TEXT NOT NULL,
        open_blockers      INTEGER NOT NULL DEFAULT 0,
        last_verified_sha  TEXT,
        tip_hash           TEXT NOT NULL,
        created_at         TEXT NOT NULL,
        updated_at         TEXT NOT NULL,
        closed_at          TEXT
      , parent_task_id TEXT REFERENCES tasks(task_id));
INSERT INTO tasks VALUES('existing-history','Existing archive','CLOSED','investigation','full',0,'{}','dd403e03a700a46c1cb13ac65813f93a55456367dab756d55e6f57518ffdabdf','2026-12-15T06:40:42.650Z','2026-12-15T06:40:42.767Z','2026-12-15T06:40:42.767Z',NULL);
INSERT INTO tasks VALUES('pending-history','Open in baseline','OPEN','investigation','full',0,'{}','354105498056517f8cca3bc5f413d3855b6c9237fb6537ca9ece32907459f167','2026-12-15T06:40:42.831Z','2026-12-15T06:40:42.888Z',NULL,NULL);
CREATE TABLE fast_track_envelopes (
        envelope_id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
        status TEXT NOT NULL CHECK(status IN ('PENDING','ACTIVE','REDEEMED','DEGRADED','REVOKED','EXPIRED')),
        target_endpoint TEXT NOT NULL CHECK(target_endpoint IN ('fat','pr','prod')),
        allowed_repos_json TEXT NOT NULL, allowed_path_globs_json TEXT NOT NULL, spec_hashes_json TEXT NOT NULL,
        freeze_seq INTEGER NOT NULL, base_shas_json TEXT NOT NULL, policy_hash TEXT NOT NULL, scope_hash TEXT NOT NULL,
        run_token TEXT, ttl_minutes INTEGER NOT NULL, approved_session_id TEXT, approved_at TEXT, expires_at TEXT, degraded_reason TEXT,
        redeemed_at TEXT, redeemed_runbook_id TEXT REFERENCES runbooks(runbook_id), created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
CREATE TABLE exact_ship_envelopes (
        envelope_id TEXT PRIMARY KEY REFERENCES fast_track_envelopes(envelope_id),
        runbook_id TEXT NOT NULL UNIQUE REFERENCES runbooks(runbook_id),
        actions_hash TEXT NOT NULL, endpoint TEXT NOT NULL
      );
CREATE TABLE ship_action_receipts (
        envelope_id TEXT NOT NULL REFERENCES exact_ship_envelopes(envelope_id),
        action_index INTEGER NOT NULL, action_hash TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('claimed','confirmed')), owner_pid INTEGER NOT NULL,
        created_at TEXT NOT NULL, confirmed_at TEXT, observation TEXT,
        PRIMARY KEY(envelope_id,action_index)
      );
CREATE TABLE task_handoffs (
        task_id TEXT PRIMARY KEY REFERENCES tasks(task_id) ON DELETE CASCADE,
        handed_off_at TEXT NOT NULL, ledger_tip TEXT NOT NULL, items_json TEXT NOT NULL,
        sql_files_json TEXT NOT NULL, rollback_plan TEXT
      );
CREATE TABLE releases (
        release_id TEXT PRIMARY KEY, title TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('DRAFT','VERIFIED','APPROVED','COMPLETED','CANCELLED')),
        runbook_id TEXT, sql_files_json TEXT NOT NULL, rollback_plan TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, completed_at TEXT
      );
CREATE TABLE release_items (
        release_id TEXT NOT NULL REFERENCES releases(release_id) ON DELETE CASCADE,
        task_id TEXT NOT NULL REFERENCES tasks(task_id), repo TEXT NOT NULL, branch TEXT NOT NULL, base_branch TEXT NOT NULL,
        pr_number INTEGER NOT NULL, pr_url TEXT NOT NULL, expected_head_sha TEXT NOT NULL,
        verified_head_sha TEXT, ledger_tip TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('PENDING','VERIFIED','STALE_PR','MERGED')),
        merge_order INTEGER NOT NULL, PRIMARY KEY(release_id,task_id,repo,pr_number)
      );
CREATE TABLE task_repos (
        repo        TEXT NOT NULL,
        branch      TEXT NOT NULL,
        worktree    TEXT,
        task_id     TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
        base_sha    TEXT,
        head_sha    TEXT,
        attached_at TEXT NOT NULL,
        PRIMARY KEY (repo, branch, task_id)
      );
CREATE TABLE task_blockers (
        task_id    TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
        blocker_id TEXT NOT NULL,
        status     TEXT NOT NULL CHECK (status IN ('OPEN','CLOSED')),
        summary    TEXT NOT NULL,
        opened_at  TEXT NOT NULL,
        closed_at  TEXT,
        PRIMARY KEY (task_id, blocker_id)
      );
CREATE TABLE events (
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
INSERT INTO events VALUES(1,'existing-history',1,'2026-12-15T06:40:42.650Z','TASK_OPENED','agent','fixture-old',NULL,NULL,NULL,NULL,'{"assumptions_gate":true,"base_sha":null,"endpoint":"investigation","specs_only":true,"title":"Existing archive","verification_depth":"full","workflow_version":"0.5"}','GENESIS','cf9fd6881e476be5079cfafc5c2cd629fd9bbf07a3067fe6e14ecc2a0ab0114b');
INSERT INTO events VALUES(2,'existing-history',2,'2026-12-15T06:40:42.708Z','DECISION_LOCKED','agent',NULL,NULL,NULL,NULL,NULL,'{"key":"observed","summary":"Known historical witness","supersedes_seq":null}','cf9fd6881e476be5079cfafc5c2cd629fd9bbf07a3067fe6e14ecc2a0ab0114b','784a1d2b65e06f59c50072d25f98a545af4448306b4e4635948e5b22070a8976');
INSERT INTO events VALUES(3,'existing-history',3,'2026-12-15T06:40:42.767Z','TASK_CLOSED','agent','fixture-old',NULL,NULL,NULL,NULL,'{"summary":"Historical work completed"}','784a1d2b65e06f59c50072d25f98a545af4448306b4e4635948e5b22070a8976','dd403e03a700a46c1cb13ac65813f93a55456367dab756d55e6f57518ffdabdf');
INSERT INTO events VALUES(4,'pending-history',1,'2026-12-15T06:40:42.831Z','TASK_OPENED','agent','fixture-old',NULL,NULL,NULL,NULL,'{"assumptions_gate":true,"base_sha":null,"endpoint":"investigation","specs_only":true,"title":"Open in baseline","verification_depth":"full","workflow_version":"0.5"}','GENESIS','20f0447fa56ffaaf67e3caa36e61d7e56d3b12b5d7ef918254e2e8b2c3190ee2');
INSERT INTO events VALUES(5,'pending-history',2,'2026-12-15T06:40:42.888Z','DECISION_LOCKED','agent',NULL,NULL,NULL,NULL,NULL,'{"key":"pending","summary":"A retained decision","supersedes_seq":null}','20f0447fa56ffaaf67e3caa36e61d7e56d3b12b5d7ef918254e2e8b2c3190ee2','354105498056517f8cca3bc5f413d3855b6c9237fb6537ca9ece32907459f167');
CREATE TABLE exemptions (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        repo       TEXT NOT NULL,
        branch     TEXT NOT NULL,
        head_sha   TEXT,
        reason     TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT
      );
CREATE TABLE runbooks (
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
CREATE VIRTUAL TABLE events_fts USING fts5(
        task_id,
        event_type,
        payload_json,
        content='events',
        content_rowid='id'
      );
INSERT INTO events_fts(events_fts) VALUES('rebuild');
CREATE TRIGGER trg_events_no_update
      BEFORE UPDATE ON events
      BEGIN
        SELECT RAISE(ABORT, 'ledger events are immutable');
      END;
CREATE TRIGGER trg_events_ai AFTER INSERT ON events BEGIN
        INSERT INTO events_fts(rowid, task_id, event_type, payload_json)
        VALUES (new.id, new.task_id, new.event_type, new.payload_json);
      END;
CREATE TRIGGER trg_events_ad AFTER DELETE ON events BEGIN
        INSERT INTO events_fts(events_fts, rowid, task_id, event_type, payload_json)
        VALUES ('delete', old.id, old.task_id, old.event_type, old.payload_json);
      END;
CREATE INDEX idx_task_repos_lookup ON task_repos(repo, branch);
CREATE INDEX idx_task_repos_head ON task_repos(repo, head_sha);
CREATE INDEX idx_events_task_seq ON events(task_id, seq);
CREATE INDEX idx_events_type_sha ON events(task_id, event_type, sha);
CREATE UNIQUE INDEX idx_events_tool_use_idemp
        ON events(task_id, tool_use_id) WHERE tool_use_id IS NOT NULL;
CREATE INDEX idx_exemptions_lookup ON exemptions(repo, branch);
CREATE INDEX idx_runbooks_status_session
        ON runbooks(status, approved_session_id);
CREATE INDEX idx_tasks_parent ON tasks(parent_task_id);
COMMIT;
