import { afterAll, beforeAll, expect, test } from "bun:test";
import { appendFileSync, existsSync } from "node:fs";
import { auditFixture, row, timestamp, tokenCount, tokens } from "../helpers/audit-cli";
import { releaseCLI } from "../helpers/historical-kit";
import { sandbox } from "../helpers/sandbox";

const bundle = sandbox();
let candidate: string;
beforeAll(() => {
  candidate = releaseCLI(bundle);
}, 45_000);
afterAll(() => bundle.cleanup());

type Audit = ReturnType<typeof auditFixture>;
type RecordRow = ReturnType<typeof row>;
type Counters = readonly [input: number, cached: number, output: number, total: number];

const zero: Counters = [0, 0, 0, 0];
const modelA = "fixture-accounting-a";
const modelB = "fixture-accounting-b";
const unallocated = /unallocated token components/i;
const baselineWarning = /counter reset|missing cumulative token baseline/i;

function add(a: Counters, b: Counters): Counters {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2], a[3] + b[3]];
}

function subtract(a: Counters, b: Counters): Counters {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2], a[3] - b[3]];
}

function input([input, cached, output, total]: Counters) {
  return { ...tokens(input, cached, 0, output, 0), total_tokens: total };
}

function totals(usage: ReturnType<typeof input>): Counters {
  return [usage.input_tokens, usage.cached_input_tokens, usage.output_tokens, usage.total_tokens];
}

function withInstalledAudit(run: (f: Audit) => void, models = [modelA]) {
  const s = sandbox();
  try {
    s.ok([candidate, "init", s.work]);
    s.ok([candidate, "sync", s.work]);
    const file = ".workbench/models.toml";
    const prices = models
      .map(
        (model) => `
[pricing."${model}"]
input_per_1m = 1000000
cached_input_per_1m = 2000000
output_per_1m = 3000000
`,
      )
      .join("");
    s.privateFile(file, s.read(file) + prices);
    run(auditFixture(s));
  } finally {
    s.cleanup();
    expect(existsSync(s.root)).toBe(false);
  }
}

function task(f: Audit, id: string, session: string, start: number, end?: number) {
  f.open(id, ["--session-id", session]);
  if (end !== undefined) f.json("close", id, "--no-archive");
  // Only the timestamps are synthetic. The CLI writes task lifecycle and session anchors.
  f.db((db) =>
    db
      .query("UPDATE tasks SET created_at = ?, closed_at = ? WHERE task_id = ?")
      .run(timestamp(start), end === undefined ? null : timestamp(end), id),
  );
}

function capture(f: Audit, id: string) {
  f.json("archive", id);
  return f.summary(id);
}

function appendRollout(f: Audit, session: string) {
  const file = f.put(session, []);
  let ordinal = 1;
  return (...records: RecordRow[]) => {
    appendFileSync(
      file,
      records.map((record) => JSON.stringify({ ordinal: ordinal++, ...record })).join("\n") + "\n",
    );
  };
}

function nativeRecord(
  at: number,
  session: string,
  id: string,
  usage: Counters,
  cumulative: Counters,
  model?: string,
) {
  return row(at, "token_usage_record", {
    thread_id: session,
    response_id: id,
    model,
    usage: input(usage),
    thread_token_usage: input(cumulative),
  });
}

function turnContext(at: number, turn: string, model?: string) {
  return row(at, "turn_context", { turn_id: turn, model, effort: "medium" });
}

function turnEnd(at: number, turn: string, start: number) {
  return row(at, "event_msg", { type: "task_complete", turn_id: turn, started_at: timestamp(start) });
}

// The measured request list and hidden calls are the expected usage source.
const ordinary: Counters[] = [
  [10, 2, 3, 13],
  [12, 3, 4, 16],
  [12, 3, 4, 16],
  [15, 5, 6, 21],
  [9, 2, 5, 14],
  [11, 4, 2, 13],
];
const compression: Counters = [4, 1, 2, 6];
const secondCompression: Counters = [6, 2, 1, 7];
const internalCall: Counters = [8, 1, 3, 11];
const hidden: readonly Counters[][] = [[], [compression], [], [secondCompression, internalCall], [], []];

