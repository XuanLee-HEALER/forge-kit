import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { historicalKit } from "../helpers/historical-kit";
import { snapshot } from "../helpers/ledger-snapshot";
import { kit, sandbox } from "../helpers/sandbox";
import { parentFixture, parentSession } from "./parent-fixture";

const ledgerPath = (work: string) => join(work, ".workbench/ledger/ledger.sqlite");

function schemaFingerprint(work: string) {
  const db = new Database(ledgerPath(work), { readonly: true });
  try {
    const definitions = db
      .query("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name")
      .all();
    const version = db.query("PRAGMA user_version").get();
    return new Bun.CryptoHasher("sha256").update(JSON.stringify({ definitions, version })).digest("hex");
  } finally {
    db.close();
  }
}

test("T07 attach rolls back repository, event, tip and memory publication after a real mid-transaction failure", () => {
  const f = parentFixture();
  const { s } = f;
  try {
    const id = "transaction-fixture";
    const app = f.repo("app");
    const other = f.repo("other");
    f.open(parentSession, id);
    const attach = (name: string, base: string) => [
      "attach",
      id,
      "--repo",
      name,
      "--branch",
      "main",
      "--base",
      base,
      "--head",
      base,
    ];
    f.ledger(parentSession, ...attach(app.name, app.base));
    const status = () => f.ledger(parentSession, "status", "--task", id, "--json");
    const memory = () => readFileSync(join(s.work, ".workbench/runs", id, "memory.md"));
    const before = snapshot(s.work);
    const oldStatus = status();
    const oldMemory = memory();
    const db = new Database(ledgerPath(s.work));
    try {
      // The trigger rejects the tip update only after BOTH the attachment and its event exist.
      // Its failure proves that the first two writes actually reached SQLite.
      db.run(`CREATE TRIGGER fixture_fail_attach BEFORE UPDATE OF tip_hash ON tasks
        WHEN NEW.task_id = 'transaction-fixture'
          AND EXISTS (SELECT 1 FROM task_repos WHERE task_id = NEW.task_id AND repo = 'other')
          AND EXISTS (SELECT 1 FROM events WHERE task_id = NEW.task_id AND entry_hash = NEW.tip_hash AND event_type = 'REPO_ATTACHED')
        BEGIN SELECT RAISE(ABORT, 'fixture attachment tip rejected'); END`);
      const rejected = f.call(parentSession, ...attach(other.name, other.base));
      expect(rejected).toEqual({ code: 1, out: "", err: "fixture attachment tip rejected\n" });
      expect(snapshot(s.work)).toEqual(before);
      expect(status()).toEqual(oldStatus);
      expect(memory()).toEqual(oldMemory);
      db.run("DROP TRIGGER fixture_fail_attach");
    } finally {
      db.close();
    }
    f.ledger(parentSession, ...attach(other.name, other.base));
    const retried = status();
    expect(retried.events.slice(0, oldStatus.events.length)).toEqual(oldStatus.events);
    expect(retried.events).toHaveLength(oldStatus.events.length + 1);
    const previous = oldStatus.events.at(-1);
    const latest = retried.events.at(-1);
    expect(latest).toMatchObject({
      event_type: "REPO_ATTACHED",
      repo: "other",
      seq: previous.seq + 1,
      prev_hash: previous.entry_hash,
    });
    expect(retried.task.tip_hash).toBe(latest.entry_hash);
    expect(retried.repos).toHaveLength(oldStatus.repos.length + 1);
    expect(retried.repos.filter((repo: { repo: string }) => repo.repo === "other")).toHaveLength(1);
    expect(memory()).not.toEqual(oldMemory);
    expect(memory()).toEqual(Buffer.from(f.ledger(parentSession, "memory", id, "--json").markdown));
    expect(f.ledger(parentSession, "verify", "--task", id, "--json")).toMatchObject({ ok: true });
  } finally {
    s.cleanup();
  }
});

test("T07 fresh and historical ledger schema definitions retain the v9 and historical v0.7.6 fingerprints", () => {
  const s = sandbox();
  const history = sandbox();
  try {
    s.fresh();
    s.ok([
      s.forge,
      "ledger",
      "open",
      "fresh-schema",
      "--title",
      "Fresh schema",
      "--endpoint",
      "local",
      "--depth",
      "targeted",
    ]);
    expect(schemaFingerprint(s.work)).toBe(
      "79f61069f81bed243b439804cb7291d04539911d87354a9336443916ab6690be",
    );
    const previous = join(historicalKit(history, "0.7.6"), "bin/forge");
    history.ok([previous, "init", history.work]);
    history.ok([
      previous,
      "ledger",
      "open",
      "--id",
      "historical-schema",
      "--title",
      "Historical schema",
      "--endpoint",
      "local",
      "--depth",
      "targeted",
    ]);
    expect(schemaFingerprint(history.work)).toBe(
      "6e015c2b29467a55f6cdb2c33260ccebd4ec13007beb981f1cc3a777ee784ad9",
    );
    const status = JSON.parse(
      history.ok([
        "bun",
        join(kit, "src/bin/cli.ts"),
        "ledger",
        "status",
        "--task",
        "historical-schema",
        "--json",
      ]),
    );
    expect(status.task.task_id).toBe("historical-schema");
    expect(schemaFingerprint(history.work)).toBe(
      "79f61069f81bed243b439804cb7291d04539911d87354a9336443916ab6690be",
    );
  } finally {
    s.cleanup();
    history.cleanup();
  }
}, 60_000);
