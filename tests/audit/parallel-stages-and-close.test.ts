import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { appendEventInTx } from "../../src/ledger/transactions";
import { row, timestamp, tokens } from "../helpers/audit-cli";
import { complete, context, event, installedAuditFixture, task } from "../helpers/audit-request-fixture";
import { releaseCLI } from "../helpers/historical-kit";
import { reviewSession } from "../helpers/review-session";
import { sandbox } from "../helpers/sandbox";

const bundle = sandbox();
let candidate: string;
beforeAll(() => {
  candidate = releaseCLI(bundle);
}, 45_000);
afterAll(() => bundle.cleanup());
const withInstalled = installedAuditFixture(() => candidate);
const verify = "forge verify --task stage-windows";
const review = "forge ledger review-record stage-windows";
const start = (at: number, turn_id: string) => row(at, "event_msg", { type: "task_started", turn_id });
const usage = (input: number) => tokens(input, 1, 1, 3, 1);
const command = (at: number, cmd: string, call_id = "call-" + at, cwd?: string) =>
  row(at, "response_item", {
    type: "function_call",
    call_id,
    name: "exec_command",
    arguments: JSON.stringify({ cmd, workdir: cwd }),
  });

test(
  "A1–A2 stage windows classify each complete increment once",
  () =>
    withInstalled((f) => {
      const id = "stage-windows";
      const main = reviewSession(id);
      task(f, id, main);
      f.db((db) => {
        appendEventInTx(db, {
          task_id: id,
          event_type: "TASK_REOPENED",
          actor: "fixture",
          ts: timestamp(0),
          payload: {},
        });
        appendEventInTx(db, {
          task_id: id,
          event_type: "SPEC_FROZEN",
          actor: "fixture",
          ts: timestamp(10),
          payload: {},
        });
        for (const [kind, from, to] of [
          ["review", 20, 80],
          ["verify", 30, 90],
        ] as const) {
          appendEventInTx(db, {
            task_id: id,
            event_type: "EVIDENCE_CAPTURED",
            actor: "subagent",
            ts: timestamp(100),
            payload: {
              kind,
              status: "pass",
              source: kind === "review" ? "subagent" : "tool",
              meta: {
                started_at: timestamp(from),
                completed_at: timestamp(to),
                ended_at: timestamp(to),
                report_sha256: "fixture",
              },
            },
          });
        }
      });

      const cases = [
        ["reviewer", "review", 35, [verify]],
        ["reviewer-business", "review", 35, [verify]],
        ["reviewer-quality", "review", 35, [verify]],
        ["reviewer-simplify", "review", 35, [verify]],
        ["reviewer-comments", "review", 35, [verify]],
        ["implementer", "impl", 35, [review]],
        ["executor", "verify", 35, [verify]],
        ["executor", "review", 35, [review]],
        ["analyst", "verify", 35, [verify]],
        ["analyst", "review", 35, [review]],
        ["analyst", "unclassified", 35, []],
        ["executor", "unclassified", 35, [verify, review]],
        ["reviewer", "grill", 2, [verify]],
        ["reviewer", "unclassified", 8, [review]],
        ["reviewer", "verify", 82, [review]],
        ["executor", "impl", 13, []],
        ["reviewer", "review", 94, []],
      ] as const;
      f.put(main, [start(1, "main"), complete(2, "main", 1)]);
      const expected = cases.map(([role, stage, at, commands], index) => {
        const session = reviewSession(role + index);
        const turn = "turn-" + index;
        const count = usage(index + 10);
        f.put(
          session,
          [
            start(at, turn),
            context(at + 1, turn),
            ...commands.map((cmd, offset) => command(at + 2 + offset, cmd)),
            event(at + 4, turn, count, undefined, turn + "-request"),
            ...(role === "analyst" && commands.length === 0 ? [command(at + 5, verify)] : []),
            complete(at + 6, turn, at),
          ],
          { parent: main, role },
        );
        return expect.objectContaining({ session_id: session, stage, usage: expect.objectContaining(count) });
      });

      const cumulative = reviewSession("cumulative");
      const turn = "cumulative";
      const baseline = usage(10);
      const increment = tokens(30, 2, 2, 6, 2);
      const snapshot = (at: number, total: ReturnType<typeof tokens>) =>
        row(at, "event_msg", { type: "token_count", turn_id: turn, info: { total_token_usage: total } });
      f.put(
        cumulative,
        [
          start(35, turn),
          context(36, turn),
          event(37, turn, baseline, baseline, "cumulative-baseline"),
          command(38, verify),
          snapshot(39, usage(10)),
          command(40, verify),
          snapshot(41, tokens(40, 3, 3, 9, 3)),
          complete(42, turn, 35),
        ],
        { parent: main, role: "executor" },
      );
      f.json("archive", id);
      const summary = f.summary(id);
      const entries = summary.usage_entries.filter(
        (entry: { usage: { total_tokens: number } }) => entry.usage.total_tokens > 0,
      );
      expect(new Set(entries.map((entry: { key: string }) => entry.key)).size).toBe(entries.length);
      expect(entries).toHaveLength(expected.length + 2);
      expect(entries).toEqual(
        expect.arrayContaining([
          ...expected,
          ...[baseline, increment].map((count) =>
            expect.objectContaining({
              session_id: cumulative,
              stage: "unclassified",
              usage: expect.objectContaining(count),
            }),
          ),
        ]),
      );
      for (const field of [...Object.keys(usage(10)), "uncached_input_tokens"]) {
        const buckets = Object.values(summary.by_stage) as Record<string, number | null>[];
        expect(buckets.reduce((sum, value) => sum + (value[field] ?? 0), 0)).toBe(summary.usage[field]);
      }
      expect(f.json("cost", id, "--json")).toMatchObject({
        usage: summary.usage,
        by_stage: summary.by_stage,
      });
      f.json("archive", id, "--no-trace");
      expect(f.summary(id)).toMatchObject({
        usage_entries: summary.usage_entries,
        by_stage: summary.by_stage,
      });
    }),
  30_000,
);

