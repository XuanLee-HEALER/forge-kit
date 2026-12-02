import { afterAll, beforeAll, expect, test } from "bun:test";
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { auditFixture, message, row, timestamp, tokenCount, tokens } from "./helpers/audit-cli";
import { historicalKit, releaseCLI } from "./helpers/historical-kit";
import { sandbox } from "./v05-sandbox";
import { redactionCanary, redactionFragments } from "./helpers/v071-redaction";

const bundles = sandbox();
let candidate: string;
let legacy: string;
beforeAll(() => {
  candidate = releaseCLI(bundles);
  legacy = join(historicalKit(bundles, "0.6.4"), "bin/forge");
}, 45_000);
afterAll(() => bundles.cleanup());

type Fixture = ReturnType<typeof auditFixture>;
type ArchivedSession = {session_id: string; usage: {total_tokens: number}};
const amount = (seconds: number, quantity: number) => tokenCount(seconds, tokens(quantity, 0, 0, 0, 0));
function withInstalled(run: (f: Fixture) => void, tool = candidate) {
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
function task(f: Fixture, id: string, session: string, start: number, end?: number) {
  f.open(id, ["--session-id", session]);
  if (end !== undefined) f.json("close", id, "--no-archive");
  // Control the persisted task clock while keeping session ownership and lifecycle events on the CLI.
  f.db(db => db.query("UPDATE tasks SET created_at = ?, closed_at = ? WHERE task_id = ?")
    .run(timestamp(start), end === undefined ? null : timestamp(end), id));
}
function archive(f: Fixture, id: string) {
  f.json("archive", id);
  return f.summary(id);
}
const sessions = (summary: {sessions: ArchivedSession[]}) =>
  summary.sessions.map(session => session.session_id).sort();

test("A01 applies inclusive task clocks, subtracts pre-window cumulative usage and excludes separately owned sessions", () => withInstalled(f => {
  task(f, "closed-window", "continuing-root", 10, 20);
  task(f, "exclusive-owner", "exclusive-child", 12, 18);
  const cumulative = [[9, 100, 100], [10, 10, 110], [15, 20, 130], [20, 10, 140], [21, 40, 180]] as const;
  f.put("continuing-root", cumulative.map(([at, delta, total]) =>
    tokenCount(at, tokens(delta, 0, 0, 0, 0), tokens(total, 0, 0, 0, 0))));
  for (const [id, at, qty] of [["start-child", 10, 1], ["end-child", 20, 2], ["before-child", 9, 4],
    ["after-child", 21, 8], ["exclusive-child", 12, 16]] as const) {
    f.put(id, [amount(Math.max(at, 12), qty)], {parent: "continuing-root", startedAt: timestamp(at)});
  }
  const closed = archive(f, "closed-window");
  expect(closed).toMatchObject({status: "CLOSED", created_at: timestamp(10), closed_at: timestamp(20)});
  expect(sessions(closed)).toEqual(["continuing-root", "end-child", "start-child"]);
  expect(closed.usage.total_tokens).toBe(43);
  expect(closed.by_role.main.total_tokens).toBe(40);

  task(f, "open-window", "open-root", 10);
  f.put("open-root", [amount(9, 64), amount(10, 3), amount(11, 5), amount(7200, 128)]);
  f.put("future-child", [amount(7200, 256)], {parent: "open-root", startedAt: timestamp(7200)});
  const open = archive(f, "open-window");
  expect(open).toMatchObject({status: "OPEN", closed_at: null, created_at: timestamp(10)});
  expect(Date.parse(open.captured_at)).toBeGreaterThan(Date.parse(timestamp(11)));
  expect(Date.parse(open.captured_at)).toBeLessThan(Date.parse(timestamp(7200)));
  expect(sessions(open)).toEqual(["open-root"]);
  expect(open.usage.total_tokens).toBe(8);
}), 30_000);

test("A02 shared root reports actual pairwise window overlaps and deduplicates aggregate usage", () => withInstalled(f => {
  const ranges = [
    ["first-window", "shared-root", 10, 20, 7, ["overlap-window"]],
    ["second-window", "shared-root", 21, 30, 56, ["boundary-window", "overlap-window"]],
    ["overlap-window", "shared-root", 15, 25, 30, ["first-window", "second-window"]],
    ["boundary-window", "shared-root", 30, 35, 96, ["second-window"]],
    ["different-window", "different-root", 10, 35, 128, []],
  ] as const;
  for (const [id, root, start, end] of ranges) task(f, id, root, start, end);
  f.put("shared-root", [amount(9, 1024), ...[10, 15, 20, 21, 25, 30, 35].map((at, index) => amount(at, 2 ** index)), amount(36, 2048)]);
  f.put("different-root", [amount(20, 128)]);
  for (const [id, root, , , expected, overlaps] of ranges) {
    const summary = archive(f, id);
    expect(Boolean(summary.shared_session)).toBe(root === "shared-root");
    expect([...(summary.overlapping_tasks ?? [])].sort()).toEqual([...overlaps]);
    expect(summary.usage.total_tokens).toBe(expected);
    const markdown = f.read(id, "summary.md");
    if (summary.shared_session) expect(markdown).toMatch(/shared_session|shared session|共用会话|共享会话/i);
    for (const [other] of ranges) {
      if (other === id) continue;
      expect(markdown.includes(other)).toBe((overlaps as readonly string[]).includes(other));
    }
  }
  const report = f.json("cost", "--days", "1", "--json");
  expect(report.usage.total_tokens).toBe(255);
  expect(JSON.stringify(report.warnings)).toMatch(/shared session|overlap|共享会话|重叠/i);
  expect(f.call("cost", "--days", "1")).toMatch(/shared session|overlap|共享会话|重叠/i);
}), 30_000);

test("A02 and A03 installed upgrade can read legacy summaries and discloses imprecise overlap totals", () => withInstalled(f => {
  task(f, "legacy-window", "legacy-shared", 10, 20);
  f.put("legacy-shared", [amount(10, 3), amount(15, 7), amount(20, 11), amount(21, 13)]);
  const old = archive(f, "legacy-window");
  const original = readFileSync(f.path("legacy-window", "summary.json"));
  expect(old.usage.total_tokens).toBeGreaterThan(0);

  f.s.ok([candidate, "sync", f.s.work]);
  expect(f.json("cost", "legacy-window", "--json").usage.total_tokens).toBe(old.usage.total_tokens);
  expect(readFileSync(f.path("legacy-window", "summary.json"))).toEqual(original);

  task(f, "modern-window", "legacy-shared", 15, 21);
  const current = archive(f, "modern-window");
  expect(current.usage.total_tokens).toBe(31);
  expect(current.overlapping_tasks).toEqual(["legacy-window"]);
  const parsed = f.json("cost", "--days", "1", "--json");
  const human = f.call("cost", "--days", "1");
  expect(parsed).toMatchObject({usage: null, estimated_cost: null});
  expect(JSON.stringify(parsed.warnings)).toMatch(/exact aggregate usage (?:is )?unavailable|无法.*精确/i);
  expect(human).toMatch(/exact aggregate usage (?:is )?unavailable|无法.*精确/i);
  expect(readFileSync(f.path("legacy-window", "summary.json"))).toEqual(original);
}, legacy), 30_000);

test("A03 mirrored sessions count once and synthetic credentials are redacted from archive and cost output", () => withInstalled(f => {
  const file = f.put("mirrored", [message(2, "user", "Run with --api-key fixture-audit-redaction-test. Safe archive canary " + redactionCanary), amount(3, 19)]);
  task(f, "mirror-task", "mirrored", 1, 5);
  const original = archive(f, "mirror-task");
  const trace = f.read("mirror-task", "trace.jsonl");
  const mirror = f.s.privateFile(".codex-fixture/archived_sessions/rollout-mirror.jsonl", "");
  copyFileSync(file, mirror);
  const mirrored = archive(f, "mirror-task");
  expect(mirrored.usage).toEqual(original.usage);
  expect(mirrored.usage.total_tokens).toBe(19);
  expect(sessions(mirrored)).toEqual(["mirrored"]);
  expect(f.read("mirror-task", "trace.jsonl")).toBe(trace);
  for (const output of [trace, f.read("mirror-task", "summary.json"), f.read("mirror-task", "summary.md"),
    f.call("cost", "mirror-task"), f.call("cost", "mirror-task", "--json")]) {
    for (const secret of ["fixture-audit-redaction-test", ...redactionFragments]) expect(output).not.toContain(secret);
  }
  expect(trace).toContain("--api-key");
  expect(trace).toContain("Safe archive canary");
}), 30_000);

test("A04 model-less usage records inherit the most recent model in their own session", () => withInstalled(f => {
  task(f, "model-usage", "model-root", 1, 10);
  const root = f.put("model-root", [amount(2, 3), amount(3, 5),
    row(4, "turn_context", {model: "fixture-m2", turn_id: "updated-model"}),
    amount(5, 7), amount(6, 11)]);
  const records = readFileSync(root, "utf8").trimEnd().split("\n");
  const meta = JSON.parse(records[0]!);
  meta.payload.model = "fixture-m1";
  records[0] = JSON.stringify(meta);
  writeFileSync(root, records.join("\n") + "\n");
  f.put("model-less-child", [amount(4, 13)], {parent: "model-root", startedAt: timestamp(3)});
  const result = archive(f, "model-usage");
  expect(result.usage.total_tokens).toBe(39);
  expect(result.by_model["fixture-m1"].total_tokens).toBe(8);
  expect(result.by_model["fixture-m2"].total_tokens).toBe(18);
  expect(sessions(result)).toEqual(["model-less-child", "model-root"]);
}), 30_000);

test("A05 effective feature, bugfix and review instructions name the delegated roles", () => withInstalled(f => {
  const body = (skill: string) => {
    const json = JSON.parse(f.s.ok([f.s.forge, "instance", "show", "skill", skill, "--json"]));
    expect(json.source).toBe("core");
    return (json.value?.body ?? json.body) as string;
  };
  expect(body("feature")).toMatch(/双轨实施[^\n]*\bimplementer(?![\w-])[^\n]*(?:实现|实施)[^\n]*(?:测试|用例)/);
  const allowedReviews = ["reviewer-business", "reviewer-quality", "reviewer-simplify", "reviewer-comments"];
  expect(body("bugfix")).toMatch(new RegExp("评审[^\\n]*\\b(?:" + allowedReviews.join("|") + ")(?![\\w-])"));
  const review = body("review");
  for (const role of allowedReviews) {
    expect(review).toMatch(new RegExp("\\b" + role + "(?![\\w-])"));
  }
}), 30_000);
