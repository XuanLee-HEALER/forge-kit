import { afterAll, beforeAll, expect, test } from "bun:test";
import { appendFileSync, existsSync, readFileSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { auditFixture, row, timestamp, tokenCount, tokens } from "./helpers/audit-cli";
import { historicalKit, releaseCLI } from "./helpers/historical-kit";
import { sandbox } from "./v05-sandbox";

const bundle = sandbox();
let candidate: string;
let previous: string | undefined;
beforeAll(() => { candidate = releaseCLI(bundle); }, 45_000);
afterAll(() => bundle.cleanup());

type Audit = ReturnType<typeof auditFixture>;
type RecordRow = ReturnType<typeof row>;
type Usage = ReturnType<typeof tokens>;

const model = "fixture-review-accounting";
const input = (count: number) => tokens(count, 0, 0, 0, 0);
const accountingWarning = /missing cumulative token baseline|counter reset|coverage overlaps|conflicts with request|unallocated token components/i;

function withInstalledAudit(run: (f: Audit) => void, version = candidate) {
  const s = sandbox();
  try {
    s.ok([version, "init", s.work]);
    s.ok([version, "sync", s.work]);
    const config = ".workbench/models.toml";
    s.privateFile(config, s.read(config) + `
[pricing."${model}"]
input_per_1m = 1000000
cached_input_per_1m = 2000000
output_per_1m = 3000000
`);
    run(auditFixture(s));
  } finally {
    s.cleanup();
    expect(existsSync(s.root)).toBe(false);
  }
}

function task(f: Audit, id: string, session: string, start = 0, end?: number) {
  f.open(id, ["--session-id", session]);
  if (end !== undefined) f.json("close", id, "--no-archive");
  // Only the task clock is synthetic. The CLI records task lifecycle and session ownership.
  f.db(db => db.query("UPDATE tasks SET created_at = ?, closed_at = ? WHERE task_id = ?")
    .run(timestamp(start), end === undefined ? null : timestamp(end), id));
}

function context(at: number, turn_id: string) {
  return row(at, "turn_context", {turn_id, model, effort: "medium"});
}

function complete(at: number, turn_id: string, started: number) {
  return row(at, "event_msg", {type: "task_complete", turn_id, started_at: timestamp(started)});
}

function event(at: number, turn_id: string, usage: Usage, total?: Usage, response_id?: string) {
  const count = tokenCount(at, usage, total);
  return {...count, payload: {...count.payload, turn_id, response_id}};
}

function native(at: number, turn_id: string, response_id: string, usage: Usage, total: Usage) {
  return row(at, "token_usage_record", {turn_id, response_id, model, usage, thread_token_usage: total});
}

function append(file: string, previousRecords: readonly RecordRow[], record: RecordRow) {
  appendFileSync(file, JSON.stringify({ordinal: previousRecords.length + 1, ...record}) + "\n");
}

function measured(f: Audit, id: string, expected: Usage, price: number) {
  f.json("archive", id);
  const summary = f.summary(id);
  expect(summary.usage).toMatchObject(expected);
  expect(summary.billing_usage_incomplete).toBe(false);
  expect((summary.warnings as string[]).join("\n")).not.toMatch(accountingWarning);
  expect(f.json("cost", id, "--json")).toMatchObject({usage: expected, estimated_cost: price});
  return summary;
}

test("C1 installed review rubric treats an L2 functional invariant violation as Must-Fix", () => withInstalledAudit(f => {
  const skill = JSON.parse(f.s.ok([f.s.forge, "instance", "show", "skill", "review", "--json"]));
  expect(skill.source).toBe("core");
  const rubric = readFileSync(join(dirname(skill.value.path), "references/risk-rubric.md"), "utf8");
  expect(rubric).toMatch(/^(?=.*\bL1\b)(?=.*\bL2\b)(?=.*功能不变量)(?=.*Must-Fix).*$/m);
}), 30_000);

test("Q1/B1 an event-only tail preserves recoverable native legacy totals", () => withInstalledAudit(f => {
  const id = "legacy-mixed-task";
  const session = "legacy-mixed-session";
  task(f, id, session);
  const legacyTotal = (at: number, turn_id: string, total: number) => row(at, "token_usage_record", {
    turn_id, response_id: turn_id + "-response", model, total_token_usage: input(total),
  });
  const prefix = [
    context(1, "first"), legacyTotal(2, "first", 10), complete(3, "first", 1),
    context(4, "second"), legacyTotal(5, "second", 17), complete(6, "second", 4),
  ];
  f.put(session, prefix);
  measured(f, id, input(17), 17);

  // The legacy stream proves 10 + (17 - 10). Its non-overlapping event tail adds 3.
  f.put(session, [...prefix, context(7, "third"), event(8, "third", input(3)), complete(9, "third", 7)]);
  measured(f, id, input(20), 20);
}), 30_000);

for (const sharedZero of [false, true]) {
  const label = sharedZero ? "after a shared zero checkpoint" : "at the first snapshots";
  test("Q2 independently explained counters keep both fully priced requests " + label, () => withInstalledAudit(f => {
    const id = "independent-counter-task";
    const session = "independent-counter-session";
    task(f, id, session);
    const prefix = sharedZero ? [
      context(1, "zero"), native(2, "zero", "zero-response", input(0), input(0)),
      event(3, "zero", input(0), input(0), "zero-response"), complete(4, "zero", 1),
    ] : [];
    f.put(session, [
      ...prefix,
      context(5, "internal"), native(6, "internal", "internal-response", input(4), input(4)),
      complete(7, "internal", 5),
      context(8, "ordinary"), event(9, "ordinary", input(3), input(3), "ordinary-response"),
      complete(10, "ordinary", 8),
    ]);
    measured(f, id, input(7), 7);
    expect(f.json("cost", "--days", "1", "--json")).toMatchObject({usage: input(7), estimated_cost: 7});
  }), 30_000);
}

test("S1 an equal event-only prefix stays outside the later mirror's task window", () => withInstalledAudit(f => {
  const id = "equal-request-window";
  const session = "equal-request-session";
  const once = tokens(10, 2, 0, 3, 0);
  const twice = tokens(20, 4, 0, 6, 0);
  task(f, id, session, 2.5, 6);
  f.put(session, [
    context(1, "shared-turn"),
    event(2, "shared-turn", once, once),
    native(3, "shared-turn", "later-response", once, twice),
    event(4, "shared-turn", once, twice),
    complete(5, "shared-turn", 1),
  ]);
  const summary = measured(f, id, once, 21);
  expect(summary.usage_entries).toHaveLength(1);
}), 30_000);

test("B2 delayed anonymous mirrors give the same two requests as interleaved observations", () => withInstalledAudit(f => {
  const id = "delayed-mirror-task";
  const session = "delayed-mirror-session";
  const first = input(10);
  const second = input(15);
  const total = input(25);
  task(f, id, session);

  function check(records: RecordRow[]) {
    f.put(session, records);
    const summary = measured(f, id, total, 25);
    const amounts = summary.usage_entries.map((entry: {usage: Usage}) => entry.usage.total_tokens);
    expect(amounts.sort((a: number, b: number) => a - b)).toEqual([10, 15]);
  }

  check([
    context(1, "first"), native(2, "first", "first-response", first, first), event(3, "first", first, first),
    complete(4, "first", 1),
    context(5, "second"), native(6, "second", "second-response", second, total), event(7, "second", second, total),
    complete(8, "second", 5),
  ]);
  check([
    context(1, "first"), native(2, "first", "first-response", first, first), complete(3, "first", 1),
    context(4, "second"), native(5, "second", "second-response", second, total), complete(6, "second", 4),
    event(7, "first", first, first), event(8, "second", second, total),
  ]);
}), 30_000);

const digestKey = (session: string, identity: [string, string | number]) =>
  new Bun.CryptoHasher("sha256").update(JSON.stringify([session, JSON.stringify(identity)])).digest("hex");

test("B3 a shared window with insufficient mirror evidence recovers after re-archiving the closed task", () => withInstalledAudit(f => {
  const session = "late-mirror-shared-session";
  const before = "archive-before-mirror";
  const after = "archive-after-mirror";
  const amount = input(10);
  task(f, before, session, 0, 18);
  task(f, after, session, 5, 22);

  const prefix = [context(6, "shared-turn"), complete(9, "shared-turn", 6), event(10, "shared-turn", amount, amount)];
  const file = f.put(session, prefix);
  const eventKey = digestKey(session, ["ordinal", 3]);
  const nativeKey = digestKey(session, ["request", "shared-response"]);
  const first = measured(f, before, amount, 10);
  expect(first).toMatchObject({status: "CLOSED", shared_session: true, overlapping_tasks: [after]});
  expect(first.usage_entries.map((entry: {key: string}) => entry.key)).toEqual([eventKey]);
  const original = readFileSync(f.path(before, "summary.json"));

  // Only the second task is archived after the native exporter supplies the mirror.
  const mirror = native(10.003, "shared-turn", "shared-response", amount, amount);
  expect(Date.parse(mirror.timestamp)).toBeLessThan(Date.parse(first.captured_at));
  append(file, prefix, mirror);
  const second = measured(f, after, amount, 10);
  expect(second).toMatchObject({status: "CLOSED", shared_session: true, overlapping_tasks: [before]});
  expect(second.usage_entries.map((entry: {key: string}) => entry.key)).toEqual([nativeKey]);

  function expectIncomplete(source: string) {
    const daily = f.json("cost", "--days", "1", "--json");
    expect(daily.coverage).toMatchObject({matched_tasks: 2, readable_summaries: 2});
    expect(daily.usage, source).toBeNull();
    expect(daily.estimated_cost, source).toBeNull();
    expect((daily.warnings as string[]).join("\n")).toMatch(/exact aggregate usage (?:is )?unavailable|无法.*精确/i);
    for (const id of [before, after]) {
      expect(f.json("cost", id, "--json")).toMatchObject({usage: amount, estimated_cost: 10});
    }
    expect(readFileSync(f.path(before, "summary.json"))).toEqual(original);
  }

  expectIncomplete("complete rollout");
  const backup = join(f.s.root, "complete-rollout.jsonl");
  renameSync(file, backup);
  try {
    expectIncomplete("missing rollout");
    f.put(session, prefix);
    expectIncomplete("event-only rollout");
    f.put(session, [...prefix.slice(0, -1), mirror]);
    expectIncomplete("native-only rollout");
  } finally {
    renameSync(backup, file);
  }

  const recovered = measured(f, before, amount, 10);
  expect(recovered.status).toBe("CLOSED");
  expect(recovered.usage_entries.map((entry: {key: string}) => entry.key)).toEqual([nativeKey]);
  const recoveredDaily = f.json("cost", "--days", "1", "--json");
  expect(recoveredDaily).toMatchObject({usage: amount, estimated_cost: 10});
  expect((recoveredDaily.warnings as string[]).join("\n")).not.toMatch(/exact aggregate usage (?:is )?unavailable|无法.*精确/i);
}), 30_000);

test("B3 shared snapshots keep distinct response IDs with identical timestamps and usage", () => withInstalledAudit(f => {
  const session = "equal-time-shared-session";
  const before = "archive-one-response";
  const after = "archive-two-responses";
  const amount = input(10);
  task(f, before, session, 0, 18);
  task(f, after, session, 5, 22);

  const prefix = [
    context(6, "shared-turn"), complete(9, "shared-turn", 6),
    native(10, "shared-turn", "first-response", amount, amount),
  ];
  const file = f.put(session, prefix);
  measured(f, before, amount, 10);
  append(file, prefix, native(10, "shared-turn", "second-response", amount, input(20)));
  measured(f, after, input(20), 20);
  expect(f.json("cost", "--days", "1", "--json")).toMatchObject({usage: input(20), estimated_cost: 20});
  renameSync(file, join(f.s.root, "complete-rollout.jsonl"));
  expect(f.json("cost", "--days", "1", "--json")).toMatchObject({usage: input(20), estimated_cost: 20});
}), 30_000);

for (const eventHasCounters of [true, false]) {
  const label = eventHasCounters ? "with ordinal and cumulative usage" : "without ordinal or cumulative usage";
  test("B3/Q4 full mirrors retain the v0.7.1 request identity when the event arrives first " + label, () => {
    previous ??= join(historicalKit(bundle, "0.7.1"), "bin/forge");
    withInstalledAudit(f => {
      const session = "upgrade-shared-session";
      const before = "archive-before-upgrade";
      const after = "archive-after-upgrade";
      const amount = input(10);
      task(f, before, session, 0, 18);
      task(f, after, session, 5, 22);
      const eventRow = event(10, "shared-turn", amount, eventHasCounters ? amount : undefined);
      f.put(session, [
        context(6, "shared-turn"), complete(9, "shared-turn", 6),
        eventHasCounters ? eventRow : JSON.stringify(eventRow),
        native(10.003, "shared-turn", "shared-response", amount, amount),
      ]);

      const requestKey = digestKey(session, ["request", "shared-response"]);
      const oldSummary = measured(f, before, amount, 10);
      expect(oldSummary.usage_entries.map((entry: {key: string}) => entry.key)).toEqual([requestKey]);
      const original = readFileSync(f.path(before, "summary.json"));
      f.s.ok([candidate, "sync", f.s.work]);
      const newSummary = measured(f, after, amount, 10);
      expect(newSummary.usage_entries.map((entry: {key: string}) => entry.key)).toEqual([requestKey]);
      const daily = f.json("cost", "--days", "1", "--json");
      expect(daily).toMatchObject({
        coverage: {matched_tasks: 2, readable_summaries: 2}, usage: amount, estimated_cost: 10,
      });
      expect((daily.warnings as string[]).join("\n")).toMatch(/shared session/i);
      expect(readFileSync(f.path(before, "summary.json"))).toEqual(original);
    }, previous);
  }, 30_000);
}

test("Q3 a later event cumulative can cover a prior native-only request without adding another increment", () => withInstalledAudit(f => {
  const id = "partially-mirrored-ordinary-task";
  const session = "partially-mirrored-ordinary-session";
  task(f, id, session);
  f.put(session, [
    context(1, "first"), native(2, "first", "first-response", input(10), input(10)),
    event(3, "first", input(10), input(10)), complete(4, "first", 1),
    context(5, "second"),
    row(6, "token_usage_record", {turn_id: "second", response_id: "second-response", model, usage: input(4)}),
    complete(7, "second", 5),
    context(8, "third"), event(9, "third", input(6), input(20)), complete(10, "third", 8),
  ]);
  f.json("archive", id);
  const summary = f.summary(id);
  expect(summary.usage).toMatchObject(input(20));
  expect(summary.usage_entries.map((entry: {usage: Usage}) => entry.usage.total_tokens)).toEqual([10, 4, 6]);
  for (const args of [[id], ["--days", "1"]]) {
    expect(f.json("cost", ...args, "--json").usage).toMatchObject(input(20));
  }
}), 30_000);

test("S2 equal cumulative values at adjacent different requests cannot hide a cross-window compression", () => withInstalledAudit(f => {
  const session = "coincident-counter-session";
  const full = "coincident-full-window";
  const partial = "coincident-cross-window";
  const once = tokens(10, 2, 0, 3, 0);
  const twice = tokens(20, 4, 0, 6, 0);
  const thrice = tokens(30, 6, 0, 9, 0);
  const whole = tokens(40, 8, 0, 12, 0);
  task(f, full, session, 0, 10);
  task(f, partial, session, 4.5, 10);
  f.put(session, [
    context(1, "anchor"),
    event(2, "anchor", once, once), native(3, "anchor", "anchor-response", once, once),
    complete(4, "anchor", 1),
    context(4.75, "same-turn"),
    event(5, "same-turn", once, twice), native(6, "same-turn", "first-response", once, thrice),
    event(7, "same-turn", once, thrice), native(8, "same-turn", "second-response", once, whole),
    complete(9, "same-turn", 4.75),
  ]);

  f.json("archive", full);
  expect(f.summary(full).usage).toMatchObject(whole);
  f.json("archive", partial);
  const summary = f.summary(partial);
  expect(summary.usage).toMatchObject(twice);
  expect(summary.archive_status).toBe("partial");
  expect(summary.billing_usage_incomplete).toBe(true);
  expect(summary.usage_entries.map((entry: {usage: Usage}) => entry.usage.total_tokens)).toEqual([13, 13]);
  expect((summary.warnings as string[]).join("\n")).toMatch(/cumulative usage crosses the task boundary without a separable request record/i);
  expect(f.json("cost", partial, "--json")).toMatchObject({usage: twice, estimated_cost: null});
}), 30_000);

test("B2 a compression offset counts once with interleaved and delayed mirrors", () => withInstalledAudit(f => {
  const id = "compression-offset-task";
  const session = "compression-offset-session";
  task(f, id, session);
  const anchor = [
    context(1, "anchor"), native(2, "anchor", "anchor-response", input(5), input(5)),
    event(3, "anchor", input(5), input(5)), complete(4, "anchor", 1),
  ];
  function check(records: RecordRow[]) {
    f.put(session, [...anchor, ...records]);
    f.json("archive", id);
    const summary = f.summary(id);
    expect(summary.usage).toMatchObject(input(34));
    expect(summary.billing_usage_incomplete).toBe(true);
    const amounts = summary.usage_entries.map((entry: {usage: Usage}) => entry.usage.total_tokens);
    expect(amounts.sort((a: number, b: number) => a - b)).toEqual([4, 5, 10, 15]);
    expect(f.json("cost", id, "--json")).toMatchObject({usage: input(34), estimated_cost: null});
  }
  check([
    context(5, "first"), native(6, "first", "first-response", input(10), input(19)),
    event(7, "first", input(10), input(15)), complete(8, "first", 5),
    context(9, "second"), native(10, "second", "second-response", input(15), input(34)),
    event(11, "second", input(15), input(30)), complete(12, "second", 9),
  ]);
  check([
    context(5, "first"), native(6, "first", "first-response", input(10), input(19)),
    complete(7, "first", 5),
    context(8, "second"), native(9, "second", "second-response", input(15), input(34)),
    complete(10, "second", 8),
    event(11, "first", input(10), input(15)), event(12, "second", input(15), input(30)),
  ]);
}), 30_000);
