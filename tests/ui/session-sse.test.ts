import { expect, test } from "bun:test";
import { appendFileSync } from "node:fs";
import { dirname } from "node:path";
import { tokenCount, tokens } from "../helpers/audit-cli";
import {
  encodeRecord,
  message,
  noMarkers,
  row,
  type SessionList,
  sessionFixture,
  sessionListPath,
  taskWithSession,
  timestamp,
  toolCall,
  toolOutput,
  turn,
} from "./session-fixture";
import type { FileProbe } from "./session-fixture-probe";
import { externalWriter, subscribe } from "./sse-fixture";

type Fixture = ReturnType<typeof sessionFixture>;
type Server = Awaited<ReturnType<Fixture["start"]>>;
type Stream = Awaited<ReturnType<typeof subscribe>>;
const task = "sse-task";
const otherTask = "sse-other-task";
const rootId = "sse-alpha-root";
const betaId = "sse-beta-root";
const otherId = "sse-other-root";
const childId = "sse-derived";
const topic = "session.activity";
const settle = 1650;
const day = timestamp(0).slice(0, 10).replaceAll("-", "/");

function activityFixture() {
  const f = sessionFixture();
  const streams: Stream[] = [];
  return {
    ...f,
    async connect(server: Server, instance: string | null, taskId?: string, lastId?: string) {
      const result = await subscribe(f.address(server), instance, lastId, taskId);
      streams.push(result);
      return result;
    },
    async close() {
      try {
        await Promise.all(streams.map((stream) => stream.close()));
      } finally {
        await f.close();
      }
    },
  };
}

const activityFrames = (stream: Stream) => stream.frames.filter(({ event }) => event === topic);
const append = (path: string, ...records: Parameters<typeof encodeRecord>[0][]) =>
  appendFileSync(path, records.map(encodeRecord).join(""));

/** Observe the actual pending timer or closed handles before applying the next fixture action. */
async function waitProbe(server: Server, predicate: (probe: FileProbe) => boolean, label: string) {
  const deadline = Date.now() + 1200;
  do {
    const reading = await server.probe();
    if (predicate(reading)) return reading;
    await Bun.sleep(15);
  } while (Date.now() < deadline);
  throw new Error(`T07 did not observe ${label}`);
}

function expectIdle(probe: FileProbe) {
  expect(probe.watchPaths.length).toBe(0);
  expect(probe.activeTimers).toBe(0);
  expect(probe.scheduledTimers).toBe(0);
  expect(probe.entries.length).toBe(0);
  expect(probe.reads.length).toBe(0);
}

async function node(f: Fixture, server: Server, instance: string, taskId: string, id: string) {
  const tree = await f.json<SessionList>(server, sessionListPath(instance, taskId));
  const selected = tree.sessions.find(({ session_id }) => session_id === id);
  expect(selected !== undefined, `T07 missing snapshot node ${id}`).toBe(true);
  return selected!;
}

function expectedActivity(
  instance: string,
  taskId: string,
  id: string,
  at: number,
  tools: number,
  phase: string,
  details = {},
) {
  return {
    instance_id: instance,
    task_id: taskId,
    session_id: id,
    parent_session_id: null,
    role: "main",
    model: null,
    effort: null,
    phase,
    tool_calls: tools,
    last_activity_at: timestamp(at),
    ...details,
  };
}

/** Exact equality enforces the wire allowlist without reporting potentially unsafe fields. */
function assertActivity(data: Record<string, unknown>, expected: Record<string, unknown>) {
  expect(
    Bun.deepEquals(data, expected),
    "T07 session.activity differs from its wire allowlist or milestone",
  ).toBe(true);
}