function mixedRequests(session: string, withHidden: boolean, models?: readonly (string | undefined)[]) {
  let eventTotal = zero;
  let nativeTotal = zero;
  return ordinary.map((usage, index) => {
    const at = 10 * (index + 1);
    const model = models ? models[index] : modelA;
    const turn = "q" + (index + 1);
    const hiddenUsage = withHidden ? hidden[index].reduce(add, zero) : zero;
    eventTotal = add(eventTotal, usage);
    nativeTotal = add(nativeTotal, add(hiddenUsage, usage));
    const eventFirst = index === 0 || index === 3 || index === 5;
    const eventCount = tokenCount(at + (eventFirst ? 1 : 3), input(usage), input(eventTotal));
    const event = { ...eventCount, payload: { ...eventCount.payload, turn_id: turn } };
    const nativeCount = nativeRecord(
      at + (eventFirst ? 2 : 1),
      session,
      turn + "-response",
      usage,
      nativeTotal,
      model,
    );
    const native = { ...nativeCount, payload: { ...nativeCount.payload, turn_id: turn } };
    // The Q2 event arrives after completion and the Q3 native record precedes its context.
    // Their adjacent rows have equal request usage but different turns.
    if (index === 1) return [turnContext(at, turn, model), native, turnEnd(at + 2, turn, at), event];
    if (index === 2) return [native, turnContext(at + 2, turn, model), event, turnEnd(at + 4, turn, at)];
    return [
      turnContext(at, turn, model),
      ...(eventFirst ? [event, native] : [native, event]),
      turnEnd(at + 4, turn, at),
    ];
  });
}

type UsageEntry = { usage: ReturnType<typeof input> };

function leftoverUsage(entries: UsageEntry[], requests: Counters[]): Counters {
  const remaining = entries.map((entry) => totals(entry.usage));
  for (const request of requests) {
    const index = remaining.findIndex((amount) => amount.every((count, field) => count === request[field]));
    expect(index, "missing measured request " + JSON.stringify(request)).toBeGreaterThanOrEqual(0);
    remaining.splice(index, 1);
  }
  return remaining.reduce(add, zero);
}

test(
  "A01 mixed rollouts count each request and only the newly observed thread residual",
  () =>
    withInstalledAudit((f) => {
      const id = "mixed-prefix";
      const session = "mixed-prefix-session";
      task(f, id, session, 0);
      const append = appendRollout(f, session);
      let usage = zero;
      let residual = zero;
      let previous = zero;
      const prefixes: Counters[] = [
        [10, 2, 3, 13],
        [26, 6, 9, 35],
        [38, 9, 13, 51],
        [67, 17, 23, 90],
        [76, 19, 28, 104],
        [87, 23, 30, 117],
      ];

      for (const [index, records] of mixedRequests(session, true).entries()) {
        const hiddenUsage = hidden[index].reduce(add, zero);
        const delta = add(ordinary[index], hiddenUsage);
        usage = add(usage, delta);
        residual = add(residual, hiddenUsage);

        const check = () => {
          const summary = capture(f, id);
          const label = "Q" + (index + 1);
          const actual = totals(summary.usage);
          expect(actual, label + " prefix").toEqual(usage);
          expect(actual, label + " frozen cumulative").toEqual(prefixes[index]);
          expect(subtract(actual, previous), label + " new usage").toEqual(delta);
          expect(
            leftoverUsage(summary.usage_entries, ordinary.slice(0, index + 1)),
            label + " unallocated usage",
          ).toEqual(residual);
          const warnings = (summary.warnings as string[]).join("\n");
          expect(warnings).not.toMatch(baselineWarning);
          if (index === 0) expect(warnings).not.toMatch(unallocated);
          else expect(warnings).toMatch(unallocated);
          expect(summary.billing_usage_incomplete).toBe(index > 0);
          const cost = f.json("cost", id, "--json");
          expect(totals(cost.usage), label + " task cost usage").toEqual(usage);
          expect(cost.estimated_cost).toBe(index === 0 ? 21 : null);
          return (summary.warnings as string[]).filter(
            (warning) => unallocated.test(warning) || baselineWarning.test(warning),
          );
        };

        if (index === 5) {
          // Q6 already contributes its event usage while the native mirror is still in flight.
          append(...records.slice(0, 2));
          const eventOnlyDiagnostics = check();
          append(...records.slice(2));
          expect(check()).toEqual(eventOnlyDiagnostics);
        } else {
          append(...records);
          check();
        }
        previous = usage;
      }

      const daily = f.json("cost", "--days", "1", "--json");
      expect(daily.coverage).toMatchObject({ matched_tasks: 1, readable_summaries: 1 });
      expect(totals(daily.usage)).toEqual([87, 23, 30, 117]);
      expect(daily.estimated_cost).toBeNull();
    }),
  30_000,
);

test(
  "A01 a residual crossing a task boundary leaves the later requests measurable",
  () =>
    withInstalledAudit((f) => {
      const id = "mixed-cross-window";
      const session = "mixed-cross-window-session";
      task(f, id, session, 35, 65);
      f.put(session, mixedRequests(session, true).flat());
      const summary = capture(f, id);
      expect(summary).toMatchObject({ archive_status: "partial", billing_usage_incomplete: true });
      expect((summary.warnings as string[]).join("\n")).toMatch(
        /cumulative usage crosses the task boundary without a separable request record/i,
      );
      expect(totals(summary.usage)).toEqual([35, 11, 13, 48]);
      const cost = f.json("cost", id, "--json");
      expect(totals(cost.usage)).toEqual([35, 11, 13, 48]);
      expect(cost.estimated_cost).toBeNull();
    }),
  30_000,
);

