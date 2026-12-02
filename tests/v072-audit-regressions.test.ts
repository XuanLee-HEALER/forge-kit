import { afterAll, beforeAll, expect, test } from "bun:test";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { auditFixture, row, timestamp, tokenCount, tokens } from "./helpers/audit-cli";
import { releaseCLI } from "./helpers/historical-kit";
import { sandbox } from "./v05-sandbox";

const bundle = sandbox();
let candidate: string;
beforeAll(() => { candidate = releaseCLI(bundle); }, 45_000);
afterAll(() => bundle.cleanup());

type Audit = ReturnType<typeof auditFixture>;
type RecordRow = ReturnType<typeof row>;
type Usage = ReturnType<typeof tokens>;

const model = "fixture-review-accounting";
const input = (count: number) => tokens(count, 0, 0, 0, 0);
const accountingWarning = /missing cumulative token baseline|counter reset|coverage overlaps|conflicts with request|unallocated token components/i;

function withInstalledAudit(run: (f: Audit) => void) {
  const s = sandbox();
  try {
    s.ok([candidate, "init", s.work]);
    s.ok([candidate, "sync", s.work]);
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

test("B3 daily cost counts a shared request once across archives made before and after its mirror", () => withInstalledAudit(f => {
  const session = "late-mirror-shared-session";
  const before = "archive-before-mirror";
  const after = "archive-after-mirror";
  const amount = input(10);
  task(f, before, session, 0, 18);
  task(f, after, session, 5, 22);

  const prefix = [context(6, "shared-turn"), complete(9, "shared-turn", 6), event(10, "shared-turn", amount, amount)];
  const file = f.put(session, prefix);
  expect(measured(f, before, amount, 10)).toMatchObject({shared_session: true, overlapping_tasks: [after]});
  const original = readFileSync(f.path(before, "summary.json"));

  // Only the second task is archived after the native exporter supplies the mirror.
  append(file, prefix, native(10, "shared-turn", "shared-response", amount, amount));
  expect(measured(f, after, amount, 10)).toMatchObject({shared_session: true, overlapping_tasks: [before]});
  const daily = f.json("cost", "--days", "1", "--json");
  expect(daily).toMatchObject({
    coverage: {matched_tasks: 2, readable_summaries: 2},
    usage: amount,
    estimated_cost: 10,
  });
  expect((daily.warnings as string[]).join("\n")).toMatch(/shared session/i);
  expect(readFileSync(f.path(before, "summary.json"))).toEqual(original);
}), 30_000);
