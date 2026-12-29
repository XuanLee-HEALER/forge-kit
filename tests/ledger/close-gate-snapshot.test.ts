import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { snapshot } from "../helpers/ledger-snapshot";
import { success } from "../helpers/lifecycle-fixture";
import { childSession, parentSession, withParentFixture } from "./parent-fixture";

type Fixture = Parameters<Parameters<typeof withParentFixture>[0]>[0];
type Repo = ReturnType<Fixture["repo"]>;
type Gate = { state: string; missing: string[] };
type Attachment = {
  repo: string;
  branch: string;
  head_sha: string | null;
  freeze_seq: number | null;
  readiness: Gate;
  stages: Record<"spec" | "review" | "verify" | "ship", Gate>;
  fat?: Gate;
};
type GateSnapshot = {
  captured_at: string;
  endpoint: string;
  force_incomplete: boolean;
  force_reason: string | null;
  readiness: Gate;
  attachments: Attachment[];
};

const timeout = 45_000;
const passing = { state: "pass", missing: [] };
const stages = {
  spec: passing,
  review: passing,
  verify: passing,
  ship: passing,
};
const force = ["--force-incomplete", "--reason", "Fixture operator accepted incomplete evidence"];

function binding(repo: Repo, branch: string) {
  return ["--repo", repo.name, "--branch", branch];
}

function attach(f: Fixture, id: string, repo: Repo, branch: string, head = repo.branchHead(branch)) {
  f.ledger(
    parentSession,
    "attach",
    id,
    ...binding(repo, branch),
    "--worktree",
    repo.dir,
    "--base",
    repo.base,
    "--head",
    head,
  );
}

function publish(f: Fixture, id: string, repo: Repo, branch: string, head: string) {
  repo.git("push", "origin", branch);
  f.ledger(parentSession, "push-sync", id, ...binding(repo, branch));
  const event = f.status(id).events.at(-1);
  expect(event).toMatchObject({ event_type: "EVIDENCE_CAPTURED", repo: repo.name, branch, sha: head });
  expect(JSON.parse(event.payload_json)).toMatchObject({ kind: "push", source: "tool", status: "pass" });
}

function assertClosed(f: Fixture, id: string, endpoint: string, reason?: string) {
  const { task, events } = f.status(id);
  const closed = events.filter((event: { event_type: string }) => event.event_type === "TASK_CLOSED");
  expect(closed).toHaveLength(1);
  const event = closed[0];
  expect(task).toMatchObject({
    status: "CLOSED",
    closed_at: event.ts,
    updated_at: event.ts,
    tip_hash: event.entry_hash,
  });
  const payload = JSON.parse(event.payload_json);
  const gate = payload.gate_snapshot as GateSnapshot;
  expect(gate).toMatchObject({ captured_at: event.ts, endpoint, force_incomplete: reason !== undefined });
  expect(gate).toHaveProperty("force_reason");
  expect(gate.force_reason ?? "").toBe(reason ?? "");
  if (reason !== undefined) expect(payload).toMatchObject({ force_incomplete: true, force_reason: reason });
  else expect(payload).not.toHaveProperty("force_incomplete");
  expect(f.ledger(parentSession, "verify", "--task", id, "--json")).toMatchObject({ ok: true });
  return { gate, payload, event };
}

function dbExec(f: Fixture, sql: string, ...args: string[]) {
  const db = new Database(join(f.s.work, ".workbench/ledger/ledger.sqlite"), { create: false });
  try {
    db.query(sql).run(...args);
  } finally {
    db.close();
  }
}

function rejectClose(f: Fixture, id: string, diagnostic: RegExp, ...args: string[]) {
  const before = f.status(id);
  const beforeDb = snapshot(f.s.work);
  const auditPath = join(f.s.work, ".workbench/audit");
  const legacyArchive = join(f.s.work, ".workbench/ledger/archive");
  expect(existsSync(auditPath)).toBe(false);
  expect(existsSync(legacyArchive)).toBe(false);
  const result = f.call(parentSession, "close", id, ...args);
  expect(result.code, result.out + result.err).toBe(1);
  expect(result.out + result.err).toMatch(diagnostic);
  expect(f.status(id)).toEqual(before);
  expect(snapshot(f.s.work)).toEqual(beforeDb);
  expect(existsSync(auditPath)).toBe(false);
  expect(existsSync(legacyArchive)).toBe(false);
}

