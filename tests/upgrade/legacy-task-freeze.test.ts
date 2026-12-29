import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appendEventInTx } from "../../src/ledger/base/transactions";
import { verificationLocaleFixture } from "../helpers/verification-locale-fixture";

const { f, scope, cli } = verificationLocaleFixture();

test("a task opened under 0.5.2 can first freeze with its historical working files", () => {
  const id = "historical";
  // Seed the 0.5.2 TASK_OPENED wire format in the isolated ledger, keeping a valid event chain.
  const ts = "2026-11-01T00:00:00.000Z";
  f.ledger.db.transaction(() => {
    f.ledger.db
      .query(
        "INSERT INTO tasks (task_id,title,status,endpoint,verification_depth,tip_hash,created_at,updated_at) VALUES (?,?,'OPEN','local','targeted','GENESIS',?,?)",
      )
      .run(id, id, ts, ts);
    appendEventInTx(f.ledger.db, {
      task_id: id,
      event_type: "TASK_OPENED",
      actor: "agent",
      ts,
      payload: {
        title: id,
        endpoint: "local",
        workflow_version: "0.5",
        verification_depth: "targeted",
        base_sha: null,
      },
    });
  })();
  const dir = scope(id);
  writeFileSync(join(dir, "old-run.log"), "original\n");
  cli("ledger", ["freeze", id]);
  expect(f.ledger.getSpecState(id).state).toBe("FROZEN");
  expect(readFileSync(join(dir, "old-run.log"), "utf8")).toBe("original\n");
  cli("ledger", ["verify", "--task", id]);

  const current = "task";
  const currentDir = scope(current);
  expect(readFileSync(join(currentDir, "scope.md"))).toEqual(readFileSync(join(dir, "scope.md")));
  const before = JSON.parse(cli("ledger", ["status", "--task", current, "--json"]));
  const rejected = f.cli("ledger", ["freeze", current]);
  expect(rejected.exitCode).not.toBe(0);
  expect(rejected.stderr.toString() + rejected.stdout.toString()).toMatch(/Assumptions & Missing Inputs/);
  expect(JSON.parse(cli("ledger", ["status", "--task", current, "--json"]))).toEqual(before);
});
