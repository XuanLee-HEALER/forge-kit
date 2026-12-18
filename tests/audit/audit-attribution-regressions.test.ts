import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { auditFixture, row, timestamp, tokenCount, tokens } from "../helpers/audit-cli";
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
  // Time is synthetic; session anchors and task lifecycle still come from the CLI.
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
function request(at: number, session: string, id: string, usage: number, cumulative?: number) {
  return row(at, "token_usage_record", {
    session_id: session,
    thread_id: session,
    request_id: id,
    response_id: id + "-response",
    model: "fixture-attribution-model",
    usage: input(usage),
    ...(cumulative === undefined ? {} : { thread_token_usage: input(cumulative) }),
  });
}
function modelCosts(f: Audit) {
  const file = ".workbench/models.toml";
  f.s.privateFile(
    file,
    f.s.read(file) +
      `
[pricing."fixture-attribution-model"]
input_per_1m = 1000000
cached_input_per_1m = 1000000
output_per_1m = 1000000
`,
  );
}

test(
  "an executor closing a task preserves complete archive coverage and role usage",
  () =>
    withInstalled((f) => {
      const task = "executor-close-attribution";
      const main = "main-session";
      const executor = "executor-session";
      const turn = (at: number, session: string, usage: number) => [
        row(at, "event_msg", { type: "task_started", turn_id: session }),
        row(at, "turn_context", {
          turn_id: session,
          model: "fixture-attribution-model",
          effort: "high",
        }),
        request(at + 1, session, session + "-request", usage),
        row(at + 2, "event_msg", { type: "task_complete", turn_id: session }),
      ];
      f.open(task, ["--session-id", main]);
      f.put(main, turn(1, main, 5));
      f.put(executor, turn(4, executor, 14), { parent: main, role: "executor", startedAt: timestamp(3) });

      f.s.env.CODEX_THREAD_ID = executor;
      expect(f.json("close", task).task.status).toBe("CLOSED");
      expect(f.status(task).events.at(-1)).toMatchObject({ event_type: "TASK_CLOSED", session_id: executor });
      const summary = f.summary(task);
      expect(summary.warnings).toEqual([]);
      expect(summary).toMatchObject({
        archive_status: "complete",
        billing_usage_incomplete: false,
        usage: { total_tokens: 19 },
        by_role: { main: { total_tokens: 5 }, executor: { total_tokens: 14 } },
      });
      expect(f.json("cost", task, "--json")).toMatchObject({
        coverage: { readable_summaries: 1, partial_summaries: 0 },
        by_role: { main: { total_tokens: 5 }, executor: { total_tokens: 14 } },
      });
    }),
  30_000,
);

test(
  "independent measured requests survive an unaligned first cumulative report",
  () =>
    withInstalled((f) => {
      const session = "requests-before-first-thread-counter";
      const task = "thread-counter-start";
      window(f, task, session, 10, 20);
      f.put(session, [request(12, session, "request-a", 7), request(15, session, "request-b", 11, 140)], {
        startedAt: timestamp(0),
      });
      const summary = archive(f, task);
      expect(summary).toMatchObject({ billing_usage_incomplete: true, usage: { total_tokens: 18 } });
      expect(
        summary.usage_entries.map((entry: { usage: { total_tokens: number } }) => entry.usage.total_tokens),
      ).toEqual([7, 11]);
      expect(new Set(summary.usage_entries.map((entry: { key: string }) => entry.key)).size).toBe(2);
    }),
  30_000,
);

test(
  "a different turn's anonymous request and first cumulative request both remain measurable",
  () =>
    withInstalled((f) => {
      const session = "anonymous-request-before-first-total";
      const task = "separate-turn-attribution";
      const firstTurn = "anonymous-turn";
      const secondTurn = "measured-turn";
      window(f, task, session, 10, 20);
      const start = (at: number, turn_id: string) =>
        row(at, "event_msg", { type: "task_started", turn_id, started_at: Date.parse(timestamp(at)) / 1000 });
      const first = JSON.stringify(
        row(12, "token_usage_record", {
          thread_id: session,
          turn_id: firstTurn,
          model: "fixture-attribution-model",
          usage: input(7),
        }),
      );
      const second = (at: number) => {
        const measured = request(at, session, "request-b", 11, 140);
        return { ...measured, payload: { ...measured.payload, turn_id: secondTurn } };
      };
      const observation = [
        start(11, firstTurn),
        first,
        row(13, "event_msg", {
          type: "task_complete",
          turn_id: firstTurn,
          completed_at: Date.parse(timestamp(13)) / 1000,
        }),
        start(14, secondTurn),
        second(15),
      ];
      f.put(session, observation, { startedAt: timestamp(0) });
      const summary = archive(f, task);
      expect(summary).toMatchObject({ billing_usage_incomplete: true, usage: { total_tokens: 18 } });
      expect(summary.warnings).toContain("Missing cumulative token baseline");
      expect(summary.usage_entries).toHaveLength(2);
      const [anonymous, measured] = summary.usage_entries;
      expect(anonymous).toMatchObject({ ts: timestamp(12), usage: { total_tokens: 7 } });
      expect(anonymous.key ?? null).toBeNull();
      expect(measured).toMatchObject({
        ts: timestamp(15),
        key: expect.any(String),
        usage: { total_tokens: 11 },
      });

      // The same identified request can be reported again at a later observation timestamp.
      f.put(session, [...observation, second(16)], { startedAt: timestamp(0) });
      const replayed = archive(f, task);
      expect(replayed).toMatchObject({ billing_usage_incomplete: true, usage: { total_tokens: 18 } });
      expect(replayed.usage_entries).toEqual(summary.usage_entries);
    }),
  30_000,
);

