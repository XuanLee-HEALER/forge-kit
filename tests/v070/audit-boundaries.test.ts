import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { auditFixture, message, row, timestamp, tokenCount, tokens } from "../helpers/audit-cli";
import { historicalKit, releaseCLI } from "../helpers/historical-kit";
import { sandbox } from "../v05-sandbox";

const bundles = sandbox();
let candidate: string;
let previous: string;
beforeAll(() => {
  candidate = releaseCLI(bundles);
  previous = join(historicalKit(bundles, "0.6.4"), "bin/forge");
}, 45_000);
afterAll(() => bundles.cleanup());

type Audit = ReturnType<typeof auditFixture>;
const input = (count: number) => tokens(count, 0, 0, 0, 0);
function withInstalled(run: (f: Audit) => void, version = candidate) {
  const s = sandbox();
  try {
    s.ok([version, "init", s.work]);
    s.ok([version, "sync", s.work]);
    run(auditFixture(s));
  } finally {
    s.cleanup();
    expect(existsSync(s.root)).toBe(false);
  }
}
function window(f: Audit, id: string, session: string, start: number, end: number) {
  f.open(id, ["--session-id", session]);
  f.json("close", id, "--no-archive");
  // The task's immutable session anchors come from the CLI. Place its fixture clock on the rollout timeline.
  f.db(db => db.query("UPDATE tasks SET created_at = ?, closed_at = ? WHERE task_id = ?")
    .run(timestamp(start), timestamp(end), id));
}
function archive(f: Audit, id: string) {
  f.json("archive", id);
  return f.summary(id);
}

test("model observed on a token usage record carries forward in that session", () => withInstalled(f => {
  const session = "token-model-root";
  window(f, "inherited-token-model", session, 1, 10);
  f.put(session, [
    row(2, "token_usage_record", {
      session_id: session, thread_id: session, model: "token-specified-model",
      response_id: "fixture-first-response", usage: input(3),
    }),
    tokenCount(3, input(7)),
    row(4, "turn_context", {turn_id: "fixture-second-turn", model: "turn-specified-model"}),
    tokenCount(5, input(11)),
  ]);
  const report = archive(f, "inherited-token-model");
  expect(report.usage.total_tokens).toBe(21);
  expect(report.by_model["token-specified-model"].total_tokens).toBe(10);
  expect(report.by_model["turn-specified-model"].total_tokens).toBe(11);
}), 30_000);

test("cumulative-only usage spanning the task start does not become a measured increment", () => withInstalled(f => {
  const session = "undated-cumulative-increment";
  window(f, "middle-of-cumulative", session, 10, 20);
  const snapshot = (at: number, total: number) => row(at, "event_msg", {
    type: "token_count", info: {total_token_usage: input(total)},
  });
  f.put(session, [snapshot(5, 100), snapshot(15, 140), tokenCount(16, input(7))]);
  const report = archive(f, "middle-of-cumulative");
  expect(report.usage.total_tokens).toBe(7);
  expect(report.archive_status).toBe("partial");
  expect(JSON.stringify(report.warnings)).toMatch(/cumulative|residual|精确|累计/i);
}), 30_000);

test("a bounded old observation and a later shared-root window retain an exact aggregate", () => withInstalled(f => {
  const session = "sequential-root";
  window(f, "bounded-old", session, 0, 10);
  const oldRecords = [tokenCount(5, input(6)), tokenCount(10, input(7)), message(10, "assistant", "Old fixture observation ends here.")];
  f.put(session, oldRecords);
  const old = archive(f, "bounded-old");
  expect(old.usage.total_tokens).toBe(13);
  expect(old.sessions).toMatchObject([{session_id: session, started_at: timestamp(0), ended_at: timestamp(10)}]);
  expect(old.usage_entries).toBeUndefined();
  const original = readFileSync(f.path("bounded-old", "summary.json"));

  f.s.ok([candidate, "sync", f.s.work]);
  window(f, "later-current", session, 20, 30);
  f.put(session, [...oldRecords, tokenCount(20, input(5)), tokenCount(29, input(8)),
    message(30, "assistant", "Current fixture observation ends here.")]);
  const current = archive(f, "later-current");
  expect(current.usage.total_tokens).toBe(13);
  expect(current.shared_session).toBe(true);
  expect(current.overlapping_tasks ?? []).toEqual([]);

  const aggregate = f.json("cost", "--days", "1", "--json");
  expect(aggregate.usage.total_tokens).toBe(26);
  expect(JSON.stringify(aggregate.warnings)).toMatch(/shared session|共享会话/i);
  expect(JSON.stringify(aggregate.warnings)).not.toMatch(/exact aggregate usage (?:is )?unavailable|无法.*精确/i);
  expect(readFileSync(f.path("bounded-old", "summary.json"))).toEqual(original);
}, previous), 30_000);