test(
  "T01 regular multi-repo push close captures the delivered HEADs and their gates",
  () =>
    withParentFixture((f) => {
      f.config.extensions.delivery.endpoint = "push";
      f.configure();
      const id = "dual-push";
      const app = f.repo("app");
      const other = f.repo("other");
      const appBranch = "feat/app";
      const otherBranch = "feat/other";
      app.git("switch", "-c", appBranch);
      other.git("switch", "-c", otherBranch);
      const oldHead = app.commit(appBranch, "app-original");
      const otherHead = other.commit(otherBranch, "other-candidate");
      f.open(parentSession, id, "push");
      attach(f, id, app, appBranch, oldHead);
      attach(f, id, other, otherBranch, otherHead);
      const freeze = f.freeze(parentSession, id);
      f.recordReviewAndVerify(parentSession, id, app, appBranch);
      publish(f, id, app, appBranch, oldHead);

      const newHead = app.commit(appBranch, "app-current");
      const attachedApp = () => f.status(id).repos.find((row: { repo: string }) => row.repo === app.name);
      expect(attachedApp().head_sha).toBe(oldHead);
      expect(new Set([oldHead, newHead, otherHead]).size).toBe(3);
      f.recordReviewAndVerify(parentSession, id, app, appBranch);
      f.recordReviewAndVerify(parentSession, id, other, otherBranch);
      publish(f, id, other, otherBranch, otherHead);

      rejectClose(f, id, new RegExp("push delivery evidence for app@" + newHead.slice(0, 8)));
      publish(f, id, app, appBranch, newHead);

      const result = f.ledger(parentSession, "close", id, "--summary", "Fixture delivery complete");
      const { gate, payload, event } = assertClosed(f, id, "push");
      expect(payload.summary).toBe("Fixture delivery complete");
      expect(gate.readiness).toEqual(passing);
      expect(gate.attachments).toHaveLength(2);
      expect(gate.attachments).toMatchObject([
        {
          repo: app.name,
          branch: appBranch,
          head_sha: newHead,
          freeze_seq: freeze,
          readiness: passing,
          stages,
        },
        {
          repo: other.name,
          branch: otherBranch,
          head_sha: otherHead,
          freeze_seq: freeze,
          readiness: passing,
          stages,
        },
      ]);
      expect(readFileSync(result.archivePath, "utf8")).toContain(event.entry_hash);
      expect(readFileSync(result.archivePath, "utf8")).toContain("TASK_CLOSED");
    }),
  timeout,
);

test(
  "T02 local close without archive captures live evidence despite lagging registration",
  () =>
    withParentFixture((f) => {
      const id = "local-current";
      const repo = f.repo("app");
      const branch = "local/current";
      repo.git("switch", "-c", branch);
      const oldHead = repo.base;
      f.open(parentSession, id);
      attach(f, id, repo, branch);
      const liveHead = repo.commit(branch, "current");
      f.completeEvidence(parentSession, id, repo, branch);
      const freeze = f.status(id).spec.freeze_seq;
      dbExec(
        f,
        "UPDATE task_repos SET head_sha = ? WHERE task_id = ? AND repo = ? AND branch = ?",
        oldHead,
        id,
        repo.name,
        branch,
      );
      expect(f.status(id).repos[0].head_sha).toBe(oldHead);
      expect(repo.branchHead(branch)).toBe(liveHead);
      expect(liveHead).not.toBe(oldHead);
      expect(
        f.status(id).events.map((event: { payload_json: string }) => JSON.parse(event.payload_json).kind),
      ).not.toContain("push");

      const result = f.ledger(parentSession, "close", id, "--no-archive");
      const { gate } = assertClosed(f, id, "local");
      expect(gate.readiness).toEqual(passing);
      expect(gate.attachments).toMatchObject([
        {
          repo: repo.name,
          branch,
          head_sha: liveHead,
          freeze_seq: freeze,
          readiness: passing,
          stages: { ...stages, ship: { state: "not_applicable", missing: [] } },
        },
      ]);
      expect(result.archivePath).toBeNull();
      expect(existsSync(join(f.s.work, ".workbench/audit"))).toBe(false);
      expect(existsSync(join(f.s.work, ".workbench/ledger/archive"))).toBe(false);
    }),
  timeout,
);

