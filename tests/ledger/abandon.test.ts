import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { Ledger } from "../../src/ledger/store";
import { snapshot } from "../helpers/ledger-snapshot";
import { refusal } from "../helpers/v070-lifecycle";
import { candidateCli, type parentFixture, parentSession, withParentFixture } from "./parent-fixture";

const id = "abandon-fixture";
const reason = "Work superseded";
const scope = ".workbench/specs/abandon-fixture/scope.md";
const locked = "app/contract.ts";
type Fixture = ReturnType<typeof parentFixture>;

function prepare(f: Fixture) {
  const app = f.repo("app");
  f.open(parentSession, id);
  f.ledger(
    parentSession,
    "attach",
    id,
    "--repo",
    "app",
    "--branch",
    "main",
    "--base",
    app.base,
    "--head",
    app.base,
  );
  f.freeze(parentSession, id);
  expect(f.status(id).spec.locked_test_files["app/contract.ts"]).toBeDefined();
}

function hook(f: Fixture, payload: Record<string, unknown>) {
  const p = Bun.spawnSync([process.execPath, candidateCli, "guard"], {
    cwd: f.s.work,
    env: f.s.env,
    stdin: Buffer.from(JSON.stringify({ cwd: f.s.work, session_id: parentSession, ...payload })),
  });
  expect(p.exitCode, p.stderr.toString()).toBe(0);
  return p.stdout.toString().trim() ? JSON.parse(p.stdout.toString()).hookSpecificOutput : undefined;
}

function guard(f: Fixture, command: string) {
  return hook(f, { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command } });
}

function assertLocks(f: Fixture, held: boolean) {
  const ledger = new Ledger(f.s.work);
  try {
    expect(ledger.listActiveSpecLocks().some((lock) => lock.task_id === id)).toBe(held);
  } finally {
    ledger.closeDb();
  }
  for (const path of [scope, locked]) {
    const verdict = guard(f, "printf replacement > " + path);
    if (held)
      expect(verdict).toMatchObject({
        permissionDecision: "deny",
        permissionDecisionReason: expect.stringContaining(id),
      });
    else expect(verdict).toBeUndefined();
  }
}

function assertAbandoned(f: Fixture, before: ReturnType<Fixture["status"]>, why = reason) {
  const after = f.status(id);
  expect(after.task.status).toBe("ABANDONED");
  expect(after.events.slice(0, before.events.length)).toEqual(before.events);
  expect(after.events).toHaveLength(before.events.length + 1);
  const last = after.events.at(-1);
  expect(last).toMatchObject({
    event_type: "TASK_ABANDONED",
    actor: "agent",
    session_id: parentSession,
    prev_hash: before.task.tip_hash,
  });
  expect(JSON.parse(last.payload_json).reason).toBe(why);
  expect(Number.isFinite(Date.parse(last.ts))).toBe(true);
  expect(after.task.tip_hash).toBe(last.entry_hash);
  expect(after.task.closed_at).toBe(last.ts);
  expect(after.repos).toEqual(before.repos);
  expect(f.ledger(parentSession, "verify", "--task", id, "--json").ok).toBe(true);
  assertLocks(f, false);
}

test(
  "A1 abandon releases physical locks, retains history and refuses later progression",
  () =>
    withParentFixture((f) => {
      prepare(f);
      const help = f.call(parentSession, "abandon", "--help");
      expect(help.code).toBe(0);
      expect(help.out).toContain("--reason");
      expect(help.out).toMatch(/lock|锁/i);
      assertLocks(f, true);
      const before = f.status(id);
      const done = f.call(parentSession, "abandon", id, "--reason", reason);
      expect(done.code, done.err).toBe(0);
      expect(done.out).toContain(id);
      expect(done.out).toContain("ABANDONED");
      assertAbandoned(f, before);
      f.reject(
        /ABANDONED/i,
        parentSession,
        "close",
        id,
        "--force-incomplete",
        "--reason",
        reason,
        "--no-archive",
      );
      f.reject(/ABANDONED/i, parentSession, "freeze", id, "--lock-tests", "contract.ts");
      for (const path of [scope, locked]) {
        const command = "printf replacement > " + path;
        expect(guard(f, command)).toBeUndefined();
        f.s.ok(["bash", "-c", command]);
        expect(f.s.read(path)).toBe("replacement");
      }
      f.open("fresh-session", "new-task");
      expect(
        f.ledger(parentSession, "status", "--json").map((row: { task_id: string }) => row.task_id),
      ).toEqual(["new-task"]);
      expect(f.ledger(parentSession, "show", id, "--json")).toEqual(f.status(id));
      expect(f.ledger(parentSession, "list", "--json")).toContainEqual(f.status(id).task);
    }),
  30_000,
);