const incomplete = /Turn boundar.*(?:incomplete|inconsistent|missing)/i;
const measured = usage(12);
const openTurn = (at: number, turn: string) => [
  start(at, turn),
  context(at + 1, turn),
  event(at + 2, turn, measured, undefined, turn + "-request"),
];

for (const earlier of [false, true]) {
  test(
    `A3–A4 direct close observes the current ${earlier ? "last" : "first"} turn for one capture`,
    () =>
      withInstalled((f) => {
        const id = "current-close";
        const main = reviewSession(id);
        task(f, id, main, 2);
        f.s.env.CODEX_THREAD_ID = main;
        const records = [
          ...(earlier ? [start(1, "previous"), complete(4, "previous", 1)] : []),
          ...openTurn(6, "closing"),
          ...(earlier
            ? [
                command(9, "forge ledger close " + id, "previous-attempt", f.s.work),
                row(10, "response_item", {
                  type: "function_call_output",
                  call_id: "previous-attempt",
                  output: "Process exited with code 1",
                }),
              ]
            : []),
          {
            ...(earlier
              ? row(9, "response_item", {
                  type: "custom_tool_call",
                  call_id: "current",
                  name: "exec",
                  input: `const result = await tools.exec_command({cmd: ${JSON.stringify(`PATH="${dirname(f.s.forge)}:$PATH" forge ledger close ${id}`)}, workdir: ${JSON.stringify(f.s.work)}}); text(result.output);`,
                })
              : command(9, "forge ledger close current-close", "current", f.s.work)),
            timestamp: new Date().toISOString(),
          },
        ];
        const file = f.put(main, records);
        const original = readFileSync(file, "utf8");
        const closed = f.json("close", id).task;
        expect(closed.status).toBe("CLOSED");
        const summary = f.summary(id);
        expect(summary.archive_status, summary.warnings.join("\n")).toBe("complete");
        expect(summary.warnings.join("\n")).not.toMatch(incomplete);
        expect(summary.usage).toMatchObject(measured);
        const end = Math.min(Date.parse(closed.closed_at), Date.parse(summary.captured_at));
        expect(summary.active_ms).toBe(end - Date.parse(timestamp(6)) + (earlier ? 2_000 : 0));
        expect(readFileSync(file, "utf8")).toBe(original);
        expect(f.trace(id)).toContainEqual(
          expect.objectContaining({ kind: "tool_call", call_id: "current" }),
        );
        expect(f.trace(id)).not.toContainEqual(
          expect.objectContaining({ kind: "tool_output", call_id: "current" }),
        );
        const events = f.status(id).events;
        f.json("archive", id);
        expect(f.summary(id)).toMatchObject({ archive_status: "partial", usage: measured });
        expect(f.summary(id).warnings.join("\n")).toMatch(incomplete);
        f.put(main, [...records, { ...complete(10, "closing", 6), timestamp: closed.closed_at }]);
        f.json("archive", id);
        expect(f.summary(id)).toMatchObject({
          archive_status: "complete",
          usage: measured,
          active_ms: end - Date.parse(timestamp(6)) + (earlier ? 2_000 : 0),
        });
        expect(f.status(id)).toMatchObject({
          task: { status: "CLOSED", closed_at: closed.closed_at },
          events,
        });
      }),
    30_000,
  );
}