test(
  "T02 investigation closes with its exemption and no invented attachments",
  () =>
    withParentFixture((f) => {
      const id = "investigation";
      f.open(parentSession, id, "investigation");
      f.ledger(parentSession, "close", id, "--no-archive");
      const { gate } = assertClosed(f, id, "investigation");
      expect(gate.readiness.missing).toEqual([]);
      expect(["pass", "not_applicable"]).toContain(gate.readiness.state);
      expect(gate.attachments).toEqual([]);
    }),
  timeout,
);

test(
  "T03 forced close preserves known failures, independent gaps, and an unavailable checkout",
  () =>
    withParentFixture((f) => {
      f.config.extensions.delivery.endpoint = "push";
      Object.assign(f.config.extensions.verification, { required_evidence: ["staging"] });
      f.configure();
      const id = "mixed-incomplete";
      const app = f.repo("app");
      const other = f.repo("other");
      const appBranch = "feat/known";
      const otherBranch = "feat/unavailable";
      app.git("switch", "-c", appBranch);
      other.git("switch", "-c", otherBranch);
      const head = app.commit(appBranch, "fixture-known");
      const stale = other.commit(otherBranch, "fixture-unavailable");
      f.open(parentSession, id, "push");
      attach(f, id, app, appBranch, head);
      attach(f, id, other, otherBranch, stale);
      const freeze = f.freeze(parentSession, id);
      f.recordReviewAndVerify(parentSession, id, app, appBranch);
      f.ledger(
        parentSession,
        "record",
        id,
        ...binding(app, appBranch),
        "--sha",
        head,
        "--kind",
        "staging",
        "--status",
        "fail",
        "--summary",
        "Fixture test failed",
      );
      const moved = join(f.s.root, "checkout-unavailable");
      renameSync(other.dir, moved);
      try {
        f.ledger(parentSession, "close", id, ...force, "--no-archive");
      } finally {
        renameSync(moved, other.dir);
      }
      const { gate } = assertClosed(f, id, "push", force[2]);
      expect(gate.readiness.state, JSON.stringify(gate, null, 2)).toBe("fail");
      expect(gate.attachments).toHaveLength(2);
      const [known, unavailable] = gate.attachments;
      expect(known).toMatchObject({
        repo: app.name,
        branch: appBranch,
        head_sha: head,
        freeze_seq: freeze,
        readiness: { state: "fail" },
        stages: {
          spec: passing,
          review: passing,
          verify: { state: "fail" },
          ship: { state: "insufficient" },
        },
      });
      expect(known.stages.verify.missing.join("\n")).toMatch(
        /Latest required evidence "staging" failed for app@/,
      );
      expect(known.stages.ship.missing.join("\n")).toMatch(/push delivery evidence for app@/);
      expect(unavailable).toMatchObject({
        repo: other.name,
        branch: otherBranch,
        head_sha: null,
        readiness: { state: "insufficient" },
      });
      expect(unavailable.readiness.missing.join("\n")).toMatch(/checkout|repository|worktree|Git|检出|仓库/i);
      expect(Object.values(unavailable.stages).every(({ state }) => state !== "pass")).toBe(true);
      const missing = gate.readiness.missing.join("\n");
      for (const gap of [
        ...known.stages.verify.missing,
        ...known.stages.ship.missing,
        ...unavailable.readiness.missing,
      ])
        expect(missing).toContain(gap);
    }),
  timeout,
);

