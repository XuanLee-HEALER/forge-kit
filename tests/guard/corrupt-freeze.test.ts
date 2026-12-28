import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { Ledger } from "../../src/ledger/store";
import { kit, sandbox } from "../helpers/sandbox";
import { lockedPath, lockTask, openFrozen, prepareRepo, runsPath, shellInput } from "./lock-load-fixture";

test("G3 an unrecoverable recorded freeze denies protected writes until the payload is restored", () => {
  const s = sandbox();
  try {
    prepareRepo(s, 1);
    const ledger = new Ledger(s.work);
    const path = ledger.dbPath;
    const freeze = openFrozen(s, ledger).event;
    ledger.closeDb();

    const guard = (target: string) => {
      const result = Bun.spawnSync([process.execPath, join(kit, "src/bin/cli.ts"), "guard"], {
        cwd: s.work,
        env: s.env,
        stdin: Buffer.from(JSON.stringify(shellInput(s, "printf changed > " + target))),
        timeout: 12_000,
      });
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      const output = result.stdout.toString().trim();
      return output ? JSON.parse(output).hookSpecificOutput : undefined;
    };
    const spec = ".workbench/specs/" + lockTask + "/ssot.md";
    const originalSpec = s.read(spec);
    const denied = (reason: string) => {
      for (const target of [lockedPath, spec]) {
        expect(guard(target)).toMatchObject({
          permissionDecision: "deny",
          permissionDecisionReason: expect.stringContaining(reason),
        });
      }
      expect(s.read(lockedPath)).toBe("original");
      expect(s.read(spec)).toBe(originalSpec);
    };
    denied(lockTask);
    expect(guard(runsPath)).toBeUndefined();

    // Fault injection only in the disposable SQLite database. Restore the original
    // immutability trigger in each transaction before exercising the public Guard.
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
    try {
      replacePayload("{invalid");
      denied("fail-closed");
    } finally {
      replacePayload(freeze.payload_json);
    }
    expect(guard(runsPath)).toBeUndefined();
    s.ok(["bash", "-c", "printf repaired > " + runsPath]);
    expect(s.read(runsPath)).toBe("repaired");
    denied(lockTask);
  } finally {
    s.cleanup();
  }
}, 30_000);