test(
  "A4–A5 direct close preserves incomplete diagnostics without proof of the current tail",
  () =>
    withInstalled((f) => {
      const cases = [
        "historical",
        "no-call",
        "child",
        "multiple",
        "not-tail",
        "no-start",
        "damaged",
        "reversed",
        "future",
      ] as const;
      for (const scenario of cases) {
        const id = "close-" + scenario;
        const main = reviewSession(id);
        const child = reviewSession(id + "-child");
        task(f, id, main);
        f.s.env.CODEX_THREAD_ID = main;
        const at = scenario === "future" ? 7_200 : 6;
        const records = openTurn(at, "closing");
        const recordsWithCall = [
          ...records,
          command(at + 3, "forge ledger close " + id, "current", f.s.work),
        ];
        switch (scenario) {
          case "historical":
            f.put(main, [
              ...recordsWithCall,
              row(10, "response_item", {
                type: "function_call_output",
                call_id: "current",
                output: "historical",
              }),
            ]);
            break;
          case "no-call":
            f.put(main, records);
            break;
          case "child":
            f.put(main, [start(1, "main"), complete(2, "main", 1)]);
            f.put(child, recordsWithCall, { parent: main, role: "implementer" });
            break;
          case "multiple":
            f.put(main, [start(2, "abandoned"), ...recordsWithCall]);
            break;
          case "not-tail":
            f.put(main, [...recordsWithCall, start(11, "later"), complete(12, "later", 11)]);
            break;
          case "no-start":
            f.put(main, recordsWithCall.slice(1));
            break;
          case "damaged":
            f.put(main, [...recordsWithCall, "{ damaged fixture row"]);
            break;
          case "reversed":
            f.put(main, [start(2, "reversed"), complete(1, "reversed", 2), ...recordsWithCall]);
            break;
          case "future":
            f.put(main, [
              start(1, "known"),
              context(1, "known"),
              event(2, "known", measured),
              complete(3, "known", 1),
              ...recordsWithCall,
            ]);
            break;
        }
        expect(f.json("close", id).task.status).toBe("CLOSED");
        const summary = f.summary(id);
        expect(summary.archive_status, scenario).toBe("partial");
        expect(summary.warnings.join("\n"), scenario).toMatch(incomplete);
        expect(summary.usage, scenario).toMatchObject(measured);
        expect(summary.active_ms, scenario).toBe(
          ["child", "not-tail"].includes(scenario) ? 1_000 : scenario === "future" ? 2_000 : null,
        );
      }
    }),
  30_000,
);

test(
  "a pending exec helper with a literal close and trailing interpolation completes the root turn",
  () =>
    withInstalled((f) => {
      const id = "wrapped-close";
      const main = reviewSession(id);
      task(f, id, main, 2);
      f.s.env.CODEX_THREAD_ID = main;
      const records = openTurn(6, "closing");
      Object.assign(records[1].payload, { cwd: f.s.work });
      f.put(main, [
        ...records,
        {
          ...row(9, "response_item", {
            type: "custom_tool_call",
            name: "exec",
            call_id: "current",
            input:
              'await eval(load(""))(`forge ledger close wrapped-close --summary \'done\' | head -c 490; git -C app switch main; ls ${load("d")}/x`, 520)',
          }),
          timestamp: new Date().toISOString(),
        },
      ]);
      f.json("close", id);
      const summary = f.summary(id);
      expect(summary.archive_status, summary.warnings.join("\n")).toBe("complete");
      expect(summary.sessions).toMatchObject([{ session_id: main, turns: 1 }]);
      expect(summary.warnings.join("\n")).not.toMatch(incomplete);
    }),
  30000,
);
