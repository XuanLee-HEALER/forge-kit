import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import type { SpecFrozenPayload } from "../../src/ledger/base/types";
import { Ledger } from "../../src/ledger/store";
import { kit, sandbox, type Sandbox } from "../helpers/sandbox";
import { lockedPath, lockTask, openFrozen, prepareRepo, runsPath, shellInput } from "./lock-load-fixture";

const techSpec = `.workbench/specs/${lockTask}/tech-spec.md`;
const testSpec = `.workbench/specs/${lockTask}/test-spec.md`;
const targets = [techSpec, testSpec, lockedPath];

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

/** Use an isolated recorded freeze and restore the immutable event after each fault. */
function checkDamagedFreeze(
  s: Sandbox,
  db: Database,
  freeze: { seq: number; payload_json: string },
  damage: (payload: SpecFrozenPayload) => unknown,
) {
  const originals = targets.map((target) => s.read(target));
  for (const target of targets) expectDenied(s, target, lockTask);
  expect(guard(s, runsPath)).toBeUndefined();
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
    replacePayload(JSON.stringify(damage(JSON.parse(freeze.payload_json))));
    for (const target of targets) expectDenied(s, target, "fail-closed");
    expect(targets.map((target) => s.read(target))).toEqual(originals);
  } finally {
    replacePayload(freeze.payload_json);
  }
  expect(guard(s, runsPath)).toBeUndefined();
  for (const target of targets) expectDenied(s, target, lockTask);
}

test("G3 a damaged refreeze cannot reactivate previous amendment scopes", () => {
  const s = sandbox();
  try {
    prepareRepo(s, 1);
    const ledger = new Ledger(s.work);
    try {
      openFrozen(s, ledger);
      for (const scope of ["tech_spec", "test_spec"] as const) {
        ledger.amendSpec({ task_id: lockTask, scope, reason: "fixture revision" });
      }
      for (const target of targets) expect(guard(s, target)).toBeUndefined();
      const { event: freeze } = ledger.freezeSpec({ task_id: lockTask });
      checkDamagedFreeze(s, ledger.db, freeze, () => ({}));
    } finally {
      ledger.closeDb();
    }
  } finally {
    s.cleanup();
  }
}, 30_000);

test("G3 frozen test membership and glob contradictions fail closed until repaired", () => {
  const s = sandbox();
  try {
    prepareRepo(s, 1);
    const ledger = new Ledger(s.work);
    try {
      const { event: freeze } = openFrozen(s, ledger);
      for (const damage of [
        (p: SpecFrozenPayload) => ({ ...p, locked_test_globs: undefined }),
        (p: SpecFrozenPayload) => ({ ...p, locked_test_globs: [] }),
        (p: SpecFrozenPayload) => ({ ...p, locked_test_globs: ["other/*.txt"] }),
        (p: SpecFrozenPayload) => ({ ...p, locked_test_files: undefined }),
        (p: SpecFrozenPayload) => ({ ...p, locked_test_files: [] }),
        (p: SpecFrozenPayload) => ({ ...p, locked_test_files: { [lockedPath]: null } }),
      ]) {
        checkDamagedFreeze(s, ledger.db, freeze, damage);
      }
    } finally {
      ledger.closeDb();
    }
  } finally {
    s.cleanup();
  }
}, 60_000);