test(
  "a child with no recorded start is excluded even when its first token falls inside the window",
  () =>
    withInstalled((f) => {
      const root = "known-parent";
      const task = "child-start-attribution";
      window(f, task, root, 10, 20);
      f.put(root, [request(12, root, "root-request", 5)]);
      f.put("known-start-child", [request(14, "known-start-child", "known-child-request", 6)], {
        parent: root,
        role: "implementer",
        startedAt: timestamp(13),
      });

      const unknown = "unknown-start-child";
      const metadata = {
        type: "session_meta",
        payload: { id: unknown, session_id: unknown, parent_thread_id: root, agent_role: "implementer" },
      };
      const source = ".codex-fixture/sessions/rollout-" + unknown + ".jsonl";
      const childTokens = request(15, unknown, "unknown-child-request", 13);
      const records = (first: object) =>
        [first, childTokens].map((record) => JSON.stringify(record)).join("\n") + "\n";
      f.s.privateFile(source, records(metadata));
      const summary = archive(f, task);
      expect(summary.usage.total_tokens).toBe(11);
      expect(summary.billing_usage_incomplete).toBe(true);
      expect(JSON.stringify(summary.warnings)).toMatch(
        /(?:child|subagent).*(?:start|timestamp)|(?:start|timestamp).*(?:child|subagent)/i,
      );
      expect(summary.sessions.map((session: { session_id: string }) => session.session_id).sort()).toEqual(
        [root, "known-start-child"].sort(),
      );
      f.s.privateFile(
        source,
        records({
          ...metadata,
          timestamp: timestamp(14),
          payload: { ...metadata.payload, timestamp: timestamp(14) },
        }),
      );
      const withKnownStart = archive(f, task);
      expect(withKnownStart).toMatchObject({ usage: { total_tokens: 24 }, billing_usage_incomplete: false });
      expect(withKnownStart.sessions).toContainEqual(
        expect.objectContaining({ session_id: unknown, started_at: timestamp(14) }),
      );
    }),
  30_000,
);

for (const version of ["candidate", "0.6.4"] as const) {
  test(
    "overlapping root windows keep an exclusive child's unkeyed usage in " + version,
    () =>
      withInstalled(
        (f) => {
          const root = "exclusive-shared-root";
          const child = "exclusive-unkeyed-child";
          const childTask = "child-only-owner";
          const rootTask = "root-window";
          const commonUsage = version === "candidate" ? 7 : 0;
          const commonRequests = commonUsage ? [request(14, root, "shared-root-request", commonUsage)] : [];
          window(f, childTask, child, 10, 20);
          f.put(root, commonRequests, { startedAt: timestamp(0) });
          f.put(child, [JSON.stringify(tokenCount(14, input(13)))], {
            parent: root,
            role: "implementer",
            startedAt: timestamp(12),
          });

          const owned = archive(f, childTask);
          expect(owned.usage.total_tokens).toBe(13 + commonUsage);
          const unkeyed = owned.usage_entries?.find(
            (entry: { usage: { total_tokens: number } }) => entry.usage.total_tokens === 13,
          );
          if (version === "candidate") expect(unkeyed).toBeDefined();
          expect(Boolean(unkeyed?.key)).toBe(false);
          const beforeUpgrade = readFileSync(f.path(childTask, "summary.json"));
          if (version === "0.6.4") {
            expect(owned.usage_entries).toBeUndefined();
            f.s.ok([candidate, "sync", f.s.work]);
          }

          window(f, rootTask, root, 8, 18);
          f.put(root, [request(9, root, "root-only-request", 5), ...commonRequests], {
            startedAt: timestamp(0),
          });
          const shared = archive(f, rootTask);
          expect(shared).toMatchObject({
            shared_session: true,
            overlapping_tasks: [childTask],
            usage: { total_tokens: 5 + commonUsage },
          });
          expect(shared.sessions.map((session: { session_id: string }) => session.session_id)).toEqual([
            root,
          ]);
          if (version === "candidate") {
            expect(archive(f, childTask)).toMatchObject({
              shared_session: true,
              overlapping_tasks: [rootTask],
              usage: { total_tokens: 13 + commonUsage },
            });
          } else {
            expect(readFileSync(f.path(childTask, "summary.json"))).toEqual(beforeUpgrade);
          }
          const original = readFileSync(f.path(childTask, "summary.json"));

          const cost = f.json("cost", "--days", "1", "--json");
          expect(cost.usage.total_tokens).toBe(18 + commonUsage);
          const human = f.call("cost", "--days", "1");
          expect(human).toMatch(/shared session|共享会话/i);
          expect(human).not.toMatch(/exact aggregate usage (?:is )?unavailable|无法.*精确/i);
          expect(readFileSync(f.path(childTask, "summary.json"))).toEqual(original);
        },
        version === "candidate" ? candidate : previous,
      ),
    30_000,
  );
}