test(
  "T03 forced close distinguishes unfrozen, fully ready, and unattached development tasks",
  () =>
    withParentFixture((f) => {
      const repo = f.repo("app");
      const branch = "feat/force";
      repo.git("switch", "-c", branch);
      const head = repo.commit(branch, "force-fixture");

      for (const id of ["unfrozen", "fully-ready", "unattached"]) {
        f.open(parentSession, id);
        if (id !== "unattached") attach(f, id, repo, branch, head);
        if (id === "fully-ready") f.completeEvidence(parentSession, id, repo, branch);
        f.ledger(parentSession, "close", id, ...force, "--no-archive");
        const { gate } = assertClosed(f, id, "local", force[2]);
        if (id === "unfrozen") {
          expect(gate.attachments).toMatchObject([
            {
              repo: repo.name,
              branch,
              head_sha: head,
              freeze_seq: null,
              stages: { spec: { state: "unfrozen" } },
            },
          ]);
          expect(gate.readiness.missing.join("\n")).toMatch(/frozen specification/i);
        } else if (id === "fully-ready") {
          expect(gate.readiness).toEqual(passing);
        } else {
          expect(gate.attachments).toEqual([]);
          expect(gate.readiness.missing.join("\n")).toMatch(/no attached repository/i);
        }
      }
    }),
  timeout,
);

test(
  "T01 ordinary FAT close retains the applicable FAT outcome",
  () =>
    withParentFixture((f) => {
      f.config.extensions.delivery.endpoint = "fat";
      Object.assign(f.config.extensions.verification, { required_evidence: ["fat"] });
      f.configure();
      const id = "fat-delivery";
      const repo = f.repo("app");
      const branch = "feat/fat";
      repo.git("switch", "-c", branch);
      const head = repo.commit(branch, "fat-candidate");
      f.open(parentSession, id, "fat");
      attach(f, id, repo, branch, head);
      f.completeEvidence(parentSession, id, repo, branch);
      repo.git("push", "origin", branch + ":refs/heads/fat");
      f.ledger(
        parentSession,
        "record",
        id,
        ...binding(repo, branch),
        "--sha",
        head,
        "--kind",
        "fat",
        "--status",
        "pass",
        "--summary",
        "FAT accepted",
      );
      f.ledger(parentSession, "close", id, "--no-archive");
      const { gate } = assertClosed(f, id, "fat");
      expect(gate.readiness).toEqual(passing);
      expect(gate.attachments).toMatchObject([
        { repo: repo.name, branch, head_sha: head, fat: passing, stages },
      ]);
    }),
  timeout,
);

test(
  "T04 superseded freeze and live HEAD evidence cannot authorize close until current proof is recorded",
  () =>
    withParentFixture((f) => {
      const id = "current-proof";
      const repo = f.repo("app");
      const branch = "feat/proof";
      repo.git("switch", "-c", branch);
      const oldHead = repo.commit(branch, "reviewed-at-first-freeze");
      f.open(parentSession, id);
      attach(f, id, repo, branch, oldHead);
      f.completeEvidence(parentSession, id, repo, branch);
      const oldFreeze = f.status(id).spec.freeze_seq;

      repo.commit(branch, "unverified-new-head");
      rejectClose(f, id, /missing completion evidence/);
      f.recordReviewAndVerify(parentSession, id, repo, branch);
      f.ledger(
        parentSession,
        "amend",
        id,
        "--scope",
        "requirement",
        "--reason",
        "Fixture changed the requirement",
      );
      const freeze = f.freeze(parentSession, id, "Verify the new requirement.");
      expect(freeze).toBeGreaterThan(oldFreeze);
      rejectClose(f, id, /missing completion evidence/);
      f.recordReviewAndVerify(parentSession, id, repo, branch);
      f.ledger(parentSession, "close", id, "--no-archive");
      const { gate, event } = assertClosed(f, id, "local");
      expect(gate.attachments).toMatchObject([
        { repo: repo.name, branch, head_sha: repo.branchHead(branch), freeze_seq: freeze },
      ]);

      f.ledger(parentSession, "reopen", id, "--reason", "Fixture needs another commit");
      const laterHead = repo.commit(branch, "new-after-first-close");
      rejectClose(f, id, /missing completion evidence/);
      f.recordReviewAndVerify(parentSession, id, repo, branch);
      f.ledger(parentSession, "close", id, "--no-archive");
      const closures = f
        .status(id)
        .events.filter((row: { event_type: string }) => row.event_type === "TASK_CLOSED");
      expect(closures).toHaveLength(2);
      expect(closures[0]).toEqual(event);
      expect(JSON.parse(closures[1].payload_json).gate_snapshot).toMatchObject({
        captured_at: closures[1].ts,
        readiness: passing,
        attachments: [{ repo: repo.name, branch, head_sha: laterHead, freeze_seq: freeze }],
      });
      expect(f.ledger(parentSession, "verify", "--task", id, "--json")).toMatchObject({ ok: true });
    }),
  timeout,
);