test(
  "A2 invalid inputs and simultaneous attempts append exactly one abandonment event",
  async () =>
    withParentFixture(async (f) => {
      prepare(f);
      f.open("closed-session", "closed-task", "investigation");
      f.ledger("closed-session", "close", "closed-task", "--no-archive");
      f.open("cancelled-session", "cancelled-task");
      f.ledger("cancelled-session", "cancel", "cancelled-task", "--reason", reason);
      f.open("handoff-session", "handed-off-task");
      const db = new Database(join(f.s.work, ".workbench/ledger/ledger.sqlite"));
      db.run("UPDATE tasks SET status='HANDED_OFF' WHERE task_id='handed-off-task'");
      db.close();
      for (const args of [[], ["--reason", ""], ["--reason", "   "]])
        f.reject(/reason/i, parentSession, "abandon", id, ...args);
      for (const [target, diagnostic] of [
        ["missing", /not found/i],
        ["closed-task", /CLOSED/i],
        ["cancelled-task", /CANCELLED/i],
        ["handed-off-task", /HANDED_OFF/i],
      ] as const)
        f.reject(diagnostic, parentSession, "abandon", target, "--reason", reason);
      const before = f.status(id);
      const reasons = ["first candidate", "second candidate"];
      const results = await Promise.all(
        reasons.map(async (why) => {
          const proc = Bun.spawn(
            [process.execPath, candidateCli, "ledger", "abandon", id, "--reason", why, "--json"],
            {
              cwd: f.s.work,
              env: { ...f.s.env, FORGE_SESSION_ID: parentSession },
              stdout: "pipe",
              stderr: "pipe",
            },
          );
          const [code, out, err] = await Promise.all([
            proc.exited,
            new Response(proc.stdout).text(),
            new Response(proc.stderr).text(),
          ]);
          return { code, out, err, why };
        }),
      );
      const winners = results.filter((row) => row.code === 0);
      expect(winners).toHaveLength(1);
      const winner = winners[0]!;
      expect(JSON.parse(winner.out)).toMatchObject({ task_id: id, status: "ABANDONED" });
      refusal(results.find((row) => row.code !== 0)!, /ABANDONED/i);
      assertAbandoned(f, before, winner.why);
      f.reject(/ABANDONED/i, parentSession, "abandon", id, "--reason", reason);
    }),
  30_000,
);

test(
  "A2 post-event SQLite failure rolls back status, chain and locks; retry commits once",
  () =>
    withParentFixture((f) => {
      prepare(f);
      const before = f.status(id);
      const rows = snapshot(f.s.work);
      const db = new Database(join(f.s.work, ".workbench/ledger/ledger.sqlite"));
      try {
        db.run(
          "CREATE TRIGGER fixture_fail_abandon BEFORE UPDATE OF status ON tasks " +
            "WHEN NEW.status='ABANDONED' AND EXISTS (SELECT 1 FROM events WHERE task_id=NEW.task_id AND event_type='TASK_ABANDONED') " +
            "BEGIN SELECT RAISE(ABORT, 'fixture abandonment state rejected'); END",
        );
        refusal(
          f.call(parentSession, "abandon", id, "--reason", reason),
          /fixture abandonment state rejected/,
        );
        expect(snapshot(f.s.work)).toEqual(rows);
        assertLocks(f, true);
        db.run("DROP TRIGGER fixture_fail_abandon");
        f.ledger(parentSession, "abandon", id, "--reason", reason, "--json");
        assertAbandoned(f, before);
        expect(() =>
          db.run("UPDATE events SET payload_json='{}' WHERE event_type='TASK_ABANDONED'"),
        ).toThrow();
        expect(f.ledger(parentSession, "verify", "--task", id, "--json").ok).toBe(true);
      } finally {
        db.close();
      }
    }),
  30_000,
);