// The stage case models two imported summaries whose distinct workflow evidence classified one request differently.
function setStage(f: Audit, task: string, report: ReturnType<typeof archive>, stage: "impl" | "verify") {
  expect(report.usage_entries).toHaveLength(1);
  const entry = report.usage_entries[0];
  expect(entry.stage).toBe("unclassified");
  report.by_stage[entry.stage] = report.by_stage.grill;
  report.by_stage[stage] = entry.usage;
  entry.stage = stage;
  f.s.privateFile(".workbench/audit/" + task + "/summary.json", JSON.stringify(report) + "\n");
}

for (const dimension of ["role", "stage"] as const)
  test(
    "conflicting " + dimension + " attribution only invalidates the affected shares",
    () =>
      withInstalled((f) => {
        const root = "attribution-shared-root";
        const child = "attribution-shared-child";
        const implementation = "implementation-window";
        const review = "review-window";
        const unrelated = "unrelated-overlapping-window";
        window(f, implementation, root, 10, 30);
        window(f, review, root, 12, 32);
        window(f, unrelated, root, 5, 12);
        f.put(root, [request(9, root, "unrelated-request", 3)], { startedAt: timestamp(0) });
        const sharedRequest = request(18, child, "shared-priced-request", 20);
        // Keep stage fallback the same across both observations so only the intended dimension conflicts.
        const firstRole = "executor";
        const secondRole = dimension === "role" ? "scanner" : firstRole;
        f.put(child, [sharedRequest], { parent: root, role: firstRole, startedAt: timestamp(15) });
        const first = archive(f, implementation);
        f.put(child, [sharedRequest], { parent: root, role: secondRole, startedAt: timestamp(15) });
        const second = archive(f, review);
        const third = archive(f, unrelated);
        expect(first.by_role[firstRole].total_tokens).toBe(20);
        expect(second.by_role[secondRole].total_tokens).toBe(20);
        expect(third.usage.total_tokens).toBe(3);
        expect(first.usage_entries[0].key).toBe(second.usage_entries[0].key);
        expect(third.usage_entries[0].key).not.toBe(first.usage_entries[0].key);
        if (dimension === "stage") {
          setStage(f, implementation, first, "impl");
          setStage(f, review, second, "verify");
        }

        modelCosts(f);
        const aggregate = f.json("cost", "--days", "1", "--json");
        expect(aggregate).toMatchObject({ usage: { total_tokens: 23 }, estimated_cost: 23 });
        expect(aggregate[dimension + "_shares"]).toBeNull();
        if (dimension === "stage") expect(aggregate.role_shares.executor).toBeCloseTo(20 / 23);
        else expect(aggregate.stage_shares.unclassified).toBe(1);
        const attributionWarning = new RegExp("conflicting " + dimension + " attribution", "i");
        const warnings = (aggregate.warnings as string[])
          .filter((warning) => attributionWarning.test(warning))
          .join("\n");
        expect(warnings).toContain(implementation);
        expect(warnings).toContain(review);
        expect(warnings).not.toContain(unrelated);
        const human = f.call("cost", "--days", "1");
        expect(human).toMatch(/^estimated_cost\t23(?:\.0+)?$/m);
        expect(human).toMatch(new RegExp("^" + dimension + "\\t—$", "im"));
        const humanWarning = human
          .split("\n")
          .filter((line) => attributionWarning.test(line))
          .join("\n");
        expect(humanWarning).toContain(implementation);
        expect(humanWarning).toContain(review);
        expect(humanWarning).not.toContain(unrelated);
      }),
    30_000,
  );