test(
  "T04 validation rejects missing reason, handoff, and unresolved children before writing",
  () =>
    withParentFixture((f) => {
      const forced = "missing-reason";
      f.open(parentSession, forced);
      rejectClose(f, forced, /--force-incomplete requires --reason/, "--force-incomplete");
      rejectClose(f, forced, /--force-incomplete requires --reason/, "--force-incomplete", "--reason", "  ");
      f.ledger(parentSession, "close", forced, ...force, "--no-archive");
      assertClosed(f, forced, "local", force[2]);

      const id = "handed-off";
      f.open(parentSession, id, "investigation");
      // Supply the existing state without respecifying the PR handoff prerequisites.
      dbExec(f, "UPDATE tasks SET status = 'HANDED_OFF' WHERE task_id = ?", id);
      rejectClose(f, id, /already HANDED_OFF/);
      f.ledger(parentSession, "resume", id);
      f.ledger(parentSession, "close", id, "--no-archive");
      assertClosed(f, id, "investigation");

      const parent = "unresolved-parent";
      f.open(parentSession, parent, "investigation");
      f.open(childSession, "child-open", "local", "--parent", parent);
      rejectClose(f, parent, /unresolved child tasks/);
      rejectClose(f, parent, /unresolved child tasks/, ...force);
      f.ledger(childSession, "cancel", "child-open", "--reason", "Fixture child resolved");
      f.ledger(parentSession, "close", parent, "--no-archive");
      assertClosed(f, parent, "investigation");
    }),
  timeout,
);

test(
  "T04 rollback removes the attempted event, then retry commits exactly one complete event",
  () =>
    withParentFixture((f) => {
      const id = "abort-close";
      f.open(parentSession, id, "investigation");
      // Confirm the close event is present inside the same transaction when the task update fails.
      dbExec(
        f,
        `CREATE TRIGGER abort_fixture_close BEFORE UPDATE OF status ON tasks
        WHEN OLD.status = 'OPEN' AND NEW.status = 'CLOSED'
        BEGIN
          SELECT CASE WHEN NOT EXISTS (
            SELECT 1 FROM events WHERE task_id = NEW.task_id AND event_type = 'TASK_CLOSED'
          ) THEN RAISE(ABORT, 'fixture close event was not appended first') END;
          SELECT RAISE(ABORT, 'fixture close update failed');
        END`,
      );
      rejectClose(f, id, /fixture close update failed/);
      dbExec(f, "DROP TRIGGER abort_fixture_close");
      f.ledger(parentSession, "close", id, "--no-archive");
      const { gate } = assertClosed(f, id, "investigation");
      expect(gate.attachments).toEqual([]);
      expect(gate.readiness.missing).toEqual([]);
    }),
  timeout,
);

test(
  "T04 post-commit archive failure preserves the close and allows an independent archive retry",
  () =>
    withParentFixture((f) => {
      const id = "blocked-archive";
      f.open(parentSession, id, "investigation");
      const blocker = f.s.privateFile(".workbench/audit", "Fixture blocks directory creation");
      const result = f.call(parentSession, "close", id, "--summary", "Closure before archive");
      expect(result.code, result.err).toBe(0);
      expect(result.err).toMatch(/Audit archive failed .* after task status CLOSED/);
      expect(result.err).toContain("forge ledger archive");
      expect(success(result)).toMatchObject({ task: { status: "CLOSED" }, archivePath: null });
      const { event } = assertClosed(f, id, "investigation");
      expect(readFileSync(blocker, "utf8")).toBe("Fixture blocks directory creation");

      rmSync(blocker);
      const archive = f.ledger(parentSession, "archive", id);
      expect(readFileSync(archive.archivePath, "utf8")).toContain(event.entry_hash);
      expect(JSON.parse(f.s.read(`.workbench/audit/${id}/summary.json`))).toMatchObject({ status: "CLOSED" });
      expect(assertClosed(f, id, "investigation").event).toEqual(event);
    }),
  timeout,
);

