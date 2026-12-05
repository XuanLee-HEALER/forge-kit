import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { auditFixture, message, row, timestamp, tokenCount, tokens } from "../helpers/audit-cli";
import { historicalKit, releaseCLI } from "../helpers/historical-kit";
import { sandbox } from "../helpers/sandbox";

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
  f.db((db) =>
    db
      .query("UPDATE tasks SET created_at = ?, closed_at = ? WHERE task_id = ?")
      .run(timestamp(start), timestamp(end), id),
  );
}
function archive(f: Audit, id: string) {
  f.json("archive", id);
  return f.summary(id);
}

test(
  "model observed on a token usage record carries forward in that session",
  () =>
    withInstalled((f) => {
      const session = "token-model-root";
      window(f, "inherited-token-model", session, 1, 10);
      f.put(session, [
        row(2, "token_usage_record", {
          session_id: session,
          thread_id: session,
          model: "token-specified-model",
          response_id: "fixture-first-response",
          usage: input(3),
        }),
        tokenCount(3, input(7)),
        row(4, "turn_context", { turn_id: "fixture-second-turn", model: "turn-specified-model" }),
        tokenCount(5, input(11)),
      ]);
      const report = archive(f, "inherited-token-model");
      expect(report.usage.total_tokens).toBe(21);
      expect(report.by_model["token-specified-model"].total_tokens).toBe(10);
      expect(report.by_model["turn-specified-model"].total_tokens).toBe(11);
    }),
  30_000,
);

test(
  "cumulative-only usage spanning the task start does not become a measured increment",
  () =>
    withInstalled((f) => {
      const session = "undated-cumulative-increment";
      window(f, "middle-of-cumulative", session, 10, 20);
      const snapshot = (at: number, total: number) =>
        row(at, "event_msg", {
          type: "token_count",
          info: { total_token_usage: input(total) },
        });
      f.put(session, [snapshot(5, 100), snapshot(15, 140), tokenCount(16, input(7))]);
      const report = archive(f, "middle-of-cumulative");
      expect(report.usage.total_tokens).toBe(7);
      expect(report.archive_status).toBe("partial");
      expect(JSON.stringify(report.warnings)).toMatch(/cumulative|residual|精确|累计/i);
    }),
  30_000,
);

test(
  "a bounded old observation and a later shared-root window retain an exact aggregate",
  () =>
    withInstalled((f) => {
      const session = "sequential-root";
      window(f, "bounded-old", session, 0, 10);
      const oldRecords = [
        tokenCount(5, input(6)),
        tokenCount(10, input(7)),
        message(10, "assistant", "Old fixture observation ends here."),
      ];
      f.put(session, oldRecords);
      const old = archive(f, "bounded-old");
      expect(old.usage.total_tokens).toBe(13);
      expect(old.sessions).toMatchObject([
        { session_id: session, started_at: timestamp(0), ended_at: timestamp(10) },
      ]);
      expect(old.usage_entries).toBeUndefined();
      const original = readFileSync(f.path("bounded-old", "summary.json"));

      f.s.ok([candidate, "sync", f.s.work]);
      window(f, "later-current", session, 20, 30);
      f.put(session, [
        ...oldRecords,
        tokenCount(20, input(5)),
        tokenCount(29, input(8)),
        message(30, "assistant", "Current fixture observation ends here."),
      ]);
      const current = archive(f, "later-current");
      expect(current.usage.total_tokens).toBe(13);
      expect(current.shared_session).toBe(true);
      expect(current.overlapping_tasks ?? []).toEqual([]);

      const aggregate = f.json("cost", "--days", "1", "--json");
      expect(aggregate.usage.total_tokens).toBe(26);
      expect(JSON.stringify(aggregate.warnings)).toMatch(/shared session|共享会话/i);
      expect(JSON.stringify(aggregate.warnings)).not.toMatch(
        /exact aggregate usage (?:is )?unavailable|无法.*精确/i,
      );
      expect(readFileSync(f.path("bounded-old", "summary.json"))).toEqual(original);
    }, previous),
  30_000,
);