for (const stream of ["event", "native"] as const) {
  test(
    "A02 " + stream + " only: recover real resets where possible and report an irrecoverable baseline",
    () =>
      withInstalledAudit((f) => {
        const id = "reset-" + stream;
        const session = id + "-session";
        task(f, id, session, 0);
        const append = appendRollout(f, session);
        const samples: [Counters, Counters][] = [
          [
            [20, 5, 7, 27],
            [20, 5, 7, 27],
          ],
          [
            [4, 1, 2, 6],
            [4, 1, 2, 6],
          ],
          [
            [6, 2, 3, 9],
            [10, 3, 5, 15],
          ],
          [
            [2, 1, 1, 3],
            [3, 1, 1, 4],
          ],
          [
            [5, 1, 3, 8],
            [8, 2, 4, 12],
          ],
        ];
        for (const [index, [usage, cumulative]] of samples.entries()) {
          const at = 10 * (index + 1);
          const turn = "q" + (index + 1);
          const record =
            stream === "native"
              ? nativeRecord(at + 1, session, turn + "-response", usage, cumulative, modelA)
              : tokenCount(at + 1, input(usage), input(cumulative));
          append(turnContext(at, turn, modelA), record, turnEnd(at + 2, turn, at));

          if (index === 1 && stream === "native") {
            const before = capture(f, id);
            const [firstUsage, firstTotal] = samples[0];
            append(nativeRecord(at + 3, session, "q1-response", firstUsage, firstTotal, modelA));
            const after = capture(f, id);
            expect(totals(before.usage)).toEqual([24, 6, 9, 33]);
            expect(totals(after.usage)).toEqual(totals(before.usage));
            for (const summary of [before, after]) {
              expect(summary.billing_usage_incomplete).toBe(false);
              expect((summary.warnings as string[]).join("\n")).not.toMatch(baselineWarning);
            }
          }
          if (index === 2) {
            const summary = capture(f, id);
            expect(totals(summary.usage)).toEqual([30, 8, 12, 42]);
            expect(summary.billing_usage_incomplete).toBe(false);
            expect((summary.warnings as string[]).join("\n")).not.toMatch(baselineWarning);
            const cost = f.json("cost", id, "--json");
            expect(totals(cost.usage)).toEqual([30, 8, 12, 42]);
            expect(cost.estimated_cost).toBe(74);
          }
        }

        const summary = capture(f, id);
        expect(summary).toMatchObject({ archive_status: "partial", billing_usage_incomplete: true });
        expect(totals(summary.usage)).toEqual([37, 10, 16, 53]);
        expect((summary.warnings as string[]).join("\n")).toMatch(
          /cumulative token counter reset without recoverable baseline/i,
        );
        const cost = f.json("cost", id, "--json");
        expect(totals(cost.usage)).toEqual([37, 10, 16, 53]);
        expect(cost.estimated_cost).toBeNull();
      }),
    30_000,
  );
}

test(
  "A03 shared mixed rollouts deduplicate the overlap and inherit the last observed model",
  () =>
    withInstalledAudit(
      (f) => {
        const session = "shared-mixed-model-session";
        const firstTask = "first-mixed-window";
        const secondTask = "second-mixed-window";
        task(f, firstTask, session, 0, 25);
        task(f, secondTask, session, 15, 35);
        f.put(session, mixedRequests(session, false, [modelA, modelB, undefined]).slice(0, 3).flat());

        const first = capture(f, firstTask);
        expect(first).toMatchObject({ shared_session: true, overlapping_tasks: [secondTask] });
        expect(totals(first.usage)).toEqual([22, 5, 7, 29]);
        expect(Object.keys(first.by_model).sort()).toEqual([modelA, modelB]);
        expect(totals(first.by_model[modelA])).toEqual([10, 2, 3, 13]);
        expect(totals(first.by_model[modelB])).toEqual([12, 3, 4, 16]);

        const second = capture(f, secondTask);
        expect(second).toMatchObject({ shared_session: true, overlapping_tasks: [firstTask] });
        expect(totals(second.usage)).toEqual([24, 6, 8, 32]);
        expect(Object.keys(second.by_model)).toEqual([modelB]);
        expect(totals(second.by_model[modelB])).toEqual([24, 6, 8, 32]);

        const daily = f.json("cost", "--days", "1", "--json");
        expect(totals(daily.usage)).toEqual([34, 8, 11, 45]);
        expect((daily.warnings as string[]).join("\n")).toMatch(/shared session/i);
        expect(daily.estimated_cost).toBe(75);
      },
      [modelA, modelB],
    ),
  30_000,
);