test("T07 task streams deliver only allowlisted, coalesced session milestones in their own scope", async () => {
  const f = activityFixture();
  try {
    const alpha = f.workspace("alpha");
    const beta = f.workspace("beta");
    taskWithSession(alpha.ledger!, task, { session: rootId });
    taskWithSession(alpha.ledger!, otherTask, { session: otherId });
    taskWithSession(beta.ledger!, task, { session: betaId });
    const root = f.rollout(rootId, [], { file: `${day}/rollout-${rootId}.jsonl` });
    const other = f.rollout(otherId, [], { file: `${day}/rollout-${otherId}.jsonl` });
    const betaFile = f.rollout(betaId, [], { file: `${day}/rollout-${betaId}.jsonl` });
    f.registry();
    const server = await f.start();
    const left = await f.connect(server, "alpha", task);
    const right = await f.connect(server, "alpha", task);
    const foreign = await f.connect(server, "alpha", otherTask);
    const betaStream = await f.connect(server, "beta", task);
    const instanceStream = await f.connect(server, "alpha");
    const scoped = [left, right, foreign, betaStream, instanceStream];
    await Promise.all(scoped.map((stream) => stream.next("snapshot.required")));

    async function mirrored(expected: Record<string, unknown>) {
      const [leftFrame, rightFrame] = await Promise.all(
        [left, right].map((stream) =>
          stream.next(topic, ({ session_id }) => session_id === expected.session_id),
        ),
      );
      assertActivity(leftFrame.data, expected);
      assertActivity(rightFrame.data, expected);
      expect(rightFrame.id === leftFrame.id, "T07 same scope must share the frame ID").toBe(true);
    }

    const child = f.rollout(
      childId,
      [
        turn(1, "t1", "task_started"),
        row(2, "turn_context", { turn_id: "t1", model: "fixture-model", effort: "high" }),
      ],
      { file: `${day}/rollout-${childId}.jsonl`, parent: rootId, role: "reviewer" },
    );
    const childDetails = {
      parent_session_id: rootId,
      role: "reviewer",
      model: "fixture-model",
      effort: "high",
    };
    const childActivity = (at: number, tools: number, phase: string) =>
      expectedActivity("alpha", task, childId, at, tools, phase, childDetails);
    await mirrored(childActivity(2, 0, "running"));

    append(child, turn(3, "t1", "task_complete"));
    await mirrored(childActivity(3, 0, "completed"));
    expect((await node(f, server, "alpha", task, childId)).turns).toBe(1);

    const markers = [
      "SYNTH_SSE_BODY_MARKER",
      "SYNTH_SSE_TOOL_ARG_SECRET",
      "SYNTH_SSE_TOOL_OUTPUT_SECRET",
      "SYNTH_SSE_RAW_CIPHERTEXT",
    ];
    append(
      child,
      toolCall(4, "tool1", JSON.stringify({ password: markers[1] })),
      toolOutput(5, "tool1", markers[2]),
    );
    await mirrored(childActivity(4, 1, "completed"));

    const firstUsage = tokens(80, 20, 0, 20, 0);
    append(child, tokenCount(6, firstUsage));
    await mirrored(childActivity(6, 1, "completed"));
    expect((await node(f, server, "alpha", task, childId)).usage.total_tokens).toBe(100);

    const startsLater = encodeRecord(turn(8, "t2", "task_started"));
    append(child, message(7, "assistant", markers[0]));
    await waitProbe(server, ({ activeTimers }) => activeTimers > 0, "pending ordinary message scan");
    await Bun.sleep(settle);
    for (const stream of [left, right]) expect(activityFrames(stream).length).toBe(4);

    appendFileSync(child, startsLater.slice(0, -1));
    await waitProbe(server, ({ activeTimers }) => activeTimers > 0, "pending half-line scan");
    await Bun.sleep(settle);
    for (const stream of [left, right]) expect(activityFrames(stream).length).toBe(4);

    // The active timer establishes that later writes land inside the first write's merge window.
    appendFileSync(child, "\n");
    await waitProbe(server, ({ activeTimers }) => activeTimers > 0, "pending coalescence window");
    append(
      child,
      row(9, "response_item", { type: "reasoning", nested: { encrypted_content: markers[3] } }),
      toolCall(10, "tool2"),
      toolCall(11, "tool3"),
      tokenCount(12, tokens(40, 10, 0, 10, 0)),
      turn(13, "t2", "turn_aborted"),
    );
    append(root, turn(1, "root-turn", "task_started"));
    append(other, turn(1, "other-turn", "task_started"), toolCall(2, "other-call"));
    append(betaFile, turn(1, "beta-turn", "task_started"), turn(2, "beta-turn", "task_complete"));

    // A shared stream has no ordering promise between distinct session IDs in the same window.
    const primaryCounts = await Promise.all(
      [left, right].map(async (stream) => [await stream.next(topic), await stream.next(topic)]),
    );
    for (const frames of primaryCounts) {
      expect(frames.length).toBe(2);
      const childFrame = frames.find(({ data }) => data.session_id === childId);
      const rootFrame = frames.find(({ data }) => data.session_id === rootId);
      expect(Boolean(childFrame && rootFrame), "T07 both coalesced session keys must appear").toBe(true);
      assertActivity(childFrame!.data, childActivity(13, 3, "aborted"));
      assertActivity(rootFrame!.data, expectedActivity("alpha", task, rootId, 1, 0, "running"));
    }
    assertActivity(
      (await foreign.next(topic)).data,
      expectedActivity("alpha", otherTask, otherId, 2, 1, "running"),
    );
    assertActivity(
      (await betaStream.next(topic)).data,
      expectedActivity("beta", task, betaId, 2, 0, "completed"),
    );
    await Bun.sleep(settle);
    expect(scoped.map((stream) => activityFrames(stream).length)).toEqual([6, 6, 1, 1, 0]);
    const latest = await node(f, server, "alpha", task, childId);
    expect([
      latest.status,
      latest.turns,
      latest.tool_calls,
      latest.usage.total_tokens,
      latest.encrypted_count,
    ]).toEqual(["aborted", 2, 3, 150, 1]);
    for (const stream of scoped) noMarkers(stream.frames.map(({ raw }) => raw).join("\n"), markers);
    noMarkers(await server.stop(), markers);
  } finally {
    await f.close();
  }
}, 20_000);