test(
  "T08 v7 historical ledger preserves schema, event bytes, chain, and its original archive",
  () =>
    withParentFixture((f) => {
      const fixture = join(import.meta.dir, "../fixtures/ledger-v7-before-gate-snapshot");
      const filename = join(f.s.work, ".workbench/ledger/ledger.sqlite");
      mkdirSync(join(f.s.work, ".workbench/ledger"));
      const db = new Database(filename);
      try {
        db.run(readFileSync(fixture + ".sql", "utf8"));
      } finally {
        db.close();
      }

      const legacyBytes = readFileSync(fixture + ".md");
      const oldArchive = f.s.privateFile(
        ".workbench/ledger/archive/2026-12/existing-history.md",
        legacyBytes.toString("utf8"),
      );
      const readSchema = () => {
        const db = new Database(filename, { readonly: true });
        try {
          return {
            version: db.query("PRAGMA user_version").get(),
            definitions: db
              .query<{ name: string; type: string; tbl_name: string; sql: string | null }, []>(
                "SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name",
              )
              .all(),
          };
        } finally {
          db.close();
        }
      };
      const schema = readSchema();
      const before = snapshot(f.s.work);
      const old = f.status("existing-history");
      const pending = f.status("pending-history");
      expect(schema.version).toEqual({ user_version: 7 });
      expect(old.task.status).toBe("CLOSED");
      expect(pending.task.status).toBe("OPEN");
      expect(JSON.parse(old.events.at(-1).payload_json)).toEqual({ summary: "Historical work completed" });
      expect(legacyBytes.toString("utf8")).toContain(old.task.tip_hash);
      expect(f.ledger(parentSession, "verify", "--json")).toMatchObject({ ok: true });
      expect(snapshot(f.s.work)).toEqual(before);
      expect(readSchema()).toEqual(schema);

      f.ledger(parentSession, "close", "pending-history");
      const { event } = assertClosed(f, "pending-history", "investigation");
      expect(f.status("existing-history")).toEqual(old);
      const after = f.status("pending-history");
      expect(after.events).toEqual([...pending.events, event]);
      const {
        closed_at: _closed,
        updated_at: _updated,
        tip_hash: _tip,
        status: _status,
        ...frozen
      } = after.task;
      expect(pending.task).toMatchObject(frozen);
      const persisted = snapshot(f.s.work);
      const originalTables = new Set(before.schema.map(({ name }) => name));
      expect(persisted.schema.filter(({ name }) => originalTables.has(name))).toEqual(before.schema);
      for (const [index, { name }] of before.schema.entries()) {
        const migratedIndex = persisted.schema.findIndex((entry) => entry.name === name);
        if (name !== "tasks" && name !== "events") {
          expect(persisted.rows[migratedIndex]).toEqual(before.rows[index]);
        }
      }
      const migrated = readSchema();
      expect(migrated.version).toEqual({ user_version: 9 });
      const oldNames = new Set(schema.definitions.map((definition) => (definition as { name: string }).name));
      const definitions = migrated.definitions as { name: string; type: string; tbl_name: string }[];
      expect(definitions.filter(({ name }) => oldNames.has(name) && name !== "tasks")).toEqual(
        schema.definitions.filter(({ name }) => name !== "tasks"),
      );
      expect(
        migrated.definitions
          .find(({ name }) => name === "tasks")!
          .sql!.replace('CREATE TABLE "tasks"', "CREATE TABLE tasks"),
      ).toEqual(
        schema.definitions
          .find(({ name }) => name === "tasks")!
          .sql!.replace("'CANCELLED'", "'CANCELLED','ABANDONED'"),
      );
      expect(
        definitions
          .filter(({ name, type }) => !oldNames.has(name) && type === "table")
          .map(({ name }) => name),
      ).toEqual(["break_glass", "break_glass_commands"]);
      expect(
        definitions
          .filter(({ name }) => !oldNames.has(name))
          .every(({ tbl_name }) => tbl_name === "break_glass" || tbl_name === "break_glass_commands"),
      ).toBe(true);
      expect(readFileSync(oldArchive)).toEqual(legacyBytes);
      expect(f.ledger(parentSession, "verify", "--json")).toMatchObject({ ok: true });
    }),
  timeout,
);
