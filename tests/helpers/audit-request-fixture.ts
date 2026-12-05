import { expect } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { auditFixture, row, timestamp, tokenCount, tokens } from "./audit-cli";
import { sandbox } from "./sandbox";

type Audit = ReturnType<typeof auditFixture>;

export type Usage = ReturnType<typeof tokens>;

export const model = "fixture-review-accounting";

export const input = (count: number) => tokens(count, 0, 0, 0, 0);

const accountingWarning =
  /missing cumulative token baseline|counter reset|coverage overlaps|conflicts with request|unallocated token components/i;

export function task(f: Audit, id: string, session: string, start = 0, end?: number) {
  f.open(id, ["--session-id", session]);
  if (end !== undefined) f.json("close", id, "--no-archive");
  // Only the task clock is synthetic. The CLI records task lifecycle and session ownership.
  f.db((db) =>
    db
      .query("UPDATE tasks SET created_at = ?, closed_at = ? WHERE task_id = ?")
      .run(timestamp(start), end === undefined ? null : timestamp(end), id),
  );
}

export function context(at: number, turn_id: string) {
  return row(at, "turn_context", { turn_id, model, effort: "medium" });
}

export function complete(at: number, turn_id: string, started: number) {
  return row(at, "event_msg", { type: "task_complete", turn_id, started_at: timestamp(started) });
}

export function event(at: number, turn_id: string, usage: Usage, total?: Usage, response_id?: string) {
  const count = tokenCount(at, usage, total);
  return { ...count, payload: { ...count.payload, turn_id, response_id } };
}

export function native(at: number, turn_id: string, response_id: string, usage: Usage, total: Usage) {
  return row(at, "token_usage_record", { turn_id, response_id, model, usage, thread_token_usage: total });
}

export function measured(f: Audit, id: string, expected: Usage, price: number) {
  f.json("archive", id);
  const summary = f.summary(id);
  expect(summary.usage).toMatchObject(expected);
  expect(summary.billing_usage_incomplete).toBe(false);
  expect((summary.warnings as string[]).join("\n")).not.toMatch(accountingWarning);
  expect(f.json("cost", id, "--json")).toMatchObject({ usage: expected, estimated_cost: price });
  return summary;
}

export const digestKey = (session: string, identity: [string, string | number]) =>
  new Bun.CryptoHasher("sha256").update(JSON.stringify([session, JSON.stringify(identity)])).digest("hex");

export function installedAuditFixture(candidate: () => string) {
  function withInstalledAudit(run: (f: Audit) => void, version = candidate()) {
    const s = sandbox();
    try {
      s.ok([version, "init", s.work]);
      s.ok([version, "sync", s.work]);
      const config = ".workbench/models.toml";
      s.privateFile(
        config,
        s.read(config) +
          `
[pricing."${model}"]
input_per_1m = 1000000
cached_input_per_1m = 2000000
output_per_1m = 3000000
`,
      );
      run(auditFixture(s));
    } finally {
      s.cleanup();
      expect(existsSync(s.root)).toBe(false);
    }
  }

  return withInstalledAudit;
}