test("T07 session watches and timers release on the last subscriber, the final terminal task and revocation", async () => {
  const f = activityFixture();
  try {
    const alpha = f.workspace("alpha");
    const beta = f.workspace("beta");
    taskWithSession(alpha.ledger!, task, { session: rootId });
    taskWithSession(beta.ledger!, task, { session: betaId });
    const historical = f.rollout(rootId, [], { file: `2020/01/01/rollout-${rootId}.jsonl` });
    const recent = f.rollout(betaId, [], { file: `${day}/rollout-${betaId}.jsonl` });
    f.registry();
    const server = await f.start();
    const registry = await f.connect(server, null);
    const m1 = await f.connect(server, "alpha");
    await registry.next("snapshot.required");
    await m1.next("snapshot.required");
    expectIdle(await server.probe());

    const first = await f.connect(server, "alpha", task);
    const keeper = await f.connect(server, "alpha", task);
    await first.next("snapshot.required");
    await keeper.next("snapshot.required");
    const installed = await server.probe();
    expect(
      installed.watchPaths.includes(dirname(historical)),
      "T07 anchored historical directory watched",
    ).toBe(true);
    expect(installed.watchPaths.includes(dirname(recent)), "T07 relevant date directory watched").toBe(true);
    expect(new Set(installed.watchPaths).size).toBe(installed.watchPaths.length);
    expect(installed.entries.some(({ operation }) => operation === "opendir")).toBe(true);
    expect(installed.reads.some(({ path, bytes }) => path === historical && bytes > 0)).toBe(true);
    await Bun.sleep(2 * settle);
    const stable = await server.probe();
    expect(stable.watchPaths).toEqual(installed.watchPaths);
    expect(stable.entries.length).toBe(0);
    expect(stable.reads.length).toBe(0);
    expect(stable.activeTimers).toBe(0);
    expect(stable.scheduledTimers).toBe(0);

    await first.close();
    expect((await server.probe()).watchPaths).toEqual(installed.watchPaths);
    append(historical, turn(1, "t1", "task_started"));
    const pending = await waitProbe(server, ({ activeTimers }) => activeTimers === 1, "shared scope timer");
    expect(pending.watchPaths).toEqual(installed.watchPaths);
    await keeper.next(topic);
    expect(activityFrames(first).length).toBe(0);

    append(historical, toolCall(2, "t1-call"));
    await waitProbe(server, ({ activeTimers }) => activeTimers === 1, "timer before disconnect");
    await keeper.close();
    await waitProbe(
      server,
      ({ watchPaths, activeTimers }) => watchPaths.length === 0 && activeTimers === 0,
      "last subscriber cleanup",
    );
    append(historical, turn(3, "t1", "task_complete"));
    await Bun.sleep(settle);
    expectIdle(await server.probe());
    expect([keeper, registry, m1].map((stream) => activityFrames(stream).length)).toEqual([1, 0, 0]);

    const detached = await node(f, server, "alpha", task, rootId);
    expect([detached.status, detached.turns, detached.tool_calls]).toEqual(["completed", 1, 1]);
    const onDemand = await server.probe();
    expect(onDemand.reads.some(({ path, bytes }) => path === historical && bytes > 0)).toBe(true);
    expect(onDemand.watchPaths.length).toBe(0);
    expect(onDemand.activeTimers).toBe(0);

    const terminal = await f.connect(server, "alpha", task);
    await terminal.next("snapshot.required");
    expect((await server.probe()).watchPaths.length).toBeGreaterThan(0);
    append(historical, turn(4, "t2", "task_started"));
    await waitProbe(server, ({ activeTimers }) => activeTimers === 1, "timer before terminal transition");
    externalWriter(
      f,
      alpha.path,
      `ledger.db.query("UPDATE tasks SET status='CLOSED', updated_at=?, closed_at=? WHERE task_id=?")
        .run(args[0], args[0], args[1]);`,
      [timestamp(5), task],
    );
    await terminal.next("snapshot.required", ({ reason }) => reason === "tasks_changed");
    await waitProbe(
      server,
      ({ watchPaths, activeTimers }) => watchPaths.length === 0 && activeTimers === 0,
      "terminal task cleanup",
    );
    append(historical, toolCall(6, "terminal-call"));
    await Bun.sleep(settle);
    expectIdle(await server.probe());
    expect(activityFrames(terminal).length).toBe(0);

    const revoked = await f.connect(server, "beta", task);
    await revoked.next("snapshot.required");
    expect((await server.probe()).watchPaths.length).toBeGreaterThan(0);
    append(recent, turn(1, "beta-turn", "task_started"));
    await waitProbe(server, ({ activeTimers }) => activeTimers === 1, "timer before registry revocation");
    f.registry(f.entries.filter(({ id }) => id !== "beta"));
    await revoked.next("registry.updated");
    await waitProbe(
      server,
      ({ watchPaths, activeTimers }) => watchPaths.length === 0 && activeTimers === 0,
      "revoked instance cleanup",
    );
    append(recent, toolCall(2, "revoked-call"));
    await Bun.sleep(settle);
    expectIdle(await server.probe());
    expect(activityFrames(revoked).length).toBe(0);
    expect(activityFrames(registry).length).toBe(0);
    expect(activityFrames(m1).length).toBe(0);
    const health = await f.json<{ active_sse_clients: number }>(server, "/api/health");
    expect(health.active_sse_clients).toBe(3);
  } finally {
    await f.close();
  }
}, 18_000);

