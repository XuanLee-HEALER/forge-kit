import { expect } from "bun:test";
import { existsSync } from "node:fs";
import { auditFixture, timestamp, tokenCount, tokens } from "./audit-cli";
import { sandbox } from "./sandbox";

type Fixture = ReturnType<typeof auditFixture>;

export const amount = (seconds: number, quantity: number) =>
  tokenCount(seconds, tokens(quantity, 0, 0, 0, 0));

export function task(f: Fixture, id: string, session: string, start: number, end?: number) {
  f.open(id, ["--session-id", session]);
  if (end !== undefined) f.json("close", id, "--no-archive");
  // Control the persisted task clock while keeping session ownership and lifecycle events on the CLI.
  f.db((db) =>
    db
      .query("UPDATE tasks SET created_at = ?, closed_at = ? WHERE task_id = ?")
      .run(timestamp(start), end === undefined ? null : timestamp(end), id),
  );
}

export function archive(f: Fixture, id: string) {
  f.json("archive", id);
  return f.summary(id);
}

export function sharedSessionFixture(candidate: () => string) {
  function withInstalled(run: (f: Fixture) => void, tool = candidate()) {
    const s = sandbox();
    try {
      s.ok([tool, "init", s.work]);
      s.ok([tool, "sync", s.work]);
      run(auditFixture(s));
    } finally {
      s.cleanup();
      expect(existsSync(s.root)).toBe(false);
    }
  }

  return withInstalled;
}
