import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { candidateCli, parentSession, withParentFixture } from "./parent-fixture";

const task = "relay-regression";
const dbPath = ".workbench/ledger/ledger.sqlite";
const cardPath = `.workbench/runs/${task}/relay.md`;

test("relay recovery preserves the command's continuation and consecutive whitespace", async () => {
  await withParentFixture((f) => {
    f.open(parentSession, task);
    const next = ["forge ledger memory \\", "  relay-regression   --json"].join("\n");
    f.ledger(parentSession, "relay", task, "--summary", "Inspect recovery", "--next", next);

    const memory = f.call(parentSession, "memory", task);
    expect(memory.code).toBe(0);
    expect(memory.out).toContain(next);

    for (const source of ["startup", "compact"]) {
      for (const session_id of [parentSession, "unfocused-session"]) {
        const result = Bun.spawnSync([process.execPath, candidateCli, "ledger-hook"], {
          cwd: f.s.work,
          env: f.s.env,
          stdin: Buffer.from(
            JSON.stringify({ hook_event_name: "SessionStart", source, cwd: f.s.work, session_id }),
          ),
        });
        expect(result.exitCode).toBe(0);
        const { additionalContext } = JSON.parse(result.stdout.toString()).hookSpecificOutput;
        expect(additionalContext).toContain(next);
      }
    }
  });
}, 60_000);

test("a failed relay commit reverses card publication and permits retry", async () => {
  await withParentFixture((f) => {
    f.open(parentSession, task);
    const publish = (summary: string) =>
      f.call(parentSession, "relay", task, "--summary", summary, "--next", "Inspect recovery");
    const card = join(f.s.work, cardPath);
    using db = new Database(join(f.s.work, dbPath));
    db.exec(`
      CREATE TABLE fixture_parent (id INTEGER PRIMARY KEY);
      CREATE TABLE fixture_child (
        parent_id INTEGER REFERENCES fixture_parent(id) DEFERRABLE INITIALLY DEFERRED
      );
    `);

    function failCommit() {
      const events = f.status(task).events;
      // The trigger succeeds at INSERT, so only COMMIT fails after the card has been published.
      db.exec(`
        CREATE TRIGGER fail_relay_commit AFTER INSERT ON events
        WHEN NEW.event_type = 'SESSION_RELAY_RECORDED' BEGIN
          INSERT INTO fixture_child VALUES (1);
        END;
      `);
      try {
        const failure = publish("Rejected replacement");
        expect(failure.code).not.toBe(0);
        expect(failure.err).toMatch(/foreign key constraint/i);
        expect(failure.out).not.toMatch(/safely close/i);
        expect(f.status(task).events).toEqual(events);
      } finally {
        db.exec("DROP TRIGGER fail_relay_commit");
      }
    }

    failCommit();
    expect(existsSync(card)).toBe(false);
    expect(publish("Original relay").code).toBe(0);
    const originalCard = readFileSync(card, "utf8");
    failCommit();
    expect(readFileSync(card, "utf8")).toBe(originalCard);
    expect(f.ledger(parentSession, "memory", task, "--json").relay.summary).toBe("Original relay");
    expect(publish("Retried relay").code).toBe(0);
    expect(readFileSync(card, "utf8")).toContain("Retried relay");
    expect(f.ledger(parentSession, "memory", task, "--json").relay.summary).toBe("Retried relay");
  });
}, 60_000);
