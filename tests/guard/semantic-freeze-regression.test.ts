import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { appendEventInTx } from "../../src/ledger/base/transactions";
import { Ledger } from "../../src/ledger/store";
import { kit, sandbox, type Sandbox } from "../helpers/sandbox";
import { lockedPath, lockTask, openFrozen, prepareRepo, runsPath, shellInput } from "./lock-load-fixture";

const spec = `.workbench/specs/${lockTask}/ssot.md`;
const techSpec = `.workbench/specs/${lockTask}/tech-spec.md`;

function guard(s: Sandbox, target: string) {
  const result = Bun.spawnSync([process.execPath, join(kit, "src/bin/cli.ts"), "guard"], {
    cwd: s.work,
    env: s.env,
    stdin: Buffer.from(JSON.stringify(shellInput(s, "printf changed > " + target))),
    timeout: 12_000,
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  const output = result.stdout.toString().trim();
  return output ? JSON.parse(output).hookSpecificOutput : undefined;
}

function expectDenied(s: Sandbox, target: string, reason: string) {
  expect(guard(s, target)).toMatchObject({
    permissionDecision: "deny",
    permissionDecisionReason: expect.stringContaining(reason),
  });
}

test("G3 semantically invalid recorded freezes deny protected writes until recovery", () => {
  const s = sandbox();
  try {
    prepareRepo(s, 1);
    const ledger = new Ledger(s.work);
    const path = ledger.dbPath;
    const freeze = openFrozen(s, ledger).event;
    ledger.closeDb();
    const originalSpec = s.read(spec);
    for (const target of [spec, lockedPath]) expectDenied(s, target, lockTask);
    expect(guard(s, runsPath)).toBeUndefined();

    // Inject damaged records only into the disposable database, with the event
    // immutability trigger restored before each call to the guard.
    using db = new Database(path);
    const trigger = db
      .query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE name='trg_events_no_update'")
      .get()!.sql;
    const replacePayload = (payload: string) => {
      db.transaction(() => {
        db.run("DROP TRIGGER trg_events_no_update");
        db.run("UPDATE events SET payload_json=? WHERE task_id=? AND seq=?", [payload, lockTask, freeze.seq]);
        db.run(trigger);
      })();
    };
    for (const damaged of [
      {},
      { unexpected: true },
      [],
      { spec_dir: `.workbench/specs/${lockTask}`, files: {}, locked_test_globs: [] },
    ]) {
      try {
        replacePayload(JSON.stringify(damaged));
        for (const target of [spec, lockedPath]) expectDenied(s, target, "fail-closed");
        expect(s.read(spec)).toBe(originalSpec);
        expect(s.read(lockedPath)).toBe("original");
      } finally {
        replacePayload(freeze.payload_json);
      }
      expect(guard(s, runsPath)).toBeUndefined();
      for (const target of [spec, lockedPath]) expectDenied(s, target, lockTask);
    }
    s.ok(["bash", "-c", "printf repaired > " + runsPath]);
    expect(s.read(runsPath)).toBe("repaired");
  } finally {
    s.cleanup();
  }
}, 30_000);

test("G2 legacy frozen payloads retain spec and test protection through inherited fields", () => {
  const s = sandbox();
  try {
    prepareRepo(s, 1);
    const ledger = new Ledger(s.work);
    try {
      const freeze = openFrozen(s, ledger).event;
      const legacy = JSON.parse(freeze.payload_json);
      // The v0.11.6 writer predates review floors and checkout coverage.
      delete legacy.review_floor_seq;
      delete legacy.locked_test_coverage;
      ledger.amendSpec({ task_id: lockTask, scope: "tech_spec", reason: "fixture revision" });
      appendEventInTx(ledger.db, {
        task_id: lockTask,
        event_type: "SPEC_FROZEN",
        actor: "agent",
        payload: legacy,
      });
      for (const target of [spec, techSpec, lockedPath]) expectDenied(s, target, lockTask);
      expect(guard(s, runsPath)).toBeUndefined();

      ledger.amendSpec({ task_id: lockTask, scope: "tech_spec", reason: "second fixture revision" });
      expect(guard(s, techSpec)).toBeUndefined();
      // Historical replay inherits the directory, document paths and globs
      // when absent from a subsequent otherwise identifiable freeze.
      delete legacy.spec_dir;
      delete legacy.files;
      delete legacy.locked_test_globs;
      appendEventInTx(ledger.db, {
        task_id: lockTask,
        event_type: "SPEC_FROZEN",
        actor: "agent",
        payload: legacy,
      });
      for (const target of [spec, techSpec, lockedPath]) expectDenied(s, target, lockTask);
      expect(guard(s, runsPath)).toBeUndefined();
    } finally {
      ledger.closeDb();
    }
  } finally {
    s.cleanup();
  }
}, 30_000);