test(
  "starting a new turn retains the model last observed on a token record",
  () =>
    withInstalled((f) => {
      const session = "model-across-turns";
      window(f, "model-across-turns-task", session, 1, 10);
      f.put(session, [
        row(2, "turn_context", { turn_id: "first-turn", model: "fixture-m1" }),
        tokenCount(3, input(3)),
        row(4, "token_usage_record", {
          session_id: session,
          thread_id: session,
          turn_id: "first-turn",
          response_id: "explicit-model-response",
          model: "fixture-m2",
          usage: input(5),
        }),
        row(5, "event_msg", {
          type: "task_started",
          turn_id: "new-turn",
          started_at: Date.parse(timestamp(5)) / 1000,
        }),
        row(6, "token_usage_record", {
          session_id: session,
          thread_id: session,
          turn_id: "new-turn",
          response_id: "inherited-model-response",
          usage: input(7),
        }),
      ]);
      const report = archive(f, "model-across-turns-task");
      expect(report.usage.total_tokens).toBe(15);
      expect(report.by_model["fixture-m1"].total_tokens).toBe(3);
      expect(report.by_model["fixture-m2"].total_tokens).toBe(12);
    }),
  30_000,
);

test(
  "a turn started inside the window does not date the first thread total or change request identity",
  () =>
    withInstalled((f) => {
      const session = "thread-before-task";
      const turn = "turn-inside-both-windows";
      const taskOne = "first-request-window";
      const taskTwo = "second-request-window";
      window(f, taskOne, session, 10, 20);
      window(f, taskTwo, session, 11, 21);
      const request = {
        session_id: session,
        thread_id: session,
        turn_id: turn,
        request_id: "fixed-inside-request",
        response_id: "fixed-inside-response",
        usage: input(7),
      };
      f.put(
        session,
        [
          row(12, "event_msg", {
            type: "task_started",
            turn_id: turn,
            started_at: Date.parse(timestamp(12)) / 1000,
          }),
          row(15, "token_usage_record", {
            thread_id: session,
            turn_id: turn,
            thread_token_usage: input(140),
          }),
          row(16, "token_usage_record", request),
          row(17, "token_usage_record", request),
        ],
        { startedAt: timestamp(0) },
      );
      const first = archive(f, taskOne);
      const second = archive(f, taskTwo);
      for (const report of [first, second]) {
        expect(report.usage.total_tokens).toBe(7);
        expect(report.archive_status).toBe("partial");
        expect(JSON.stringify(report.warnings)).toMatch(/cumulative|residual|精确|累计/i);
        expect(report.usage_entries).toHaveLength(1);
      }
      expect(first.usage_entries).toEqual(second.usage_entries);
    }),
  30_000,
);

test(
  "a cumulative-only residual spanning the task end is reported as imprecise",
  () =>
    withInstalled((f) => {
      const session = "thread-after-task";
      window(f, "window-before-thread-total", session, 10, 20);
      const known = tokenCount(14, input(7), input(7));
      const startedAt = timestamp(10);
      const boundaryWarning = "Cumulative usage crosses the task boundary without a separable request record";
      f.put(session, [known], { startedAt });
      const before = archive(f, "window-before-thread-total");
      expect(before).toMatchObject({ billing_usage_incomplete: false, usage: { total_tokens: 7 } });
      expect(before.warnings).not.toContain(boundaryWarning);
      const afterClose = row(25, "event_msg", {
        type: "token_count",
        info: { total_token_usage: input(47) },
      });
      f.put(session, [known, afterClose], { startedAt });
      const report = archive(f, "window-before-thread-total");
      expect(report).toMatchObject({ billing_usage_incomplete: true, usage: { total_tokens: 7 } });
      expect(report.warnings).toContain(boundaryWarning);
    }),
  30_000,
);
