import { expect, test } from "bun:test";
import { appendFileSync, statSync } from "node:fs";
import { tokenCount, tokens } from "../helpers/audit-cli";
import { writeFixtureFile } from "./http-fixture";
import {
  encodeRecord,
  message,
  noMarkers,
  rolloutBody,
  row,
  type SessionList,
  sessionFixture,
  sessionListPath,
  taskWithSession,
  timestamp,
  toolCall,
  type Transcript,
  transcriptPath,
  turn,
} from "./session-fixture";
import { seedApproval, subscribe } from "./sse-fixture";

for (const kind of ["runbook", "fast_track", "release"] as const) {
  test(`T04 ${kind} approval alone excludes overlapping records and invalidates both old cursors`, async () => {
    const f = sessionFixture();
    const task = "selected-approval-task";
    const other = "competing-approval-task";
    const session = "shared-approval-session";
    const marker = "SYNTHETIC_APPROVAL_OVERLAP_MARKER";
    const model = "SYNTHETIC_APPROVAL_OVERLAP_MODEL";
    const before = "Visible before approval overlap";
    const after = "Visible after approval overlap";
    try {
      const { ledger } = f.workspace("alpha");
      const db = ledger!.db;
      taskWithSession(ledger!, task, { session, start: 0 });
      taskWithSession(ledger!, other, {
        session: "another-event-session",
        start: -20,
        end: -2,
        status: "CLOSED",
      });
      const id = "rb-competing-fixture";
      const approved = timestamp(5);
      if (kind === "fast_track") {
        seedApproval(ledger!, { kind, id, taskId: other, status: "ACTIVE" }, approved);
        db.query(
          "UPDATE fast_track_envelopes SET approved_session_id = ?, approved_at = ? WHERE envelope_id = ?",
        ).run(session, approved, id);
      } else {
        seedApproval(ledger!, { kind: "runbook", id, taskId: other, status: "APPROVED" }, approved);
        db.query(
          "UPDATE runbooks SET task_id = ?, approved_session_id = ?, approved_at = ? WHERE runbook_id = ?",
        ).run(kind === "release" ? null : other, session, approved, id);
        if (kind === "release") {
          const release = "rel-competing-fixture";
          seedApproval(ledger!, { kind, id: release, taskId: other, status: "APPROVED" }, approved);
          db.query("UPDATE releases SET runbook_id = ? WHERE release_id = ?").run(id, release);
          db.query(`INSERT INTO release_items (release_id, task_id, repo, branch, base_branch, pr_number,
            pr_url, expected_head_sha, ledger_tip, status, merge_order)
            VALUES (?, ?, '.', 'fixture', 'main', 1, 'fixture', 'fixture', 'fixture', 'VERIFIED', 1)`).run(
            release,
            other,
          );
        }
      }
      f.rollout(session, [
        message(2, "assistant", before),
        row(5, "turn_context", { model }),
        toolCall(5, "overlapping-tool"),
        message(5, "assistant", marker),
        message(9, "assistant", after),
      ]);
      f.registry();
      const server = await f.start();
      const list = () => f.json<SessionList>(server, sessionListPath("alpha", task));
      const views = ["structured", "raw"];
      const route = (view: string, params: Record<string, string> = {}) =>
        transcriptPath("alpha", task, session, { view, ...params });
      expect((await list()).sessions[0]?.tool_calls).toBe(1);
      const previous: string[] = [];
      for (const view of views) {
        const initial = await f.json<Transcript>(server, route(view));
        expect(JSON.stringify(initial.items).includes(marker)).toBe(true);
        const first = await f.json<Transcript>(server, route(view, { limit: "1" }));
        expect(first.next_cursor).toBeTruthy();
        previous.push(first.next_cursor!);
      }

      db.query("UPDATE tasks SET created_at = ?, closed_at = ? WHERE task_id = ?").run(
        timestamp(4),
        timestamp(7),
        other,
      );
      const tree = await list();
      const selected = tree.sessions.find(({ session_id }) => session_id === session);
      const results = [];
      for (const [index, view] of views.entries()) {
        const stale = await f.exchange(server, route(view, { limit: "1", cursor: previous[index] }));
        const page = await f.json<Transcript>(server, route(view));
        const sought = await f.json<Transcript>(server, route(view, { q: marker }));
        const body = JSON.stringify(page);
        results.push({
          view,
          staleStatus: stale.status,
          staleError: JSON.parse(stale.body).error?.code ?? null,
          visible: [before, after].every((text) => body.includes(text)),
          leaked: [stale.body, body, JSON.stringify(sought)].some((text) => text.includes(marker)),
          hits: sought.items.length,
        });
      }
      expect(results).toEqual(
        views.map((view) => ({
          view,
          staleStatus: 400,
          staleError: "transcript_cursor_invalid",
          visible: true,
          leaked: false,
          hits: 0,
        })),
      );
      expect(selected?.tool_calls).toBe(0);
      noMarkers(JSON.stringify(tree), [model]);
    } finally {
      await f.close();
    }
  });
}