test("T07 Last-Event-ID replays continuous observations and recovers observation gaps from snapshots", async () => {
  const f = activityFixture();
  try {
    const alpha = f.workspace("alpha");
    taskWithSession(alpha.ledger!, task, { session: rootId });
    const path = f.rollout(rootId, [], { file: `${day}/rollout-${rootId}.jsonl` });
    f.registry();
    const server = await f.start();
    const keeper = await f.connect(server, "alpha", task);
    const reader = await f.connect(server, "alpha", task);
    await keeper.next("snapshot.required");
    await reader.next("snapshot.required");

    append(path, turn(1, "t1", "task_started"));
    const [cursor] = await Promise.all([reader.next(topic), keeper.next(topic)]);
    await reader.close();
    append(path, toolCall(2, "tool1"));
    const missedFirst = await keeper.next(topic);
    append(path, turn(3, "t1", "task_complete"));
    const missedSecond = await keeper.next(topic);

    const replay = await f.connect(server, "alpha", task, cursor.id);
    const replays = [await replay.next(topic), await replay.next(topic)];
    expect(
      Bun.deepEquals(
        replays.map(({ raw }) => raw),
        [missedFirst.raw, missedSecond.raw],
      ),
      "T07 continuous replay must preserve the exact missed frames",
    ).toBe(true);
    expect(replay.frames.filter(({ event }) => event === "snapshot.required").length).toBe(0);
    assertActivity(replays[1].data, expectedActivity("alpha", task, rootId, 3, 1, "completed"));
    const replaySnapshot = await node(f, server, "alpha", task, rootId);
    expect([replaySnapshot.turns, replaySnapshot.tool_calls]).toEqual([1, 1]);

    await replay.close();
    await keeper.close();
    await waitProbe(
      server,
      ({ watchPaths, activeTimers }) => watchPaths.length === 0 && activeTimers === 0,
      "observation gap",
    );
    append(path, turn(4, "t2", "task_started"), toolCall(5, "tool2"), turn(6, "t2", "task_complete"));
    const restored = await f.connect(server, "alpha", task, missedSecond.id);
    const gap = await restored.next("snapshot.required");
    expect(gap.data.reason).toBe("cursor_unavailable");
    expect(activityFrames(restored).length).toBe(0);
    const gapSnapshot = await node(f, server, "alpha", task, rootId);
    expect([gapSnapshot.status, gapSnapshot.turns, gapSnapshot.tool_calls]).toEqual(["completed", 2, 2]);

    await restored.close();
    await server.stop();
    const restarted = await f.start();
    const afterRestart = await f.connect(restarted, "alpha", task, gap.id);
    const outdated = await afterRestart.next(
      "snapshot.required",
      ({ reason }) => reason === "cursor_unavailable",
    );
    expect(outdated.data.reason).toBe("cursor_unavailable");
    expect(activityFrames(afterRestart).length).toBe(0);
    const afterRestartSnapshot = await node(f, restarted, "alpha", task, rootId);
    expect([
      afterRestartSnapshot.status,
      afterRestartSnapshot.turns,
      afterRestartSnapshot.tool_calls,
    ]).toEqual(["completed", 2, 2]);
  } finally {
    await f.close();
  }
}, 15_000);
