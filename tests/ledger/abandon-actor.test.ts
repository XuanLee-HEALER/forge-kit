import { expect, test } from "bun:test";
import { parentSession, withParentFixture } from "./parent-fixture";

test(
  "A2 abandonment without a session retains a nonblank audit actor",
  () =>
    withParentFixture((f) => {
      for (const [id, actor, expected] of [
        ["blank-actor", " \t ", "agent"],
        ["named-actor", "Fixture operator", "Fixture operator"],
      ]) {
        // An empty fixture session also omits CODEX_THREAD_ID from the subprocess.
        f.open("", id);
        const before = f.status(id);
        const outcome = f.call("", "abandon", id, "--reason", "Superseded", "--actor", actor, "--json");
        expect(outcome.code, outcome.err).toBe(0);
        expect(JSON.parse(outcome.out)).toMatchObject({ task_id: id, status: "ABANDONED" });
        const after = f.status(id);
        expect(after.task.status).toBe("ABANDONED");
        expect(after.events.slice(0, -1)).toEqual(before.events);
        expect(after.events).toHaveLength(before.events.length + 1);
        const last = after.events.at(-1);
        expect(last).toMatchObject({
          event_type: "TASK_ABANDONED",
          actor: expected,
          session_id: null,
          prev_hash: before.task.tip_hash,
        });
        expect(after.task.tip_hash).toBe(last.entry_hash);
        expect(f.ledger(parentSession, "verify", "--task", id, "--json").ok).toBe(true);
      }
    }),
  30_000,
);