test("T06 a transcript header mismatch invalidates statistics on same inode growth", async () => {
  const f = sessionFixture();
  const task = "disproved-session-task";
  const original = "session-original";
  const replacement = "session-intruder";
  const foreignModel = "SYNTHETIC_REPLACEMENT_SESSION_MODEL";
  try {
    const { ledger } = f.workspace("alpha");
    taskWithSession(ledger!, task, { session: original });
    const initial = [
      turn(1, "test-turn", "task_started"),
      row(2, "turn_context", { model: "original-fixture-model" }),
    ];
    const path = f.rollout(original, initial);
    f.registry();
    const server = await f.start();
    const list = () => f.json<SessionList>(server, sessionListPath("alpha", task));
    const route = transcriptPath("alpha", task, original, { view: "raw" });
    expect((await list()).sessions[0]).toMatchObject({
      session_id: original,
      model: "original-fixture-model",
    });
    await f.json(server, route);
    const identity = statSync(path);
    writeFixtureFile(
      path,
      rolloutBody(replacement, [...initial, row(3, "turn_context", { model: foreignModel })]),
    );
    const rewritten = statSync(path);
    expect(rewritten.ino === identity.ino && rewritten.size > identity.size).toBe(true);
    const refused = await f.exchange(server, route);
    expect(refused.status).toBe(404);
    noMarkers(refused.body, [foreignModel, replacement]);
    const refreshed = await list();
    noMarkers(JSON.stringify(refreshed), [foreignModel, replacement]);
    expect(refreshed.sessions.find(({ session_id }) => session_id === original)?.model ?? null).toBeNull();
  } finally {
    await f.close();
  }
});

test("T07 a long session reports complete, restarted and aborted turns after the statistics limit", async () => {
  const f = sessionFixture();
  const task = "long-session-task";
  const session = "long-session";
  const topic = "session.activity";
  let stream: Awaited<ReturnType<typeof subscribe>> | undefined;
  const append = (path: string, ...records: Parameters<typeof encodeRecord>[0][]) =>
    appendFileSync(path, records.map(encodeRecord).join(""));
  try {
    taskWithSession(f.workspace("alpha").ledger!, task, { session });
    const day = timestamp(0).slice(0, 10).replaceAll("-", "/");
    const path = f.rollout(session, [turn(1, "calibration", "task_started")], {
      file: `${day}/rollout-${session}.jsonl`,
    });
    f.registry();
    const server = await f.start();
    const list = () => f.json<SessionList>(server, sessionListPath("alpha", task));
    stream = await subscribe(f.address(server), "alpha", undefined, task);
    await stream.next("snapshot.required");
    append(path, turn(2, "calibration", "task_complete"));
    const baseline = await stream.next(
      topic,
      ({ session_id, phase }) => session_id === session && phase === "completed",
    );
    expect(baseline.data.last_activity_at).toBe(timestamp(2));
    const usage = tokens(80, 20, 0, 20, 0);
    append(
      path,
      turn(3, "over-budget", "task_started"),
      ...Array.from({ length: 400 }, (_, index) => {
        const at = 4 + index * 3;
        return [
          toolCall(at, `volume-tool-${index}`),
          row(at + 1, "response_item", { type: "reasoning", encrypted_content: "SYNTHETIC_VOLUME_CIPHER" }),
          tokenCount(at + 2, usage),
        ];
      }).flat(),
    );
    const overloaded = await list();
    const warning = overloaded.warnings.some((entry) => /limit|incomplete/i.test(entry));
    const initialPhase = overloaded.sessions.find(({ session_id }) => session_id === session)?.status;
    const phases = [];
    for (const [at, id, kind, phase] of [
      [1250, "over-budget", "task_complete", "completed"],
      [1251, "post-budget", "task_started", "running"],
      [1252, "post-budget", "turn_aborted", "aborted"],
    ] as const) {
      const noticed = stream
        .next(topic, ({ session_id, phase: found }) => session_id === session && found === phase)
        .then(
          ({ data }) => data.last_activity_at === timestamp(at),
          () => false,
        );
      append(path, turn(at, id, kind));
      const tree = await list();
      const node = tree.sessions.find(({ session_id }) => session_id === session);
      phases.push({ status: node?.status, endedAt: node?.ended_at, noticed: await noticed });
    }
    expect(warning).toBe(true);
    expect({ initialPhase, phases }).toEqual({
      initialPhase: "running",
      phases: [
        { status: "completed", endedAt: timestamp(1250), noticed: true },
        { status: "running", endedAt: null, noticed: true },
        { status: "aborted", endedAt: timestamp(1252), noticed: true },
      ],
    });
  } finally {
    try {
      await stream?.close();
    } finally {
      await f.close();
    }
  }
}, 20_000);
